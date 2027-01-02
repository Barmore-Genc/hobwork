# Working on this hob

This is a Hobwork project: a hob with handlers (routes, crons, webhooks, triggers) and an optional dashboard. Change it on a branch; `merge` tests, merges and deploys it.

## Current host docs

Platform behavior belongs to the running host, not to notes copied into this repo. Before changing Hobwork behavior, read the host docs skill. Over MCP, use the `hobwork_docs` tool (actions `list`, `categories`, `search`, `retrieve`, `skill`, `version`) or the resources at `hobwork://docs/<id>`; in a workspace shell or over SSH:

```sh
hobwork docs skill                 # /opt/hobwork/docs/SKILL.md
hobwork docs search "<query>"      # short, concrete query
hobwork docs retrieve <id[,id]>    # read only the relevant guides
hobwork docs list [category]       # all guides or one category
hobwork docs categories
hobwork docs version               # mounted corpus hash and guide count
```

Check the guides before changing `runtime` (`vm` default, `container` or `wasm`), `mode` (`handler` or `app`), entrypoints/ports/health/scripts, language manifests, builds (`hobwork build`/`hobwork test` for container/Wasm), Podman/`Containerfile`, Wasm components, secrets/egress, DB/files/migrations/app data, UI/CSP/native features, or deploy/preview behavior. The guides are mounted read-only at `/opt/hobwork/docs` in every workspace and work offline; trust them over stale platform rules in this repo. Keep repo-specific notes here and leave platform rules to the host.

## Repo layout

- `hobwork.json`: the only Hobwork config (JSONC; schema at `@hobwork/sdk/hobwork.schema.json`). Declares runtime/mode/entrypoint/scripts when needed, routes/crons/webhooks/triggers, `egress`, `csp`, `crossAppRequests`, uploads, static mounts and settings. Only what is declared here runs.
- Set `description` in `hobwork.json` to one line about the hob, written for the person using it ("Tracks the spools on the shelf and what to reorder"), not for a developer. Set `icon` to an emoji or an image path in the repo.
- `src/`: handlers. The template's greeting examples (`src/greeting-route.ts`, `src/greeting.ts`, `src/morning-greeting.ts`, the route in `hobwork.json` and the greeting tests) are starter code; delete them once the hob has its own handlers. Each handler default-exports a function typed `Handler` (`RequestHandler` for routes/webhooks) from `@hobwork/sdk`; see the handlers and data guides for `ctx` and SDK capabilities.
- `ui/`, `index.html`: the dashboard (React + Tailwind) on the hob's app origin. Call routes with `api` from `@hobwork/sdk/browser`; style with theme utilities (`bg-bg`, `bg-surface`, `border-border`, `text-fg`, `text-muted`, `bg-accent`, `text-accent-fg`, `text-danger`, ...) rather than fixed colors or `dark:`; use `native` from `@hobwork/sdk/native` for features available in the Hobwork app. A hob with no UI deletes both `ui/` and `index.html`; the build skips the UI. `/_hobwork/` is reserved.
- `migrations/`: numbered `0001_name.sql` files, applied in order on deploy. Forward-only and additive.
- `tests/`: Vitest. Test files share one module cache; mocks, globals and env vars reset after each test. Use `createTestContext()` / `createTestDb()` from `@hobwork/sdk/testing`.
- `package.json`: every platform dependency at the version the host provides, `@hobwork/sdk` and `@hobwork/theme` from this host's package registry, and any extra npm packages. `.npmrc` points `@hobwork` packages at the host registry. `pnpm install` works in a local checkout; on Hobwork the platform packages come from the image and only extras are downloaded. The workspace VM also has `python3` with pip for ad-hoc scripts; handlers, tests and the build stay TypeScript unless the hob opts into another runtime/language from the guides.

## Keeping the hob correct

- Handlers are like AWS Lambda functions: nothing in memory survives between invocations, and there are no servers, timers or background loops. Keep state in `ctx.db`, files in `ctx.files`, and use crons for recurring work.
- Follow the data guide for `ctx.db` transactions, migrations, `static` mounts, uploads and `/data`. Branch previews share production's `ctx.files` but have a branch copy of the DB.
- Follow the secrets and network guide for `egress`, private targets, `ctx.secrets` placeholders and HTTPS-only host substitution; never write secret values in source. Egress edits apply in a workspace from the next command after commit; secret changes replace runtime/workspace instances on next use.
- Follow the UI guide for the strict CSP and cross-app rules. Bundle dependencies with Vite; no inline scripts or CDN scripts. Add only needed sources in `hobwork.json` `csp`; use `crossAppRequests` to let another hob's app call this app.
- Home Assistant, browser, mail, devices, notifications, Live Activities, widgets, intents and share targets are documented in the guides and `@hobwork/sdk` types; declare triggers/entries in `hobwork.json` and check the guides before using them.
- Prefer the platform packages (React, Tailwind, Vite, Vitest, TypeScript, oxlint, zod, date-fns, TanStack Query, TanStack Router, Zustand, zundo). Add another npm package only when none does the job: `pnpm add <package>` in a local checkout or the workspace, or edit `package.json` and run `pnpm install` locally, then commit `pnpm-lock.yaml`. Merging installs extras from the lockfile and links the platform packages from the image. Do not change the platform package versions or the `@hobwork:registry` line in `.npmrc`; the host owns them, and other registry settings are refused. Versions released in the last 3 days are not installed, and install scripts run only for packages listed under `allowBuilds` in `pnpm-workspace.yaml`.
- Every change needs tests. `merge` runs typecheck, lint, tests and build and refuses on failure. Debug from logs and invocation records, not guesses.

## Workflow

1. Work in a local checkout when you can. Clone the repository with git (`git clone <gitUrl>`; the `get_hob` MCP tool returns `gitUrl`, and the git password is an agent token), or over SSH with a key added by `add_ssh_key` (`gitSshUrl`), then start a branch from the latest `main` (`git fetch origin && git switch -c <branch> origin/main`) and stay on it; `main` is deployed and cannot be pushed to.
2. Make the change and run `pnpm install` if dependencies changed, then `pnpm typecheck`, `pnpm lint` and `pnpm test` in your checkout. For a quick local check of a container hob, build and run its image with Docker; for a Wasm hob, install the `hobwork-wasm` CLI from the host registry (`npm install -g @hobwork/wasm-cli --@hobwork:registry=https://<host>/npm/`) to build, serve and invoke the component against local `ctx.db` and `ctx.files`. For container/Wasm hobs, `hobwork build` and `hobwork test` remain the canonical builds/tests with uncommitted files visible; they run on Hobwork, so commit and push first and run them in the branch workspace (see the builds and local testing guides).
3. Commit and push the branch: `git push origin <branch>`. Pushing a new branch creates it. Hobwork refuses pushes to `main`, pushes that delete a branch, and anything that is not a branch.
4. Run the pipeline and deploy with the `merge` MCP tool (or `hobwork merge "<summary>"` in the branch workspace or over SSH). Merge builds, migrates, deploys and returns any failing step output. The merge squashes the branch and moves it to the new `main`, so for further work start a new branch from the latest `main` (`git fetch origin && git switch -c <next> origin/main`).
5. Verify with `invoke` (handler mode), branch previews, `list_invocations` and `get_logs`. A merge that fails to start or keeps failing is reverted automatically; check the logs.

Without a local checkout (for example a chat client with no shell), use the remote tools instead: create a branch on Hobwork with `create_branch`, then work in the branch workspace (a VM with the checkout at `/workspace`, Node, pnpm, git and the platform packages) with the `bash` MCP tool, the file tools or SSH (`ssh <hob>/<branch>@<host>`; add a key with `add_ssh_key` first). The checkout is a regular git clone with its origin set for the branch, so `git status`, `git commit`, `git pull` and `git push` work in the shell; `hobwork commit "<message>"` and the `commit` tool are shortcuts that commit everything and push it. `pnpm install` links the image's platform packages and downloads only extras; `pnpm add` and `pnpm remove` update `package.json` and `pnpm-lock.yaml` there. `hobwork status`, `diff`, `logs`, `invocations`, `sql`, `ha` and `docs` work in the shell too. These tools are much slower than a local checkout, so use them only when you cannot run git yourself.
