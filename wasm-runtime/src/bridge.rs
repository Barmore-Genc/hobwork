// Outgoing HTTP bridge.
//
// The guest has no ambient network. `wasi:http/outgoing-handler` calls land in
// `BridgeHooks::send_request`, which forwards the logical request (method, URL,
// headers, body) to the host's Node policy bridge over a Unix socket. The host
// applies the shared egress/secret/interceptor policy, does DNS/private-address
// checks and makes the real TLS connection. No CA or secret value ever enters
// the component.
use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use tokio::net::UnixStream;
use wasmtime_wasi_http::io::TokioIo;
use wasmtime_wasi_http::{Error, RequestOptions, WasiBody, WasiHttpHooks};

// A guest request is buffered before being handed to the host bridge. The
// host applies its own, lower limit; this one bounds sidecar memory.
const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const BRIDGE_TARGET_HEADER: &str = "x-hobwork-target-url";
const BRIDGE_TOKEN_HEADER: &str = "x-hobwork-bridge-token";
const BRIDGE_PATH: &str = "/fetch";

#[derive(Clone, Debug)]
pub struct BridgeHooks {
    pub socket: PathBuf,
    pub token: String,
}

fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
            | "expect"
            | "http2-settings"
    )
}

async fn collect_request_body(mut body: WasiBody) -> Result<Bytes, Error> {
    let mut out = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > MAX_REQUEST_BODY_BYTES {
                return Err(Error::HttpRequestBodySize(Some(
                    MAX_REQUEST_BODY_BYTES as u64,
                )));
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(Bytes::from(out))
}

async fn timed<T>(
    duration: Option<Duration>,
    future: impl Future<Output = Result<T, Error>>,
) -> Result<T, Error> {
    match duration {
        Some(duration) if !duration.is_zero() => tokio::time::timeout(duration, future)
            .await
            .map_err(|_| Error::ConnectionTimeout)?,
        _ => future.await,
    }
}

impl WasiHttpHooks for BridgeHooks {
    fn send_request(
        &mut self,
        request: Request<WasiBody>,
        options: Option<RequestOptions>,
        _fut: Box<dyn Future<Output = Result<(), Error>> + Send>,
    ) -> Box<
        dyn Future<
                Output = Result<
                    (
                        http::Response<WasiBody>,
                        Box<dyn Future<Output = Result<(), Error>> + Send>,
                    ),
                    Error,
                >,
            > + Send,
    > {
        let socket = self.socket.clone();
        let token = self.token.clone();
        Box::new(async move {
            let (parts, body) = request.into_parts();
            let uri = &parts.uri;
            let scheme = uri.scheme_str().ok_or(Error::HttpRequestUriInvalid)?;
            if scheme != "http" && scheme != "https" {
                return Err(Error::HttpRequestUriInvalid);
            }
            let authority = uri
                .authority()
                .ok_or(Error::HttpRequestUriInvalid)?
                .as_str();
            let target = format!(
                "{scheme}://{authority}{}",
                uri.path_and_query()
                    .map(|value| value.as_str())
                    .unwrap_or("/")
            );

            let body = collect_request_body(body).await?;

            let mut headers = http::HeaderMap::new();
            for (name, value) in parts.headers.iter() {
                // Guest-supplied `x-hobwork-*` headers are reserved for the
                // sidecar/host wire protocol and must not be spoofable.
                if is_hop_by_hop(name) || name.as_str().starts_with("x-hobwork-") {
                    continue;
                }
                headers.append(name.clone(), value.clone());
            }
            let mut url_value =
                HeaderValue::from_str(&target).map_err(|_| Error::HttpRequestUriInvalid)?;
            url_value.set_sensitive(true);
            headers.insert(HeaderName::from_static(BRIDGE_TARGET_HEADER), url_value);
            let mut token_value = HeaderValue::from_str(&token)
                .map_err(|_| Error::InternalError(Some("invalid bridge token".into())))?;
            token_value.set_sensitive(true);
            headers.insert(HeaderName::from_static(BRIDGE_TOKEN_HEADER), token_value);
            headers.insert(
                HeaderName::from_static("connection"),
                HeaderValue::from_static("close"),
            );
            headers.insert(
                HeaderName::from_static("host"),
                HeaderValue::from_static("bridge"),
            );

            let mut bridge_req = Request::builder()
                .method(parts.method)
                .uri(BRIDGE_PATH)
                .body(Full::new(body))
                .map_err(|_| Error::HttpRequestUriInvalid)?;
            *bridge_req.headers_mut() = headers;

            let connect_timeout = options.as_ref().and_then(|value| value.connect_timeout);
            let first_byte_timeout = options.as_ref().and_then(|value| value.first_byte_timeout);

            let stream = timed(connect_timeout, async {
                UnixStream::connect(&socket).await.map_err(Error::Connect)
            })
            .await?;
            let (mut sender, conn) = timed(connect_timeout, async {
                hyper::client::conn::http1::handshake(TokioIo::new(stream))
                    .await
                    .map_err(Error::from)
            })
            .await?;
            let conn_task = tokio::spawn(conn);
            let response = timed(first_byte_timeout, async {
                sender.ready().await.map_err(Error::from)?;
                sender.send_request(bridge_req).await.map_err(Error::from)
            })
            .await?;

            let (parts, body) = response.into_parts();
            let body = body.map_err(Error::from).boxed_unsync();
            let mut out = http::Response::new(body);
            *out.status_mut() = parts.status;
            for (name, value) in parts.headers.iter() {
                if is_hop_by_hop(name) {
                    continue;
                }
                out.headers_mut().append(name.clone(), value.clone());
            }

            let io: Box<dyn Future<Output = Result<(), Error>> + Send> = Box::new(async move {
                match conn_task.await {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(err)) => Err(Error::from(err)),
                    Err(err) => Err(Error::InternalError(Some(err.to_string()))),
                }
            });
            Ok((out, io))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use http::HeaderMap;
    use hyper::service::service_fn;
    use tokio::net::UnixListener;

    type Seen = (String, String, HeaderMap, Bytes);

    fn temp_socket() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "hobwork-wasm-bridge-{}-{nanos}.sock",
            std::process::id()
        ))
    }

    fn guest_request(uri: &str) -> Request<WasiBody> {
        let body = Full::new(Bytes::from_static(b"hello"))
            .map_err(|never| match never {})
            .boxed_unsync();
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("authorization", "Bearer GONDOLIN_SECRET_test")
            .header("x-test", "yes")
            .header("x-hobwork-spoof", "nope")
            .header("connection", "close")
            .header("host", "spoof.test")
            .header("content-length", "5")
            .body(body)
            .unwrap()
    }

    #[tokio::test]
    async fn forwards_the_logical_request_to_the_host_bridge_over_unix_socket() {
        let socket = temp_socket();
        let listener = UnixListener::bind(&socket).unwrap();
        let seen: Arc<Mutex<Option<Seen>>> = Arc::new(Mutex::new(None));
        let seen_server = Arc::clone(&seen);
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let service = service_fn(move |request: Request<hyper::body::Incoming>| {
                let seen_server = Arc::clone(&seen_server);
                async move {
                    let method = request.method().to_string();
                    let path = request.uri().path_and_query().unwrap().as_str().to_owned();
                    let headers = request.headers().clone();
                    let body = request.into_body().collect().await.unwrap().to_bytes();
                    *seen_server.lock().unwrap() = Some((method, path, headers, body));
                    Ok::<_, std::convert::Infallible>(
                        http::Response::builder()
                            .status(201)
                            .header("x-upstream", "yes")
                            .header("connection", "close")
                            .body(Full::new(Bytes::from_static(b"reply")))
                            .unwrap(),
                    )
                }
            });
            hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await
                .unwrap();
        });

        let mut hooks = BridgeHooks {
            socket: socket.clone(),
            token: "bridge-token".into(),
        };
        let future = hooks.send_request(
            guest_request("https://origin.test:8443/items?q=1"),
            None,
            Box::new(async { Ok(()) }),
        );
        let (response, io) = Pin::from(future).await.unwrap();
        assert_eq!(response.status(), 201);
        assert_eq!(response.headers().get("x-upstream").unwrap(), "yes");
        assert!(response.headers().get("connection").is_none());
        let reply = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(reply, Bytes::from_static(b"reply"));
        Pin::from(io).await.unwrap();
        server.await.unwrap();

        let (method, path, headers, body) = seen.lock().unwrap().take().unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/fetch");
        assert_eq!(body, Bytes::from_static(b"hello"));
        assert_eq!(
            headers.get("x-hobwork-target-url").unwrap(),
            "https://origin.test:8443/items?q=1"
        );
        assert_eq!(
            headers.get("x-hobwork-bridge-token").unwrap(),
            "bridge-token"
        );
        assert_eq!(headers.get("x-test").unwrap(), "yes");
        assert_eq!(headers.get("host").unwrap(), "bridge");
        assert!(headers.get("x-hobwork-spoof").is_none());
        let _ = std::fs::remove_file(&socket);
    }

    #[tokio::test]
    async fn rejects_unsupported_guest_uris_before_contacting_the_bridge() {
        let mut hooks = BridgeHooks {
            socket: temp_socket(),
            token: "bridge-token".into(),
        };
        let future = hooks.send_request(
            guest_request("ftp://origin.test/path"),
            None,
            Box::new(async { Ok(()) }),
        );
        let err = match Pin::from(future).await {
            Ok(_) => panic!("ftp: URIs should be rejected"),
            Err(err) => err,
        };
        assert!(matches!(err, Error::HttpRequestUriInvalid), "{err:?}");
    }
}
