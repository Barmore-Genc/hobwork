---
title: Development workflow, previews and deploys
description: Branch workspace, canonical build/test, previews, merge/versions, logs/invoke, auto-revert, migration dry-run and rollback.
category: workflow
---

# Development workflow, previews and deploys

## Branches and workspace

- `main` is the deployed version and cannot be pushed to; create a branch for changes.
- **Work in a local checkout when you can.** Clone the hob with git (`<Hobwork host>/git/<hob>.git`; `get_hob` returns `gitUrl`; the password is an agent token), or over SSH with a key added by `add_ssh_key` (`get_hob` returns `gitSshUrl`, `ssh://git@<host>:<port>/<hob>.git`; no token, and a read-only key can fetch but not push), start each branch from the latest `main` (`git fetch origin && git switch -c <branch> origin/main`), run `pnpm install` when dependencies change, then `pnpm typecheck`, `pnpm lint` and `pnpm test` locally, commit, then `git push origin <branch>`. `package.json` lists every platform dependency at the image versions, with `@hobwork/sdk` and `@hobwork/theme` pinned to the exact versions the host serves, and `.npmrc` points them at the host's package registry (`<host>/npm/`), so `pnpm install` works in the checkout and picks up host SDK and theme updates; do not change those platform versions or other registry settings. Pushing a new branch creates it, like on GitHub. Pushes to `main`, pushes that delete a branch and refs that are not branches are refused; branch names follow the same rules as `create_branch` (segments of letters, digits, `.`, `_`, `-` starting with a letter or digit, at most 100 characters). A merge squashes the branch and moves it to the new `main`, so start the next change on a fresh branch from `origin/main`.
- **Remote tools are a last resort**, for clients that cannot check out the repository and run git (for example a chat client with no shell): `create_branch`, the file tools, `commit`, `bash` and SSH. They work on the branch's workspace: a Gondolin VM with the checkout at `/workspace`, Node/pnpm, Python 3 with pip, git, Go, Rust/Cargo and the platform packages. In the workspace `pnpm install` links the image's platform packages and downloads only extras from `pnpm-lock.yaml`; `pnpm add` and `pnpm remove` update `package.json` and `pnpm-lock.yaml` there. The checkout is a regular git clone with its origin set for the branch, so `git status`, `git commit`, `git pull` and `git push` work in the shell; `hobwork commit "<message>"` and the commit tool are shortcuts that commit everything and push it. `bash` runs one fresh shell per call over MCP; SSH (`ssh -p 2222 <hob>/<branch>@<host>`, add a key with `add_ssh_key`) gives a persistent shell. Every remote call is slow.
- Node/VM hobs: run `pnpm typecheck`, `pnpm lint`, `pnpm test`, build scripts in your checkout or the workspace. Container/Wasm hobs: `hobwork build` and `hobwork test` run the canonical builder in the pinned builder container with uncommitted files visible; they exist only on the host, so run them in the branch workspace (after pushing, over `bash` or SSH) and verify with them before merge. For quick local checks, run container images with Docker and run TypeScript/JavaScript Wasm components with the installable `hobwork-wasm` CLI from the host registry (see [local-testing](local-testing.md)); neither replaces the pipeline or a branch preview.
- `hobwork.json` `egress`/`resources` for a workspace VM are read from the committed branch head; an egress change applies from the next `bash`/SSH command after commit. Secret host/assignment changes apply right away (workspace VM replaced on fingerprint change). Secret changes also replace runtime instances on the next invocation.
- Platform docs: `/opt/hobwork/docs`, `/opt/hobwork/docs/SKILL.md`, `hobwork docs ...` in the workspace (see [tools](tools.md)).

## Commit and merge

1. Commit and push your changes, and keep the workspace clean; `merge` takes committed changes only and refuses uncommitted work.
2. `merge "<summary>"` (CLI/MCP) runs the pipeline in a temporary host-side clone: squashes the branch, rebases onto `main`, validates, runs install/typecheck/lint/test/build in the runtime's build sandbox (Gondolin pipeline VM for `vm`; rootless Podman builder container for `container`/`wasm`), runs the migration dry run, then squash-merges and deploys as a new version. On failure the failing step output is returned; fix and merge again.
3. Merge queue: one merge at a time per host (queued in DB, survives restart, visible in UI); a second branch waits, retries if the host budget is busy. If Hobwork restarts mid-merge the call answers that it is restarting: a merge cut in its pipeline is queued again and runs by itself; one that was already landing on `main` fails and says to check the versions list.
4. After success the branch and workspace reset to the new `main` (ignored files like `node_modules` stay). History is linear; every merge is one version; version 1 is the template commit.

## Branch previews

- A preview runs the branch's latest committed commit, not workspace files. Each request reads branch head; a new commit starts a new instance and retires the old one.
- Previews build on first use from that commit using the branch commit's `runtime` (rootless Podman builder for container/Wasm, pipeline VM for vm); builds keyed by tree so merging unchanged reuses the build.
- A preview has a separate runtime instance (VM, container pod or guest in the shared Wasm sidecar) labelled `preview <hob>/<branch>`, same resources, egress, secrets and devices as deployed. Preview idle timeout is the branch `idleTimeout` capped at 15 minutes; all runtimes share the 1-hour maximum lifetime and 5-minute request timeout.
- Preview data: DB is the branch DB copy (production copy with preview commit migrations applied; refreshed when the workspace VM restarts). **Files are shared with production** — preview writes/deletes affect real `ctx.files`; use a `preview/` prefix and clean up or test with `createTestContext`.
- Preview UI/routes are at the branch app origin; `invoke` with `branch` runs a handler entry; logs/invocations with `-b <branch>` or `branch` show that preview's records; `rotate_webhook_token` with `branch` creates a preview webhook URL. A preview crons/triggers do not fire automatically; run them manually with `invoke`.
- Previews are never watched by auto-revert.

## Deploy, versions and rollback

- Deploy ensures the build exists, applies new migrations to the hob DB (failure counts as "did not start"), switches crons/HA triggers, starts the new runtime instance and waits ready, switches traffic, then drains old invocations (up to 5 minutes) and stops the old instance.
- A version with no stored build is built on deploy/first use in a fresh build sandbox for its runtime.
- Restore version commits that version's tree as a new commit on `main` and deploys without running the pipeline; history is never rewritten; restoring code does not roll back data (additive migrations keep old versions safe).

## Logs, invocations and debugging

- Debug from logs and invocation records: `hobwork logs [-f] [-n N] [-b <branch>]`, `hobwork invocations [-n N] [-b <branch>]`, MCP `list_invocations`, `get_logs`, `tail_logs`, `pipeline_status`. `-b`/`branch='*'` covers all branches; filter `get_logs`/`tail_logs` with `invocation_id` on any branch.
- Each invocation records kind (route/webhook/cron/trigger), name, manual flag, start/duration/status/error/stack; handler `console.*` and `ctx.log` lines attach to the invocation. Runtime stdout/stderr and lifecycle events (start, stop, crash, deploy, auto-revert, egress-blocked, secret, ai-limit, pipeline, migration) are stored in the hob's log files; line length/rate limits apply.
- App-mode HTTP requests are tracked for readiness/idle/draining but are not recorded as per-request invocation rows; their app/container logs appear as runtime logs. Errors are returned to clients and logged; startup failures show in deploy/pipeline/auto-revert records.
- Blocked egress returns 403 and writes an `egress-blocked` log line; secret refusal returns 403 `hobwork_secret_not_allowed` and writes a rate-limited `secret` warn line.

## Auto-revert

- Only versions deployed by a merge are watched. A version is considered completely broken when it fails to start (VM boot failure/runner/app exits or not ready within 60s; component/Wasm instantiation trap; container start error) or has no successful invocation in the first hour with at least 5 failures spanning at least 3 minutes.
- One success ends the watch. Auto-revert restores version N-1 through the normal restore path, records an `auto-revert` log event and summary (`Auto-revert to version 4: ...`), and reports the pending revert in the merge result. A failed migration apply counts as did not start. Restores (including auto-reverts) are not watched, preventing loops. Missing runtime backend (`RuntimeUnavailable`) does not count against version health.

## Migration dry run

- Before merging, the pipeline applies the candidate's new `migrations/*.sql` to a copy of the production DB in a short-lived migration sandbox (no network). Failure fails the `migrations` step and blocks the merge. On deploy migrations are applied for real; a failure triggers auto-revert. See [data](data.md).

## Existing hobs and docs

- Existing hobs get current host docs immediately via the workspace mount `/opt/hobwork/docs` and `hobwork docs`, without rewriting their repos. On the first host start after an update, each hob's `main` gets a setup commit that lists the current platform dependencies in `package.json` and writes the `@hobwork:registry` line in `.npmrc`; restores reapply it afterward. New hobs get the current short `templates/project/AGENTS.md` and the same setup from the template. Repo-specific notes stay in `AGENTS.md`; platform rules come from the mounted docs. Optional template/doc sync is manual; copying platform docs into a repo is not needed and can go stale.
