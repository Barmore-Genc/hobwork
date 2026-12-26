# Language-agnostic hobs and runtime backends

Status: implemented. This file records the design decisions and current behavior for language-agnostic hobs and runtime backends. The VM, container and Wasm runtimes, shared host policy, rootless Podman build path, workspace `hobwork build`/`hobwork test`, host docs corpus/skill and offline `hobwork docs` CLI are implemented; see the host guides `docs/host/README.md`, `docs/host/runtime.md`, `docs/host/runtime-vm.md`, `docs/host/runtime-container.md`, `docs/host/runtime-wasm.md`, `docs/host/builds.md`, `docs/host/workflow.md` and `docs/host/troubleshooting.md` for user-facing behavior and limitations.

## Goal and principles

- A hob should be a normal app in a normal repo. It should run outside Hobwork with ordinary env vars and config, and an off-the-shelf app should be addable to Hobwork with as little Hobwork-specific code as possible.
- Hobwork capabilities (`ctx.db`, `ctx.files`, devices, Home Assistant, mail, browser, the handler-style `ctx`) remain available through language SDKs for hobs that want them, but are optional. An app that uses its own SQLite/files and normal env vars works too.
- Dev workspace VMs stay Gondolin QEMU VMs. Deployed runtime backends and pipeline build backends are selectable per hob and switchable per version.
- Build isolation follows the runtime choice: VM hobs build in Gondolin VMs; container and Wasm hobs build in rootless Podman build containers.
- The host never executes hob code itself: no builds, no container builds, no handler code in the host process except the shared policy/proxy logic. Build commands run inside a sandbox (VM or build container).
- Network and secrets stay host-owned capabilities:
  - egress allowlist/private/port rules, secret placeholder substitution/refusal, OpenRouter interception and blocked-egress logging live in one host policy module;
  - guests only see `GONDOLIN_SECRET_*` style placeholders and never real secret values;
  - real values are only inserted by the host for allowed hosts/headers over HTTPS.

## Decisions

| Topic | Decision |
|---|---|
| Runtime selector | Optional per hob in `hobwork.json`, switchable per version: `vm` (default), `wasm`, `container`. |
| Entrypoint config | One Hobwork config, `hobwork.json` (already read/schema-validated/JSONC). Fields for `runtime`, optional `entrypoint`/`port`/`health`/`scripts`; auto-detect defaults from language manifests when unambiguous. Do not stuff Hobwork fields into `package.json`/`pyproject.toml`/`Cargo.toml` (Go has nowhere to put them anyway). |
| App shape | Standard app mode: normal process listening on a port (or runtime-provided socket) and speaking ordinary HTTP; host reverse-proxies and injects env/CA/secrets. Existing handler-template mode stays as an optional adapter speaking the existing `/ready` + `POST /invoke` JSON protocol. |
| VMs | Language-agnostic entrypoint; Gondolin runs everything. The MITM CA mechanism is shared. VM hobs build in Gondolin pipeline VMs. |
| Containers | Rootless Podman only. Stock app image/artifact and/or image built with rootless Podman/buildah from the repo `Containerfile` (RUN steps are build containers, never host processes). Network guard replicates Gondolin's transparent network/TLS interception with a CA certificate injected into standard trust stores; no direct network in the container. |
| Build backend | VM hobs: Gondolin pipeline VM. Container and Wasm hobs: fresh rootless Podman build container(s) on the host using pinned Hobwork builder images for install/typecheck/lint/test/build. Host orchestrates `podman` but never runs build commands itself. Rootless Podman is therefore required for container/Wasm hobs (not for VM hobs). |
| Build images | Pinned Hobwork OCI builder image(s) built from repo `images/`, sharing the platform package set/toolchains (`jco`/`componentize-js`, Rust + `wasm32-wasip2`, Go/TinyGo, Python/uv/`componentize-py`), loaded into rootless Podman storage. Builder image includes base platform deps; extra deps come from registry with lockfile/frozen-install protections where supported. |
| Workspace dev | Workspaces are Gondolin VMs. Canonical build/test for container/Wasm hobs runs in the same builder container via a host-side build service invoked through `hobwork build`/`hobwork test` (checkout bind-mounted, host never reads/executes files). Runtime verification is via branch previews. |
| Wasm runtime | Rust native sidecar program in the repo (like `relay/`, vendored/built per platform) embedding `wasmtime`, `wasmtime-wasi`, `wasmtime-wasi-http` crates. Not pure-JS jco, not the `wasmtime serve` CLI, not Go/wazero. |
| Wasm guest | Components target the Component Model / WASI Preview 2 (`wasi:http/proxy` world). Build with jco/componentize-js (TS/JS) or native toolchains (Rust `wasm32-wasip2`, TinyGo `-target wasip2`, Python `componentize-py`). WASI Preview 1/core modules are legacy and not a target. |
| Go | Go is supported as a guest/handler language via TinyGo (`-target=wasip2`, `wasi:http`), not as the sidecar runtime. The pinned builder image ships TinyGo and Go; it does not include componentize-go. Wazero has no Component Model/WASI P2. |
| Secrets/network for containers | Replicate Gondolin: host owns CA key, certificate only is injected into container trust stores (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, system bundle); traffic terminates in host MITM/egress policy. No app-specific `/v1/fetch` requirement. |
| Host docs | Canonical docs live with the host release and are mounted read-only into workspaces (e.g. `/opt/hobwork/docs`), plus exposed via MCP instructions/help and `hobwork` CLI. Template `AGENTS.md` is short and points there. Existing hobs get current docs without rewriting their repos. |

## Entrypoint and app modes

### Config

`hobwork.json` holds all Hobwork orchestration config: routes/crons/webhooks/triggers, egress, secrets hosts, icons, and runtime/entrypoint/build settings. Example:

```jsonc
{
  "runtime": "vm", // "vm" | "wasm" | "container"
  "mode": "app",   // "app" (standard HTTP server) | "handler" (existing invoke protocol)
  "entrypoint": "dist/server.js", // path/argv; optional if auto-detected
  "port": 3000,
  "health": "/healthz",
  "scripts": {
    "build": "npm run build",
    "test": "npm test",
    "typecheck": "tsc --noEmit",
    "lint": "oxlint"
  }
}
```

Auto-detection defaults (overridable):

- Node `package.json`: `bin`, `main`, `scripts.start`/`build`/`test`.
- Rust `Cargo.toml`: binary target/`src/main.rs` → `target/release/<pkg>`; `cargo build`/`test`.
- Go `go.mod`: conventional `package main`/`cmd/<name>`; `go build`/`go test`.
- Python `pyproject.toml`: `[project.scripts]`/`__main__`; `uv`/`pip`/`pytest` conventions.

Auto-detection is a convenience, not a guarantee: an explicit `entrypoint`/`scripts` in `hobwork.json` always wins. Handler entries in `hobwork.json` stay as they are; the entrypoint dispatches them by name/path.

### App mode (off-the-shelf)

- Entrypoint is an ordinary HTTP server. It binds `$HOBWORK_PORT`/configured port (or `HOBWORK_SOCKET` when the runtime provides a Unix socket) and is reachable by the host.
- The host reverse-proxies the hob's app origin to it and enforces Hobwork's origin/session rules outside the app.
- App mode serves its own HTTP routes. Hobwork handler entries (`routes`, `crons`, `webhooks`, `triggers`) are handler-mode only; validation rejects them in app mode. Host-level static mounts, uploads, app links, theme/icons and UI assets still work on the app origin.
- Secrets arrive as normal env vars containing placeholders; the app sends them in headers to bound hosts over HTTPS and the host substitutes real values. Outside Hobwork the same app gets real env vars and runs unchanged.
- Persistent app data uses a per-hob mounted `/data` directory in VM and container app mode (`HOBWORK_DATA_DIR=/data`); apps can use their own SQLite/files there. Wasm components have no filesystem or `/data`. The host-managed hob DB remains for handler/SDK hobs; handler mode uses `ctx.db`/`ctx.files`.

### Handler mode (existing template)

- The TS handler template keeps its current model: routes/crons/webhooks/triggers point to handler files; the host sends `InvokeRequest` JSON and receives `InvokeResult` JSON.
- The TS SDK/runner becomes an entrypoint adapter implementing the same runner contract; it is not platform-required.
- Other handler languages can implement the same JSON protocol and `ctx` over `http://hobwork.internal/v1/*` (translated over the runtime transport). `ctx.fetch`/capabilities are optional SDK surface; standard apps don't need them.
- Host/runner protocol becomes versioned/additive because built entrypoints can outlive host upgrades.

## Shared host security and network policy

Extract/reuse one host-side policy layer used by all backends:

- egress allowlist (`egress.ts`), private target rules (`HOBWORK_PRIVATE_EGRESS`), port/address checks, DNS/private IP checks;
- secret placeholder guard/filler (`secretGuard`, `secretFiller`), https-only rule, allowed headers/hosts;
- OpenRouter interceptor and AI limits;
- blocked-egress/secret-refusal logging;
- `hobwork.internal` handler binding per hob/version/branch.

Backend specifics:

### VM (`runtime: "vm"`, default)

- Gondolin is the VM and network stack.
- Host starts the configured entrypoint in the guest instead of hardcoding `node runner/main.ts`. In handler mode the runner is mounted from the SDK image; in app mode the host starts the app server.
- Gondolin CA/MITM and policy hooks are shared with the other backends.
- Workspace/pipeline VMs remain Gondolin; image gets toolchains needed by supported languages/builds.

### Container (`runtime: "container"`)

- Rootless Podman, daemonless, user namespaces only. Refuses rootful Docker/Podman sockets. Linux-first; macOS requires `podman machine` (documented limitation).
- Image strategy:
  - stock runtime image + read-only build artifact (`dist/` mounted at `/app`) when the repo has no `Containerfile`; or
  - with a committed `Containerfile`/`Dockerfile`, rootless `podman build` runs in the guard network namespace with the candidate checkout as its only build context and restricted registry egress, and the resulting image is stored in rootless Podman storage keyed by tree. Build commands never run on the host; `RUN` steps execute in the build container.
- Runtime topology:
  - pod with no external network (`--network=none`); stock app container + Hobwork network/ingress guard in a shared network namespace;
  - guard provides loopback proxy forwarding to host over Unix socket, local DNS inside the pod namespace, and the ingress Unix socket; `HOBWORK_CONTAINER_TRANSPARENT=1` optionally adds a netfilter redirect inside the pod's user+net namespace for programs that ignore proxy variables, falling back to standard `HTTP_PROXY`/`HTTPS_PROXY` where unsupported;
  - ingress/control via host Unix socket bridge/mounted UDS instead of publishing TCP ports;
  - CA certificate injected into standard trust stores/env the same way Gondolin's init script does; CA key stays on host; host terminates TLS and applies policy;
  - secrets only as env placeholders.
- Isolation: `--cap-drop=ALL` except what the guard/userns needs, `--security-opt=no-new-privileges`, default seccomp, read-only rootfs + tmpfs `/tmp`, build/data mounts scoped per hob, `--pids-limit`, memory/CPU via delegated cgroup v2 under the shared guest CPU ceiling (probe and fail clearly like CPU quota for VMs).
- Lifecycle: 0/1 per hob/preview, idle timeout, max lifetime, drain on deploy, kill via `podman rm -f`; `/ready`/health via app HTTP; logs captured; budget accounting includes app + guard; auto-revert on failed start; previews work like main.
- App compatibility: no Hobwork SDK or protocol needed; standard HTTP clients that respect proxy env or transparent redirect work.

### Wasm (`runtime: "wasm"`)

- Rust sidecar program in `wasm-runtime/` (pinned `Cargo.lock` against `wasmtime` + `wasmtime-wasi` + `wasmtime-wasi-http`; built in CI for Linux x86_64; optional at runtime like the guest image: hosts without the binary report Wasm unavailable and the VM backend still works).
- Host keeps one shared sidecar process for all Wasm runtime/preview guests, starting it with the first and stopping it when the last stops. Guests are added/removed over an authenticated control Unix socket; each guest gets its own HTTP Unix socket, policy bridge, store and limits, and shares one Wasmtime engine and epoch ticker. Sidecar:
  - instantiates a component implementing `wasi:http/proxy` (or equivalent `wasi:http/incoming-handler` export with `wasi:http/outgoing-handler` import);
  - calls guest with serialized request; provides guest outgoing HTTP via host bridge over UDS so host policy/TLS/secret filling/`hobwork.internal` lives in Node;
  - enables component async, Clocks/Random/Stdio, no filesystem preopens/sockets/env except placeholders;
  - sets per-store `StoreLimits` (maps `resources.runtime.memoryMb`), fuel and wall invoke timeout, and an in-process weighted CPU scheduler using epoch async yields, where `cpus` is a weight and a guest can burst to a whole core; no guest threads, and a guest's share is at most 1 vCPU. On hosts with cgroup v2 the sidecar shares the guest CPU ceiling with the weight of its guests; the host scheduler still reserves each guest's resources;
  - precompiles/deserializes component. Both modes use one persistent instance per guest serialized behind a mutex, dropped after a trap or protocol error so the next request starts fresh. Guest output is framed per instance and log lines are attributed per invocation. Stopping an instance cancels its guest and drops its store; stopping the last stops the sidecar.
- Build:
  - rootless Podman builder container uses jco/componentize-js for TS/JS, or language toolchains for Rust (`Cargo.lock`, `wasm32-wasip2`), Go (`go.sum`, TinyGo `-target=wasip2`) and Python (`componentize-py`, requires `scripts.build`), and emits `dist/*.wasm`; Wasm builds never use the VM pipeline path;
  - template single `hobwork.json` runtime selector drives handler build target (no separate template);
  - build output is stored and locked by git tree; pipeline validates component imports/exports (no filesystem/socket imports, only allowed WASI interfaces).
- No MITM cert inside the component: Wasm has no ambient network; host `wasi:http` import sees logical requests before TLS, fills secrets and fetches upstream.
- Top-level eval caveat: ComponentizeJS/Wizer evaluates module top-level at build time, so handler modules are side-effect-free at module top (errors become build errors; the runtime startup check still catches instantiation traps).
- Handler language support is independent of the sidecar: any language producing a WASI P2 component with `wasi:http` works; this also gives a clean language-neutral contract for handler mode.

## Build and dev workflows

Build backends follow runtime backends:

| Hob runtime | Pipeline build | Dev/test |
|---|---|---|
| `vm` | Fresh Gondolin pipeline VM | Workspace Gondolin VM |
| `container` | Fresh rootless Podman build container(s) on host | `hobwork build`/`test` via host rootless Podman builder + branch previews |
| `wasm` | Fresh rootless Podman build container(s) on host | Same builder service with Wasm builder image/toolchains + branch previews |

### Pipeline builds

- Pipeline orchestration (validate `hobwork.json`, install, typecheck/lint/test, build, migration dry run, merge, deploy, cleanup) is shared across backends. Command execution backend is chosen from the candidate's `runtime`.
- **VM hobs** use a fresh Gondolin pipeline VM with the candidate checkout mounted and copied build output. Steps use configured or auto-detected `install`/`typecheck`/`lint`/`test`/`build` commands (`scripts` overrides in `hobwork.json`) rather than hardcoded pnpm-only steps.
- **Container and Wasm hobs** run pipeline command steps in a fresh rootless Podman **build container** on the host:
  - pinned Hobwork builder image contains the platform package set and language toolchains (Node/pnpm/Vite, `jco`/`componentize-js`, Rust + `wasm32-wasip2`, Go/TinyGo, Python/uv/`componentize-py`);
  - candidate checkout is a temporary host-side clone mounted into the build container (same pattern as pipeline VM); host never inspects/executes files with host tools;
  - output streams line-by-line into pipeline logs/HeadTail output; step statuses/failures look the same as VM pipeline;
  - builder container gets only restricted build egress needed for package installs (npm/crates.io/Go proxy/PyPI) through the host network policy; Node keeps its pnpm protections (frozen lockfile, minimum release age, `allowBuilds`, `.npmrc`/pnpmfile checks), while Rust requires `Cargo.lock`/`--locked`, Go verifies `go.sum`/`-mod=readonly`, and Python uses `requirements.txt` with pip or a `scripts.install` override (minimum-release-age and install-script allowlist rules are pnpm-specific);
  - container is stopped and removed before the host copies artifacts (`dist/`, `.wasm`) into `data/builds` with no-symlink and size-limit rules, so build code cannot change outputs during copy;
  - rootless Podman is required for these builds; without it container/Wasm pipeline/builds report a clear error while VM hobs remain unaffected. macOS needs `podman machine` (documented).
  - **Container hobs:** with a `Containerfile`, rootless Podman/buildah builds the OCI/docker image from the candidate checkout; `RUN` steps execute in build containers under restricted network, with no host mounts/privileged mode, and only allowed build context. The image is stored in rootless Podman storage keyed by git tree and loaded for preview/deploy; cleanup mirrors build cleanup. Stock-runtime-image-plus-artifact remains supported where no Containerfile is needed.
  - **Wasm hobs:** the build container produces `dist/*.wasm` component(s); pipeline validates component exports/imports (allowed WASI interfaces only, `wasi:http/proxy` contract). No VM is needed for a Wasm pipeline build.
  - Migration dry run and DB work use the shared migration mechanism (independent of the build container).
- Builder image(s) are built from repo `images/` and shipped/pinned with the host release; updating platform packages/toolchains is an image update. Artifact kinds:
  - VM/handler: `dist/` bundle/entrypoint + optional build files;
  - container: `dist` artifact for the stock runtime image, or `image-ref` metadata for a Containerfile image keyed by git tree;
  - Wasm: component file(s) in `dist/`.
- Build storage/cleanup/preview/deploy are keyed by tree; restore reuses builds/images; old-build cleanup keeps newest versions; image cleanup mirrors build cleanup. Merge queue, auto-revert and deploy drain/swap work for all runtimes.

### Workspace/agent dev loop

- Workspace VMs are Gondolin per branch with checkout at `/workspace`, git tools and the quick toolchain (Node/pnpm, Python 3 with pip, Go, Rust/Cargo) for editing and native unit tests.
- For container and Wasm hobs, canonical build/test commands run in the same pinned builder container as the pipeline through a host-side build service exposed to the workspace as `hobwork build` / `hobwork test` (CLI/broker internal API):
  - host rootless Podman starts a builder container with the workspace checkout bind-mounted (host never reads/executes files; mount scoped to checkout, outputs/caches in container/tmpfs; removed after command);
  - uses the same builder image, egress rules, and Node install protections as the pipeline, so uncommitted changes get tested in the canonical environment;
  - avoids duplicating every language toolchain into the workspace guest image and avoids requiring nested Podman inside Gondolin; if a toolchain exists in the workspace (e.g. Node), fast unit tests can still run natively.
- Runtime behavior (`wasm` sidecar or `container` Podman) for a branch is verified through branch previews after commit (existing preview flow) plus `invoke`/logs; previews build from the branch commit with the same build backend and run on that branch's runtime backend.
- MCP tools/`hobwork` CLI report runtime/build backend errors clearly (missing podman, missing builder image, failed step).

## Documentation and migration for hobs

- Canonical evolving docs live with the host release (not in each hob repo):
  - mount a read-only help/docs directory into workspaces (e.g. `/opt/hobwork/docs`), containing language-agnostic setup, runtime backend guides (VM/container/Wasm), build workflow, secrets/network, limitations, examples;
  - expose `hobwork docs` as an agent-facing skill + offline CLI: ship a host-provided `SKILL.md`-style skill file (installed/mounted for workspace agents) whose description tells agents when to use it, and CLI `hobwork docs search "<query>"` / `hobwork docs retrieve <id>` (plus list/categories) backed by local, offline, token-efficient guides; agents can also run it over bash/SSH;
  - MCP initialize instructions/tool descriptions point to the mounted docs/skill and `hobwork docs`;
  - template `AGENTS.md` is short and stable, pointing to `/opt/hobwork/docs` for current platform rules while keeping repo-specific guidance.
- **Design reference for `hobwork docs`: GoogleChrome/modern-web-guidance** (“Modern Web Guidance” skill). The docs design borrowed its patterns from that project's `SKILL.md`, README and CLI:
  - a skill file with a clear trigger/non-trigger description (mandatory before relevant tasks), concise workflow (search → retrieve → verify), and a short guide catalog;
  - offline, zero-network local search (`search` / `retrieve` / list categories) with stable guide IDs and a skill/guide version hash to detect stale docs; guides are token-efficient and task-scoped;
  - guides grouped by discipline/category (for us: runtime selection, VM/container/Wasm setup, app vs handler mode, build/dev workflow, secrets/network, files/data, UI, MCP tools, migrations), with explicit limitations and examples.
  - This is an internal design reference only; Hobwork does not recommend or install Modern Web Guidance for users.
- New hobs get the updated template file; existing hobs get current docs immediately via the host mount + MCP/CLI pointers without silently rewriting their repos. Hobwork does not rewrite existing repos automatically; template/doc sync is manual and optional.
- Runtime-specific docs cover how to opt into `runtime: "wasm"`/`"container"`, entrypoint auto-detection, build/test commands, app vs handler mode, and migration back to VM.

## Completed work

### Language-agnostic VMs

- `hobwork.json` fields (`runtime`, `mode`, `entrypoint`, `port`, `health`, `scripts`) are schema-validated and read by the host; explicit scripts override detected language commands.
- VM runtime starts arbitrary entrypoints in app or handler mode, with port transport, protocol versioning, health/ready, logs, lifecycle/drain/auto-revert and previews.
- Pipeline and workspace build/test/install steps use a command-execution backend seam; VM hobs use Gondolin pipeline VMs and the guest image includes Node/pnpm, Python 3 with pip, Go and Rust/Cargo.
- The TS handler runner is the default handler entrypoint; custom non-Node handler entrypoints speak the same `/ready` + `/invoke` protocol. Tests cover language planning, app-mode proxying, handler invocation and token handling, and the Python app/handler VM fixtures (`server/src/runtime/python.vm.test.ts`, gated by `HOBWORK_VM_TESTS=1`).

### Container runtime (rootless Podman)

- Container runtime backend behind the runtime seam: lifecycle, ready, logs, timeouts, limits, cleanup, previews, budget and auto-revert. Pods and build steps run in weighted Podman cgroups under the shared guest CPU slice, sharing its ceiling with VMs and Wasm guests.
- Network guard/ingress bridge and shared host policy wiring (MITM CA injection, secret filling/refusal, egress/private rules, internal API) matching Gondolin behavior.
- Rootless Podman build backend with pinned images from `images/container/` (`hobwork-builder`, `hobwork-runtime`, `hobwork-guard`), a fresh builder pod per pipeline run or workspace build, restricted registry egress, artifact copy after stop, Containerfile image builds, and artifact/image storage keyed by tree with cleanup and preview/deploy wiring.
- Host-side workspace build service (`hobwork build`/`hobwork test`) using the same builder image and mounting the workspace checkout.
- Unit and fake-Podman tests cover runtime/build orchestration and request shapes; live rootless Podman integration tests run with `HOBWORK_PODMAN_TESTS=1` and the pinned images.

### Wasm runtime

- Rust Wasmtime sidecar in `wasm-runtime/` (pinned `Cargo.lock`, CI builds for Linux x86_64) and host runtime backend behind the seam: lifecycle, ready, logs, timeouts, limits, previews and auto-revert.
- Wasm build integration on the rootless Podman builder backend: `jco`/`componentize-js` in the platform set, Rust (`wasm32-wasip2`), TinyGo and Python/`componentize-py` toolchains pinned in `images/container/builder.Containerfile`, runtime selector in `hobworkViteConfig()` / generic build config, `dist/*.wasm` component validation and artifact storage/cleanup. Wasm hobs never use the VM build path.
- Host policy bridge for `wasi:http` including secrets/egress/interception/`hobwork.internal`; component export/import checks.
- Host-side Wasm tests cover component invocation, DB/logs/files via the internal API, egress and secret substitution, CPU/memory/timeout limits, instance lifetime, previews and auto-revert; TS/JS Vite component builds and language build plans are unit-tested; Rust/Go/Python Wasm build plans, pinned builder toolchains, pipeline builds, sidecar deploys and handler invocations (logs, secrets, HTTPS/egress policy, errors, stdout, fresh-store reset) are covered end-to-end by the gated `HOBWORK_PODMAN_TESTS=1` integration suite (`server/src/container/wasm.integration.test.ts`).

### Docs and templates

- Host corpus under `docs/host/` with stable ids/categories and `title`/`description`/`category` frontmatter covers runtime selection/switching (`runtime`), modes, entrypoints/auto-detection, VM/container/Wasm runtimes, builds, workflow, secrets/network, data/files/migrations, handlers, tools/CLI, UI and troubleshooting, plus the host-provided `SKILL.md` (trigger/non-trigger description and search → retrieve → verify workflow). The directory is mounted directly at `/opt/hobwork/docs`.
- `hobwork docs` is offline (`packages/sdk/src/cli/docs.ts`): `list [category]`, `categories`, `search "<query>"`, `retrieve <id[,id]>`, `skill`, and `version` (12-char SHA-256 corpus hash over guides+SKILL and guide count). Tests in `packages/sdk/test/docs.test.ts` cover the CLI plus corpus schema (unique ids/categories, frontmatter, valid internal links and commands, skill/catalog consistency, no design-reference mention).
- MCP initialize instructions and `bash`/`read_file`/`create_hob`/`merge` tool descriptions point at `/opt/hobwork/docs/SKILL.md` and `hobwork docs`, note that current mounted docs supersede stale repo notes, and mention `hobwork build`/`hobwork test`.
- `templates/project/AGENTS.md` is short/stable and points to the mounted docs/CLI while keeping repo-specific layout/workflow notes; `templates/project/hobwork.json` documents the `runtime`/`mode` selector. Existing hobs get current docs immediately through the mount and MCP/CLI pointers without repo rewrites; template doc sync stays optional/manual.
- `docs/architecture.md`, the plan, README files and architecture host-docs/Python/build/runtime descriptions were aligned with the implemented behavior.

## Tested behavior and guarantees

- Existing hobs and TS template continue to work on `runtime: "vm"` with no changes; VM hobs continue to build in Gondolin VMs.
- A standard non-Node app (e.g. Go/Rust/Python HTTP server in repo) runs as a hob on VM and container without Hobwork SDK code; outside Hobwork it runs with normal env.
- Container and Wasm hobs run all pipeline build/test steps in rootless Podman build containers (no VM build path); agents can run canonical build/test for uncommitted changes via the workspace build service.
- Runtime selector is switchable per version (merge a config change between vm/container/wasm) with builds/deploys/previews/auto-revert correctly keyed.
- Secrets never accessible in any guest; placeholder substitution/refusal works identically across VM, container and Wasm.
- Egress allowlist/private/port rules, blocked-egress logging, OpenRouter interception work across all backends; container/Wasm cannot bypass.
- Resource limits/timeouts kill runaway handlers; logs/invocations/errors captured; host never runs hob code/builds except inside an allowed sandbox VM or build container.
- Container backend runs rootless only; Wasm host tests run without KVM/HVF where possible; docs are available to agents in existing hobs.

## Limitations

- Container and Wasm hobs require rootless Podman; on macOS this needs a running `podman machine`. Transparent netfilter redirect (`HOBWORK_CONTAINER_TRANSPARENT=1`) is optional and falls back to proxy environment variables when the pod network namespace does not support it.
- Builder images are pinned in `images/container/` and built with `images/container/build.sh`; base image pulls and package installs pass through the host build proxy with restricted registry egress. pnpm-specific protections (minimum release age and `allowBuilds`) apply to Node; Rust, Go and Python rely on committed lockfiles/requirements and the restricted registry egress.
- Workspace `hobwork build`/`hobwork test` plans commands from the committed branch head and mounts the workspace checkout read-write; uncommitted `hobwork.json` or manifest changes need a commit before they change the plan.
- Wasm handler and app modes use one persistent instance per guest (serialized requests), with no filesystem or `/data`; all Wasm guests share one sidecar process with per-guest `StoreLimits`, CPU shares, fuel/epoch limits and policy bridges. ComponentizeJS evaluates module top-level code at build time, so handler modules keep top-level code side-effect-free. Hosts without the sidecar report `RuntimeUnavailable` for Wasm while VM/container keep working.
- App mode serves ordinary HTTP and cannot declare handler entries (`routes`, `crons`, `webhooks`, `triggers`). It runs behind the host app-origin session and CSP proxy, has persistent `/data` only on VM and container (not Wasm), and keeps its own login/cookies inside the host-owned origin.
