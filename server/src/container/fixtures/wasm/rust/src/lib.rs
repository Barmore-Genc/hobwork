wit_bindgen::generate!({ path: "wit", world: "proxy", generate_all });

use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine as _;
use serde_json::{json, Value};
use wasi::http::outgoing_handler;
use wasi::http::types::{
    Fields, IncomingRequest, Method, OutgoingBody, OutgoingRequest, OutgoingResponse,
    ResponseOutparam, Scheme,
};
use wasi::io::streams::StreamError;

struct Component;

export!(Component);

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn read_stream(stream: &wasi::io::streams::InputStream) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        match stream.blocking_read(65536) {
            Ok(chunk) if chunk.is_empty() => break,
            Ok(chunk) => out.extend_from_slice(&chunk),
            Err(StreamError::Closed) => break,
            Err(_) => break,
        }
    }
    out
}

fn read_incoming_body(body: wasi::http::types::IncomingBody) -> Vec<u8> {
    match body.stream() {
        Ok(stream) => read_stream(&stream),
        Err(_) => Vec::new(),
    }
}

fn url_parts(url: &str) -> (String, String, String) {
    let (scheme, rest) = url.split_once("://").unwrap_or(("http", url));
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    (scheme.to_string(), authority.to_string(), path.to_string())
}

fn empty_body(body: OutgoingBody) -> Result<(), String> {
    OutgoingBody::finish(body, None).map_err(|err| format!("finish body: {err:?}"))
}

fn send_http(
    method: &str,
    url: &str,
    headers: &[(&str, String)],
    request_body: Option<&[u8]>,
) -> Result<(u16, Vec<u8>), String> {
    let (scheme, authority, path) = url_parts(url);
    let fields = Fields::new();
    for (name, value) in headers {
        fields
            .append(name, value.as_bytes())
            .map_err(|err| format!("header {name}: {err:?}"))?;
    }
    let request = OutgoingRequest::new(fields);
    request
        .set_method(if method == "POST" {
            &Method::Post
        } else {
            &Method::Get
        })
        .map_err(|_| "set method".to_string())?;
    request
        .set_scheme(Some(if scheme == "https" {
            &Scheme::Https
        } else {
            &Scheme::Http
        }))
        .map_err(|_| "set scheme".to_string())?;
    request
        .set_authority(Some(&authority))
        .map_err(|_| "set authority".to_string())?;
    request
        .set_path_with_query(Some(&path))
        .map_err(|_| "set path".to_string())?;
    let body = request.body().map_err(|_| "request body".to_string())?;
    if let Some(bytes) = request_body {
        let stream = body.write().map_err(|_| "write body".to_string())?;
        stream
            .blocking_write_and_flush(bytes)
            .map_err(|err| format!("write request body: {err:?}"))?;
        drop(stream);
    }
    empty_body(body)?;
    let future = outgoing_handler::handle(request, None)
        .map_err(|err| format!("outgoing request: {err:?}"))?;
    future.subscribe().block();
    let outer = future
        .get()
        .ok_or_else(|| "no outgoing response yet".to_string())?
        .map_err(|_| "outgoing response future error".to_string())?
        .map_err(|err| format!("outgoing response error: {err:?}"))?;
    let status = outer.status();
    let inbound = outer.consume().map_err(|_| "consume response".to_string())?;
    let response_body = read_incoming_body(inbound);
    Ok((status, response_body))
}

fn header_entries(request: &IncomingRequest) -> Vec<(String, Vec<u8>)> {
    request.headers().entries()
}

fn config_from(entries: &[(String, Vec<u8>)]) -> Value {
    let raw = entries
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("x-hobwork-config"))
        .map(|(_, value)| value);
    let Some(raw) = raw else {
        return json!({});
    };
    let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(raw) else {
        return json!({});
    };
    serde_json::from_slice(&decoded).unwrap_or_else(|_| json!({}))
}

fn secret_value<'a>(config: &'a Value, name: &str) -> Option<&'a str> {
    config.get("secrets")?.get(name)?.as_str()
}

fn param<'a>(message: &'a Value, name: &str) -> Option<&'a str> {
    message.get("params")?.get(name)?.as_str()
}

fn request_body_text(message: &Value) -> String {
    let Some(encoded) = message
        .get("request")
        .and_then(|request| request.get("body"))
        .and_then(|body| body.as_str())
    else {
        return String::new();
    };
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

fn handle_invoke(message: &Value, config: &Value) -> Result<Value, String> {
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
    let kind = param(message, "kind").unwrap_or("");
    let secret = secret_value(config, "API_KEY");
    match kind {
        "json" => {
            let request = message.get("request").cloned().unwrap_or_else(|| json!({}));
            let url = request.get("url").and_then(|url| url.as_str()).unwrap_or("");
            let (_, _, path) = url_parts(url);
            Ok(json!({
                "language": "rust",
                "handler": message.get("handler").cloned().unwrap_or(Value::Null),
                "method": request.get("method").cloned().unwrap_or(Value::Null),
                "path": path.split('?').next().unwrap_or("/"),
                "body": request_body_text(message),
                "params": params,
                "secret": secret,
                "real": secret == Some("real-secret-value"),
            }))
        }
        "log" => {
            let invocation_id = message
                .get("invocation")
                .and_then(|invocation| invocation.get("id"))
                .and_then(|id| id.as_i64())
                .unwrap_or(0);
            let line = json!({
                "lines": [{
                    "invocation": invocation_id,
                    "level": "info",
                    "message": format!("rust log {invocation_id}"),
                }]
            });
            let body = serde_json::to_vec(&line).map_err(|err| err.to_string())?;
            let (status, _) = send_http(
                "POST",
                "http://hobwork.internal/v1/logs",
                &[("content-type", "application/json".to_string())],
                Some(&body),
            )?;
            Ok(json!({ "logged": status == 204, "status": status }))
        }
        "fetch" => {
            let url = param(message, "url").unwrap_or("");
            let mut headers = Vec::new();
            if param(message, "auth") == Some("1") {
                headers.push((
                    "authorization",
                    format!("Bearer {}", secret.unwrap_or("")),
                ));
            }
            let (status, response_body) = send_http("GET", url, &headers, None)?;
            let body = String::from_utf8_lossy(&response_body).into_owned();
            Ok(json!({ "language": "rust", "status": status, "body": body }))
        }
        "stdout" => {
            println!("rust fixture stdout");
            Ok(json!({ "printed": true }))
        }
        "count" => Ok(json!({ "count": COUNTER.fetch_add(1, Ordering::SeqCst) + 1 })),
        "error" => Err("rust fixture exploded".to_string()),
        _ => Ok(json!({ "kind": Value::Null })),
    }
}

fn respond(response_out: ResponseOutparam, status: u16, payload: &Value) {
    let data = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let headers = Fields::new();
    let _ = headers.append("content-type", b"application/json");
    let response = OutgoingResponse::new(headers);
    let _ = response.set_status_code(status);
    let body = response.body().expect("response body");
    let stream = body.write().expect("response stream");
    ResponseOutparam::set(response_out, Ok(response));
    let _ = stream.blocking_write_and_flush(&data);
    drop(stream);
    let _ = OutgoingBody::finish(body, None);
}

impl exports::wasi::http::incoming_handler::Guest for Component {
    fn handle(request: IncomingRequest, response_out: ResponseOutparam) {
        let path_and_query = request.path_with_query().unwrap_or_else(|| "/".to_string());
        let path = path_and_query.split('?').next().unwrap_or("/");
        let entries = header_entries(&request);
        let body = request
            .consume()
            .map(read_incoming_body)
            .unwrap_or_default();
        if path == "/ready" {
            respond(response_out, 200, &json!({ "ok": true, "protocolVersion": 1 }));
            return;
        }
        if path != "/invoke" {
            respond(response_out, 404, &json!({ "error": "not found" }));
            return;
        }
        let result = serde_json::from_slice::<Value>(&body)
            .map_err(|err| format!("invalid invoke body: {err}"))
            .and_then(|message| {
                let config = config_from(&entries);
                handle_invoke(&message, &config).map(|payload| (payload, ()))
            });
        match result {
            Ok((payload, _)) => {
                let encoded = base64::engine::general_purpose::STANDARD.encode(
                    serde_json::to_vec(&payload).unwrap_or_default(),
                );
                let invoke_result = json!({
                    "ok": true,
                    "response": {
                        "status": 200,
                        "headers": [["content-type", "application/json"]],
                        "body": encoded,
                    }
                });
                respond(response_out, 200, &invoke_result);
            }
            Err(message) => {
                respond(
                    response_out,
                    200,
                    &json!({
                        "ok": false,
                        "error": { "name": "Error", "message": message }
                    }),
                );
            }
        }
    }
}
