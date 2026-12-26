---
title: Builds and scripts
description: How pipeline and deploy builds choose install, typecheck, lint, test and build commands.
category: builds
---

# Builds and scripts

The pipeline runs `validate`, `install`, `typecheck`, `lint`, `test`, `build` and the migration dry run. Build backends follow the hob's runtime:

- `runtime: "vm"` (default): the candidate checkout runs in a fresh Gondolin pipeline VM per pipeline run; `dist/` is copied to host build storage after the VM stops.
- `runtime: "container"` and `runtime: "wasm"`: the candidate checkout runs in a fresh rootless Podman **builder container** on the host, using the pinned `hobwork-builder` image from `images/container/build.sh`. Wasm hobs never use the VM build path. The builder runs in a `--network=none` pod with the network guard, a read-only root filesystem, tmpfs `/tmp`, dropped capabilities, `no-new-privileges`, pids/memory/CPU limits and only the checkout, the copied icon renderer and no host secrets mounted. Host code never runs project build commands. The builder is stopped and removed before the host copies artifacts into `data/builds` with the existing no-symlink, size-limited copy rules.
- Build egress in builder containers goes through the host policy proxy. Only the package registries for the detected language (npm, crates.io, Go proxy, PyPI) are allowed; arbitrary egress is blocked and reported like runtime egress. The existing pnpm protections (`pnpm_config_minimum_release_age`, lockfile/frozen installs, `.npmrc`/pnpmfile checks) apply in the builder container too.

For a container or Wasm hob with no Podman, pipeline and deploy builds fail with an actionable error while VM hobs keep building in VMs. On macOS, start the Podman machine (`podman machine start`) and build the images with `images/container/build.sh` first.

The pinned `hobwork-builder` image contains Node 24/pnpm and the platform dependency set including `@bytecodealliance/jco` and `@bytecodealliance/componentize-js`, plus Rust with the `wasm32-wasip2` target, Go/TinyGo (`-target=wasip2`), Python 3/`uv`/`componentize-py`, git, bash, curl and clang/lld/gcompat for TinyGo. Versions are pinned in `images/container/builder.Containerfile`; update them with the image, not per build.

## Pipelines and artifacts

Commands are detected from the repository language manifest:

- Node (`package.json`): `pnpm run <script>`, with frozen pnpm installs when extra dependencies are present (`pnpm install --frozen-lockfile --ignore-pnpmfile`) and `pnpm-lock.yaml` required. With `runtime: "wasm"`, the same `hobworkViteConfig()` builds the UI unchanged and bundles the handler ES modules without Node externals into a `wasi:http/proxy` component at `dist/handler.wasm` using `jco`/`componentize-js`.
- Rust (`Cargo.toml`): `cargo fetch --locked`, `cargo check --locked`, `cargo clippy --all-targets --locked`, `cargo test --locked`, and a release build copying binary targets into `dist/`. `Cargo.lock` is required. With `runtime: "wasm"`, check/clippy/build add `--target wasm32-wasip2` and copy `target/wasm32-wasip2/release/<bin>.wasm` to `dist/<bin>.wasm`.
- Go (`go.mod`): `go mod download`, `go build -mod=readonly ./...`, `go vet -mod=readonly ./...`, `go test -mod=readonly ./...`, and `cmd/<name>` or a root `main.go` built into `dist/`. `go.sum` is required when the module has requirements. With `runtime: "wasm"`, TinyGo builds with `-target=wasip2` into `dist/<name>.wasm`; `go test` stays ordinary Go.
- Python (`pyproject.toml`): stdlib `python3 -m unittest discover`, with typecheck, lint and build skipped by default. Typecheck/lint/build/install can be supplied in `scripts`; a Python app needs a build script that copies its source into `dist/` when no build output is otherwise produced. With `runtime: "wasm"`, provide a `scripts.build` that emits a component (for example with `componentize-py`) into `dist/`.

Any step can be overridden in `hobwork.json`:

```json
{
  "scripts": {
    "install": "make deps",
    "typecheck": "make check",
    "lint": "make lint",
    "test": "make test",
    "build": "make dist"
  }
}
```

Explicit scripts always win. If more than one supported manifest is present, steps that are not overridden fail with an ambiguity message instead of guessing. The pnpm workspace, `.npmrc` and pnpmfile protections still apply to Node hobs.

Artifacts are keyed by git tree (so a restore or an unchanged branch preview reuses a build), kept for the newest versions, builds in use, and recent builds, and cleaned up by the daily housekeeping job. VM builds store `dist/`; container builds store either `dist/` for the stock `hobwork-runtime` image or, when the repo has a committed `Containerfile`/`Dockerfile`, a rootless Podman image tagged `localhost/hobwork-<hob>-<tree>`, with the image reference stored in the build directory and the image removed when that build is cleaned up or the hob is deleted. A `Containerfile` build uses the candidate checkout as its only build context, reads the `Containerfile` from the committed tree, runs in its own guard pod (`--network=container:<guard>`, no privileges or host mounts), and its `RUN` steps use the restricted build proxy; base image pulls are done by Podman.

A string `entrypoint` must be an executable file in the built output. VM builds run in a shared checkout whose guest filesystem does not apply `chmod` to an existing file, so commit the executable bit (and copy with permissions) or create the file with an execute mode; otherwise use an argv entrypoint such as `["python3", "server.py"]` or `["node", "server.js"]`. The same advice applies to container builds. For Wasm hobs the entrypoint is a `.wasm` component inside `dist/`; when `entrypoint` is omitted a single `dist/*.wasm` is selected automatically. After the builder stops, the host validates the component binary, rejects unsupported imports or a missing `wasi:http/incoming-handler` export, and stores it as a `wasm-component` artifact. A component that fails validation fails the build before anything is saved; a component that fails instantiation in the sidecar fails startup and counts as a broken version for auto-revert.

## Workspace build and test

Workspace VMs stay Gondolin VMs per branch, including for container and Wasm hobs. Canonical build/test for uncommitted changes runs in the same pinned builder container as the pipeline through the host-side build service:

```sh
hobwork build
hobwork test
```

The host plans the install/build or install/test commands from the committed branch head (`hobwork.json` and language manifests; it never reads or runs the workspace checkout), then starts a fresh rootless Podman builder pod with the workspace checkout bind-mounted read-write at `/workspace`. Uncommitted workspace files are therefore visible to the build/test commands. The builder uses the same image, egress rules, install protections, limits and timeouts as pipeline builds and is removed after the command. The service is exposed only inside the workspace through the session-authenticated internal API (`POST /v1/workspace/build` and `/test`) and the `hobwork` CLI; it requires rootless Podman and the builder image. VM hobs keep using their workspace VM (run the configured scripts there instead).

## Wasm language support and caveats

- **TypeScript/JavaScript (smoke-tested end-to-end):** `hobworkViteConfig()` selects the Wasm environment from `runtime: "wasm"` in `hobwork.json`. The browser/web-standard runner shim in `packages/sdk/src/runner/` (`wasm-entry.ts`, `wasm-runner.ts`) handles `Request`/`Response`/streams/`fetch`/timers and reuses the SDK clients over `http://hobwork.internal/v1/*`; it uses no Node built-ins. Components have been built with the pinned `jco`/`componentize-js`, run in the release sidecar, and exercised for `/ready`, `/invoke`, `ctx.db`, `ctx.fetch`, secrets placeholders, logs and internal API calls.
- **Rust (`Cargo.toml`, `wasm32-wasip2`), Go (`go.mod`, TinyGo `-target=wasip2`), Python (`pyproject.toml`, `componentize-py`):** build plans, component validation and pinned builder-image toolchains are implemented and supported. They have not been smoke-tested end-to-end on this machine because the local environment has no rootless Podman, TinyGo/componentize-py or `wasm32-wasip2` target; use `hobwork build` or a pipeline build on a host with the pinned builder image to verify a specific language toolchain.
- **ComponentizeJS/Wizer top-level evaluation:** `componentize-js`/Wizer evaluates module top-level code at build time. Keep handler modules side-effect-free at module scope; an exception in top-level code becomes a build error with a message explaining the caveat. Runtime startup still prechecks component instantiation in the sidecar, so instantiation traps fail the deploy/auto-revert path instead of serving broken requests.
