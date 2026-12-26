//! Shared sidecar manager: one process, one Wasmtime engine and one epoch
//! ticker for every Wasm guest. The host adds and removes guests over a control
//! Unix socket; each guest still gets its own HTTP Unix socket, host policy
//! bridge, store and resource limits.
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::bail;
use bytes::Bytes;
use http::header::{CONTENT_TYPE, HeaderValue};
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use tokio::net::UnixListener;
use tokio::sync::{Mutex, watch};
use tokio::task::{JoinHandle, JoinSet};
use wasmtime::Engine;
use wasmtime_wasi_http::io::TokioIo;

use crate::limit::{CpuPool, CpuShare};
use crate::runtime::{
    Mode, Sidecar, SidecarConfig, constant_time_eq, new_engine, start_epoch_ticker,
};
use crate::socket;

const CONTROL_TOKEN_HEADER: &str = "x-hobwork-control-token";
const MAX_CONTROL_BODY_BYTES: usize = 4 * 1024 * 1024;

fn default_cpu_ms() -> u64 {
    30_000
}

fn default_invoke_timeout_ms() -> u64 {
    300_000
}

fn default_max_response_bytes() -> usize {
    64 * 1024 * 1024
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddInstanceRequest {
    id: String,
    socket: PathBuf,
    component: PathBuf,
    bridge: PathBuf,
    bridge_token: String,
    #[serde(default)]
    token: Option<String>,
    mode: Mode,
    memory_mb: usize,
    cpus: f64,
    #[serde(default = "default_cpu_ms")]
    cpu_ms: u64,
    #[serde(default)]
    fuel: Option<u64>,
    #[serde(default = "default_invoke_timeout_ms")]
    invoke_timeout_ms: u64,
    #[serde(default = "default_max_response_bytes")]
    max_response_bytes: usize,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

enum Slot {
    Loading { cancel: Arc<AtomicBool> },
    Active(Arc<ManagedInstance>),
}

struct ManagedInstance {
    cancel: Arc<AtomicBool>,
    stop_tx: watch::Sender<bool>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl ManagedInstance {
    async fn stop(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        let _ = self.stop_tx.send(true);
        if let Some(task) = self.task.lock().await.take() {
            let _ = task.await;
        }
    }
}

pub struct Manager {
    engine: Engine,
    epoch_ms: u64,
    token: String,
    instances: Mutex<HashMap<String, Slot>>,
    pool: Arc<CpuPool>,
    // Component compilation and instantiation share the engine's memory and
    // allocator scratch; serializing additions bounds that spike.
    create_lock: Mutex<()>,
}

impl Manager {
    pub fn new(epoch_ms: u64, token: String) -> anyhow::Result<Self> {
        if epoch_ms == 0 {
            bail!("--epoch-ms must be at least 1");
        }
        if token.is_empty() {
            bail!("--control-token must not be empty");
        }
        let engine = new_engine()?;
        start_epoch_ticker(&engine, epoch_ms)?;
        Ok(Self {
            engine,
            epoch_ms,
            token,
            instances: Mutex::new(HashMap::new()),
            pool: CpuPool::new(),
            create_lock: Mutex::new(()),
        })
    }

    async fn remove_loading(&self, id: &str, cancel: &Arc<AtomicBool>) {
        let mut instances = self.instances.lock().await;
        if matches!(
            instances.get(id),
            Some(Slot::Loading { cancel: existing }) if Arc::ptr_eq(existing, cancel)
        ) {
            instances.remove(id);
        }
    }

    async fn add(&self, req: AddInstanceRequest) -> Result<(), (StatusCode, String)> {
        if req.id.is_empty()
            || req.id.len() > 128
            || !req
                .id
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        {
            return Err((
                StatusCode::BAD_REQUEST,
                "instance id must be 1-128 ASCII letters, digits, '-' or '_'".into(),
            ));
        }
        if !req.cpus.is_finite() || req.cpus <= 0.0 || req.cpus > 1.0 {
            return Err((
                StatusCode::BAD_REQUEST,
                "cpus must be a share of a core, at most 1".into(),
            ));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut instances = self.instances.lock().await;
            if instances.contains_key(&req.id) {
                return Err((
                    StatusCode::CONFLICT,
                    format!("instance {} already exists", req.id),
                ));
            }
            instances.insert(
                req.id.clone(),
                Slot::Loading {
                    cancel: cancel.clone(),
                },
            );
        }

        let _compile = self.create_lock.lock().await;
        if cancel.load(Ordering::SeqCst) {
            self.remove_loading(&req.id, &cancel).await;
            return Err((
                StatusCode::CONFLICT,
                format!("instance {} was cancelled", req.id),
            ));
        }

        let config = SidecarConfig {
            component: req.component.clone(),
            bridge: req.bridge.clone(),
            bridge_token: req.bridge_token.clone(),
            token: req.token.clone(),
            mode: req.mode,
            memory_mb: req.memory_mb,
            epoch_ms: self.epoch_ms,
            cpu_ms: req.cpu_ms,
            fuel: req.fuel,
            env: req.env.clone(),
            invoke_timeout_ms: req.invoke_timeout_ms,
            max_response_bytes: req.max_response_bytes,
        };
        let share = CpuShare::register(&self.pool, req.cpus);
        let sidecar = match Sidecar::new_with_engine(
            self.engine.clone(),
            config,
            share,
            cancel.clone(),
            Some(Arc::from(req.id.as_str())),
        )
        .await
        {
            Ok(sidecar) => Arc::new(sidecar),
            Err(err) => {
                self.remove_loading(&req.id, &cancel).await;
                return Err((StatusCode::BAD_REQUEST, format!("{err:#}")));
            }
        };
        if cancel.load(Ordering::SeqCst) {
            self.remove_loading(&req.id, &cancel).await;
            return Err((
                StatusCode::CONFLICT,
                format!("instance {} was cancelled", req.id),
            ));
        }
        let listener = match socket::bind_listener(&req.socket) {
            Ok(listener) => listener,
            Err(err) => {
                self.remove_loading(&req.id, &cancel).await;
                return Err((StatusCode::BAD_REQUEST, format!("{err:#}")));
            }
        };
        let (stop_tx, stop_rx) = watch::channel(false);
        let socket_path = req.socket.clone();
        let task = tokio::spawn(serve_instance(sidecar, listener, stop_rx, socket_path));
        let active = Arc::new(ManagedInstance {
            cancel: cancel.clone(),
            stop_tx,
            task: Mutex::new(Some(task)),
        });
        {
            let mut instances = self.instances.lock().await;
            let still_loading = matches!(
                instances.get(&req.id),
                Some(Slot::Loading { cancel: existing }) if Arc::ptr_eq(existing, &cancel)
            );
            if still_loading {
                instances.insert(req.id.clone(), Slot::Active(active.clone()));
            } else {
                drop(instances);
                active.stop().await;
                let _ = std::fs::remove_file(&req.socket);
                return Err((
                    StatusCode::CONFLICT,
                    format!("instance {} was cancelled", req.id),
                ));
            }
        }
        Ok(())
    }

    async fn remove(&self, id: &str) -> bool {
        let slot = self.instances.lock().await.remove(id);
        match slot {
            None => false,
            Some(Slot::Loading { cancel }) => {
                cancel.store(true, Ordering::SeqCst);
                true
            }
            Some(Slot::Active(instance)) => {
                instance.stop().await;
                true
            }
        }
    }

    pub async fn shutdown(&self) {
        let slots: Vec<Slot> = {
            let mut instances = self.instances.lock().await;
            instances.drain().map(|(_, slot)| slot).collect()
        };
        for slot in slots {
            match slot {
                Slot::Loading { cancel } => {
                    cancel.store(true, Ordering::SeqCst);
                }
                Slot::Active(instance) => instance.stop().await,
            }
        }
    }

    async fn handle_control(&self, request: Request<Incoming>) -> http::Response<Full<Bytes>> {
        let given = request
            .headers()
            .get(CONTROL_TOKEN_HEADER)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        if !constant_time_eq(given.as_bytes(), self.token.as_bytes()) {
            return error_response(StatusCode::UNAUTHORIZED, "unauthorized");
        }
        let method = request.method().clone();
        let path = request.uri().path().to_string();
        if method == Method::GET && path == "/health" {
            return json_response(StatusCode::OK, serde_json::json!({ "ok": true }));
        }
        if method == Method::POST && path == "/instances" {
            let body = match read_body(request.into_body()).await {
                Ok(body) => body,
                Err(message) => return error_response(StatusCode::BAD_REQUEST, &message),
            };
            let parsed: AddInstanceRequest = match serde_json::from_slice(&body) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        &format!("invalid instance request: {err}"),
                    );
                }
            };
            return match self.add(parsed).await {
                Ok(()) => json_response(StatusCode::CREATED, serde_json::json!({ "ok": true })),
                Err((status, message)) => error_response(status, &message),
            };
        }
        if method == Method::DELETE
            && let Some(id) = path.strip_prefix("/instances/")
            && !id.is_empty()
            && !id.contains('/')
        {
            return if self.remove(id).await {
                let mut response = http::Response::new(Full::new(Bytes::new()));
                *response.status_mut() = StatusCode::NO_CONTENT;
                response
            } else {
                error_response(StatusCode::NOT_FOUND, "instance not found")
            };
        }
        error_response(StatusCode::NOT_FOUND, "not found")
    }
}

async fn read_body(body: Incoming) -> Result<Bytes, String> {
    let limited = Limited::new(body, MAX_CONTROL_BODY_BYTES);
    limited
        .collect()
        .await
        .map(|collected| collected.to_bytes())
        .map_err(|err| format!("reading request body: {err}"))
}

fn json_response(status: StatusCode, value: serde_json::Value) -> http::Response<Full<Bytes>> {
    let body = serde_json::to_vec(&value).unwrap_or_default();
    let mut response = http::Response::new(Full::new(Bytes::from(body)));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

fn error_response(status: StatusCode, message: &str) -> http::Response<Full<Bytes>> {
    json_response(status, serde_json::json!({ "error": message }))
}

async fn serve_instance(
    sidecar: Arc<Sidecar>,
    listener: UnixListener,
    mut stop: watch::Receiver<bool>,
    socket: PathBuf,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = stop.changed() => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(value) => value,
                    Err(err) => {
                        eprintln!("hobwork-wasm-runtime: instance accept failed: {err}");
                        continue;
                    }
                };
                let sidecar = sidecar.clone();
                connections.spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let sidecar = sidecar.clone();
                        async move { Ok::<_, Infallible>(sidecar.handle(req).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    }
    drop(listener);
    let _ = std::fs::remove_file(&socket);
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

pub async fn serve(
    control_socket: PathBuf,
    control_token: String,
    epoch_ms: u64,
) -> anyhow::Result<()> {
    let manager = Arc::new(Manager::new(epoch_ms, control_token)?);
    let listener = socket::bind_listener(&control_socket)?;
    let shutdown = crate::wait_for_shutdown();
    tokio::pin!(shutdown);
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(value) => value,
                    Err(err) => {
                        eprintln!("hobwork-wasm-runtime: control accept failed: {err}");
                        continue;
                    }
                };
                let manager = manager.clone();
                connections.spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let manager = manager.clone();
                        async move { Ok::<_, Infallible>(manager.handle_control(req).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    }
    drop(listener);
    let _ = std::fs::remove_file(&control_socket);
    connections.abort_all();
    while connections.join_next().await.is_some() {}
    manager.shutdown().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(cpus: f64) -> AddInstanceRequest {
        AddInstanceRequest {
            id: "guest".into(),
            socket: PathBuf::from("/tmp/guest.sock"),
            component: PathBuf::from("/tmp/guest.wasm"),
            bridge: PathBuf::from("/tmp/bridge.sock"),
            bridge_token: "token".into(),
            token: None,
            mode: Mode::Handler,
            memory_mb: 64,
            cpus,
            cpu_ms: default_cpu_ms(),
            fuel: None,
            invoke_timeout_ms: default_invoke_timeout_ms(),
            max_response_bytes: default_max_response_bytes(),
            env: BTreeMap::new(),
        }
    }

    #[tokio::test]
    async fn refuses_a_share_above_one_core() {
        let manager = Manager::new(10, "secret".into()).unwrap();
        for cpus in [0.0, 1.5] {
            let err = manager
                .add(request(cpus))
                .await
                .expect_err("bad cpus accepted");
            assert_eq!(err.0, StatusCode::BAD_REQUEST);
            assert!(err.1.contains("at most 1"), "{}", err.1);
        }
    }
}
