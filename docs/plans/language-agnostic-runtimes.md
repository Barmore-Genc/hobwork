# Language-agnostic hobs and runtime backends

Status: proposed, not yet implemented. This file records the decisions made while planning so the work can be split across agents without losing context.

## Goal and principles

- A hob should be a normal app in a normal repo. It should run outside Hobwork with ordinary env vars and config, and an off-the-shelf app should be addable to Hobwork with as little Hobwork-specific code as possible.
- Hobwork capabilities (`ctx.db`, `ctx.files`, devices, Home Assistant, mail, browser, the handler-style `ctx`) remain available through language SDKs for hobs that want them, but are optional. An app that uses its own SQLite/files and normal env vars works too.
- Dev workspace and pipeline VMs stay Gondolin QEMU VMs. Only the deployed runtime backend becomes selectable per hob and switchable per version.
- The host never executes hob code itself: no builds, no container builds, no handler code in the host process except the shared policy/proxy logic.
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
| VMs | Language-agnostic entrypoint; Gondolin still runs everything. Existing MITM CA mechanism stays. |
| Containers | Rootless Podman only. Stock app image/artifact and/or image built inside the pipeline VM (never on host). Network guard replicates Gondolin's transparent network/TLS interception with a CA certificate injected into standard trust stores; no direct network in the container. |
| Wasm runtime | Rust native sidecar program in the repo (like `relay/`, vendored/built per platform) embedding `wasmtime`, `wasmtime-wasi`, `wasmtime-wasi-http` crates. Not pure-JS jco, not the `wasmtime serve` CLI, not Go/wazero. |
| Wasm guest | Components target the Component Model / WASI Preview 2 (`wasi:http/proxy` world). Build with jco/componentize-js (TS/JS) or native toolchains (Rust `wasm32-wasip2`, TinyGo `-target wasip2`, componentize-go, etc.). WASI Preview 1/core modules are legacy and not a target. |
| Go | Go is supported as a guest/handler language via TinyGo or componentize-go + `wasihttp`, not as the sidecar runtime. Wazero has no Component Model/WASI P2. |
| Secrets/network for containers | Replicate Gondolin: host owns CA key, certificate only is injected into container trust stores (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, system bundle); traffic terminates in host MITM/egress policy. No app-specific `/v1/fetch` requirement. |
| Host docs | Canonical docs live with the host release and are mounted read-only into workspaces (e.g. `/opt/hobwork/docs`), plus exposed via MCP instructions/help and `hobwork` CLI. Template `AGENTS.md` gets shorter and points there. Existing hobs get current docs without rewriting their repos. |

## Entrypoint and app modes

### Config

`hobwork.json` keeps all Hobwork orchestration config: routes/crons/webhooks/triggers, egress, secrets hosts, icons, and now runtime/entrypoint/build settings. Example:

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
- Crons/webhooks/triggers can target configured HTTP endpoints/methods or commands; they do not require Hobwork SDK code.
- Secrets arrive as normal env vars containing placeholders; the app sends them in headers to bound hosts over HTTPS and the host substitutes real values. Outside Hobwork the same app gets real env vars and runs unchanged.
- Persistent app data uses a per-hob mounted data directory; apps can use their own SQLite/files there. The host-managed hob DB remains for handler/SDK hobs.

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

- Gondolin stays as the VM and network stack.
- Host starts the configured entrypoint in the guest instead of hardcoding `node runner/main.ts`. In handler mode the runner is mounted as today or shipped via the SDK image; in app mode the host starts the app server.
- Same Gondolin CA/MITM and policy hooks as today.
- Workspace/pipeline VMs remain Gondolin; image gets toolchains needed by supported languages/builds.

### Container (`runtime: "container"`)

- Rootless Podman, daemonless, user namespaces only. Refuse rootful Docker/Podman sockets. Linux-first; macOS requires `podman machine` (documented limitation).
- Image strategy (spike decides):
  1. stock runtime image + read-only mounted build artifact; or
  2. repo `Containerfile` built inside the Gondolin pipeline VM with rootless podman/buildah, exported OCI/docker archive, loaded into host rootless podman storage.
  - Never run `podman build` on the host: `RUN` steps are hob code.
- Runtime topology:
  - pod with no external network (`--network=none`); stock app container + Hobwork network/ingress guard in a shared network namespace;
  - guard provides loopback proxy forwarding to host over Unix socket, local DNS inside the pod namespace, optional transparent TCP redirect via netfilter in the pod's user+net namespace (spike validates; fallback is standard `HTTP_PROXY`/`HTTPS_PROXY`);
  - ingress/control via host Unix socket bridge/mounted UDS instead of publishing TCP ports where possible;
  - CA certificate injected into standard trust stores/env the same way Gondolin's init script does; CA key stays on host; host terminates TLS and applies policy;
  - secrets only as env placeholders.
- Isolation: `--cap-drop=ALL` except what the guard/userns needs, `--security-opt=no-new-privileges`, default seccomp, read-only rootfs + tmpfs `/tmp`, build/data mounts scoped per hob, `--pids-limit`, memory/CPU via delegated cgroup v2 (probe and fail clearly like CPU quota for VMs).
- Lifecycle: 0/1 per hob/preview, idle timeout, max lifetime, drain on deploy, kill via `podman rm -f`; `/ready`/health via app HTTP; logs captured; budget accounting includes app + guard; auto-revert on failed start; previews work like main.
- App compatibility: no Hobwork SDK or protocol needed; standard HTTP clients that respect proxy env or transparent redirect work.

### Wasm (`runtime: "wasm"`)

- Rust sidecar program (new crate in repo; pinned `Cargo.lock` against `wasmtime` + `wasmtime-wasi` + `wasmtime-wasi-http`; built in CI for Linux x86_64 and macOS arm64/x86_64; optional at runtime like guest image: hosts without binary report Wasm unavailable and VM backend still works).
- Host spawns a sidecar per runtime instance and talks framed JSON/HTTP over Unix socket/stdio. Sidecar:
  - instantiates a component implementing `wasi:http/proxy` (or equivalent `wasi:http/incoming-handler` export with `wasi:http/outgoing-handler` import);
  - calls guest with serialized request; provides guest outgoing HTTP via host bridge over UDS so host policy/TLS/secret filling/`hobwork.internal` lives in Node;
  - enables component async, Clocks/Random/Stdio, no filesystem preopens/sockets/env except placeholders;
  - sets `StoreLimits` (map `resources.runtime.memoryMb` sensibly), epoch/fuel CPU limits, no threads; host also kills process on timeout;
  - precompiles/deserializes component; instance lifetime/concurrency (long-lived instance vs warm pool/fresh instance per invocation, log attribution) decided by spike.
- Build:
  - pipeline VM uses jco/componentize-js (added to platform set/image) for TS/JS, or language toolchains for Rust/Go/etc.; build emits `dist/*.wasm` component;
  - template single `hobwork.json` runtime selector drives handler build target (no separate template);
  - build output stored/locked by git tree as today; pipeline validates component imports/exports (no filesystem/socket imports, only allowed WASI interfaces).
- No MITM cert inside the component: Wasm has no ambient network; host `wasi:http` import sees logical requests before TLS, fills secrets and fetches upstream.
- Top-level eval caveat: ComponentizeJS/Wizer evaluates module top-level at build time; document and keep handlers side-effect-free at module top (errors become build errors; runtime startup check still catches instantiation traps).
- Handler language support is independent of the sidecar: any language producing a WASI P2 component with `wasi:http` works; this also gives a clean language-neutral contract for handler mode.

## Build and dev workflows

### Pipeline/build

- Pipeline still runs in a fresh Gondolin VM. Replace hardcoded pnpm-only steps with template/config-derived or auto-detected `install`/`typecheck`/`lint`/`test`/`build` commands (with `scripts` overrides in `hobwork.json`).
- Keep existing npm safety rules (frozen lockfile, minimumReleaseAge, install-script allowBuilds, pnpmfile/.npmrc refusals) when package.json/pnpm is present. Add analogous install safety/lockfile enforcement for other ecosystems as they are supported (Rust/Go/Python).
- Artifact kinds:
  - VM/handler: existing `dist/` bundle/entrypoint + optional build files;
  - container: artifact + optional OCI image tar built inside pipeline VM, keyed by git tree;
  - Wasm: component file(s) in `dist/`, declared/validated entrypoint.
- Build storage/cleanup/preview/deploy keying by tree stays; restore reuses builds; old builds cleanup keeps newest versions; image cleanup mirrors build cleanup.
- Migrations dry-run, merge queue, auto-revert, deploy drain/swap work for all runtimes (runtime availability error if backend binary/engine missing).

### Workspace/agent dev loop

- Workspace remains a Gondolin VM with elected toolchains in the guest image/platform set so agents can run language-native typecheck/lint/test/build (Vitest/cargo test/go test/pytest) for fast feedback; tests don't need to run inside Wasm/container.
- Wasm builds run in workspace via jco/componentize-js or native toolchain; wasmtime/jco CLI available in guest for local component smoke tests.
- Container builds (`Containerfile`) run in pipeline VMs and can be tested in branch previews; workspace may get nested rootless podman/buildah if spike confirms it works, otherwise container image verification happens through previews/pipeline.
- Branch previews use the same backend as the branch's config; agents can invoke previews/run routes and inspect logs before merge.
- Add a small `hobwork` CLI surface if useful (e.g. build/preview/doc lookup) and ensure MCP tools report runtime backend/entrypoint errors clearly.

## Documentation and migration for hobs

- Canonical evolving docs live with the host release (not in each hob repo):
  - mount a read-only help/docs directory into workspaces (e.g. `/opt/hobwork/docs`), containing language-agnostic setup, runtime backend guides (VM/container/Wasm), build workflow, secrets/network, limitations, examples;
  - MCP initialize instructions/tool descriptions point to the mounted docs and add a docs/help lookup (MCP resource/tool or `hobwork docs <topic>` CLI via bash/SSH);
  - template `AGENTS.md` stays short and stable, pointing to `/opt/hobwork/docs` for current platform rules while keeping repo-specific guidance.
- New hobs get the updated template file; existing hobs get current docs immediately via the host mount + MCP/CLI pointers, without silently rewriting their repos. Optionally offer an explicit template-doc update/merge tool later, not required for correctness.
- Runtime-specific docs cover how to opt into `runtime: "wasm"`/`"container"`, entrypoint auto-detection, build/test commands, app vs handler mode, and migration back to VM.

## Work packages and agent orchestration

Run sequentially; each agent starts by reading this plan and relevant architecture docs, commits small checkpoints, and keeps the full test suite green.

### Agent 1: Language-agnostic VMs

- Design/implement `hobwork.json` fields (`runtime`, `mode`, `entrypoint`, `port`, `health`, `scripts`) + schema + validation + config reading on host.
- Make VM runtime start arbitrary entrypoints (app mode + handler mode), transport port/UDS, protocol versioning, health/ready, logs, lifecycle/drain/auto-revert, previews.
- Generalize pipeline/workspace build/test/install steps and artifact handling; detect/auto-detect language manifests; add toolchains/entrypoint docs to guest image/platform set.
- Refactor TS handler runner into optional entrypoint adapter; implement Go/Rust/Python smoke entrypoints or fixtures if needed to prove language-agnostic VM.
- Tests: unit/integration using host test backend + VM tests for non-Node entrypoint, app mode proxy, handler mode, errors.
- Deliverable: VM backend can run standard apps and non-Node handlers; existing TS hobs keep working unchanged.

### Agent 2: Container runtime (rootless Podman)

- Spike rootless Podman on Linux: userns, cgroup v2 limits, pod network namespace with `--network=none`, loopback proxy + local DNS, transparent redirect (netfilter in pod netns) vs proxy-env fallback, UDS ingress/control, CA trust injection, nested pipeline-VM image build/export/load.
- Implement container runtime backend (lifecycle, ready, logs, timeouts, limits, cleanup, previews, budget, auto-revert) behind the runtime seam from Agent 1.
- Implement network guard/ingress bridge and shared host policy wiring (MITM CA injection/secret filling/egress/internal) matching Gondolin behavior.
- Implement pipeline image build inside Gondolin VM if Containerfile chosen; artifact/image keying/cleanup; workspace dev path.
- Tests: off-the-shelf sample app (e.g. Node or Go HTTP server with env secret + HTTPS call), egress/secret refusal, blocked direct network, timeout/kill, resource limits, deploy/preview/auto-revert.
- Deliverable: `runtime: "container"` works for stock apps with no Hobwork SDK.

### Agent 3: Wasm runtime

- Spike Rust Wasmtime sidecar + one componentized handler/entrypoint: startup/memory, concurrent invocations vs fresh instances, log attribution, timeout/kill, StoreLimits/epoch, `wasi:http` outgoing bridge, SDK/ctx compatibility, componentize build inside pipeline VM, platform set/image additions.
- Implement sidecar program (Rust crate, vendored/pinned, platform builds) and host runtime backend behind the seam; lifecycle/ready/logs/timeout/limits/previews/auto-revert.
- Implement build integration: jco/componentize-js in platform set/image, runtime selector in `hobworkViteConfig()`, dist `.wasm` component validation, artifact storage/cleanup.
- Implement host policy bridge for `wasi:http` including secrets/egress/interceptor/`hobwork.internal`; component export/import checks.
- Tests: run without KVM/HVF where host tests don't need VM; end-to-end component invocation, DB/logs/files via internal API, egress/secret substitution, infinite loop/memory limits, concurrent invocations/instance lifetime, previews/auto-revert.
- Deliverable: `runtime: "wasm"` works with the single template/hobwork.json selector and TS/JS component; other languages producing WASI P2 components can use the same sidecar.

### Agent 4 (or a few docs agents): Docs/templates/existing hobs

- Update `templates/project/AGENTS.md` to be short/stable + point to mounted host docs; update template files/hobwork.json defaults/examples for runtime selector, app vs handler mode, language examples.
- Write host-owned help docs (mounted `/opt/hobwork/docs`) and MCP instructions/tools + `hobwork docs` CLI.
- Update `docs/architecture.md`, `docs/` protocol/runtime docs, READMEs, migration notes, and templates for all three backends and build/dev workflows.
- Ensure existing hobs get current docs via mount/MCP without repo rewrites; document optional template sync.

## Testing and acceptance criteria

- Existing hobs and TS template continue to work on `runtime: "vm"` with no changes.
- A standard non-Node app (e.g. Go/Rust/Python HTTP server in repo) runs as a hob on VM and container without Hobwork SDK code; outside Hobwork it runs with normal env.
- Runtime selector is switchable per version (merge a config change between vm/container/wasm) with builds/deploys/previews/auto-revert correctly keyed.
- Secrets never accessible in any guest; placeholder substitution/refusal works identically across VM, container and Wasm.
- Egress allowlist/private/port rules, blocked-egress logging, OpenRouter interception work across all backends; container/Wasm cannot bypass.
- Resource limits/timeouts kill runaway handlers; logs/invocations/errors captured; host never runs hob code/builds except inside allowed sandbox/build VM.
- Container backend runs rootless only; Wasm host tests run without KVM where possible; docs available to agents in existing hobs.

## Open risks / spike items

- Rootless Podman transparent redirect/netfilter + local DNS inside pod netns; reliability across kernels and macOS podman machine.
- Building container images nested in Gondolin pipeline VM (rootless podman/buildah, registry egress/auth, image export/load).
- Wasm instance concurrency/lifetime and log attribution without Node `AsyncLocalStorage`; component startup/memory after Wizer; CI packaging of Rust sidecar and jco/componentize in guest image.
- Generic build/test/install safety for non-npm ecosystems; keeping pipeline install protections equally strong.
- App-mode auth/proxy semantics for arbitrary existing apps (host session vs app's own login) and persistent data directory layout.
