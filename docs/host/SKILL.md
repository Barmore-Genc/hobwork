---
name: hobwork-host-docs
description: |
  Offline host documentation skill for Hobwork hobs. MANDATORY: check these guides before changing how a hob runs, builds, talks to the network or stores data. Platform rules live with the host, not in old hob repositories.
  Trigger immediately for: choosing or switching a hob's runtime (vm, container, wasm), app vs handler mode, entrypoint/port/health/scripts, language manifests (package.json, Cargo.toml, go.mod, pyproject.toml), pipeline or workspace builds (hobwork build/test), rootless Podman / Containerfile / network guard, Wasm components / Vite / componentize, secrets or egress policy, ctx.db / files / migrations / app data, handler SDK capabilities, UI/CSP/theme/native bridge, MCP tools or workspace CLI, local Docker or hobwork-wasm testing, branch previews/logs/invoke/auto-revert, or Hobwork-specific errors and limitations.
  DO NOT trigger for: ordinary application logic, library APIs, language syntax or general coding questions unrelated to Hobwork; routine edits/tests where no Hobwork platform behavior changes (check the guides if unsure).
---

# Hobwork host docs

Search and retrieve the current host-owned guides before implementing or debugging Hobwork platform behavior. The guides are mounted read-only at `/opt/hobwork/docs` and work offline through the `hobwork` CLI in a workspace (over bash or SSH); no network or host API is involved.

## Workflow

1. **Search** with a short, concrete query (2–5 words, one topic at a time):

   ```sh
   hobwork docs search "wasm runtime limits"
   hobwork docs search "containerfile rootless podman"
   ```

   The result lists guide `id [category] title` with a snippet. If results are weak or empty, rephrase once with the concrete platform term, then try `hobwork docs categories` or `hobwork docs list <category>`.

2. **Retrieve** the most relevant guide(s) by id (comma-separate multiple ids):

   ```sh
   hobwork docs retrieve runtime-container
   hobwork docs retrieve entrypoints,builds
   ```

   Read the relevant sections and examples. Follow the guide's limits and caveats as current host behavior.

3. **Verify** before finishing:
   - the chosen runtime/mode/config matches the guides and this repo's `hobwork.json`;
   - build/test commands and required files (lockfiles, `Containerfile`, `.wasm` output) match the guides;
   - secrets, egress, data and migrations respect the platform rules;
   - platform limitations (for example rootless Podman required for container/Wasm, no ambient network or Node built-ins in Wasm) are handled or reported clearly.

## Commands

```sh
hobwork docs list             # all guide ids, categories and descriptions
hobwork docs list runtime     # one category
hobwork docs categories       # categories with their guide ids
hobwork docs search "<query>" # offline ranked search
hobwork docs retrieve <id>    # print a guide (comma-separated ids allowed)
hobwork docs skill            # print this skill
hobwork docs version          # corpus hash and guide count
```

Over MCP (for chat clients and local checkouts without a workspace VM), the same guides are served by the `hobwork_docs` tool (actions `list`, `categories`, `search`, `retrieve`, `skill`, `version`) and as resources at `hobwork://docs/<id>`, with this skill at `hobwork://docs/skill`.

`hobwork docs version` prints a hash of the mounted guides and this skill, so you can identify which host docs build you are using. The mount comes from the running host release, so it is newer than platform notes copied into an existing hob repository; do not trust stale copied platform rules over `/opt/hobwork/docs`.

Guide ids are relative paths under `/opt/hobwork/docs` without `.md`; `README.md` is `index` and `SKILL.md` is this skill, not a guide.

## Catalog

- **general**: `index` — overview and guide map.
- **runtime**: `runtime`, `modes`, `entrypoints`, `runtime-vm`, `runtime-container`, `runtime-wasm`.
- **builds**: `builds`.
- **workflow**: `workflow`, `local-testing`.
- **security**: `secrets-network`.
- **data**: `data`.
- **handlers**: `handlers`.
- **tools**: `tools`.
- **ui**: `ui`, `ui-data`.
- **troubleshooting**: `troubleshooting`.
