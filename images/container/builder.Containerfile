# Pinned Hobwork build environment used by the rootless Podman build backend
# for container and Wasm pipeline builds and by `hobwork build`/`hobwork test`
# in workspaces. Built with `images/container/build.sh` from the repo root.
FROM node:24-alpine3.23

RUN apk add --no-cache \
      bash \
      ca-certificates \
      curl \
      git \
      python3 \
      py3-pip \
      go \
      rust \
      cargo \
      build-base \
      pkgconf \
      tzdata \
      font-inter \
  && npm install --global pnpm@12.5.1 \
  && (python3 -m pip install --no-cache-dir --break-system-packages uv || python3 -m pip install --no-cache-dir uv || true) \
  && (apk add --no-cache tinygo || true) \
  && (npm install --global @bytecodealliance/jco || true)

ENV PATH=/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CI=true \
    pnpm_config_minimum_release_age=4320 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    HOME=/tmp/home \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_DATA_HOME=/tmp/.local/share

# The platform dependency set and @hobwork/sdk/@hobwork/theme come from the
# repo, matching the Gondolin guest image's versions for Node hobs.
COPY images/platform/package.json /opt/hobwork/platform/package.json
COPY images/platform/pnpm-lock.yaml /opt/hobwork/platform/pnpm-lock.yaml
COPY packages/sdk/package.json /opt/hobwork/sdk/package.json
COPY packages/sdk/hobwork.schema.json /opt/hobwork/sdk/hobwork.schema.json
COPY packages/sdk/src /opt/hobwork/sdk/src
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
  && cp /usr/share/fonts/inter/InterVariable.ttf /opt/hobwork/fonts/InterVariable.ttf

# The icon renderer runs in this image during builds (packages/sdk/src/icons).
COPY images/fonts/fonts.conf /opt/hobwork/fonts/fonts.conf

WORKDIR /workspace
