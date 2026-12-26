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

A missing/unexecutable sidecar fails deploy and invocation with an actionable `RuntimeUnavailable` error while VM/container hobs keep working. Build it with `cargo build --release --locked` in `wasm-runtime`; release tarballs include the Linux x86_64 sidecar and CI builds macOS arm64/x86_64 artifacts.

## Component contract and validation

- Binary must be a Component Model component (not a core module or WASI Preview 1 binary).
- Required export: `wasi:http/incoming-handler@0.2.x`.
- Allowed imports only: `wasi:io/{poll,error,streams}`, `wasi:clocks/{monotonic-clock,wall-clock}`, `wasi:random/{random,insecure,insecure-seed}`, `wasi:cli/{stdin,stdout,stderr,environment,exit}`, `wasi:http/types`, `wasi:http/outgoing-handler` (all versioned `@0.2.x`). Filesystem, sockets, terminal, threads and custom host interfaces are rejected. There are no preopens, inherited sockets or host env: the allowed environment import sees only explicit runner config and `GONDOLIN_SECRET_*` placeholders, never real secrets or host environment.
- Validation happens before storing a build (`validateWasmBuild`) and again in the sidecar before ready. A single `dist/*.wasm` is selected automatically; multiple need an explicit `entrypoint`; an argv entrypoint must contain one `.wasm` path. Invalid import/export or a startup instantiation trap fails build/deploy and counts for auto-revert.

## Handler mode

- Serves the same `GET /ready` + `POST /invoke` JSON protocol (version 1, bearer token) as the Node runner. Handler list, secret placeholders and protocol version reach the component through the `x-hobwork-config` header; real env/secrets never do.
- **Fresh instance per request:** each handler request instantiates a fresh store and component instance from a precompiled `ProxyPre`; module state resets. A semaphore caps concurrent requests (default `--max-concurrency` 8).
- **TS/JS runner shim:** `hobworkViteConfig()` detects `runtime: "wasm"` and builds the UI plus a single handler bundle (`packages/sdk/src/runner/wasm-entry.ts`, `wasm-runner.ts`) with no Node built-ins, then `componentize-js` emits `dist/handler.wasm` (world `wasi:http/proxy@0.2.12`, no fetch-event/stdio). The shim uses Web-standard `Request`/`Response`/streams/`fetch`/timers/TextEncoder/base64 and reuses SDK clients over `http://hobwork.internal/v1/*` (DB, files, logs, fetch, secrets placeholders, HA, mail, browser, devices). No `node:*`, `Buffer`, `process`, `fs`, `path`, `async_hooks`, etc.
- Output: sidecar line-buffers guest stdout/stderr per store into runtime logs; JS `console.*` and `ctx.log` go through internal log batches keyed by invocation ID so concurrent invocations stay attributed.

## App mode

- The component serves ordinary HTTP through the sidecar; the host proxies the hob's app origin with the same session/CSP/health/preview lifecycle as other runtimes.
- **One persistent instance** per sidecar behind a mutex; requests are serialized. Epoch/fuel limits reset each request; after a trap or protocol error the instance is dropped so the next request starts fresh. No filesystem, no `/data`.

## Network and secrets

- No ambient network and **no MITM CA inside the component**. Guest `wasi:http/outgoing-handler` calls go to a host-side Node policy bridge over a second Unix socket with a per-instance bearer token. The host bridge applies the shared `SandboxPolicy` (egress allowlist, private/port checks, blocked/secret-refusal reporting, secret placeholder guard and HTTPS-only filling in allowed headers/hosts, OpenRouter interception, `hobwork.internal`), pins the checked upstream address and makes the real TLS connection.
- Request bodies are bounded: 32 MB in the sidecar bridge buffer, 64 MB in the host bridge. Response bodies are bounded by sidecar `--max-response-bytes` (default 64 MB). Upstream timeout is 5 minutes. No secret value or CA certificate enters the component.

## Limits and lifecycle

- `StoreLimits` from `resources.runtime.memoryMb` (host runtime default 384 MB): linear memory size, table/memory/instance limits and trap-on-grow-failure. Standalone sidecar defaults are 256 MB memory, 30 s CPU, 5 min invoke timeout, 64 MB max response body and concurrency 8; the host passes `memoryMb`, `max-concurrency` 8, `cpu-ms` 30 s and `invoke-timeout-ms` 5 min, and leaves epoch at 10 ms, max response at 64 MB and fuel at its default (`cpu_ms * 1_000_000`, so fuel is always active). Fuel and epoch ticks interrupt CPU-bound guests; the host invocation timeout retires the instance and stops the sidecar (SIGTERM then SIGKILL after 2 s). Startup prechecks component instantiation before `/ready`, so startup traps fail deploy and auto-revert.
- Guest CPU/memory/timeout errors are returned as failed invocations; the sidecar stays up for later handler requests after per-request traps, and the host retires an instance whose invocation times out.
- App-mode serialization means a slow guest holds the instance until it finishes or times out; handler mode is bounded by concurrency 8 per sidecar. Preview instances also use the host preview idle cap (15 minutes) and the 1-hour max lifetime.

## Languages, toolchains and caveats

- **TypeScript/JavaScript: smoke-tested end-to-end** in this repo: Vite + pinned `jco`/`componentize-js` build, release sidecar, `/ready`, `/invoke`, `ctx.db`, `ctx.fetch`, secrets placeholders, logs and internal API. Template TS handler hobs can switch to `runtime: "wasm"` with no repo rewrite.
- **Rust (`Cargo.toml`, `wasm32-wasip2`), Go (`go.mod`, TinyGo `-target=wasip2`), Python (`pyproject.toml`, `componentize-py`):** build plans, component validation and pinned builder-image toolchains are implemented and supported (`images/container/builder.Containerfile` pins Rust with `wasm32-wasip2`, Go/TinyGo, Python/uv/`componentize-py`). They are not yet smoke-tested end-to-end in this repo's local suite because the test machine lacks rootless Podman; verify with `hobwork build`/pipeline on a host with the pinned builder image. Python requires `scripts.build` emitting the component; Rust requires `Cargo.lock`; Go requires `go.sum` if dependencies exist.
- Any language producing a compliant WASI P2 component with `wasi:http` works independently of the sidecar. WASI Preview 1 and core modules are rejected.
- **ComponentizeJS/Wizer top-level evaluation:** `componentize-js` evaluates module top-level code at build time. Keep handler modules side-effect-free at module top; an exception in top-level code becomes a build error explaining the caveat. Runtime startup still prechecks instantiation, so instantiation traps fail the deploy/auto-revert path.

See [builds](builds.md), [entrypoints](entrypoints.md), [secrets-network](secrets-network.md) and [troubleshooting](troubleshooting.md).
