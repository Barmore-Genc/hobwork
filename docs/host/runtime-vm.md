---
title: VM runtime
description: Gondolin QEMU VM runtime behavior, guest image toolchains, limits, builds and workspace.
category: runtime
---

# VM runtime (`runtime: "vm"`, default)

VM hobs run in Gondolin QEMU micro-VMs, built in fresh Gondolin pipeline VMs. Existing TypeScript handler hobs keep working unchanged. Requires a host guest image (`images/build.sh`, or `HOBWORK_IMAGE_DIR`) and hardware acceleration: KVM on Linux or HVF on macOS.

## What runs

- Each deployed hob or branch preview has 0 or 1 runtime VM. The stored build (`dist/` contents) is mounted read-only at `/app`; handler mode also mounts the host runner read-only at `/opt/hobwork/runner` and runs `node /opt/hobwork/runner/main.ts` as the unprivileged `agent` user (uid 1000). App mode starts the resolved entrypoint instead and passes `HOBWORK_PORT`/`PORT`; `/data` is mounted writable and `HOBWORK_DATA_DIR=/data`.
- Handler code runs as `agent`. Writes outside `/tmp` and `/home/agent` fail with EACCES; store state in `ctx.db`/`ctx.files`.
- Guest image toolchains: Node (full ICU) with pnpm and the platform dependency set (React, Tailwind, Vite, Vitest, TypeScript, oxlint, zod, date-fns, TanStack Query, TanStack Router, Zustand, zundo, `@hobwork/sdk`, `@hobwork/theme`, etc. at `/opt/hobwork/platform`, symlinked `/node_modules`), Python 3 with pip (`py3-pip`; `ensurepip`/`venv` bootstrap removed, no uv), Go, Rust/Cargo, git, curl, bash. The image is shared by runtime, workspace and pipeline VMs.
- In workspace and pipeline VMs `pnpm install` is a wrapper that links the image's platform packages into the project's `node_modules` and installs only the extra dependencies from the committed `pnpm-lock.yaml` (frozen installs and protections apply; platform packages are never fetched). `pnpm add`/`remove`/`update` write the manifest and a lockfile without the temporary platform links. Runtime VMs need no `node_modules` because handler bundles inline their dependencies (Node built-ins stay external).

## Network, secrets and policy

- Gondolin implements the guest network stack and filesystem bridge. The host-side shared policy enforces the `egress` allowlist (`host` or `host:port`, wildcard subdomains), private-address rules (`HOBWORK_PRIVATE_EGRESS` plus the hob's `egress`), port checks and private IP checks on every connection/redirect.
- Secrets reach the guest only as placeholder strings in env vars (and `ctx.secrets`); the host swaps real values only over HTTPS in `Authorization` or headers listed on the secret and bound to the secret's hosts. The host owns the MITM CA key; only the CA certificate reaches the guest (at `/etc/gondolin/mitm/ca.crt`) and the host terminates TLS and applies policy.
- `hobwork.internal` reaches the host's internal API (DB, files, logs, HA, browser, mail, devices) bound to that hob/version/branch. Blocked egress gets 403 and an `egress-blocked` log line; misplaced/insecure secret use gets 403 `hobwork_secret_not_allowed` and a `secret` warn line (rate-limited).
- Workspace VMs get `hobwork.json` egress + secret hosts + `registry.npmjs.org`; pipeline VMs get only the detected language's package registries. See [secrets-network](secrets-network.md).

## Resources, lifecycle and limits

- Runtime/preview default: 384 MB memory and 0.5 vCPU (boots 1 vCPU and is weighted at half a core with cgroup v2 on Linux; a host without cgroup v2 CPU quota requires whole vCPUs and defaults to 1). Workspace/pipeline default 1536 MB / 2 vCPUs. `resources.runtime`, `resources.workspace` and `resources.pipeline` can ask for less or more than the defaults, from 64 to 8192 MB and 0.1 to 8 vCPUs; the host VM budget still has to fit the request. All VMs share the host VM budget.
- `cpus` is a share, not a ceiling: every VM runs under one CPU ceiling, `HOBWORK_GUEST_CPUS` (default: host CPU count minus one; 0 leaves out the ceiling and keeps only the weights), with a cgroup weight proportional to the vCPUs it asked for. A VM can use idle cores up to the ceiling and gets its share when other guests want CPU. The guest boots with the ceiling of its `cpus` vCPUs (at least one), so a VM asking for 0.5 vCPUs can use at most one core and weighs half as much as a 1-vCPU VM. On hosts without cgroup v2 there is no ceiling or weight, and a whole vCPU uses what it can.
- Idle timeout default 1h (`idleTimeout`), maximum lifetime 1h (replaced by a new VM first when used in the last 10 minutes, else stopped), deploy swaps by starting new VM, waiting ready, draining old invocations, stopping old VM. Cold start roughly 0.5s macOS / 0.7s Linux host.
- Invocations/requests time out after 5 minutes; handler response bodies are limited to 24 MB; stdout/stderr and logs are line-split/rate-limited. A crashed runtime is logged and the next request starts a fresh VM.
- Preview VMs stop after branch `idleTimeout`, at most 15 minutes.
- VM hobs build/test in the workspace VM with the configured scripts (`pnpm typecheck`, `pnpm lint`, `pnpm test` for Node); `hobwork build`/`hobwork test` are only for container/Wasm canonical builders. Branch previews and merges run builds in fresh Gondolin pipeline VMs.

## Limitations

- VM hobs need the guest image and hardware acceleration; no image means `bash`/`merge` are unavailable, while container/Wasm builds do not use VMs (aside from workspace VMs and migration VMs).
- No arbitrary background daemons in deployed hobs: each runtime has 0/1 instance and handlers are request-scoped.
- Private targets stay blocked unless both the host operator (`HOBWORK_PRIVATE_EGRESS`) and the hob's `egress` allow them; loopback is always refused.

See [runtime](runtime.md), [builds](builds.md), [workflow](workflow.md) and [secrets-network](secrets-network.md).
