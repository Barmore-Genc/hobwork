# Guest image

`hobwork.json` is a [Gondolin build config](https://github.com/earendil-works/gondolin/blob/main/docs/custom-images.md): Alpine, Node with the full ICU data (`build.sh` copies it in, since the builder would install only English), npm, pnpm, git, curl, tzdata, doas and su-exec (see below), e2fsprogs (`resize2fs` is needed to grow the root disk), Python 3 with pip (`py3-pip`; `ensurepip` with its bundled pip wheel is deleted, so `python3 -m ensurepip` and `python3 -m venv` do not bootstrap another pip), Go and Rust/Cargo toolchains for language-agnostic VM hobs, the platform dependency set from `platform/` installed at `/opt/hobwork/platform`, plus `@hobwork/sdk` copied from `packages/sdk` into its `node_modules`, and Inter with `fonts/fonts.conf` in `/opt/hobwork/fonts` for the letter of default hob icons (`build.sh` copies only `InterVariable.ttf` out of Alpine's `font-inter`).

The image has an unprivileged `agent` user (uid and gid 1000). The host runs hob code as that user (`server/src/guest-vm.ts`), and `/etc/doas.conf` lets it run only `/usr/local/bin/hobwork-broker` as root without a password. The host writes that script at VM start. It is the helper that holds session tokens for the `hobwork` CLI. See "Guest privilege" in `docs/architecture.md`.

The guest helpers come from the vendored Gondolin (`vendor/gondolin/dist/guest`), whose `sandboxfs` mounts the VM's host directories with FUSE's `allow_other` and reports uid and gid 1000 for every file, so the `agent` user can use them. `build.sh` builds all four helpers from those sources with a pinned Zig release (0.16.0, checked by SHA-256) and `hobwork.json` points to them (`sandboxdPath` and the others). The image builder is the vendored Gondolin's too.

## Building

```sh
images/build.sh
```

This needs only Docker (and network access to `ziglang.org` for the Zig download). It builds for the machine's architecture in a privileged `node:24-alpine` container (the build chroots into the rootfs and mounts `/proc` there) with the vendored Gondolin, and writes the image to `images/build/<arch>/`. The host finds it there, or at `HOBWORK_IMAGE_DIR`.

Rebuild after changing `hobwork.json`, the platform set or `packages/sdk`. The container mounts the whole repo because of `packages/sdk`.

## Changing the platform set

Edit `platform/package.json` (exact versions only), then update the lockfile:

```sh
pnpm -C images/platform install --lockfile-only --ignore-workspace
```

## On an x86_64 Linux host

Needs `qemu-system-x86_64`, `qemu-img`, Node >= 23.6 and read-write access to `/dev/kvm`. If the host has no Docker, build on another machine and copy the tree over. From the repo root on a development machine (the `--platform` flags make Docker emulate x86_64):

```sh
HOBWORK_IMAGE_ARCH=x86_64 images/build.sh

# linux-x64 node_modules (Gondolin optional dependencies are per platform)
docker run --rm --platform linux/amd64 -v "$PWD:/repo" -w /repo node:26 \
  sh -euc 'npm i -g pnpm@12.5.1 && pnpm install --frozen-lockfile'
```

Do this from a scratch copy of the repo, not the working checkout, because it replaces the development machine's `node_modules`, then copy it to the Linux host. Run it there with the host's Node:

```sh
cd ~/hobwork-bench/server
export HOBWORK_IMAGE_DIR=$HOME/hobwork-bench/images/build/x86_64
HOBWORK_VM_TESTS=1 node node_modules/vitest/vitest.mjs run src/sandbox src/guest-vm src/runtime/runtime.vm src/ssh/ssh.vm
node scripts/bench-sandbox.ts vm
node scripts/bench-sandbox.ts vfs
```

With Docker access on the Linux host, `pnpm install`, `images/build.sh` and the `pnpm -C server` commands work there directly.


## Container and build images

Rootless Podman images for `runtime: "container"` hobs, container/Wasm pipeline builds and workspace `hobwork build`/`hobwork test` live in `images/container/` (see `images/container/README.md`):

- `hobwork-builder` — pinned builder container with Node/pnpm, platform dependency set (`jco`/`componentize-js`), Python/uv/`componentize-py` (glibc), Go 1.26.12/TinyGo 0.45.0/wasm-tools 1.264.0, Rust 1.101.0 with `wasm32-wasip2` + clippy, git and the icon renderer deps.
- `hobwork-runtime` — stock runtime image for container hobs that ship `dist/` without a `Containerfile`.
- `hobwork-guard` — network guard sidecar for runtime/build pods.

Build them with `images/container/build.sh` on a host with rootless Podman (Linux or a running macOS Podman machine). The script refuses rootful Podman and writes optional OCI archives to `images/build/container/<arch>/` for hosts without network access.
