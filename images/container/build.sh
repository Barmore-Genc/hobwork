#!/bin/sh
# Builds the pinned rootless Podman images used by container/Wasm hobs:
#   hobwork-builder  pipeline + workspace build toolchains
#   hobwork-runtime  stock runtime image for dist/ artifacts
#   hobwork-guard    network guard sidecar for runtime/build pods
# Must be run as a normal user with rootless Podman (Linux or a macOS Podman
# machine). Never run rootful Podman for Hobwork.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)

if ! command -v podman >/dev/null 2>&1; then
  echo "rootless podman is required (Linux or a running podman machine on macOS)" >&2
  exit 1
fi

rootless=$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null || echo false)
if [ "$rootless" != "true" ]; then
  echo "podman is not connected to a rootless service; configure rootless Podman first" >&2
  exit 1
fi

arch=$(uname -m)
case "$arch" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=amd64 ;;
  *) echo "unsupported architecture: $arch" >&2; exit 1 ;;
esac

tag=${HOBWORK_CONTAINER_IMAGE_TAG:-latest}
builder=${HOBWORK_BUILDER_IMAGE:-hobwork-builder:$tag}
runtime=${HOBWORK_RUNTIME_IMAGE:-hobwork-runtime:$tag}
guard=${HOBWORK_GUARD_IMAGE:-hobwork-guard:$tag}

build() {
  name=$1
  ref=$2
  echo "Building $ref from images/container/$name.Containerfile"
  podman build --tag "$ref" --file "$here/$name.Containerfile" "$repo"
}

build builder "$builder"
build runtime "$runtime"
build guard "$guard"

# Optional OCI archives let a host without network load the images into rootless
# Podman storage on first use (server/src/container/images.ts).
if [ "${HOBWORK_SAVE_OCI:-1}" = "1" ]; then
  out="$repo/images/build/container/$arch"
  mkdir -p "$out"
  podman save --format oci-archive --output "$out/builder.oci" "$builder"
  podman save --format oci-archive --output "$out/runtime.oci" "$runtime"
  podman save --format oci-archive --output "$out/guard.oci" "$guard"
  echo "OCI archives written to $out"
fi

echo "Built $builder, $runtime and $guard"
