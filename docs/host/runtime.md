---
title: Choose and switch runtime
description: Compare vm, container and wasm runtimes and switch a hob per version with hobwork.json.
category: runtime
---

# Choose and switch runtime

`runtime` in `hobwork.json` chooses where a hob runs and how it builds. It is optional (default `vm`) and can change per version: edit `hobwork.json` on a branch and merge. Builds and previews are keyed by git tree and use that version's runtime, so switching back to `vm` needs no repo rewrite.

```jsonc
{
  "runtime": "vm", // "vm" | "container" | "wasm"
  "mode": "handler" // "handler" | "app"
}
```

## Comparison

| Runtime | Host requirements | Runs | Builds in | Best for / limits |
|---|---|---|---|---|
| `vm` (default) | Gondolin guest image; KVM on Linux or HVF on macOS | Gondolin QEMU VM | Fresh Gondolin pipeline VM | Default, existing TS handler template, app or non-Node entrypoints VM image supports. Slowest cold start, fixed runtime 384 MB / 0.5 vCPU defaults. |
| `container` | Rootless Podman with cgroup v2 `cpu`/`memory`; pinned images; on macOS a running `podman machine` | Rootless Podman pod + network guard | Fresh rootless Podman builder container | Stock HTTP apps/images, own `Containerfile`, Linux-first. Requires rootless Podman; stock image mounts `dist/` at `/app`. Can request host device nodes (GPU/DRM) with `devices`. |
| `wasm` | Host Wasmtime sidecar (`hobwork-wasm-runtime`) at runtime; rootless Podman for builds | Native Rust Wasmtime sidecar, `wasi:http/proxy` component | Fresh rootless Podman builder container | Small sandbox; TS/JS handler hobs or WASI P2 components (Rust/Go/Python toolchains in the builder image); one shared sidecar process with one persistent component instance per hob (serialized). No ambient network/filesystem/Node built-ins; no MITM CA. |

See [runtime-vm](runtime-vm.md), [runtime-container](runtime-container.md) and [runtime-wasm](runtime-wasm.md) for backend details and limits.

## How to choose

- Keep `vm` unless you need a container image/`Containerfile`, an image runtime environment, or the Wasm sandbox. VM hobs need neither Podman nor the Wasm sidecar.
- Use `container` for an off-the-shelf HTTP server or a repo with `Containerfile`/`Dockerfile`; a stock `hobwork-runtime` image is used when no Containerfile exists (build output `dist/` is mounted at `/app`). App mode gives writable persistent data at `/data`.
- Use `wasm` for small, sandboxed components. With TypeScript/JavaScript handler hobs, the single template's `hobworkViteConfig()` builds `dist/handler.wasm`; any language can ship a WASI Preview 2 component. No filesystem: use handler `ctx.db`/`ctx.files` instead of `/data`; app mode has one serialized persistent instance.

## Switching per version

1. Change `runtime` (and `mode`/`entrypoint`/`scripts` if needed) in `hobwork.json` on a branch.
2. Commit and merge. The pipeline builds with the candidate's runtime: VM pipeline VM for `vm`, rootless Podman builder for `container`/`wasm`.
3. Branch previews use the branch commit's runtime and are built/tested with that runtime's backend. Merging back to `vm` restores VM builds and runs.
4. If a host lacks Podman or the Wasm sidecar, deploys/invocations fail with an actionable `RuntimeUnavailable` error while other runtimes keep working. Missing backends do not count against version health.

## Common runtime behavior

All backends share the host runtime lifecycle: 0 or 1 instance per hob (and per branch preview), start on demand, idle timeout (default `1h`, `idleTimeout` in `hobwork.json`), maximum lifetime of 1 hour, drain/swap on deploy, 5 minute invocation/request timeout, 24 MB handler response limit, and crash logging/restart. `resources.runtime` (`memoryMb`, `cpus`) can ask for less or more than the defaults (64 to 8192 MB, 0.1 to 8 vCPUs); runtime/preview defaults are 384 MB and 0.5 vCPU (whole vCPU on hosts without cgroup v2 CPU quota). This applies to runtime/preview VMs, container app pods (plus a fixed 128 MB / 0.25 vCPU guard) and Wasm guests; Wasm guests share CPU by weight inside their sidecar on every host, so Wasm accepts `cpus` fractions even without cgroup v2, up to 1 vCPU. VM workspace and pipeline VMs use `resources.workspace`/`pipeline`; rootless Podman builder pods use the host pipeline defaults (1536 MB / 2 vCPUs plus the guard). Runtime instances, container pods, Wasm guests and build pods reserve from the shared host budget. On hosts with cgroup v2, every VM, Wasm guest, container pod and image build runs under one CPU ceiling, `HOBWORK_GUEST_CPUS` (default: the host's CPU count minus one; 0 leaves out the ceiling), and splits it with the others by weight proportional to its `cpus`: an idle guest can use more than its share, and contended guests get what they asked for. Container pods and builds get weighted cgroups under the same `guests` slice through Podman's cgroupfs manager, with each container inside a pod weighted against its siblings, so containers share the ceiling with VMs and Wasm guests. Wasm guests share one sidecar process that enforces each guest's memory and splits CPU between them by weight inside the process; the sidecar's own cgroup weighs the sum of its guests. A container hob can also list host device nodes in `hobwork.json` `devices` (for example `[{ "host": "/dev/dri/renderD128" }]` or `[{ "host": "/dev/models-render", "container": "/dev/dri/renderD128" }]`); they go to its app container only, are shared between hobs that name the same node, and fail the start with an error naming the device when the host lacks it. See [runtime-container](runtime-container.md#host-devices-gpu-and-other-device-nodes).

Handler routes then run in the version's handler mode; app mode serves ordinary HTTP. See [modes](modes.md), [entrypoints](entrypoints.md), [workflow](workflow.md) and [builds](builds.md).
