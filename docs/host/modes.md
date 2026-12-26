---
title: App mode vs handler mode
description: When to use handler JSON invoke protocol or a standard HTTP server app mode, and what the host proxies.
category: runtime
---

# App mode vs handler mode

`mode` in `hobwork.json` picks how the host talks to the hob:

- `handler` (default; also the default when `routes`, `crons`, `webhooks` or `triggers` entries exist): the host invokes handler files using the `/ready` + `POST /invoke` JSON protocol.
- `app` (implied when an `entrypoint` is set with no handler entries): an ordinary HTTP server; the host reverse-proxies the hob's app origin to it. App mode cannot declare handler entries (validation fails).

Set `mode` explicitly to remove ambiguity. Existing TS template hobs stay in handler mode unchanged.

## Handler mode

- `hobwork.json` route/cron/webhook/trigger entries name handler files. The built-in Node runner loads every handler before answering `GET /ready`; later invocations are `POST /invoke` with `InvokeRequest` JSON (invocation metadata, handler path, serialized request, params, payload, caller) and return `InvokeResult` JSON (serialized response or error). Protocol version is 1 and additive.
- Handler implementations default-export a function typed `Handler`/`RequestHandler` from `@hobwork/sdk`. `ctx` provides `request`, `params`, `payload`, `invocation`, `caller`, `fetch`, `log`, `db`, `files`, `secrets`, `ha`, `browser`, `mail`, `device(name)`, `devices()`, `people()`, `person(id)`, notifications and live activities. See [handlers](handlers.md).
- Handlers behave like short-lived requests: nothing in memory survives between invocations and there are no servers, timers or background loops. Store state in `ctx.db`/`ctx.files`; use crons for recurring work. Concurrent invocations can share one runtime instance.
- Only the deployed version's crons and HA triggers fire automatically; branch previews can run entries with `invoke`. Manual `invoke` works only in handler mode.
- The runner token is in `HOBWORK_RUNNER_TOKEN_FILE`; it is deleted before handler code runs. The runner answers 401 without `Authorization: Bearer <token>`.
- Other languages can implement the same protocol as a custom handler entrypoint (serve `/ready` and `/invoke` on `HOBWORK_RUNNER_PORT`/`HOBWORK_PORT`, read and delete the token file named by `HOBWORK_RUNNER_TOKEN_FILE`, read `HOBWORK_PROTOCOL_VERSION`, `HOBWORK_HANDLERS` and `HOBWORK_SECRETS` from the environment, and call `http://hobwork.internal/v1/*` for host capabilities). The Python VM test in the host repo is an example. Wasm handler components use the same protocol through the sidecar.

## App mode

```jsonc
{
  "runtime": "container",
  "mode": "app",
  "entrypoint": ["node", "server.js"],
  "port": 8080,
  "health": "/healthz"
}
```

- The entrypoint is an ordinary HTTP server. Bind `127.0.0.1` on `$HOBWORK_PORT` (also `$PORT` in app mode) or the configured `port` (default `8080`).
- The host owns the hob's app origin, session, cross-app and same-origin rules and proxies requests to the app. Hobwork session/app/share cookies and `authorization`/`proxy-authorization` headers are stripped; the app's own cookies pass through. `x-forwarded-host`/`x-forwarded-proto` are added. App-mode requests need no `x-hobwork-csrf` header, but remain same-origin or `crossAppRequests` allowlisted. The host adds its CSP/frame headers.
- A configured `health` path is polled after start; any 2xx is ready. Without `health`, any HTTP answer from `/` means the server is listening. Startup readiness has a timeout; failure counts as a failed start (auto-revert on deploy).
- The host handles uploads, theme/icons, static mounts and app links before proxying to the app. Other paths, including `/api/*` for the app's own routes, reach the app. `/_hobwork/hooks/...` is reserved for handler-mode webhooks; app mode cannot declare handler entries.
- App-mode handler capabilities (`ctx.db`, `ctx.files`, etc.) are not automatically provided; use ordinary app code and your own data store, or call `http://hobwork.internal/v1/*` from the app if you need host capabilities. Secrets arrive as normal env vars containing placeholders; send them in headers over HTTPS and the host substitutes real values (see [secrets-network](secrets-network.md)).
- Persistent app data: VM and container app mode mount a writable per-hob directory at `/data` and set `HOBWORK_DATA_DIR=/data`. It lives under the hob's project data (`projects/<hob>/app-data`; previews under its `previews/` directory) and moves to trash on deletion. Wasm components have no filesystem or `/data`; keep state through host APIs or return it in responses.
- App mode owns its UI and routes; the host still builds `dist/` if the build produces it (for example Vite UI assets), but all app-origin paths except host-handled prefixes are proxied to the app.

## Choosing

- Existing handler-template hobs: keep `handler`; switching to `app` requires rewriting routes as an HTTP server.
- Off-the-shelf apps followed by the repo (Go/Rust/Python/Node server): `app` with an entrypoint; set `mode: "app"` explicitly when the repo also has old handler entries or you want it clear.
- Wasm `handler` TS/JS hobs: `hobworkViteConfig()` builds a `wasi:http/proxy` component speaking the invoke protocol. Wasm `app` hobs must provide their own component exporting `wasi:http/incoming-handler@0.2.x`.

See [entrypoints](entrypoints.md), [runtime](runtime.md) and [builds](builds.md).
