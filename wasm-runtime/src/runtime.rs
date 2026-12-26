//! Wasm component runtime: component validation, bounded stores, and the
//! handler/app HTTP entrypoints over the sidecar Unix socket.
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use base64::Engine as _;
use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{HeaderMap, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use wasmtime::component::{Component, Linker, ResourceTable};
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder, UpdateDeadline};
use wasmtime_wasi::{WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};
use wasmtime_wasi_http::p2::bindings::ProxyPre;
use wasmtime_wasi_http::p2::bindings::http::types::{ErrorCode, Scheme};
use wasmtime_wasi_http::p2::body::HyperOutgoingBody;
use wasmtime_wasi_http::{WasiHttpCtxView, WasiHttpView};

use crate::bridge::BridgeHooks;
use crate::capture::{CaptureStream, StreamKind};
use crate::limit::{CpuGuest, CpuPool, CpuShare};

const CONFIG_HEADER: &str = "x-hobwork-config";

const ALLOWED_IMPORT_PREFIXES: &[&str] = &[
    "wasi:io/poll@",
    "wasi:io/error@",
    "wasi:io/streams@",
    "wasi:clocks/monotonic-clock@",
    "wasi:clocks/wall-clock@",
    "wasi:random/random@",
    "wasi:random/insecure@",
    "wasi:random/insecure-seed@",
    "wasi:cli/stdin@",
    "wasi:cli/stdout@",
    "wasi:cli/stderr@",
    "wasi:cli/environment@",
    "wasi:cli/exit@",
    // Rust std and componentize-py runtime imports. The linker provides these
    // WASI interfaces, but WasiCtxBuilder::new() grants no preopens,
    // sockets/network or terminals.
    "wasi:cli/terminal-input@",
    "wasi:cli/terminal-output@",
    "wasi:cli/terminal-stdin@",
    "wasi:cli/terminal-stdout@",
    "wasi:cli/terminal-stderr@",
    "wasi:filesystem/types@",
    "wasi:filesystem/preopens@",
    "wasi:sockets/network@",
    "wasi:sockets/instance-network@",
    "wasi:sockets/udp@",
    "wasi:sockets/udp-create-socket@",
    "wasi:sockets/tcp@",
    "wasi:sockets/tcp-create-socket@",
    "wasi:sockets/ip-name-lookup@",
    // Type-only interface emitted by componentize-py for its pre-initialized
    // runtime wrapper; the sidecar never calls its init function.
    "componentize-py:init/types",
    "wasi:http/types@",
    "wasi:http/outgoing-handler@",
];

const REQUIRED_EXPORT_PREFIX: &str = "wasi:http/incoming-handler@";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Handler,
    App,
}

#[derive(Clone, Debug)]
pub struct SidecarConfig {
    pub component: std::path::PathBuf,
    pub bridge: std::path::PathBuf,
    pub bridge_token: String,
    pub token: Option<String>,
    pub mode: Mode,
    pub memory_mb: usize,
    pub epoch_ms: u64,
    pub cpu_ms: u64,
    pub fuel: Option<u64>,
    pub env: BTreeMap<String, String>,
    pub invoke_timeout_ms: u64,
    pub max_response_bytes: usize,
}

impl SidecarConfig {
    fn fuel_budget(&self) -> u64 {
        // Fuel is consumed only while guest code executes, unlike epoch ticks,
        // which keep running while a request waits on the host bridge.
        self.fuel
            .unwrap_or_else(|| self.cpu_ms.saturating_mul(1_000_000).max(1_000_000))
    }

    fn invoke_timeout(&self) -> Duration {
        Duration::from_millis(self.invoke_timeout_ms.max(1))
    }
}

struct State {
    ctx: WasiCtx,
    table: ResourceTable,
    http: wasmtime_wasi_http::WasiHttpCtx,
    hooks: BridgeHooks,
    limits: StoreLimits,
    stdout: CaptureStream,
    stderr: CaptureStream,
    deadline: Option<Instant>,
}

impl WasiView for State {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.ctx,
            table: &mut self.table,
        }
    }
}

impl WasiHttpView for State {
    fn http(&mut self) -> WasiHttpCtxView<'_> {
        WasiHttpCtxView {
            ctx: &mut self.http,
            table: &mut self.table,
            hooks: &mut self.hooks,
        }
    }
}

struct Instance {
    store: Store<State>,
    proxy: wasmtime_wasi_http::p2::bindings::Proxy,
}

pub struct Sidecar {
    engine: Engine,
    pre: ProxyPre<State>,
    config: Arc<SidecarConfig>,
    // One persistent component instance serves every request of this hob,
    // handler or app mode alike, so its resource limits cover the whole hob.
    instance: Arc<tokio::sync::Mutex<Option<Instance>>>,
    config_header: Option<HeaderValue>,
    share: CpuShare,
    cancel: Arc<AtomicBool>,
    output_id: Option<Arc<str>>,
}

type GuestResponse = http::Response<HyperOutgoingBody>;
type Outcome = Result<http::Response<Full<Bytes>>, (StatusCode, String)>;

// Charges the guest's CPU share for the time guest execution spends in each
// poll. Host awaits suspend the future and return Pending, so waiting on I/O
// frees the guest's weight for the others.
struct Metered<F> {
    inner: Pin<Box<F>>,
    guest: CpuGuest,
}

impl<F> Metered<F> {
    fn new(inner: F, guest: CpuGuest) -> Self {
        Self {
            inner: Box::pin(inner),
            guest,
        }
    }
}

impl<F: Future> Future for Metered<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        this.guest.begin_slice();
        let output = this.inner.as_mut().poll(cx);
        this.guest.end_slice(output.is_pending());
        output
    }
}

fn validate_config(config: &SidecarConfig) -> anyhow::Result<()> {
    if config.memory_mb == 0 {
        bail!("--memory-mb must be at least 1");
    }
    if config.epoch_ms == 0 {
        bail!("--epoch-ms must be at least 1");
    }
    if config.token.as_deref() == Some("") {
        bail!("--token must not be empty");
    }
    if config.bridge_token.is_empty() {
        bail!("--bridge-token must not be empty");
    }
    Ok(())
}

fn validate_component_interfaces(imports: &[String], exports: &[String]) -> anyhow::Result<()> {
    for name in imports {
        let lower = name.to_ascii_lowercase();
        if !ALLOWED_IMPORT_PREFIXES
            .iter()
            .any(|prefix| lower.starts_with(prefix))
        {
            bail!(
                "Wasm component imports unsupported interface \"{name}\". Allowed imports are WASI Clocks, Random, Stdio, io streams/poll, wasi:http/types, wasi:http/outgoing-handler and the capability-less Wasm toolchain runtime interfaces; other custom host interfaces are rejected"
            );
        }
    }
    if !exports
        .iter()
        .any(|name| name.starts_with(REQUIRED_EXPORT_PREFIX))
    {
        let found = if exports.is_empty() {
            "no exports".to_string()
        } else {
            exports.join(", ")
        };
        bail!(
            "Wasm component does not export the wasi:http/incoming-handler interface (expected an export named {REQUIRED_EXPORT_PREFIX}0.2.x; found: {found})"
        );
    }
    Ok(())
}

fn validate_component(component: &Component, engine: &Engine) -> anyhow::Result<()> {
    let ty = component.component_type();
    let imports: Vec<String> = ty
        .imports(engine)
        .map(|(name, _)| name.to_string())
        .collect();
    let exports: Vec<String> = ty
        .exports(engine)
        .map(|(name, _)| name.to_string())
        .collect();
    validate_component_interfaces(&imports, &exports)
}

fn build_config_header(env: &BTreeMap<String, String>) -> Option<HeaderValue> {
    let handlers: Vec<String> = env
        .get("HOBWORK_HANDLERS")
        .and_then(|value| serde_json::from_str(value).ok())
        .unwrap_or_default();
    let secret_names: Vec<String> = env
        .get("HOBWORK_SECRETS")
        .and_then(|value| serde_json::from_str(value).ok())
        .unwrap_or_default();
    let secrets: BTreeMap<String, String> = secret_names
        .into_iter()
        .filter_map(|name| env.get(&name).map(|value| (name, value.clone())))
        .collect();
    let protocol_version: u32 = env
        .get("HOBWORK_PROTOCOL_VERSION")
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let payload = serde_json::json!({
        "handlers": handlers,
        "secrets": secrets,
        "protocolVersion": protocol_version,
    });
    let encoded = base64::engine::general_purpose::STANDARD.encode(payload.to_string());
    HeaderValue::from_str(&encoded).ok()
}

pub fn new_engine() -> anyhow::Result<Engine> {
    let mut engine_config = Config::new();
    engine_config.wasm_component_model(true);
    engine_config.wasm_component_model_async(true);
    engine_config.epoch_interruption(true);
    engine_config.consume_fuel(true);
    Engine::new(&engine_config).map_err(wt)
}

pub fn start_epoch_ticker(engine: &Engine, epoch_ms: u64) -> anyhow::Result<()> {
    let ticker_engine = engine.clone();
    let interval = Duration::from_millis(epoch_ms.max(1));
    std::thread::Builder::new()
        .name("hobwork-wasm-epoch".into())
        .spawn(move || {
            loop {
                std::thread::sleep(interval);
                ticker_engine.increment_epoch();
            }
        })
        .context("starting the epoch ticker")?;
    Ok(())
}

impl Sidecar {
    pub async fn new(config: SidecarConfig) -> anyhow::Result<Self> {
        validate_config(&config)?;
        let engine = new_engine()?;
        start_epoch_ticker(&engine, config.epoch_ms)?;
        let pool = CpuPool::new();
        let share = CpuShare::register(&pool, 1.0);
        Self::new_with_engine(
            engine,
            config,
            share,
            Arc::new(AtomicBool::new(false)),
            None,
        )
        .await
    }

    pub async fn new_with_engine(
        engine: Engine,
        config: SidecarConfig,
        share: CpuShare,
        cancel: Arc<AtomicBool>,
        output_id: Option<Arc<str>>,
    ) -> anyhow::Result<Self> {
        validate_config(&config)?;
        let component = Component::from_file(&engine, &config.component).map_err(|err| {
            anyhow::anyhow!(
                "loading Wasm component {}: {err}",
                config.component.display()
            )
        })?;
        validate_component(&component, &engine)?;

        let mut linker = Linker::new(&engine);
        wasmtime_wasi::p2::add_to_linker_async(&mut linker).map_err(wt)?;
        wasmtime_wasi_http::p2::add_only_http_to_linker_async(&mut linker).map_err(wt)?;
        let pre = ProxyPre::new(linker.instantiate_pre(&component).map_err(wt)?).map_err(wt)?;

        let config_header = if config.mode == Mode::Handler {
            build_config_header(&config.env)
        } else {
            None
        };
        let config = Arc::new(config);
        let sidecar = Self {
            engine,
            pre,
            config,
            instance: Arc::new(tokio::sync::Mutex::new(None)),
            config_header,
            share,
            cancel,
            output_id,
        };

        // Catch instantiation traps before reporting ready, so a version whose
        // component traps on instantiation fails startup and auto-reverts
        // instead of failing every invocation later.
        sidecar.precheck_instantiation().await?;
        Ok(sidecar)
    }

    async fn precheck_instantiation(&self) -> anyhow::Result<()> {
        let mut store = self.new_store();
        let pre = self.pre.clone();
        let proxy = pre
            .instantiate_async(&mut store)
            .await
            .map_err(|err| anyhow::anyhow!("instantiating the Wasm component: {err}"))?;
        self.instance
            .lock()
            .await
            .replace(Instance { store, proxy });
        Ok(())
    }

    fn new_store(&self) -> Store<State> {
        let mut builder = WasiCtxBuilder::new();
        // No preopened directories, no inherited sockets/network, and only the
        // explicit env map (secret placeholders and runner config) is visible.
        for (key, value) in &self.config.env {
            builder.env(key, value);
        }
        let stdout = CaptureStream::new(StreamKind::Stdout, self.output_id.clone());
        let stderr = CaptureStream::new(StreamKind::Stderr, self.output_id.clone());
        builder.stdout(stdout.clone()).stderr(stderr.clone());
        let ctx = builder.build();
        let limits = StoreLimitsBuilder::new()
            .memory_size(self.config.memory_mb.max(1) * 1024 * 1024)
            .table_elements(10_000_000)
            .tables(10_000)
            .memories(64)
            .instances(100_000)
            .trap_on_grow_failure(true)
            .build();
        let state = State {
            ctx,
            table: ResourceTable::new(),
            http: wasmtime_wasi_http::WasiHttpCtx::new(),
            hooks: BridgeHooks {
                socket: self.config.bridge.clone(),
                token: self.config.bridge_token.clone(),
            },
            limits,
            stdout,
            stderr,
            deadline: Some(Instant::now() + self.config.invoke_timeout()),
        };
        let mut store = Store::new(&self.engine, state);
        store.limiter(|state| &mut state.limits);
        let _ = store.set_fuel(self.config.fuel_budget());
        let guest = self.share.guest();
        let cancel = self.cancel.clone();
        store.epoch_deadline_callback(move |hook| {
            if cancel.load(Ordering::Relaxed) {
                return Ok(UpdateDeadline::Interrupt);
            }
            let now = Instant::now();
            if hook.data().deadline.is_some_and(|deadline| now >= deadline) {
                return Ok(UpdateDeadline::Interrupt);
            }
            if guest.sample_over_budget() {
                let guest = guest.clone();
                return Ok(UpdateDeadline::YieldCustom(
                    1,
                    Box::pin(async move {
                        guest.wait_for_tokens().await;
                    }),
                ));
            }
            Ok(UpdateDeadline::Continue(1))
        });
        store.set_epoch_deadline(1);
        store
    }

    fn reset_limits(&self, store: &mut Store<State>) {
        let _ = store.set_fuel(self.config.fuel_budget());
        store.data_mut().deadline = Some(Instant::now() + self.config.invoke_timeout());
        store.set_epoch_deadline(1);
    }

    pub async fn handle(&self, request: hyper::Request<Incoming>) -> http::Response<Full<Bytes>> {
        match self.handle_inner(request).await {
            Ok(response) => response,
            Err((status, message)) => text_response(status, &message),
        }
    }

    async fn handle_inner(&self, request: hyper::Request<Incoming>) -> Outcome {
        if let Some(token) = &self.config.token {
            let given = request
                .headers()
                .get(http::header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            let expected = format!("Bearer {token}");
            if !constant_time_eq(given.as_bytes(), expected.as_bytes()) {
                return Err((StatusCode::UNAUTHORIZED, "unauthorized".into()));
            }
        }

        let (parts, body) = request.into_parts();
        let authority = parts
            .headers
            .get(http::header::HOST)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .unwrap_or("hobwork.internal")
            .to_string();
        let path_and_query = parts
            .uri
            .path_and_query()
            .map(|value| value.as_str().to_string())
            .unwrap_or_else(|| "/".into());
        let uri = Uri::builder()
            .scheme("http")
            .authority(authority)
            .path_and_query(path_and_query)
            .build()
            .map_err(|err| {
                (
                    StatusCode::BAD_REQUEST,
                    format!("invalid request URL: {err}"),
                )
            })?;
        let mut headers = parts.headers;
        // The runner bearer token is host-only; never expose it to guest code.
        headers.remove(http::header::AUTHORIZATION);
        if let Some(config_header) = &self.config_header {
            headers.insert(
                HeaderName::from_static(CONFIG_HEADER),
                config_header.clone(),
            );
        }
        let mut guest_request = hyper::Request::new(body);
        *guest_request.method_mut() = parts.method;
        *guest_request.uri_mut() = uri;
        *guest_request.headers_mut() = headers;

        self.handle_instance(guest_request).await
    }

    async fn handle_instance(&self, request: hyper::Request<Incoming>) -> Outcome {
        if self.cancel.load(Ordering::Relaxed) {
            return Err((StatusCode::SERVICE_UNAVAILABLE, "instance stopped".into()));
        }
        let mut guard = self.instance.lock().await;
        let _demand = self.share.guest().guard();
        self.share.guest().wait_for_tokens().await;
        if self.cancel.load(Ordering::Relaxed) {
            return Err((StatusCode::SERVICE_UNAVAILABLE, "instance stopped".into()));
        }
        let mut poison = false;
        let outcome: Outcome = async {
            if guard.is_none() {
                let mut store = self.new_store();
                let pre = self.pre.clone();
                let proxy = pre
                    .instantiate_async(&mut store)
                    .await
                    .map_err(guest_wasmtime_error)?;
                guard.replace(Instance { store, proxy });
            }
            let inst = guard.as_mut().expect("instance inserted above");
            self.reset_limits(&mut inst.store);
            let stdout = inst.store.data().stdout.clone();
            let stderr = inst.store.data().stderr.clone();
            let Instance { store, proxy } = inst;
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            let req = store
                .data_mut()
                .http()
                .new_incoming_request(Scheme::Http, request)
                .map_err(|err| {
                    (
                        StatusCode::BAD_REQUEST,
                        format!("could not build guest request: {err:#}"),
                    )
                })?;
            let out = store
                .data_mut()
                .http()
                .new_response_outparam(tx)
                .map_err(|err| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("could not build response-outparam: {err:#}"),
                    )
                })?;
            let call = proxy.wasi_http_incoming_handler().call_handle(store, req, out);
            let mut call = Metered::new(call, self.share.guest());

            enum First {
                Response(Result<GuestResponse, ErrorCode>),
                CallDone(Result<(), wasmtime::Error>),
            }
            let first = tokio::select! {
                biased;
                response = &mut rx => First::Response(match response {
                    Ok(value) => value,
                    Err(_) => Err(ErrorCode::InternalError(Some("response-outparam sender dropped".into()))),
                }),
                result = &mut call => First::CallDone(result),
            };
            match first {
                First::CallDone(result) => {
                    match rx.try_recv() {
                        Ok(Ok(response)) => {
                            let head = response_head(&response);
                            let body = response.into_body();
                            let body = collect_body(body, self.config.max_response_bytes)
                                .await
                                .map_err(|message| (StatusCode::BAD_GATEWAY, message))?;
                            stdout.flush();
                            stderr.flush();
                            if let Err(err) = result {
                                poison = true;
                                return Err(guest_wasmtime_error(err));
                            }
                            Ok(build_response(head, body))
                        }
                        Ok(Err(code)) => {
                            poison = true;
                            stdout.flush();
                            stderr.flush();
                            Err((StatusCode::BAD_GATEWAY, guest_error_code(&code)))
                        }
                        Err(_) => {
                            poison = true;
                            stdout.flush();
                            stderr.flush();
                            if let Err(err) = result {
                                Err(guest_wasmtime_error(err))
                            } else {
                                Err((
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "Wasm guest returned without setting response-outparam".into(),
                                ))
                            }
                        }
                    }
                }
                First::Response(Ok(response)) => {
                    let head = response_head(&response);
                    let body = response.into_body();
                    let max = self.config.max_response_bytes;
                    let (body_result, call_result) = tokio::join!(collect_body(body, max), &mut call);
                    stdout.flush();
                    stderr.flush();
                    if let Err(err) = call_result {
                        poison = true;
                        return Err(guest_wasmtime_error(err));
                    }
                    let body = match body_result {
                        Ok(body) => body,
                        Err(message) => {
                            poison = true;
                            return Err((StatusCode::BAD_GATEWAY, message));
                        }
                    };
                    Ok(build_response(head, body))
                }
                First::Response(Err(code)) => {
                    poison = true;
                    stdout.flush();
                    stderr.flush();
                    Err((StatusCode::BAD_GATEWAY, guest_error_code(&code)))
                }
            }
        }
        .await;
        if poison {
            *guard = None;
        }
        drop(guard);
        outcome
    }
}

struct ResponseHead {
    status: StatusCode,
    headers: HeaderMap,
}

fn response_head(response: &GuestResponse) -> ResponseHead {
    let mut headers = HeaderMap::new();
    for (name, value) in response.headers().iter() {
        if matches!(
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
                | "http2-settings"
        ) {
            continue;
        }
        if name == http::header::CONTENT_LENGTH {
            // The body is buffered before returning; let hyper frame it.
            continue;
        }
        headers.append(name.clone(), value.clone());
    }
    ResponseHead {
        status: response.status(),
        headers,
    }
}

fn build_response(head: ResponseHead, body: Bytes) -> http::Response<Full<Bytes>> {
    let mut response = http::Response::new(Full::new(body));
    *response.status_mut() = head.status;
    *response.headers_mut() = head.headers;
    response
}

fn text_response(status: StatusCode, message: &str) -> http::Response<Full<Bytes>> {
    let mut response = http::Response::new(Full::new(Bytes::from(message.to_owned())));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

async fn collect_body(mut body: HyperOutgoingBody, max: usize) -> Result<Bytes, String> {
    let mut out = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|err| format!("guest response body error: {err:#}"))?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > max {
                return Err(format!(
                    "guest response body is larger than {}MB",
                    max / 1024 / 1024
                ));
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(Bytes::from(out))
}

fn guest_error_text(text: String) -> (StatusCode, String) {
    let lower = text.to_ascii_lowercase();
    if lower.contains("all fuel consumed")
        || lower.contains("epoch deadline")
        || lower.contains("interrupt")
    {
        (
            StatusCode::GATEWAY_TIMEOUT,
            format!("Wasm guest exceeded its CPU limit: {text}"),
        )
    } else {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Wasm guest error: {text}"),
        )
    }
}

fn guest_wasmtime_error(err: wasmtime::Error) -> (StatusCode, String) {
    guest_error_text(format!("{err:#}"))
}

fn wt(err: wasmtime::Error) -> anyhow::Error {
    anyhow::anyhow!("{err}")
}

fn guest_error_code(code: &ErrorCode) -> String {
    format!("Wasm guest failed the request: {code:?}")
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (left, right) in a.iter().zip(b.iter()) {
        diff |= left ^ right;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::header::HeaderValue;

    fn config() -> SidecarConfig {
        SidecarConfig {
            component: "/app/handler.wasm".into(),
            bridge: "/tmp/bridge.sock".into(),
            bridge_token: "bridge".into(),
            token: Some("runner".into()),
            mode: Mode::Handler,
            memory_mb: 128,
            epoch_ms: 10,
            cpu_ms: 2000,
            fuel: None,
            env: BTreeMap::new(),
            invoke_timeout_ms: 5000,
            max_response_bytes: 1024,
        }
    }

    fn names(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn validates_imports_and_exports() {
        validate_component_interfaces(
            &names(&[
                "wasi:io/streams@0.2.12",
                "wasi:clocks/wall-clock@0.2.12",
                "wasi:random/random@0.2.12",
                "wasi:cli/stdout@0.2.12",
                "wasi:cli/environment@0.2.12",
                "wasi:http/types@0.2.12",
                "wasi:http/outgoing-handler@0.2.12",
            ]),
            &names(&["wasi:http/incoming-handler@0.2.12"]),
        )
        .unwrap();

        validate_component_interfaces(
            &names(&[
                "wasi:cli/terminal-input@0.2.12",
                "wasi:filesystem/types@0.2.12",
                "wasi:sockets/network@0.2.12",
                "componentize-py:init/types",
            ]),
            &names(&["wasi:http/incoming-handler@0.2.12"]),
        )
        .unwrap();

        for bad in ["local:custom/host@1.0.0", "wasi:threads/thread@0.2.12"] {
            let err = validate_component_interfaces(
                &names(&[bad]),
                &names(&["wasi:http/incoming-handler@0.2.12"]),
            )
            .unwrap_err()
            .to_string();
            assert!(err.contains("unsupported interface"), "{err}");
            assert!(err.contains(bad), "{err}");
        }

        let missing = validate_component_interfaces(&[], &names(&["wasi:http/types@0.2.12"]))
            .unwrap_err()
            .to_string();
        assert!(missing.contains("does not export"), "{missing}");
        let none = validate_component_interfaces(&[], &[])
            .unwrap_err()
            .to_string();
        assert!(none.contains("found: no exports"), "{none}");
    }

    #[test]
    fn validates_config_and_computes_limits() {
        let base = config();
        validate_config(&base).unwrap();
        assert_eq!(base.fuel_budget(), 2_000_000_000);
        assert_eq!(base.invoke_timeout(), Duration::from_millis(5000));

        let mut zero_memory = config();
        zero_memory.memory_mb = 0;
        assert!(
            validate_config(&zero_memory)
                .unwrap_err()
                .to_string()
                .contains("--memory-mb")
        );

        let mut zero_epoch = config();
        zero_epoch.epoch_ms = 0;
        assert!(
            validate_config(&zero_epoch)
                .unwrap_err()
                .to_string()
                .contains("--epoch-ms")
        );

        let mut empty_token = config();
        empty_token.token = Some(String::new());
        assert!(
            validate_config(&empty_token)
                .unwrap_err()
                .to_string()
                .contains("--token")
        );

        let mut empty_bridge = config();
        empty_bridge.bridge_token = String::new();
        assert!(
            validate_config(&empty_bridge)
                .unwrap_err()
                .to_string()
                .contains("--bridge-token")
        );

        let mut fuel = config();
        fuel.fuel = Some(42);
        assert_eq!(fuel.fuel_budget(), 42);
        let mut tiny_wall = config();
        tiny_wall.invoke_timeout_ms = 1;
        assert_eq!(tiny_wall.invoke_timeout(), Duration::from_millis(1));
    }

    #[test]
    fn builds_the_runner_config_header_with_only_placeholder_secrets() {
        let mut cfg = config();
        cfg.env.insert(
            "HOBWORK_HANDLERS".into(),
            r#"["src/a.ts","src/b.ts"]"#.into(),
        );
        cfg.env
            .insert("HOBWORK_SECRETS".into(), r#"["API_KEY"]"#.into());
        cfg.env
            .insert("API_KEY".into(), "GONDOLIN_SECRET_test".into());
        cfg.env.insert("OTHER".into(), "not-a-secret".into());
        cfg.env
            .insert("HOBWORK_PROTOCOL_VERSION".into(), "3".into());
        let header = build_config_header(&cfg.env)
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(header)
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(
            value["handlers"],
            serde_json::json!(["src/a.ts", "src/b.ts"])
        );
        assert_eq!(
            value["secrets"],
            serde_json::json!({"API_KEY": "GONDOLIN_SECRET_test"})
        );
        assert_eq!(value["protocolVersion"], serde_json::json!(3));

        let defaults = build_config_header(&BTreeMap::new()).unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(defaults.as_bytes())
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(value["handlers"], serde_json::json!([]));
        assert_eq!(value["secrets"], serde_json::json!({}));
        assert_eq!(value["protocolVersion"], serde_json::json!(1));
    }

    #[test]
    fn classifies_cpu_limits_and_other_guest_errors() {
        let (status, body) =
            guest_error_text("error while executing at wasm backtrace: all fuel consumed".into());
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        assert!(body.contains("CPU limit"), "{body}");
        let (status, _) = guest_error_text("epoch deadline reached".into());
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        let (status, body) = guest_error_text("unreachable".into());
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(body.contains("Wasm guest error"), "{body}");
    }

    #[test]
    fn strips_hop_by_hop_and_content_length_from_guest_responses() {
        let body = Full::new(Bytes::from_static(b"ok"))
            .map_err(|never| match never {})
            .boxed_unsync();
        let mut response = http::Response::new(body);
        *response.status_mut() = StatusCode::CREATED;
        response
            .headers_mut()
            .insert("content-type", HeaderValue::from_static("text/plain"));
        response
            .headers_mut()
            .insert("content-length", HeaderValue::from_static("999"));
        response
            .headers_mut()
            .insert("connection", HeaderValue::from_static("close"));
        response
            .headers_mut()
            .append("set-cookie", HeaderValue::from_static("a=1"));
        response
            .headers_mut()
            .append("set-cookie", HeaderValue::from_static("b=2"));
        let head = response_head(&response);
        assert_eq!(head.status, StatusCode::CREATED);
        assert_eq!(head.headers.get("content-type").unwrap(), "text/plain");
        assert!(head.headers.get("content-length").is_none());
        assert!(head.headers.get("connection").is_none());
        assert_eq!(head.headers.get_all("set-cookie").iter().count(), 2);
        let built = build_response(head, Bytes::from_static(b"hello"));
        assert_eq!(built.status(), StatusCode::CREATED);
        assert_eq!(built.headers().get("content-type").unwrap(), "text/plain");
    }

    #[tokio::test]
    async fn bounds_guest_response_body_collection() {
        let body = Full::new(Bytes::from_static(b"hello"))
            .map_err(|never| match never {})
            .boxed_unsync();
        assert_eq!(
            collect_body(body, 10).await.unwrap(),
            Bytes::from_static(b"hello")
        );
        let body = Full::new(Bytes::from_static(b"hello"))
            .map_err(|never| match never {})
            .boxed_unsync();
        let err = collect_body(body, 4).await.unwrap_err();
        assert!(err.contains("larger than"), "{err}");
    }

    #[test]
    fn compares_tokens_in_constant_time_semantics() {
        assert!(constant_time_eq(b"Bearer abc", b"Bearer abc"));
        assert!(!constant_time_eq(b"Bearer abc", b"Bearer abd"));
        assert!(!constant_time_eq(b"Bearer abc", b"Bearer "));
        assert!(constant_time_eq(b"", b""));
    }
}
