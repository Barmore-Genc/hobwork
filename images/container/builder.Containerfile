# Pinned Hobwork build environment used by the rootless Podman build backend
# for container and Wasm pipeline builds and by `hobwork build`/`hobwork test`
# in workspaces. Built with `images/container/build.sh` from the repo root.
# Debian (glibc) rather than Alpine: componentize-py publishes only
# manylinux wheels and its sdist omits the runtime crate, so it cannot be
# built on musl.
FROM node:24-trixie-slim

# Pinned toolchain versions for reproducible Wasm builds.
ARG RUST_VERSION=1.101.0
ARG GO_VERSION=1.26.12
ARG TINYGO_VERSION=0.45.0
ARG WASM_TOOLS_VERSION=1.264.0
ARG COMPONENTIZE_PY_VERSION=0.26.0
ARG UV_VERSION=0.14.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      python3 \
      python3-pip \
      clang \
      lld \
      libc6-dev \
      build-essential \
      pkg-config \
      tzdata \
      fonts-inter \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global pnpm@12.5.1 \
  && python3 -m pip install --no-cache-dir --break-system-packages \
      "componentize-py==${COMPONENTIZE_PY_VERSION}" "uv==${UV_VERSION}" \
  && arch="$(uname -m)" \
  && case "$arch" in \
       x86_64|amd64) go_arch=amd64; tinygo_arch=amd64; wasm_tools_arch=x86_64; rustup_host=x86_64-unknown-linux-gnu ;; \
       aarch64|arm64) go_arch=arm64; tinygo_arch=arm64; wasm_tools_arch=aarch64; rustup_host=aarch64-unknown-linux-gnu ;; \
       *) echo "unsupported build architecture: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/go.tar.gz \
      "https://go.dev/dl/go${GO_VERSION}.linux-${go_arch}.tar.gz" \
  && tar -xzf /tmp/go.tar.gz -C /usr/local \
  && rm /tmp/go.tar.gz \
  && curl -fsSL -o /tmp/wasm-tools.tar.gz \
      "https://github.com/bytecodealliance/wasm-tools/releases/download/v${WASM_TOOLS_VERSION}/wasm-tools-${WASM_TOOLS_VERSION}-${wasm_tools_arch}-linux.tar.gz" \
  && tar -xzf /tmp/wasm-tools.tar.gz -C /tmp \
  && cp "/tmp/wasm-tools-${WASM_TOOLS_VERSION}-${wasm_tools_arch}-linux/wasm-tools" /usr/local/bin/wasm-tools \
  && chmod +x /usr/local/bin/wasm-tools \
  && rm -rf /tmp/wasm-tools.tar.gz "/tmp/wasm-tools-${WASM_TOOLS_VERSION}-${wasm_tools_arch}-linux" \
  && curl -fsSL -o /tmp/tinygo.tar.gz \
      "https://github.com/tinygo-org/tinygo/releases/download/v${TINYGO_VERSION}/tinygo${TINYGO_VERSION}.linux-${tinygo_arch}.tar.gz" \
  && tar -xzf /tmp/tinygo.tar.gz -C /opt \
  && ln -s /opt/tinygo/bin/tinygo /usr/local/bin/tinygo \
  && rm /tmp/tinygo.tar.gz \
  && curl -fsSL -o /tmp/rustup-init \
      "https://static.rust-lang.org/rustup/dist/${rustup_host}/rustup-init" \
  && chmod +x /tmp/rustup-init \
  && RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo /tmp/rustup-init -y --no-modify-path \
      --profile minimal --default-toolchain "${RUST_VERSION}" --target wasm32-wasip2 \
  && RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo /opt/cargo/bin/rustup component add clippy \
  && rm /tmp/rustup-init \
  && chmod -R a+rX /opt/rustup /opt/cargo /opt/tinygo

# The platform dependency set and @hobwork/sdk/@hobwork/theme come from the
# repo, matching the Gondolin guest image's versions for Node hobs. Install
# before setting the runtime release-age policy so the pinned image build is
# not rejected by packages published inside the rolling cutoff.
COPY images/platform/package.json /opt/hobwork/platform/package.json
COPY images/platform/pnpm-lock.yaml /opt/hobwork/platform/pnpm-lock.yaml
COPY packages/sdk/package.json /opt/hobwork/sdk/package.json
COPY packages/sdk/hobwork.schema.json /opt/hobwork/sdk/hobwork.schema.json
COPY packages/sdk/src /opt/hobwork/sdk/src
COPY packages/sdk/wit /opt/hobwork/sdk/wit
COPY packages/theme/package.json /opt/hobwork/theme/package.json
COPY packages/theme/tailwind.css /opt/hobwork/theme/tailwind.css
COPY packages/theme/theme.css /opt/hobwork/theme/theme.css

RUN cd /opt/hobwork/platform \
  && pnpm install --frozen-lockfile --store-dir /opt/hobwork/pnpm-store \
  && mkdir -p /opt/hobwork/platform/node_modules/@hobwork \
  && mv /opt/hobwork/sdk /opt/hobwork/platform/node_modules/@hobwork/sdk \
  && mv /opt/hobwork/theme /opt/hobwork/platform/node_modules/@hobwork/theme \
  && ln -s /opt/hobwork/platform/node_modules /node_modules \
  && rm -rf /opt/hobwork/pnpm-store /root/.npm /root/.cache /root/.local /tmp/* \
  && mkdir -p /opt/hobwork/fonts /opt/hobwork/icons /workspace /tmp/home /tmp/.cache /tmp/.config /tmp/.local/share \
  && cp /usr/share/fonts/opentype/inter/Inter-*.otf /opt/hobwork/fonts/ \
  && printf '%s\n' 'export PATH=/opt/cargo/bin:/usr/local/go/bin:/opt/tinygo/bin:/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' > /etc/profile.d/hobwork-path.sh

ENV PATH=/opt/cargo/bin:/usr/local/go/bin:/opt/tinygo/bin:/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    RUSTUP_HOME=/opt/rustup \
    CI=true \
    pnpm_config_minimum_release_age=4320 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    HOME=/tmp/home \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_DATA_HOME=/tmp/.local/share

# The icon renderer runs in this image during builds (packages/sdk/src/icons).
COPY images/fonts/fonts.conf /opt/hobwork/fonts/fonts.conf

WORKDIR /workspace
