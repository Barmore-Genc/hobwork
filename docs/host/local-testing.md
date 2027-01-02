---
title: Local testing with Docker and the Wasm CLI
description: Test container hobs locally with Docker and Wasm hobs with the installable hobwork-wasm CLI, and what still needs Hobwork.
category: workflow
---

# Local testing with Docker and the Wasm CLI

Use local checks in a checkout for quick feedback while changing a hob. The canonical build, test and runtime environment stays on Hobwork: merge runs the pipeline in a rootless Podman builder (or a Gondolin VM for `vm` hobs), and branch previews run the actual runtime. Local tools do not replace `hobwork build`, `hobwork test`, a merge or a branch preview.

## Container hobs with Docker

`runtime: "container"` runs on the host with rootless Podman and a Hobwork guard sidecar; the host refuses Docker and rootful Podman sockets. On a machine with Docker you can still build and run the hob's image directly to check its `Containerfile`, entrypoint and HTTP behavior.

- Build an app-mode image with the repo's Containerfile or Dockerfile:

  ```sh
  docker build -f Containerfile -t my-hob .
  ```

- Run it with flags that approximate the host's app container (read-only root, small `/tmp`, no added capabilities, app data at `/data`, the port the host passes):

  ```sh
  docker run --rm --read-only --tmpfs /tmp:size=64m \
    --cap-drop=ALL --security-opt no-new-privileges --pids-limit 256 \
    -p 8080:8080 \
    -e HOBWORK_PORT=8080 -e PORT=8080 -e NODE_ENV=production \
    -e HOBWORK_APP_DIR=/app -e HOBWORK_DATA_DIR=/data \
    -v "$PWD/data:/data" \
    my-hob
  ```

  With no `entrypoint` in `hobwork.json`, an app-mode Containerfile image uses its own command. A string `entrypoint` runs through `/bin/sh -lc exec <path>` and must be executable in the build output; an argv `entrypoint` runs directly. Handler-mode images with no entrypoint get the Node runner at `/opt/hobwork/runner/main.ts`, so local Docker runs need the same runner and environment from the host (use `pnpm test` for handler logic and a branch preview for the containerized runner).

- Without a `Containerfile` or `Dockerfile`, Hobwork mounts the built `dist/` at `/app` in the stock `hobwork-runtime` image. That image has the built-in Node runner only when the host provides it; locally use `pnpm test` for handlers and a branch preview for the stock container setup.

What Docker does not emulate from the host container runtime:

- Network policy: egress allowlist, private target rules, blocked-egress reporting and the loopback guard proxy stay on the host. Docker's network is the local default network; Containerfile `RUN` steps run with your Docker daemon's network, not the host build proxy.
- Secrets and TLS: the host injects only a CA certificate (never the CA key) and secret placeholders, and fills real values only for allowed hosts over HTTPS. Values you pass with `docker run -e` are real values inside the container, so do not use production secrets for local tests.
- Host API and ingress: `http://hobwork.internal`, the handler runner token, session/CSP app origin, CPU/memory cgroup accounting and `devices` from `hobwork.json` are not set up by `docker run`. Add `--device` yourself if the image needs a device node.
- Preview and deploy behavior: auto-revert, branch data copies and production files are only on Hobwork.

Remember to stop or clean up containers and the local `data/` directory you create.

## Wasm hobs with the local Wasm CLI

`hobwork-wasm` installs from the host's package registry and runs a built Wasm component on your machine with the project's `@bytecodealliance/jco` (from the platform dependencies). It gives the component a local internal API for `ctx.db`, `ctx.files` and logs, so a TypeScript/JavaScript Wasm hob can be built and invoked without rootless Podman or the native Wasm sidecar.

### Install and build

Install the CLI globally from the host registry (the host URL is the `gitUrl`/`HOBWORK_PUBLIC_URL` host; keep the scope registry so `@bytecodealliance/jco` and `jsonc-parser` still come from the public npm registry):

```sh
npm install -g @hobwork/wasm-cli --@hobwork:registry=https://<host>/npm/
```

Run the same command to update it after a host update. The CLI needs Node 24 or newer and finds the project's `@bytecodealliance/jco` in `node_modules` (or its own copy; set `HOBWORK_JCO` to override the path).

Run `pnpm install` in the checkout, then build:

```sh
hobwork-wasm build
```

`build` runs `scripts.build` from `hobwork.json` when set, otherwise `pnpm run build`. TypeScript/JavaScript Wasm hobs use Vite and `componentize-js` and produce `dist/handler.wasm` locally without Podman. Rust, Go and Python Wasm hobs need their language toolchain installed locally; alternatively build on Hobwork with `hobwork build` and copy or keep the resulting `.wasm` component, since `serve` and `invoke` run any built component.

### Serve and invoke

```sh
hobwork-wasm serve                      # dist/handler.wasm (or the entrypoint/dist/*.wasm) at http://127.0.0.1:8080
hobwork-wasm serve path/to/component.wasm --port 9000 --host 127.0.0.1
```

`serve` runs the component through `jco serve` and keeps the local internal API next to it. A handler-mode component answers `GET /ready` and `POST /invoke` with the runner protocol; an app-mode component serves its own HTTP routes. If you call `/ready` or `/invoke` yourself, send the runner config in an `x-hobwork-config` header (base64 JSON with `handlers`, `secrets` and `protocolVersion`). `invoke` does this for you:

```sh
hobwork-wasm invoke src/greeting-route.ts
hobwork-wasm invoke src/greeting-route.ts --param name=Ada
hobwork-wasm invoke src/spools.ts --method POST --url /spools --header 'content-type: application/json' --body '{"name":"new"}'
hobwork-wasm invoke src/cron.ts --payload '{"source":"manual"}'
hobwork-wasm invoke src/hello.ts --secret API=local-value --json
```

- `invoke HANDLER` reads `hobwork.json` to find the handler's kind, invocation name and route method/path, fills `:param` segments from `--param name=value` or `--params '{"name":"value"}'`, and sends one `POST /invoke`. Use `--method`, `--url`, `--header`, `--body` or `--body-file` to override the request; `--payload` or `--payload-file` sets the invocation payload for crons, webhooks and triggers.
- Without `--json`, the response body prints to stdout (pretty JSON for `application/json`) and logs print to stderr. `--json` prints the full `InvokeResult` JSON. A handler error prints to stderr and exits 1; a usage error exits 2.
- `--component PATH` selects a component file instead of the default from `hobwork.json`/`dist/*.wasm`.

Local state lives in `node_modules/.hobwork-wasm/` (`local.db` and `files/`), or in `--state-dir DIR` / `HOBWORK_WASM_STATE_DIR`. Migrations in `migrations/*.sql` are applied in order on start and stay applied between runs. Delete the state directory to start from a fresh DB and empty files.

### What runs locally

- The real Wasm component compiled by `jco`, with one persistent component instance per `serve`/`invoke` process, the same as a Wasm runtime instance persists module state and serializes requests.
- `ctx.log` and `console` lines go to stderr through the local `/v1/logs` endpoint, tagged with the invocation id when present.
- `ctx.db` uses the same rules as the host executor: STRICT migrations, one statement per call, no schema changes, no multi-call transactions (use `ctx.db.batch`), read-only `hobwork_migrations`, allowed introspection PRAGMAs, row limit and vector helper functions.
- `ctx.files` uses the same path rules and a local `files/` directory for `put`, `get`, `stat`, `delete` and `list`.
- `ctx.secrets` contains the literal values passed with `--secret`; there is no placeholder substitution or allowed-host/header check.
- `ctx.fetch` reaches the network directly from the Node process: no egress allowlist, private address block, OpenRouter interception or MITM CA.

Not available locally: `ctx.ha`, `ctx.browser`, `ctx.device`, `ctx.mail`, notifications, Live Activities, widgets and secret filling return a `not_available` error; there are no CPU, memory, fuel or wall-time limits, no host app origin/session/CSP, no branch DB copy or production files, and no automatic build for non-JavaScript toolchains.

For the canonical result, commit and push, then run `hobwork build`/`hobwork test` in the branch workspace (or let the merge pipeline run them) and check a branch preview with `invoke` and logs before merging.

See [builds](builds.md), [workflow](workflow.md), [runtime-container](runtime-container.md), [runtime-wasm](runtime-wasm.md) and [troubleshooting](troubleshooting.md).
