---
title: Troubleshooting and limitations
description: Common Hobwork errors and fixes for runtimes, Podman, Wasm, entrypoints, locks, builds, secrets and logs.
category: troubleshooting
---

# Troubleshooting and limitations

Always inspect logs/invocations/pipeline output first: `hobwork logs`, `hobwork invocations`, `pipeline_status`, `get_logs`, `list_invocations`. `hobwork docs version` identifies the mounted docs build; `hobwork docs search "<error phrase>"` finds the relevant guide.

## Runtime / backend unavailable

- **`This Hobwork host cannot run runtime "<runtime>": no "<runtime>" runtime backend is configured` / `This Hobwork host cannot run handlers: no runtime VM backend is configured` / `No guest image at ...`**: host has no guest image (`images/build.sh` or `HOBWORK_IMAGE_DIR`) or no VM backend configured. VM hobs cannot run; container/Wasm hobs can if their backends are configured. Check host image build and acceleration.
- **`Podman is not installed` / `Rootless Podman is not available` / `Hobwork runs containers only with rootless Podman, but this Podman connection is rootful` / cgroup v2 `cpu`/`memory` errors**: install rootless Podman as a normal user on Linux; on macOS install Podman and run `podman machine start`. Rootful sockets are refused and cgroup v2 `cpu`/`memory` controllers must be delegated. VM hobs do not need Podman.
- **`The <runtime|builder|guard> image "..." is not in rootless Podman storage`**: run `images/container/build.sh` as the user, or load OCI archives under `images/build/container/<arch>/`, or set `HOBWORK_RUNTIME_IMAGE`/`HOBWORK_BUILDER_IMAGE`/`HOBWORK_GUARD_IMAGE` to existing tags. Missing images fail container/Wasm builds/deploys; VM hobs unaffected.
- **`The Wasm runtime sidecar at ... is missing or not executable` / `This Hobwork host cannot run runtime "wasm": the Wasm runtime sidecar is not installed`**: build `wasm-runtime` with `cargo build --release --locked` in `wasm-runtime` and set `HOBWORK_WASM_RUNTIME` (or place `hobwork-wasm-runtime` next to Node / in checkout `wasm-runtime/target/release/`). Without it, Wasm deploy/invoke fails clearly while VM/container keep working. Release tarballs ship the Linux x86_64 sidecar; build the macOS sidecar from source.
- **`Hobwork is busy: there was no room to start a <kind> VM for <hob>`**: shared host budget full; retry or reduce `resources`; merge queue retries automatically. Missing backend/unavailable errors don't count against version health.

## App mode / entrypoints

- **`app mode needs an entrypoint` / `app mode needs an entrypoint. Set "entrypoint" in hobwork.json or add a package.json main/bin/start, Cargo.toml, go.mod or pyproject.toml the host can detect`**: set `hobwork.json` `entrypoint` (path or argv) or add a detectable manifest default (`package.json` bin/main/scripts.start, `Cargo.toml` bin/name+main.rs, `go.mod` single cmd/root main, `pyproject.toml` script/__main__). Check [entrypoints](entrypoints.md).
- **`entrypoint "..." is not executable` / `entrypoint "..." was not found in the build`**: stored build is `dist/` contents mounted at `/app`; a leading `dist/` maps to build root. Ensure your build emits the file into `dist/`. The build filesystem does not apply `chmod` to an existing file: commit execute bit/create with mode, or use argv `["node","server.js"]`/`["python3","server.py"]`.
- **`/mode: app mode cannot declare handler entries in routes, crons, webhooks or triggers`**: remove `routes`/`crons`/`webhooks`/`triggers` entries or set `mode: "handler"` and use the runner.
- **App not ready / exits during start**: check runtime logs. Bind `127.0.0.1` on `$HOBWORK_PORT`/configured port (default 8080) and answer `/healthz` (or `/`) 2xx when `health` is set. Host proxies only after readiness; startup failure triggers auto-revert on deploy. App requests time out after 5 minutes.
- **Multiple language manifests**: `Multiple language manifests found (...). Set "scripts.<step>" in hobwork.json to choose how to run it` — override steps in `hobwork.json` or keep one manifest (install is skipped when ambiguous; other steps fail).
- **`No package.json, Cargo.toml, go.mod or pyproject.toml was found. Add scripts in hobwork.json or add a language manifest`**: add a manifest or explicit `scripts` for all needed steps.

## Builds, locks and protections

- **Missing lockfile**: Node extras require committed matching `pnpm-lock.yaml` (`pnpm-lock.yaml is missing. Run pnpm install in the workspace, then commit pnpm-lock.yaml`); Rust requires `Cargo.lock`; Go with `require` requires `go.sum` (`go mod tidy`); Python `uv.lock` without `scripts.install` fails in the VM image (it has pip but no uv). Check `builds`.
- **pnpm install refused**: validate step refuses lowering `minimumReleaseAge`, `dangerouslyAllowAllBuilds`, pnpmfiles (`.pnpmfile.cjs/.mjs`), registry/pnpmfile settings and risky `.npmrc`; packages published in last 3 days are skipped; install scripts run only under `allowBuilds: true`. Remove those settings / add `allowBuilds` explicitly.
- **Build fails on `hobwork build`/`hobwork test`**: these are only for container/Wasm hobs and need host build service + rootless Podman + builder image; VM hobs run scripts inside workspace VM (`pnpm typecheck`, etc.). Host plans commands from committed branch head, so commit `hobwork.json`/manifest changes that alter scripts/runtime before expecting the new plan; uncommitted source files are visible to the build.
- **Step timeout (10 min) / output too long**: step output is head/tail truncated and streamed to pipeline logs; fix infinite loops or split work. Builder timeout removes container.
- **`Containerfile` build fails**: build runs rootless `podman build` in guard network namespace with restricted egress; base image pull needs registry access through host build proxy; `RUN` cannot use host mounts/privileges. Image must provide expected runtime entrypoint (Node for built-in handler runner).
- **Wasm build errors**: `ReferenceError: Intl is not defined` or `toLocaleDateString`/`NumberFormat` failures mean the TS/JS guest used `Intl`; ComponentizeJS's default StarlingMonkey engine omits it, so guard `Intl` and format dates and numbers without it. ComponentizeJS evaluates module top level at build time — keep handler module top-level side-effect-free; exception becomes build error explaining Wizer. Build rejects non-component/P1 binaries, disallowed imports (filesystem/sockets/custom), or missing `wasi:http/incoming-handler@0.2.x`. Multiple `.wasm` files need explicit `entrypoint`. No Node built-ins in TS/JS Wasm (`node:*`, `fs`, `path`, `Buffer`, `process`); use Web-standard APIs and SDK clients. See [runtime-wasm](runtime-wasm.md).
- **Container/Wasm builder pod needs rootless Podman**: without it pipeline/build fails with actionable error while VM hobs keep building in VMs. macOS start `podman machine`.

## Secrets and network

- **403 `hobwork_secret_not_allowed` / `secret` warn log**: secret placeholder used over HTTP or in a header not allowed; only HTTPS and `Authorization` or headers listed on the secret are filled. Ask user to add header/host in Hobwork; send in header, not URL/body.
- **403 blocked egress / `egress-blocked` log**: add host (or `host:port`) to `hobwork.json` `egress`; wildcard subdomains allowed. Workspace applies committed egress after next bash/SSH. Private/LAN targets additionally need host operator `HOBWORK_PRIVATE_EGRESS` entry; loopback never allowed. Requests to OpenRouter go through AI gateway and limits; check spend/rate limits.
- **Secret value changes not visible**: real values never reach guest; placeholders are filled by host per request. Secret changes replace runtime/workspace instances on next use, but a long-running request keeps its old instance until next invocation; check secret assignment/host/header.

## Data, files and workflow

- **Migration dry run fails**: pipeline `migrations` step applies all candidate migrations to an empty DB and new ones to a copy of production in a no-network sandbox, checking additive/STRICT rules; fix SQL or add a new migration (never edit merged). On deploy failure counts as did not start/auto-revert. `hobwork sql` queries branch DB copy (refreshed when workspace VM starts).
- **Files missing on preview / preview changed real files**: branch previews share production `ctx.files` (no copy); use `preview/` prefix and clean up, or test with `createTestContext()`. Preview DB is branch copy.
- **`merge` refuses / uncommitted changes / non-committed preview**: commit via `hobwork commit`; workspace has no `.git`. Previews run latest committed branch head, build on first use, and reset after successful merge. `merge` failure returns failing step output. Auto-revert restores N-1 after startup failure or sustained total failures; not missing runtime backends; details in `workflow`.
- **Static/upload issues**: static mounts cannot be under `/api`, `/_hobwork`, `/theme`; UI-displayed types limited (others download). Route bodies max 10 MB; large files use `uploads` + `files.upload`/upload token. Upload replaces same path, use unique paths. `ctx.files` max 1 GB/file.
- **UI blank/script blocked**: strict CSP no inline scripts/CDN; bundle with Vite; add sources via `hobwork.json` `csp`. Cross-app requests refused unless `crossAppRequests`; use `api` client from SDK for app routes.
- **Docs seem stale**: `hobwork docs version` checks mounted corpus hash; `/opt/hobwork/docs` comes from running host release. Don't copy platform docs into repo; update repo-specific notes only in `AGENTS.md`.
