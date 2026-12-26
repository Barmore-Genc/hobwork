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

- `runtime`: `vm` (default) is available today. `wasm` and `container` are accepted by the schema but rejected by this host until their backends are implemented.
- `mode`: `handler` (default) invokes routes/crons/webhooks through the handler JSON protocol. `app` runs an ordinary HTTP server and the host reverse-proxies the hob's app origin to it. Handler entries in `hobwork.json` imply handler mode; an explicit `entrypoint` with no handler entries implies app mode.
- `entrypoint`: a path or argv array, relative to the hob root. A build-relative path also works; a leading `dist/` is stripped when the build is mounted at `/app`. When omitted, the host detects one from `package.json` (`bin`, `main`, `scripts.start`), `Cargo.toml`, `go.mod` or `pyproject.toml`.
- `port`: the port the app or handler listens on inside the runtime. Defaults to 8080. The host also sets `HOBWORK_PORT` (and `PORT` in app mode).
- `health`: app-mode health path (default `/`). Success is any 2xx response.

In app mode the host owns the hob's origin, session and CSRF checks; the app sees ordinary HTTP requests with its own cookies (Hobwork session and share cookies are stripped). Write requests need no `x-hobwork-csrf` header, but remain same-origin or cross-app allowlisted. In handler mode the runner keeps the `/ready` and `POST /invoke` protocol with a bearer token read from `HOBWORK_RUNNER_TOKEN_FILE` and deleted before handlers run.

An app entrypoint must exist and be executable in the build, or be an argv array whose command comes from `PATH` (for example `["node", "server.js"]` or `["python3", "server.py"]`).
