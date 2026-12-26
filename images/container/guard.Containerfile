# Small network guard sidecar for runtime/build pods. The guard's main.ts and
# helpers are mounted read-only from server/src/container/guard at runtime; the
# image only needs Node to run them.
FROM node:24-alpine3.23

RUN apk add --no-cache bash ca-certificates iptables \
  && mkdir -p /opt/hobwork/guard /run/hobwork/net

ENV NODE_ENV=production
WORKDIR /opt/hobwork
ENTRYPOINT []
