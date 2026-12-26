import base64
import json
import traceback
from urllib.parse import urlsplit


from componentize_py_types import Err, Ok
from wit.exports.wasi.http_v0_2 import IncomingHandler, incoming_handler
from wit.imports.wasi.http_v0_2 import outgoing_handler, types
from wit.imports.wasi.io_v0_2 import streams


def read_stream(stream):
    chunks = []
    while True:
        try:
            chunk = stream.blocking_read(65536)
        except Err as err:
            if isinstance(err.value, streams.StreamError_Closed):
                break
            raise
        if not chunk:
            break
        chunks.append(bytes(chunk))
    return b"".join(chunks)


def read_body(body):
    stream = body.stream()
    try:
        return read_stream(stream)
    finally:
        stream.__exit__(None, None, None)
        body.__exit__(None, None, None)


def fields_from(entries):
    return types.Fields.from_list([(name, value) for name, value in entries])


def send_http(method, url, headers=None, body=None):
    parts = urlsplit(url)
    entries = [(name.lower(), value.encode()) for name, value in (headers or {}).items()]
    request = types.OutgoingRequest(fields_from(entries))
    request.set_method(types.Method_Post() if method == "POST" else types.Method_Get())
    if parts.scheme == "https":
        request.set_scheme(types.Scheme_Https())
    else:
        request.set_scheme(types.Scheme_Http())
    request.set_authority(parts.netloc)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    request.set_path_with_query(path)
    out_body = request.body()
    if body:
        out_stream = out_body.write()
        out_stream.blocking_write_and_flush(body)
        out_stream.__exit__(None, None, None)
    types.OutgoingBody.finish(out_body, None)
    future = outgoing_handler.handle(request, None)
    pollable = future.subscribe()
    pollable.block()
    pollable.__exit__(None, None, None)
    outer = future.get()
    if outer is None:
        raise RuntimeError("outgoing request returned no response")
    if isinstance(outer, Err):
        raise RuntimeError(f"outgoing request failed: {outer.value}")
    middle = outer.value
    if isinstance(middle, Err):
        raise RuntimeError(f"outgoing request error: {middle.value}")
    response = middle.value
    status = response.status()
    incoming = response.consume()
    response_body = read_body(incoming)
    response.__exit__(None, None, None)
    return status, response_body


def config_from(entries):
    raw = None
    for name, value in entries:
        if name.lower() == "x-hobwork-config":
            raw = value
            break
    if not raw:
        return {}
    try:
        return json.loads(base64.b64decode(raw))
    except Exception:
        return {}


def respond(response_out, status, payload):
    data = json.dumps(payload).encode()
    headers = fields_from([("content-type", b"application/json")])
    response = types.OutgoingResponse(headers)
    response.set_status_code(status)
    body = response.body()
    stream = body.write()
    types.ResponseOutparam.set(response_out, Ok(response))
    stream.blocking_write_and_flush(data)
    stream.__exit__(None, None, None)
    types.OutgoingBody.finish(body, None)


def body_text(message):
    request = message.get("request") or {}
    body = request.get("body")
    if not body:
        return ""
    try:
        return base64.b64decode(body).decode("utf-8", "replace")
    except Exception:
        return ""


def handle_invoke(message, secrets):
    invocation = message.get("invocation") or {}
    invocation_id = invocation.get("id")
    params = message.get("params") or {}
    kind = params.get("kind")
    if kind == "json":
        request = message.get("request") or {}
        url = request.get("url") or ""
        secret = secrets.get("API_KEY")
        return {
            "language": "python",
            "handler": message.get("handler"),
            "method": request.get("method"),
            "path": urlsplit(url).path,
            "body": body_text(message),
            "params": params,
            "secret": secret,
            "real": secret == "real-secret-value",
        }
    if kind == "log":
        line = {
            "lines": [
                {
                    "invocation": invocation_id,
                    "level": "info",
                    "message": f"python log {invocation_id}",
                }
            ]
        }
        status, _ = send_http(
            "POST",
            "http://hobwork.internal/v1/logs",
            {"content-type": "application/json"},
            json.dumps(line).encode(),
        )
        return {"logged": status == 204, "status": status}
    if kind == "fetch":
        headers = {}
        if params.get("auth") == "1":
            headers["authorization"] = "Bearer " + secrets.get("API_KEY", "")
        status, response_body = send_http("GET", params.get("url", ""), headers)
        return {
            "language": "python",
            "status": status,
            "body": response_body.decode("utf-8", "replace"),
        }
    if kind == "stdout":
        print("python fixture stdout", flush=True)
        return {"printed": True}
    if kind == "count":
        global counter
        counter += 1
        return {"count": counter}
    if kind == "error":
        raise RuntimeError("python fixture exploded")
    return {"kind": None}


counter = 0


@incoming_handler.guest
class Handler(IncomingHandler):
    def handle(self, request, response_out):
        path = (request.path_with_query() or "/").split("?")[0]
        entries = request.headers().entries()
        body = b""
        try:
            incoming = request.consume()
            body = read_body(incoming)
        except Err:
            pass
        if path == "/ready":
            respond(response_out, 200, {"ok": True, "protocolVersion": 1})
            return
        if path != "/invoke":
            respond(response_out, 404, {"error": "not found"})
            return
        try:
            message = json.loads(body or b"{}")
            config = config_from(entries)
            payload = handle_invoke(message, config.get("secrets") or {})
            result = {
                "ok": True,
                "response": {
                    "status": 200,
                    "headers": [["content-type", "application/json"]],
                    "body": base64.b64encode(json.dumps(payload).encode()).decode(),
                },
            }
            respond(response_out, 200, result)
        except Exception as err:
            traceback.print_exc()
            respond(
                response_out,
                200,
                {
                    "ok": False,
                    "error": {"name": type(err).__name__, "message": str(err)},
                },
            )
