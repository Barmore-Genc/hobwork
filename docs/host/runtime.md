---
title: Runtime and app vs handler mode
description: How hobwork.json chooses runtime, mode, entrypoint, port and health checks.
category: runtime
---

# Runtime and app vs handler mode

`hobwork.json` describes how the host runs a hob's built output (`dist/`, mounted read-only at `/app` in the runtime).

```jsonc
{
  "runtime": "vm",
  "mode": "app",
  "entrypoint": "dist/server.js",
  "port": 8080,
  "health": "/healthz"
}
```

- `runtime`: `vm` (default) runs in a Gondolin QEMU VM. `container` runs in a rootless Podman container when the host has rootless Podman and the pinned images from `images/container/build.sh`. `wasm` runs a WASI Preview 2 component in the native Wasmtime sidecar and builds in the rootless Podman builder; a host without the sidecar binary reports Wasm unavailable while VM and container hobs keep working.
- `mode`: `handler` (default) invokes routes/crons/webhooks through the handler JSON protocol. `app` runs an ordinary HTTP server and the host reverse-proxies the hob's app origin to it. Handler entries in `hobwork.json` imply handler mode; an explicit `entrypoint` with no handler entries implies app mode.
- `entrypoint`: a path or argv array, relative to the hob root. A build-relative path also works; a leading `dist/` is stripped when the build is mounted at `/app`. When omitted, the host detects one from `package.json` (`bin`, `main`, `scripts.start`), `Cargo.toml`, `go.mod` or `pyproject.toml`.
- `port`: the port the app or handler listens on inside the runtime. Defaults to 8080. The host also sets `HOBWORK_PORT` (and `PORT` in app mode).
- `health`: app-mode health path (default `/`). Success is any 2xx response.

In app mode the host owns the hob's origin, session and CSRF checks; the app sees ordinary HTTP requests with its own cookies (Hobwork session and share cookies are stripped). Write requests need no `x-hobwork-csrf` header, but remain same-origin or cross-app allowlisted. In handler mode the runner keeps the `/ready` and `POST /invoke` protocol with a bearer token read from `HOBWORK_RUNNER_TOKEN_FILE` and deleted before handlers run.

An app entrypoint must exist and be executable in the build, or be an argv array whose command comes from `PATH` (for example `["node", "server.js"]` or `["python3", "server.py"]`).

## Container runtime (`runtime: "container"`)

Requires **rootless** Podman on the host with cgroup v2 `cpu` and `memory` controllers delegated to the user. Rootful Podman is refused. On macOS Podman runs inside a Podman machine (`podman machine start`); a missing `podman` binary, a stopped machine or missing controllers produce a clear runtime error.

Build the pinned images once with `images/container/build.sh` (or point `HOBWORK_BUILDER_IMAGE`, `HOBWORK_RUNTIME_IMAGE` and `HOBWORK_GUARD_IMAGE` at images already in rootless Podman storage). See `images/container/README.md`.

What runs:

- Each runtime or branch preview is a rootless Podman pod created with `--network=none`; the app container and a small guard sidecar share the pod's loopback network namespace. The app container has a read-only root filesystem, tmpfs `/tmp`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, default seccomp, `--pids-limit`, memory and CPU cgroup v2 limits, and only scoped mounts: the stored build read-only at `/app`, or an image built from the repo `Containerfile` (keyed by git tree), the MITM CA certificate/bundle, `/etc/resolv.conf`, and in app mode the per-hob persistent data directory writable at `/data` (`HOBWORK_DATA_DIR=/data`).
- The guard only bridges loopback: an HTTP proxy on `127.0.0.1:3128`, local DNS on `127.0.0.1:53` (with `hobwork.internal` resolving locally), and the ingress Unix socket the host uses to reach the app. It holds no secrets and makes no policy decisions. Policy — egress allowlist, private-target rules, blocked-egress reporting, MITM TLS interception, secret placeholders and HTTPS-only secret filling, `hobwork.internal` and the AI interceptor — is shared with the VM backend and runs on the host (`server/src/sandbox/policy.ts`, `server/src/container/proxy.ts`).
- The host owns the MITM CA key and never puts it in the guest. Guests get only the CA certificate and bundle at `/run/hobwork/ca.crt` and `/run/hobwork/ca-bundle.crt`, the standard CA environment variables (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, ...), and `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` pointing at the guard. The stock runtime image uses the bundle for `/etc/ssl/certs/ca-certificates.crt` too; a custom `Containerfile` image should use the standard CA env vars (and include Node if it runs in handler mode with the built-in runner).
- Proxy environment variables work on Linux and macOS. Setting `HOBWORK_CONTAINER_TRANSPARENT=1` additionally tries a netfilter redirect inside the pod network namespace for programs that ignore proxy variables; it is optional and falls back to the proxy environment variables with a guard log line if the kernel or Podman machine does not support it.
- The stock `hobwork-runtime` image runs Node, Python, curl and git and mounts the stored build at `/app`; a hob with a committed `Containerfile` can ship its own runtime image. App-mode `/data` is stored under the hob's data directory (`projects/<hob>/app-data`; previews under its `previews/` directory), so it is kept with project data and moved to the trash on deletion.

Limitations:

- Container hobs need rootless Podman and the pinned images; VM hobs do not. Without Podman, deploys and pipeline builds fail with an actionable error while VM hobs keep working.
- macOS runs containers inside a Podman machine, so kernel features and nested virtualization differ from a Linux host. The proxy/environment path is the supported path there; transparent netfilter and shared Unix-socket mounts depend on the Podman machine's mount support.
- `Containerfile` `FROM` images are pulled by Podman; `RUN` steps execute in build containers on the restricted pod network (see `docs/host/builds.md`). The custom image must provide the runtime entrypoint and command expected by `hobwork.json`.

## Wasm runtime (`runtime: "wasm"`)

Wasm hobs run a WebAssembly Component Model component targeting the `wasi:http/proxy` world and exporting `wasi:http/incoming-handler@0.2.x`. The host runs one native `hobwork-wasm-runtime` sidecar process per runtime instance or branch preview (Rust crate in `wasm-runtime/`, pinned Wasmtime `wasmtime`, `wasmtime-wasi` and `wasmtime-wasi-http`) and talks to it over a per-instance Unix socket. The host locates the sidecar from an explicit backend path, `HOBWORK_WASM_RUNTIME`, next to the Node binary, or `wasm-runtime/target/release/hobwork-wasm-runtime` in a host checkout/release; a missing or unexecutable sidecar fails deploy and invocation with an actionable `RuntimeUnavailable` error.

- **Component contract:** `wasi:http/proxy` components are validated before an artifact is stored and again before the sidecar starts. Only WASI clocks, random, standard I/O, `wasi:io` poll/error/streams, `wasi:http/types` and `wasi:http/outgoing-handler` imports are allowed; filesystem, sockets, terminal and custom host interfaces are rejected, and the `wasi:http/incoming-handler@` export is required. There are no filesystem preopens, sockets or threads, and the allowed `wasi:cli/environment` import sees only scoped runtime configuration and `GONDOLIN_SECRET_*` placeholders, never the host process environment or real secrets. WASI Preview 1 and core modules are rejected.
- **Handler mode:** the sidecar serves the same `/ready` and `POST /invoke` JSON protocol (version 1, bearer token) as the Node runner. A configured request is passed as a Web-standard `Request`/`Response` handler `ctx` (routes, crons, webhooks, triggers; `ctx.db`, `ctx.files`, `ctx.fetch`, `ctx.log`, devices, mail, browser, HA and frozen placeholder `ctx.secrets`). Handler configuration (handler list, secret placeholders, protocol version) reaches the component through an `x-hobwork-config` header, not guest-visible real env.
- **App mode:** the component serves ordinary HTTP on the sidecar socket and the host proxies the hob's app origin to it with the same entrypoint, health check, CSP, session and preview rules as other app-mode runtimes. A single `dist/*.wasm` component is selected automatically when `entrypoint` is omitted; multiple components need an explicit `entrypoint`.
- **Instances, limits and concurrency:** handler mode creates a fresh store and component instance per request from a precompiled `ProxyPre`; at most `--max-concurrency` requests run at once (default 8), and every request gets a clean module state. App mode keeps one persistent store per sidecar behind a mutex, serializes requests, resets epoch/fuel limits for each request and drops the instance after a trap or protocol error so the next request starts clean. `StoreLimits` maps `resources.runtime.memoryMb` to linear-memory growth (with trap-on-grow-failure), epoch ticks and a fuel budget interrupt CPU-bound guests, and the host invocation timeout retires the instance and sends SIGTERM (then SIGKILL) to the sidecar. Response bodies are bounded and the sidecar must pass instantiation before `/ready`, so components that trap at startup fail deploy and trigger auto-revert.
- **Network and secrets:** the component has no ambient network. `wasi:http/outgoing-handler` requests go to a host-side Node policy bridge over a second Unix socket; the bridge applies the shared host `SandboxPolicy` (egress allowlist, private/port rules, blocked-egress/secret-refusal reporting, secret placeholder guard and HTTPS-only filling in allowed headers/hosts, OpenRouter interception and `hobwork.internal` internal API), pins the checked upstream address, and makes the real TLS connection. No MITM CA certificate or real secret is inside the component. Responses stream back to the sidecar; request bodies are bounded (32MB sidecar, 64MB host bridge).
- **Logs:** Wasm stdout/stderr from a guest is line-buffered per store and forwarded to the sidecar's output as runtime logs; the JavaScript SDK routes `console.*` and `ctx.log` through `http://hobwork.internal/v1/logs` with the invocation ID so concurrent invocations keep their logs attributed correctly.

Limitations and caveats:

- The sidecar is optional at runtime like the VM guest image. Without it, Wasm deploys and builds fail with an explanation while VM hobs keep working. Rootless Podman is still required for Wasm builds.
- TypeScript/JavaScript hobs build through Vite and `componentize-js`/`jco` from the platform set. Rust (`wasm32-wasip2`), Go (`TinyGo -target wasip2`) and Python (`componentize-py`) plans and builder toolchains are supported; see `docs/host/builds.md` for current smoke-test coverage and the ComponentizeJS/Wizer top-level evaluation caveat.
- App-mode components are serialized and handler-mode concurrency is capped per sidecar; a slow guest ties up its concurrency slot until it finishes or the host timeout kills the sidecar.
