---
title: MCP tools and workspace CLI
description: Offline docs skill/CLI, workspace hobwork commands, SSH and MCP tool groups for hobs, files, builds, secrets and debugging.
category: tools
---

# MCP tools and workspace CLI

## Working locally with git

The normal way to change a hob is a local checkout: clone `<Hobwork host>/git/<hob>.git` (the `get_hob` MCP tool returns `gitUrl`), create a branch from `main`, run the checks locally, commit and `git push origin <branch>`. The git password is an agent token. Or register an SSH key with `add_ssh_key` and clone over SSH (`git clone ssh://git@<host>:<port>/<hob>.git`; `get_hob` returns `gitSshUrl`), which needs no token and lets a read-only key fetch but not push. Pushing a new branch creates it; pushes to `main`, pushes that delete a branch and refs other than branches are refused by the pre-receive hook. After pushing, `merge` over MCP (or `hobwork merge` over SSH) runs the pipeline and deploys. For quick local checks, [local-testing](local-testing.md) covers Docker for container hobs and the installable `hobwork-wasm` CLI for Wasm hobs. The remote MCP tools below are a last resort for clients without a shell or checkout, because every call goes through a workspace VM on the host.

## Host docs skill and CLI

- Mounted read-only at `/opt/hobwork/docs` in every workspace; skill file `/opt/hobwork/docs/SKILL.md` (trigger/non-trigger description and search → retrieve → verify workflow).
- `hobwork docs list [category]`, `hobwork docs categories`, `hobwork docs search "<query>"`, `hobwork docs retrieve <id[,id]>`, `hobwork docs skill`, `hobwork docs version` (mounted corpus hash + guide count). Offline, no host API or network; works over bash and SSH. Check docs before runtime/mode/entrypoint/build/secrets/data/UI platform decisions. Do not trust stale platform docs copied into old repos; `/opt/hobwork/docs` comes from the running host release.
- Over MCP the same guides are always available without a workspace VM: the `hobwork_docs` tool (actions `list`, `categories`, `search`, `retrieve`, `skill`, `version`) and resources at `hobwork://docs/<id>` (`hobwork://docs/skill` for SKILL.md). A local checkout can read them there instead of starting a VM.

## Workspace CLI (`hobwork`)

Available inside workspace VMs over bash/SSH (installed by host, speaks internal API with the command's session identity):

```sh
hobwork status             # branch head, uncommitted changes, main version, deployed version, last pipeline run, app URLs
hobwork diff               # uncommitted diff
hobwork commit "<message>" # commit all changes and push to branch (shortcut for git add, commit and push)
hobwork merge "<summary>"  # run pipeline, squash-merge into main and deploy
hobwork build              # canonical build in rootless Podman builder (container/Wasm; uncommitted files included)
hobwork test               # canonical test in rootless Podman builder (container/Wasm)
hobwork logs [-f] [-n N] [-b <branch>]
hobwork invocations [-n N] [-b <branch>]
hobwork sql "<statement>"  # one SQL statement on branch DB copy of production
hobwork ha state <entity_id>
hobwork ha states [<domain>]
hobwork docs ...
```

`hobwork build`/`test` reject VM hobs (run configured scripts inside the workspace VM instead). They plan commands from the committed branch head and mount the workspace checkout for uncommitted changes; require host build service, rootless Podman and builder image. `logs`/`invocations` default to deployed version; `-b branch` preview records, `-b '*'` all. Exit codes: failure 1, usage error 2.

SSH: add key with MCP `add_ssh_key` or host CLI, connect with `ssh -p 2222 <hob>/<branch>@<host>` (or `<hob>+<branch>@`). Persistent shell; no port forwarding/SFTP. The checkout at `/workspace` is a regular git clone with origin set for the branch and a credential helper, so `git status`, `git commit`, `git pull` and `git push` work in the shell; `hobwork commit` is a shortcut. Git over SSH uses the same key: clone, fetch and push hob repositories with `git clone ssh://git@<host>:2222/<hob>.git` (or `ssh://<hob>@<host>:2222/<hob>.git`; `get_hob` returns `gitSshUrl`). Read-only keys cannot push, and the pre-receive hook still refuses `main`, branch deletions and non-branch refs.

## MCP tools (selected groups)

- **Hobs**: `list_hobs` (starred first, `description`, tags, storage; query language `name:`, `tag:`, `is:starred`, `-`), `star_hob`, `tag_hob`, `create_hob` (from template), `get_hob` (entry points, version/status, app URLs, preview URLs, AI models/limits/spend). Only people delete/rename/restore hobs.
- **Branches & files**: `create_branch`, `list_branches`, `delete_branch`; `read_file`, `write_file`, `edit_file`, `delete_file`, `list_files`, `search` (workspace/git-backed; uncommitted visible to writers; read-only credentials see committed only); `bash` (fresh shell in workspace VM, cwd, 120 s default timeout max 600 s, combined output cut middle); `commit`, `diff`, `log`. Prefer a local clone and push; these are for clients that cannot check them out.
- **Delivery**: `merge` (pipeline + deploy; answers after about 45 s with the queue position if not finished), `merge_status`, `pipeline_status`, `list_versions`, `restore_version` (no pipeline; deploys old tree). Merge requires committed clean workspace.
- **Runtime/debug**: `invoke` (handler mode route/cron/webhook/trigger by hand; `branch` preview), `list_invocations`, `get_logs`, `tail_logs` (filter branch/invocation_id), `rotate_webhook_token` (optionally `branch`, `secret`), `rotate_upload_token` (upload token). App-mode hobs cannot be `invoke`d; use preview/app URL and logs.
- **Secrets**: `list_secrets` (names, hosts, headers, assignments, pendingHosts; never values), `assign_secret`, `unassign_secret`, `request_secret_hosts`. Only users create values/set hosts; webhook tokens are the exception via `rotate_webhook_token` with `secret`.
- **Home Assistant**: `ha_*` read-only tools (devices, entities, state, services, triggers, automations, related, traces, history, logbook, system log, statistics, listen); `update_ha_services` to allow service/event calls. HA token must be admin for some reads; times ISO 8601.
- **Browser**: `browser_open`, `browser_act`, `browser_read`, `browser_evaluate`, `browser_screenshot`, `browser_tabs`, `browser_close` on declared `browser.sites`; `set_branch_browser` approves previews. Shared browser tabs/logins with handlers; responses redact secrets; screenshots mask typed secret fields.
- **Devices**: `list_devices` (read-only), capabilities including notifications/liveActivities.
- **AI**: `set_ai_model` sets hob models (or host-wide if access allows); people set limits in UI. `get_hob` shows current models, limits, spend.
- **SSH keys**: `add_ssh_key`, `list_ssh_keys`, `revoke_ssh_key` for the calling agent.
- **UI**: `show_hob` shows user a hob or committed branch preview (embedded where supported; returns share link).
- **System**: `set_branch_home_assistant`, `browser_*`, etc. See `tools/list` for exact schemas.

Debug from logs/invocations instead of guessing; check docs via `hobwork docs search` before platform changes.
