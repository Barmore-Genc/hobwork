---
title: Data, files and migrations
description: Handler DB and migrations, app-mode /data, ctx.files, static mounts, uploads and branch DB/files behaviour.
category: data
---

# Data, files and migrations

## Handler DB (`ctx.db`)

- Built-in handler hobs store state in the hob SQLite DB through `ctx.db`: `query`, `get`, `run`, `batch` (one transaction). Parameters are `?` with an array or `:name` with an object. Tests use `createTestDb()` and `createTestContext({...})` from `@hobwork/sdk/testing`; each call gets a fresh in-memory DB with migrations applied.
- No interactive transactions: do read-then-write in one statement (`UPDATE ... WHERE`, `ON CONFLICT`, `RETURNING`) or use `batch`.
- One statement per call; no schema changes, `PRAGMA` (except introspection), `ATTACH` or `VACUUM` in handler code. Put schema changes in migration files.
- `hobwork sql "<statement>"` in a workspace queries the branch DB, a copy of production taken when the workspace VM starts (with the branch's migrations). Branch previews use the branch DB copy too; starting a workspace VM refreshes that copy from production, so preview data does not survive workspace/VM restart.

## Migrations

- Files live in `migrations/0001_name.sql`, applied in order on deploy and in migration dry runs. Numbered `.sql`, forward-only.
- Additive only: create tables/columns, use `STRICT` tables; never edit a merged migration; never drop or rename tables or columns. `merge` refuses destructive or schema-breaking migrations.
- Before merging, the pipeline dry run applies all migrations to an empty in-memory DB, then the new ones to a copy of the production DB in a short-lived no-network migration sandbox. It fails on SQL errors, an edited applied migration, a new table without `STRICT`, or any removed table/view/column (additive check). A failed dry run fails the `migrations` pipeline step. On deploy, migrations apply for real; a failure counts as "did not start" and triggers auto-revert. Restoring old code does not roll back data, which additive migrations keep compatible.
- Tests and workspace SQL run the same migration files; see [tools](tools.md) for `hobwork sql`.

## App-mode persistent data (`/data`)

- VM and container app-mode hobs get a writable per-hob data directory mounted at `/data` and `HOBWORK_DATA_DIR=/data`. Apps can use their own SQLite/files there.
- Storage lives with project data under `projects/<hob>/app-data` (previews under `app-data/previews/<branch>`), so it is kept with project data and moved to trash on deletion. Rootfs elsewhere is read-only; use `/tmp` for scratch.
- Wasm has no filesystem or `/data`; use host APIs or external storage. Handler mode keeps state in `ctx.db`/`ctx.files`, not `/data`.

## Files (`ctx.files`)

- Host-managed per-hob file store for things that do not fit in DB rows (photos, uploads). Handler mode `ctx.files`: `put(path, body)` (string/Uint8Array/ArrayBuffer/Blob/stream, up to 1 GB, replaces), `get(path)` (`{ path, size, modified, body, bytes(), text() }` or undefined), `stat(path)`, `delete(path)`, `list({ prefix, after, limit })` (path order, max 1000, pass last path as `after`). Errors throw `FilesError` with a `code`. Tests: `createTestContext()` starts with empty in-memory files (`createTestFiles()` standalone).
- Paths like `photos/2026/cat.jpg`: segments of letters, digits, `.`, `_`, `-`, none starting with `.`; a path is a file or directory, not both. Choose names/extensions in the handler, not from raw user input; store the path next to the DB row.
- **Branch previews share production's files** (no copy per branch): preview writes/deletes affect real files. Use a `preview/` prefix and clean up, or test with `createTestContext()`.
- Serve files without starting a handler via `static` in `hobwork.json`: `"static": { "/photos": { "dir": "photos" } }` serves `photos/2026/cat.jpg` at `/photos/2026/cat.jpg` on the app origin to signed-in users/share links; add `"public": true` for anyone with the link. Mounts win over UI files, cannot be under `/api`, `/_hobwork` or `/theme`. Browsers display images/audio/video/PDF/fonts/CSV/JSON/Markdown/plain text; other types (HTML/JS/CSS) are downloads. Route bodies are limited to 10 MB, so use uploads for larger files.
- **Uploads:** declare in `hobwork.json`, e.g. `"uploads": { "inbox": { "prefix": "inbox/", "maxBytes": 209715200, "types": ["image/*", ".3mf"] } }` (`maxBytes` defaults to 100 MB, max 1 GB; `types` filter what the UI accepts). UI calls `files.upload('inbox/benchy.3mf', file, { onProgress })` from `@hobwork/sdk/browser` (8 MB parts, retried, up to 1 GB; returns `{ path, size, modified }`); scripts use a token from `rotate_upload_token` (deployed version only; previews accept app uploads only) with `PUT <app origin>/_hobwork/files/inbox/<name>` and `Authorization: Bearer <token>`. A trigger `{ "upload": "inbox", "handler": "src/arrived.ts" }` runs when a file lands, with `ctx.payload` `UploadEvent` (`upload`, `path`, `size`, `modified`, `contentType`) and `ctx.caller` the uploader (null for token scripts). Uploading replaces a file at the same path, so pick unique paths.
- Storage has no quota but storage use is tracked and shown in the UI; total file limit is 1 GB per file, 256 MB per stored build.

See [handlers](handlers.md), [workflow](workflow.md) and [tools](tools.md).
