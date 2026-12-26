---
title: Wasm runtime (Wasmtime sidecar)
description: WASI Preview 2 component contract, wasm http proxy, host sidecar, limits, instance lifetime, TS/JS build and language support.
category: runtime
---

# Wasm runtime (`runtime: "wasm"`)

Wasm hobs run a WebAssembly Component Model component targeting `wasi:http/proxy` and exporting `wasi:http/incoming-handler@0.2.x`. The host spawns one native Rust `hobwork-wasm-runtime` sidecar per runtime instance or branch preview (crate in `wasm-runtime/`, pinned Wasmtime `wasmtime`/`wasmtime-wasi`/`wasmtime-wasi-http`) and talks HTTP over a per-instance Unix socket. Wasm builds also require rootless Podman; Wasm builds never use the VM pipeline path.

## Sidecar binary lookup

The host looks for `hobwork-wasm-runtime` in this order:

1. an explicit backend path or `HOBWORK_WASM_RUNTIME` if set (only that path is tried and it must be executable);
2. otherwise next to the Node binary (`dirname(process.execPath)`);
3. otherwise `wasm-runtime/target/release/hobwork-wasm-runtime`, then `wasm-runtime/target/debug/hobwork-wasm-runtime` in a host checkout/release.

A missing/unexecutable sidecar fails deploy and invocation with an actionable `RuntimeUnavailable` error while VM/container hobs keep working. Build it with `cargo build --release --locked` in `wasm-runtime`; release tarballs include the Linux x86_64 sidecar; build it from source on other platforms.

## Component contract and validation

- Binary must be a Component Model component (not a core module or WASI Preview 1 binary).
- Required export: `wasi:http/incoming-handler@0.2.x`.
- Allowed imports: `wasi:io/{poll,error,streams}`, `wasi:clocks/{monotonic-clock,wall-clock}`, `wasi:random/{random,insecure,insecure-seed}`, `wasi:cli/{stdin,stdout,stderr,environment,exit,terminal-input,terminal-output,terminal-stdin,terminal-stdout,terminal-stderr}`, `wasi:filesystem/{types,preopens}`, `wasi:sockets/{network,instance-network,udp,udp-create-socket,tcp,tcp-create-socket,ip-name-lookup}`, `wasi:http/types`, `wasi:http/outgoing-handler` (all versioned `@0.2.x`), plus componentize-py's `componentize-py:init/types` interface and local type-only imports (ignored by validation; they grant no host capability). Rust std, TinyGo and componentize-py emit these extra WASI surfaces; the sidecar links them but keeps them capability-less: `WasiCtxBuilder::new()` grants no preopens, inherited sockets/network or terminals, and stdout/stderr are captured. Threads and custom host interfaces are rejected. Extra exports beyond `wasi:http/incoming-handler@0.2.x` (for example componentize-py's `init` or TinyGo's `wasi:cli/run`) are allowed. The environment import sees only explicit runner config and `GONDOLIN_SECRET_*` placeholders, never real secrets or host environment.
- Validation happens before storing a build (`validateWasmBuild`) and again in the sidecar before ready. A single `dist/*.wasm` is selected automatically; multiple need an explicit `entrypoint`; an argv entrypoint must contain one `.wasm` path. Invalid import/export or a startup instantiation trap fails build/deploy and counts for auto-revert.

## Handler mode

- Serves the same `GET /ready` + `POST /invoke` JSON protocol (version 1, bearer token) as the Node runner. Handler list, secret placeholders and protocol version reach the component through the `x-hobwork-config` header; real env/secrets never do.
- **One persistent instance:** a single store and component instance serves every request behind a mutex, so requests run one at a time and module state persists across invocations. Epoch and fuel limits reset before each request; a trap or protocol error drops the instance so the next request starts fresh.
- **TS/JS runner shim:** `hobworkViteConfig()` detects `runtime: "wasm"` and builds the UI plus a single handler bundle (`packages/sdk/src/runner/wasm-entry.ts`, `wasm-runner.ts`) with no Node built-ins, then `componentize-js` emits `dist/handler.wasm` (world `wasi:http/proxy@0.2.12`, no fetch-event/stdio). The shim uses Web-standard `Request`/`Response`/streams/`fetch`/timers/TextEncoder/base64 and reuses SDK clients over `http://hobwork.internal/v1/*` (DB, files, logs, fetch, secrets placeholders, HA, mail, browser, devices). No `node:*`, `Buffer`, `process`, `fs`, `path`, `async_hooks`, etc.
- Output: sidecar line-buffers guest stdout/stderr per store into runtime logs; JS `console.*` and `ctx.log` go through internal log batches keyed by invocation ID so concurrent invocations stay attributed.

## App mode

- The component serves ordinary HTTP through the sidecar; the host proxies the hob's app origin with the same session/CSP/health/preview lifecycle as other runtimes.
- Uses the same single persistent instance and serialization as handler mode. No filesystem, no `/data`.

## Network and secrets

- No ambient network and **no MITM CA inside the component**. Guest `wasi:http/outgoing-handler` calls go to a host-side Node policy bridge over a second Unix socket with a per-instance bearer token. The host bridge applies the shared `SandboxPolicy` (egress allowlist, private/port checks, blocked/secret-refusal reporting, secret placeholder guard and HTTPS-only filling in allowed headers/hosts, OpenRouter interception, `hobwork.internal`), pins the checked upstream address and makes the real TLS connection.
- Request bodies are bounded: 32 MB in the sidecar bridge buffer, 64 MB in the host bridge. Response bodies are bounded by sidecar `--max-response-bytes` (default 64 MB). Upstream timeout is 5 minutes. No secret value or CA certificate enters the component.

## Limits and lifecycle

- `StoreLimits` from `resources.runtime.memoryMb` (host runtime default 384 MB, allowed 64-8192 MB): linear memory size, table/memory/instance limits and trap-on-grow-failure. On hosts with cgroup v2 the sidecar process is also held to `resources.runtime.memoryMb` and `cpus` (`capProcess`). Standalone sidecar defaults are 256 MB memory, 30 s CPU, 5 min invoke timeout, 64 MB max response body and 10 ms epoch; the host passes `memoryMb`, `cpu-ms` 30 s and `invoke-timeout-ms` 5 min, and leaves epoch at 10 ms, max response at 64 MB and fuel at its default (`cpu_ms * 1_000_000`, so fuel is always active). Fuel and epoch ticks interrupt CPU-bound guests; the host invocation timeout retires the instance and stops the sidecar (SIGTERM then SIGKILL after 2 s). Startup prechecks component instantiation before `/ready`, so startup traps fail deploy and auto-revert. A TypeScript/JavaScript component (StarlingMonkey) compiles and instantiates at about 340-360 MB RSS and needs about 384 MB and 0.25 vCPU or more to start; at 0.2 vCPU or less it did not become ready within 120 s, and at 0.25 vCPU requests occasionally waited 70-85 ms behind the CPU quota, while 0.5 vCPU showed none.
- Guest CPU/memory/timeout errors are returned as failed invocations; the sidecar stays up for later handler requests after per-request traps, and the host retires an instance whose invocation times out.
- Serialization means a slow guest holds the instance until it finishes or times out. Preview instances also use the host preview idle cap (15 minutes) and the 1-hour max lifetime.

## Languages, toolchains and caveats

- **TypeScript/JavaScript: smoke-tested end-to-end** in this repo: Vite + pinned `jco`/`componentize-js` build, release sidecar, `/ready`, `/invoke`, `ctx.db`, `ctx.fetch`, secrets placeholders, logs and internal API. Template TS handler hobs can switch to `runtime: "wasm"` with no repo rewrite.
- **Rust, Go/TinyGo and Python/componentize-py: smoke-tested end-to-end** through the rootless Podman pinned builder pipeline and Wasm sidecar by the gated suite (`HOBWORK_PODMAN_TESTS=1 pnpm -C server test:podman`, `server/src/container/wasm.integration.test.ts` with fixtures in `server/src/container/fixtures/wasm/`). Each fixture runs install/typecheck/test/build as planned, passes host and sidecar component validation, deploys, serves `/ready`, invokes handlers with params/body/headers, logs through `hobwork.internal`, fetches HTTPS with a secret placeholder (refusing plain HTTP and blocked egress), reports handler errors, captures stdout and resets state per request. The tests require rootless Podman with the pinned `hobwork-builder` image and a built sidecar (`cargo build --release --locked` in `wasm-runtime` or `HOBWORK_WASM_RUNTIME`); they skip when the sidecar is missing.
  - **Rust** (`Cargo.toml`, committed `Cargo.lock`, `wasm32-wasip2`): `cargo check`/`clippy`/`build` target `wasm32-wasip2`, while `cargo test --locked` stays native. Both binary crates (`src/main.rs` or `[[bin]]` → `dist/<bin>.wasm`) and cdylib components (`src/lib.rs` with `[lib] crate-type = ["cdylib"]` → `dist/<crate_name_underscored>.wasm`) are detected; the fixture uses `wit-bindgen` 0.64.1 and the repo WIT world.
  - **Go** (`go.mod`, committed `go.sum` when dependencies exist): Wasm typecheck/build run `tinygo build -target=wasip2 -wit-world wasip2` so components target the proxy world rather than the command-only default; `go test -mod=readonly ./...` stays ordinary Go and lint is skipped. Generated `wit-bindgen-go` bindings must be committed (the fixture vendors them under `internal/wasi`); the builder pins Go 1.26.12, TinyGo 0.45.0 and wasm-tools 1.264.0.
  - **Python** (`pyproject.toml`, `componentize-py` 0.26.0): requires `scripts.build` emitting `dist/<name>.wasm` (fixture: `componentize-py -d wit -w proxy componentize app -o dist/app.wasm`). componentize-py outputs a pre-initialized wrapper component that imports the extra WASI surfaces above plus `componentize-py:init/types` and a local type import, which validation allows and the sidecar runs without capabilities. The builder image stays on glibc Debian because componentize-py publishes manylinux wheels only. Python 3.12+ exits 5 when unittest discovers no tests; the default Python test plan treats that as passing. Handler code must inspect componentize-py's `Err(value)` result wrapper for stream/result errors.
- Runtime image/builder login shells source `/etc/profile.d/hobwork-path.sh` so `/bin/sh -lc` keeps toolchain and platform binary paths.
- Any language producing a compliant WASI P2 component with `wasi:http` works independently of the sidecar. WASI Preview 1 and core modules are rejected.
- **ComponentizeJS/Wizer top-level evaluation:** `componentize-js` evaluates module top-level code at build time. Keep handler modules side-effect-free at module top; an exception in top-level code becomes a build error explaining the caveat. Runtime startup still prechecks instantiation, so instantiation traps fail the deploy/auto-revert path.

See [builds](builds.md), [entrypoints](entrypoints.md), [secrets-network](secrets-network.md) and [troubleshooting](troubleshooting.md).
