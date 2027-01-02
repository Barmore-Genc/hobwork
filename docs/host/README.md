---
title: Hobwork host docs
description: Current host-owned guides for Hobwork hobs, mounted at /opt/hobwork/docs and available offline via hobwork docs.
category: general
---

# Hobwork host docs

These guides are owned by the Hobwork host release and mounted read-only into every workspace VM at `/opt/hobwork/docs`. Existing hobs, branches and workspaces see the current host docs without changing their repo. The mount and CLI are offline: no network or host API is needed.

The agent entry point is [`SKILL.md`](SKILL.md) (`hobwork docs skill`). It has the trigger/non-trigger description and the search → retrieve → verify workflow.

## Use the docs

```sh
hobwork docs list               # ids, categories, descriptions
hobwork docs list runtime       # one category
hobwork docs categories         # categories with their ids
hobwork docs search "app mode"  # offline search
hobwork docs retrieve runtime   # print one guide (comma-separated ids allowed)
hobwork docs skill              # print SKILL.md
hobwork docs version            # mounted corpus hash and guide count
```

Guide ids are file paths under `/opt/hobwork/docs` without `.md`; `README.md` is `index` and `SKILL.md` is the skill, not a guide.

## Guides

- **Runtime and modes**: [runtime](runtime.md) — choose/switch `vm`, `container` or `wasm` per version; [modes](modes.md) — app vs handler mode; [entrypoints](entrypoints.md) — `hobwork.json` entrypoint/port/health/scripts and auto-detection.
- **Backends**: [runtime-vm](runtime-vm.md), [runtime-container](runtime-container.md), [runtime-wasm](runtime-wasm.md).
- **Building and workflow**: [builds](builds.md) — pipeline steps, language commands, builder containers, artifacts, Wasm build/validation, workspace `hobwork build`/`hobwork test`; [workflow](workflow.md) — branches, previews, merge/versions, logs/invoke, auto-revert, migration dry-run; [local-testing](local-testing.md) — Docker for container hobs and the `hobwork-wasm` CLI for Wasm hobs.
- **Platform rules**: [secrets-network](secrets-network.md), [data](data.md), [handlers](handlers.md), [tools](tools.md), [ui](ui.md), [ui-data](ui-data.md) — server data, routing and local state in hob UIs.
- **When something fails**: [troubleshooting](troubleshooting.md) — errors and limitations.

## Keep in mind

- Platform rules live here, not in an old repo's copied notes. `AGENTS.md` in a hob should stay short and point to `/opt/hobwork/docs`.
- Runtime-dependent requirements differ: VM hobs build in Gondolin VMs; container and Wasm hobs build and test in rootless Podman builder containers. Container/Wasm builds need rootless Podman; Wasm also needs the host sidecar at runtime.
- `hobwork docs version` identifies the mounted corpus; if notes in a repo disagree with these guides, the mounted guides win.
