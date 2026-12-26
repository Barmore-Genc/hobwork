---
title: Secrets and network policy
description: Secret placeholders and HTTPS-only filling, egress allowlist and private targets, blocked logging, OpenRouter interception across VM container and Wasm.
category: security
---

# Secrets and network policy

Network and secrets are host-owned capabilities. The same host `SandboxPolicy` and policy proxy logic apply to VM, container and Wasm backends so behaviour is consistent.

## Secrets

- A hob gets a secret only when assigned to it under an env name (for example `SPOOLMAN_TOKEN`); agents use `list_secrets`, `assign_secret`, `unassign_secret`; only people create/change values or approve hosts on the Secrets page or host CLI. `request_secret_hosts` asks a person to add hosts. `list_secrets` shows hosts and allowed `headers`, never values.
- Inside a hob, the env var contains a placeholder (e.g. `GONDOLIN_SECRET_*`), never the real value. Handler code sees the same placeholder in `ctx.secrets.NAME`; app-mode apps see it as a normal env var. Outside Hobwork the same app gets real env vars and runs unchanged.
- The host fills the real value only for requests over **HTTPS** to hosts bound to the secret, and only in the `Authorization` header (including Basic credentials) or headers listed on the secret. Placeholders in query strings, paths or bodies are never substituted. A placeholder in another header or over HTTP gets 403 `hobwork_secret_not_allowed` and a `secret` warn log line (rate-limited per host/reason).
- Send secrets in headers instead of URLs/bodies; ask the user to add a required header to the secret if the API uses one. Secret values never enter guest env files, container trust stores, Wasm memory or logs.
- Secret changes apply without restarting the host: runtime/workspace instances fingerprint assigned secrets (IDs, env names, hosts, headers, update times) and are replaced on next use.

## Egress allowlist and private targets

- `egress` in `hobwork.json` lists reachable hosts for `ctx.fetch` and runtime outgoing HTTP: `"api.example.com"`, wildcard subdomain `"*.example.com"`, `"host:port"` / `"[IPv6]:port"` to restrict a port. Assigned secrets' hosts are also allowed automatically.
- Private, LAN and tailnet addresses (reserved ranges, `100.64.0.0/10`, host interfaces, NAT64/6to4/IPv4-compatible equivalents) are blocked unless the host operator lists them in `HOBWORK_PRIVATE_EGRESS` **and** the hob's `egress` lists the target. Host entries need a port (`host:port`, `ip:port`, `[ipv6]:port`, `network/prefix:port`); loopback (`127.0.0.0/8`, `::1`, `0.0.0.0/8`) is always refused. Plain HTTP works on allowed private targets, but secrets are still only filled over HTTPS.
- DNS/address checks run on each connection and redirect hop; a name resolving to a private address stays blocked unless both sides allow it.
- Blocked requests get 403 and an `egress-blocked` log line with host/port (and private marker/address when relevant), so debug from logs. The hob page shows blocked private targets crossed out.
- Workspace VMs additionally allow `registry.npmjs.org`; pipeline/builder containers allow only the detected language's package registries (and Containerfile base/package registries). Agent/workspace egress changes apply after commit from the next command.

## OpenRouter interception and AI limits

Requests to `openrouter.ai` / `*.openrouter.ai` are intercepted by the host AI gateway on all backends: only allowed HTTPS port 443 paths used by the SDK, the model chosen by Hobwork, usage/cost accounting and per-hob rate/spend limits apply. Over-limit calls throw `OpenRouterError` (`hobwork_rate_limit` / `hobwork_spend_limit`); unsupported paths get 403 `hobwork_path_not_allowed`. See `handlers` for the SDK helpers.

## Per-backend details

- **VM:** Gondolin's guest network stack applies the shared hooks; CA certificate is in the guest at `/etc/gondolin/mitm/ca.crt` (key on host); secrets are placeholders in env.
- **Container:** rootless Podman pod `--network=none`; guard sidecar offers loopback proxy (`127.0.0.1:3128`), local DNS (`127.0.0.1:53`, `hobwork.internal` local) and ingress UDS. MITM CA certificate + bundle are mounted at `/run/hobwork/ca.crt` and `/run/hobwork/ca-bundle.crt` and injected via standard CA env vars (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `npm_config_cafile`, `DENO_CERT`, `UV_SYSTEM_CERTS`); stock runtime image also updates `/etc/ssl/certs/ca-certificates.crt`. Host terminates TLS and applies policy; CA key stays on host. Proxy env vars (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`) work on Linux/macOS; `HOBWORK_CONTAINER_TRANSPARENT=1` optionally adds netfilter redirect for proxy-ignoring programs (falls back with a log line if unsupported). Custom `Containerfile` images should honor standard CA env vars and include Node for built-in handler runner.
- **Wasm:** no ambient network and **no MITM CA in the component**. Guest `wasi:http/outgoing-handler` requests go to a host Node policy bridge over Unix socket; host applies policy, pins upstream address, fills secrets and makes TLS. Request bodies bounded 32 MB sidecar / 64 MB bridge; responses bounded by sidecar (default 64 MB); upstream timeout 5 minutes. No filesystem/socket imports, so the component cannot bypass policy.

See [runtime-container](runtime-container.md), [runtime-wasm](runtime-wasm.md), [builds](builds.md) and [troubleshooting](troubleshooting.md).
