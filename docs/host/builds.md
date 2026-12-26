---
title: Builds and scripts
description: How pipeline and deploy builds choose install, typecheck, lint, test and build commands.
category: builds
---

# Builds and scripts

The pipeline runs `validate`, `install`, `typecheck`, `lint`, `test`, `build` and the migration dry run. The candidate checkout runs in a fresh VM per pipeline run; `dist/` is copied to host build storage after the VM stops.

Commands are detected from the repository language manifest:

- Node (`package.json`): `pnpm run <script>`, with frozen pnpm installs when extra dependencies are present (`pnpm install --frozen-lockfile --ignore-pnpmfile`) and `pnpm-lock.yaml` required.
- Rust (`Cargo.toml`): `cargo fetch --locked`, `cargo check --locked`, `cargo clippy --all-targets --locked`, `cargo test --locked`, and a release build copying binary targets into `dist/`. `Cargo.lock` is required.
- Go (`go.mod`): `go mod download`, `go build -mod=readonly ./...`, `go vet -mod=readonly ./...`, `go test -mod=readonly ./...`, and `cmd/<name>` or a root `main.go` built into `dist/`. `go.sum` is required when the module has requirements.
- Python (`pyproject.toml`): stdlib `python3 -m unittest discover`, with typecheck, lint and build skipped by default. Typecheck/lint/build/install can be supplied in `scripts`; a Python app needs a build script that copies its source into `dist/` when no build output is otherwise produced.

Any step can be overridden in `hobwork.json`:

```json
{
  "scripts": {
    "install": "make deps",
    "typecheck": "make check",
    "lint": "make lint",
    "test": "make test",
    "build": "make dist"
  }
}
```

Explicit scripts always win. If more than one supported manifest is present, steps that are not overridden fail with an ambiguity message instead of guessing. The pnpm workspace, `.npmrc` and pnpmfile protections still apply to Node hobs.

A string `entrypoint` must be an executable file in the built output. VM builds run in a shared checkout whose guest filesystem does not apply `chmod` to an existing file, so commit the executable bit (and copy with permissions) or create the file with an execute mode; otherwise use an argv entrypoint such as `["python3", "server.py"]` or `["node", "server.js"]`.
