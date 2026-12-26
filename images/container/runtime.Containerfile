# Stock runtime image for container hobs without their own Containerfile.
# The build artifact (dist/) is mounted read-only at /app; the host injects the
# MITM CA through the standard trust-store env vars and secrets as placeholders.
FROM node:24-alpine3.23

RUN apk add --no-cache \
      bash \
      ca-certificates \
      curl \
      git \
      python3 \
      tzdata \
  && npm install --global pnpm@12.5.1

ENV PATH=/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NPM_CONFIG_UPDATE_NOTIFIER=false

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
  && mkdir -p /app /data /run/hobwork/runner /tmp \
  && printf '%s\n' 'export PATH=/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' > /etc/profile.d/hobwork-path.sh

WORKDIR /app
