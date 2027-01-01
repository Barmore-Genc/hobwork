---
title: Builds and scripts
description: Pipeline steps, language command detection, VM vs rootless Podman builder containers, artifacts, Containerfile builds, Wasm validation and workspace hobwork build/test.
category: builds
---

# Builds and scripts

The pipeline runs `validate`, `install`, `typecheck`, `lint`, `test`, `build` and the migration dry run. Build backends follow the candidate's runtime:

- `runtime: "vm"` (default): the candidate checkout runs in a fresh Gondolin pipeline VM; `dist/` is copied to host build storage after the VM stops.
- `runtime: "container"` and `runtime: "wasm"`: the candidate checkout runs in a fresh rootless Podman **builder container** on the host using the pinned `hobwork-builder` image from `images/container/build.sh`. Wasm hobs never use the VM build path.

## Pipeline steps and commands

1. **validate**: parse/validate `hobwork.json` against `@hobwork/sdk/hobwork.schema.json` (host-dependent checks: resources/CPU quota, cron time zones, app mode has an entrypoint and no handler entries, uploads/widget/intents/share reference routes, pnpm protections, Vite JSON.parse replacement check). No build code runs on the host.
2. **install / typecheck / lint / test / build**: planned from the committed branch head's `hobwork.json` scripts and language manifest (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`) read from git, never from a writable checkout. Explicit `scripts` overrides always win; multiple manifests make non-overridden steps fail with an ambiguity error. See the detection table in [entrypoints](entrypoints.md).
3. **migrations**: applies new migrations to a copy of production as a dry run (see [data](data.md)).
4. On success: squash-merge into `main`, apply migrations for real, deploy. On failure: return the failing step with output; no human approval step. `pipeline_status` shows step outputs.

Important checks:

- Node: template `package.json` scripts run with `pnpm run <script>`. It lists every platform dependency at the image version plus `@hobwork/sdk` and `@hobwork/theme` pinned to the exact versions this host's registry serves, and `.npmrc` points `@hobwork:registry` at this host's package registry (`<public URL>/npm/`), so a local checkout installs the same versions. Inside Hobwork, pnpm is a wrapper that links the platform packages from the image's `/node_modules` into the project's `node_modules` and installs only extras: extra npm deps require a committed, matching `pnpm-lock.yaml`, and the frozen check compares the extra dependencies only (a lockfile without the platform packages is accepted). Installs use `pnpm install --frozen-lockfile --ignore-pnpmfile`, `pnpm_config_minimum_release_age=4320` (3 days), and install scripts only for packages listed under `allowBuilds` in `pnpm-workspace.yaml`. `pnpm add`/`remove`/`update` in a workspace run staged the same way and write `package.json` and a lockfile without the temporary platform links. The validate step refuses lowering release age, `dangerouslyAllowAllBuilds`, pnpmfiles (`.pnpmfile.cjs/.mjs`), registry overrides or risky `.npmrc` settings; the only `@hobwork:registry` it allows is this host's URL. Platform packages (`@hobwork/sdk`, `@hobwork/theme`, React/Tailwind/Vite/Vitest/TypeScript/oxlint/zod/date-fns/TanStack Query/TanStack Router/Zustand/zundo/etc.) are already in the image and are not downloaded; prefer them over extras.
- Rust requires `Cargo.lock`; Go requires `go.sum` when `go.mod` has `require`; Python `requirements.txt` installs with `python3 -m pip install -r` (the guest VM has pip but no uv), and `uv.lock` requires `scripts.install` (the builder image has pip, `uv` and `componentize-py`). Python app mode needs `scripts.build` to copy source into `dist/`; Python's default test command also accepts Python 3.12+ exit code 5 ("no tests ran"), so projects without tests still pass the test step.
- Step timeout default 10 minutes per step. Long output is streamed line-by-line into pipeline logs and truncated to head/tail in step output.

## Builder containers (container and Wasm)

- Fresh rootless Podman pod per pipeline run with `--network=none` and the network guard; builder runs read-only rootfs, tmpfs `/tmp` (1 GB), `--cap-drop=ALL`, `no-new-privileges`, default seccomp, pids 512, the host pipeline defaults (1536 MB / 2 vCPUs) plus the guard (128 MB / 0.25 vCPU), mounts only the candidate checkout at `/workspace`, the copied icon renderer, the host CLI directory read-only at `/opt/hobwork/cli` (for the pnpm wrapper) and `/etc/resolv.conf`, never host secrets or the rest of the Hobwork install. Steps run with `/bin/sh -c` and an explicit `PATH` that puts `/opt/hobwork/cli/bin` first. Host never executes project build commands.
- Build egress goes through the host policy proxy and allows only the package registries for the detected language (`registry.npmjs.org`, `crates.io`/`index.crates.io`/`static.crates.io`, `proxy.golang.org`/`sum.golang.org`, `pypi.org`/`files.pythonhosted.org`); arbitrary egress is blocked and reported. Builder containers enforce the same Node/pnpm protections as VM builds (frozen lockfile, minimum release age, `allowBuilds`, `.npmrc`/pnpmfile checks). Rust uses `Cargo.lock` with `--locked`, Go verifies `go.sum` and runs with `-mod=readonly`, and Python installs `requirements.txt` with pip or a `scripts.install` override. Minimum-release-age and install-script allowlist rules are pnpm-specific; Rust, Go and Python rely on their lockfiles and the restricted registry egress.
- Builder is stopped and removed before the host copies artifacts into `data/builds` using no-symlink, size-limited rules (256 MB), so build code cannot change outputs during copy. Timeouts remove the container to end the process tree.
- Pinned `hobwork-builder` image contains Node 24 + pnpm 12, platform dependency set including `@bytecodealliance/jco` and `@bytecodealliance/componentize-js`, `@hobwork/sdk`/`@hobwork/theme`, Python 3 + `uv` + `componentize-py`, Go 1.26.12 + TinyGo 0.45.0 + wasm-tools 1.264.0, Rust 1.101.0 with `wasm32-wasip2` and clippy, git, bash, curl and clang/lld/gcompat for TinyGo (Debian glibc for componentize-py wheels). Versions are pinned in `images/container/builder.Containerfile`; update them with the image, not per build. Builder and runtime images install `/etc/profile.d/hobwork-path.sh` for login shells, and builder steps get the same toolchain and platform paths through the builder's `PATH` environment.
- **Container hobs:** without a committed `Containerfile`/`Dockerfile`, `dist/` is stored and mounted at `/app` in `hobwork-runtime`. With one, `podman build` runs in its own guard network namespace (`--network=container:<guard>`, no privileges or host mounts, restricted build egress including registries/base image pulls) using the candidate checkout as its only build context; the image is tagged `localhost/hobwork-<hob>-<tree>` and its ref stored in build metadata. Base `FROM` images are pulled by Podman.
- **Wasm hobs:** builder runs `scripts.build` (Vite/componentize-js for TS/JS; Rust `cargo build --target wasm32-wasip2` for bins or cdylibs; Go `tinygo build -target=wasip2 -wit-world wasip2`; Python `scripts.build` such as `componentize-py`) emitting `dist/*.wasm`; after the builder stops the host validates the component (`dist/*.wasm` or explicit entrypoint): binary is a component, imports only allowed WASI P2 interfaces plus capability-less toolchain runtime interfaces and local type imports, exports `wasi:http/incoming-handler@0.2.x`, and stores a `wasm-component` artifact. Invalid components fail the build before saving; startup instantiation traps fail deploy/auto-revert. No VM is needed for a Wasm pipeline build. Rust, Go and Python builds and invocations are exercised end-to-end by the gated `server/src/container/wasm.integration.test.ts` suite under `HOBWORK_PODMAN_TESTS=1`.

## Workspace build and test

Workspace VMs stay Gondolin VMs per branch, including for container/Wasm hobs. For container/Wasm hobs, canonical build/test for uncommitted changes runs in the same pinned builder container as the pipeline via the host build service:

```sh
hobwork build
hobwork test
```

The host plans install+build or install+test commands from the committed branch head (`hobwork.json` and language manifests; it never reads or runs the workspace checkout), validates `hobwork.json`/Vite config/pnpm settings, then starts a fresh rootless Podman builder pod with the workspace checkout bind-mounted read-write at `/workspace` (uncommitted files visible). Setup, the pnpm wrapper and protections match pipeline builds; output streams and the container is removed afterward. It requires the host build service + rootless Podman + builder image. VM hobs use their workspace VM scripts instead (`hobwork build/test` returns an error explaining that). For quick local checks in a checkout, container images can be built and run with Docker and TypeScript/JavaScript Wasm components with `hobwork-wasm`; see [local-testing](local-testing.md).

## Artifacts and cleanup

- Artifacts are keyed by git tree (restore/unchanged preview reuses the build), stored under `data/builds/<hob>/<tree>/` (except container images stored in rootless Podman storage with metadata dir). Kinds: `dist` (VM and stock container), `wasm-component` (component in dist), `container-image` (metadata `image-ref`).
- Builds are kept for newest 10 versions, in-use builds, recent (<1h) builds, and cleaned after deploys/daily housekeeping; container image cleanup removes Podman images too; project deletion removes images before builds.
- A string entrypoint must be executable in the built output; the guest filesystem does not apply `chmod` to existing files, so commit the execute bit/create with a mode or use argv entrypoints (see [entrypoints](entrypoints.md)).

See [workflow](workflow.md), [runtime-container](runtime-container.md), [runtime-wasm](runtime-wasm.md), [troubleshooting](troubleshooting.md).
