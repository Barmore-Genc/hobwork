---
title: Container runtime (rootless Podman)
description: Rootless Podman container runtime, network guard, MITM CA injection, Containerfile builds, limits and macOS caveats.
category: runtime
---

# Container runtime (`runtime: "container"`)

Container hobs run in rootless Podman pods on the host and build in rootless Podman builder containers. **Rootless Podman is required** (not for VM hobs). Docker/rootful Podman sockets are refused.

## Host prerequisites and errors

- Normal user with rootless Podman; cgroup v2 with `cpu` and `memory` controllers delegated for CPU/memory limits. Rootful Podman is refused.
- macOS runs Podman inside a Podman machine: start it with `podman machine start` before using container hobs/builds.
- Build the pinned images once with `images/container/build.sh`: `hobwork-runtime`, `hobwork-builder`, `hobwork-guard` (pinned versions in `images/container/`). Override tags with `HOBWORK_RUNTIME_IMAGE`, `HOBWORK_BUILDER_IMAGE`, `HOBWORK_GUARD_IMAGE`; optional OCI archives under `images/build/container/<arch>/` are loaded into rootless Podman storage on first use.
- Missing `podman`, stopped macOS machine, missing controllers or missing images produce actionable errors. Runtime errors are `RuntimeUnavailable` on deploy/invoke (do not count against version health); builds fail with an actionable build error. VM hobs keep working without Podman.

## Runtime topology

- Each runtime or preview is a rootless Podman pod created with `--network=none`; the app container and a small guard sidecar share the pod's loopback network namespace. The guard only bridges loopback: HTTP proxy on `127.0.0.1:3128`, local DNS on `127.0.0.1:53` (`hobwork.internal` resolves locally), and the ingress Unix socket the host uses to reach the app. The guard holds no secrets and makes no policy decisions.
- All policy stays on the host in the shared `SandboxPolicy` (`server/src/sandbox/policy.ts`, `server/src/container/proxy.ts`): egress allowlist, private/port rules, blocked-egress reporting, MITM TLS interception, secret placeholder guard and HTTPS-only filling, OpenRouter interception, `hobwork.internal` internal API.
- The host owns the MITM CA key and never puts it in the container. The app gets only `/run/hobwork/ca.crt` and `/run/hobwork/ca-bundle.crt`, plus standard CA env vars (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, `npm_config_cafile`, `DENO_CERT`, `UV_SYSTEM_CERTS`) and `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` pointing at the guard. The stock runtime image also mounts the bundle at `/etc/ssl/certs/ca-certificates.crt`; custom `Containerfile` images should honor the standard CA env vars and include Node if running handler mode with the built-in runner.
- Proxy env vars work on Linux and macOS. `HOBWORK_CONTAINER_TRANSPARENT=1` additionally tries a netfilter redirect inside the pod network namespace for programs that ignore proxy variables; optional, falls back with a guard log line when unsupported (common on macOS Podman machines).
- Secrets are env placeholders only; real values are inserted by the host for allowed hosts/headers over HTTPS. There is no app-specific fetch endpoint; standard HTTP clients using proxy/CA env work.

## App container security and mounts

- Read-only root filesystem, tmpfs `/tmp` (64 MB), `--cap-drop=ALL`, `--security-opt=no-new-privileges`, default seccomp, `--pids-limit 256`, a memory limit from `resources.runtime` (default 384 MB, allowed from 64 to 8192 MB) and a CPU weight proportional to its `cpus` (default 0.5 vCPU; allowed 0.1 to 8 vCPUs) plus host budget. The guard reserves 128 MB / 0.25 vCPU in the same pod budget. The pod gets the sum of its containers' weights. On hosts with cgroup v2, the host precreates a weighted cgroup for the pod under the shared guest slice (`guests/<pod>`) and runs Podman with `--cgroup-manager=cgroupfs` and `--cgroup-parent` there, so the pod shares the `HOBWORK_GUEST_CPUS` ceiling with VMs and Wasm guests. Inside the pod, container `--cpu-shares` are converted to exact cgroup v2 weights so the app and guard split the pod's share by their `cpus`. The parent cgroup is removed after the pod stops. Small stock Node handler hobs start and serve in 64 MB (peak about 45-55 MB); larger app handlers peaked around 72 MB, so give those 80-96 MB. A small CPU weight still answers requests, and a container can use idle cores beyond its share up to the ceiling.
- Mounts: stored build read-only at `/app` (when no `Containerfile`), or the image tagged for the repo tree; CA cert/bundle; `/etc/resolv.conf`; in app mode persistent per-hob data writable at `/data` (`HOBWORK_DATA_DIR=/data`, stored under `projects/<hob>/app-data`, previews under its `previews/` directory); in handler mode the runner directory read-only and a token directory whose file the runner deletes. The host copies guard/runner code into a per-run temp directory and removes it on stop; it never mounts the Hobwork install.
- Container processes are stopped and removed with `pod rm -f`; cleanup removes the per-run directory and release the budget lease.

## Stock runtime image vs Containerfile

- **No Containerfile:** build artifacts (`dist/`) are mounted read-only at `/app` in the stock `hobwork-runtime` image (Node 24, Python 3, curl, git, pnpm, platform set). The entrypoint rules are the same as VM: executable file or argv in `/app`; handler mode uses the built-in Node runner.
- **Containerfile/Dockerfile:** commit `Containerfile` or `Dockerfile` at the repo root. The build uses the candidate checkout as its only build context and builds it with rootless `podman build` inside a guard network namespace (`--network=container:<guard>`, no privileges or host mounts, restricted build egress for base registry and language package registries including `registry-1.docker.io`, `ghcr.io`, Alpine/Debian/Ubuntu repos and package registries; base pulls use Podman). `RUN` steps never run on the host. The build runs with Podman's cgroupfs manager under a weighted cgroup under the shared guest slice (pipeline default 2 vCPUs), with each `RUN` step in a child cgroup below it. The resulting image is tagged `localhost/hobwork-<hob>-<tree>` in rootless Podman storage, with its ref stored in the build metadata; cleanup/deletion removes it. For a `Containerfile` image, a string entrypoint runs via `/bin/sh -lc exec <path>`, an argv entrypoint runs directly, handler mode with no entrypoint runs `node /opt/hobwork/runner/main.ts` (so the image needs Node), and app mode with no entrypoint uses the image's own command. The artifact stored is metadata (`image-ref`), not `dist/`.
- A `Containerfile` from the committed tree is preferred over anything left in the checkout during the build step.

## Limits and caveats

- Container hobs require rootless Podman and pinned images; without them deploys/pipeline builds fail while VM hobs keep working.
- macOS Podman machine: kernel features/nested virtualization differ from Linux; proxy/CA env path is supported; transparent netfilter and shared Unix-socket mounts depend on Podman machine mount support.
- No persistent `/data` in handler mode; use `ctx.db`/`ctx.files` through the SDK or `/tmp` scratch. Container rootfs is read-only; write temporary files under `/tmp` or `/data` (app mode).
- Base image pulls and Containerfile builds need network through the host build proxy; restricted egress may block arbitrary download hosts. Add supported language registry hosts or install in build steps rather than fetching at runtime.

See [builds](builds.md), [runtime](runtime.md), [secrets-network](secrets-network.md) and [troubleshooting](troubleshooting.md).
