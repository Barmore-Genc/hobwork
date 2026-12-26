# Container and build images

These images back `runtime: "container"` hobs and the rootless Podman build
backend used for container/Wasm pipeline builds, workspace `hobwork build` /
`hobwork test`, and `Containerfile` image builds.

| Image | Default tag | Purpose |
|---|---|---|
| `hobwork-builder` | `hobwork-builder:latest` | Pipeline and workspace build container: Node 24 + pnpm 12, platform dependency set (`jco`, `componentize-js`), `@hobwork/sdk`/`@hobwork/theme`, Python 3 + `uv` + `componentize-py` (glibc image), Go 1.26.12 + TinyGo 0.45.0 + wasm-tools 1.264.0, Rust 1.101.0 with `wasm32-wasip2` + clippy, git, bash, curl |
| `hobwork-runtime` | `hobwork-runtime:latest` | Stock runtime image for hobs shipping `dist/` without a `Containerfile` |
| `hobwork-guard` | `hobwork-guard:latest` | Node network guard sidecar in runtime/build pods |

## Building

Requires rootless Podman: a normal user on Linux with cgroup v2 delegation, or
Podman desktop/machine on macOS (`podman machine start`). Rootful Podman is
refused.

```sh
images/container/build.sh
```

Override tags with `HOBWORK_BUILDER_IMAGE`, `HOBWORK_RUNTIME_IMAGE` and
`HOBWORK_GUARD_IMAGE`, and the shared tag with
`HOBWORK_CONTAINER_IMAGE_TAG`. The script also saves OCI archives to
`images/build/container/<arch>/` (set `HOBWORK_SAVE_OCI=0` to skip); the host
loads them into rootless Podman storage if the tags are not already present.

## Runtime notes

- The host only ever talks to rootless Podman. Runtime pods use
  `--network=none`; the guard sidecar provides the loopback proxy, local DNS
  and ingress socket bridge, and all egress/secret/TLS policy stays on the host.
- The MITM CA certificate (never the key) is injected into guests through
  `/run/hobwork/ca.crt`, `/run/hobwork/ca-bundle.crt` and the standard
  `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS` / `REQUESTS_CA_BUNDLE` /
  `CURL_CA_BUNDLE` env vars.
- Container root filesystems are read-only with tmpfs `/tmp`; app data in app
  mode is mounted at `/data` (`HOBWORK_DATA_DIR`). Container/Wasm hobs require
  rootless Podman; VM hobs do not.
- macOS runs Podman inside a VM (`podman machine`), so nested virtualization
  and kernel-specific netfilter transparent redirects differ from a Linux host.
  The default `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` path works on both; set
  `HOBWORK_CONTAINER_TRANSPARENT=1` to try the netfilter redirect where the
  pod network namespace supports it.

Handler-mode hobs and custom `Containerfile` images that use the built-in runner need Node in their runtime image (the stock `hobwork-runtime` image includes it) so `/opt/hobwork/runner/main.ts` can run; app-mode images only need their own runtime. The host mounts the guard, runner (handler mode) and icon renderer from copies in a per-run directory, never the Hobwork install itself, and does not execute hob build commands on the host.
