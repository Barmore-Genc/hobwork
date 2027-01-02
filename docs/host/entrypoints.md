---
title: Entrypoints and auto-detection
description: hobwork.json runtime, mode, entrypoint, port, health and scripts, plus package.json, Cargo.toml, go.mod and pyproject.toml detection.
category: runtime
---

# Entrypoints and auto-detection

All Hobwork orchestration config lives in `hobwork.json` (JSONC: comments and trailing commas allowed; schema at `@hobwork/sdk/hobwork.schema.json`). Do not put Hobwork fields in language manifests.

```jsonc
{
  "runtime": "vm",
  "mode": "app",
  "entrypoint": "dist/server.js", // path, or argv array: ["python3", "server.py"]
  "port": 8080,
  "health": "/healthz",
  "scripts": {
    "install": "make deps",
    "typecheck": "make check",
    "lint": "make lint",
    "test": "make test",
    "build": "make dist"
  }
}
```

- `entrypoint` path is relative to the hob root and must not be absolute or contain `..`. A leading `dist/` is stripped when the stored build (contents of `dist/`) is mounted at `/app`.
- The stored build is the contents of `dist/` at `/app`; repo paths under `dist/` map to the build root.
- A string entrypoint must be an executable file in the built output. The VM/container filesystem does not apply a guest `chmod` to an existing file, so commit the executable bit (and preserve modes when copying) or create the file with an execute mode; otherwise use argv such as `["node", "server.js"]` or `["python3", "server.py"]`. Argv's first element is looked up on `PATH` unless it is a relative path in the build; `dist/...` args are rewritten to build-root paths when present.
- `port` defaults to 8080; the host also sets `HOBWORK_PORT` (and `PORT` in app mode). `health` is an app-mode path; 2xx means ready; without it, any HTTP answer from `/` means ready.
- `scripts` overrides automatic install/typecheck/lint/test/build commands; explicit scripts always win. Scripts run in a shell inside the build sandbox.
- `devices` asks the `container` runtime for host device nodes, such as a GPU under `/dev/dri`; it is refused on `vm` and `wasm` hobs. See [runtime-container](runtime-container.md#host-devices-gpu-and-other-device-nodes).

## Auto-detection

The pipeline reads manifests from git, not from the working checkout. If more than one supported manifest exists and a step is not overridden, install is skipped and typecheck/lint/test/build fail with a multiple-manifests ambiguity error; set `scripts` to choose.

| Manifest | Entrypoint default (app mode) | Detected steps | Wasm (`runtime: "wasm"`) |
|---|---|---|---|
| `package.json` (Node) | `bin` (string or single-entry object) → `["node", <path>]`; else `main` → `["node", <path>]`; else `scripts.start` → `["sh", "-c", <start>]` | `pnpm run typecheck`, `lint`, `test`, `build`; frozen `pnpm install --frozen-lockfile --ignore-pnpmfile` when extra deps exist and `pnpm-lock.yaml` is committed (platform packages in `package.json` come from the image and are linked, not downloaded) | Vite builds dashboard (if `index.html`) and `dist/handler.wasm`; entrypoint defaults to the component, not Node. |
| `Cargo.toml` (Rust) | Single `[[bin]]` name, or package name when `src/main.rs` exists → binary copied to `dist/<name>` | `cargo fetch --locked` (requires `Cargo.lock`), `cargo check --locked`, `cargo clippy --all-targets --locked`, `cargo test --locked`, release build copies bin targets to `dist/` | `check`/`clippy`/`build` add `--target wasm32-wasip2`; copies bin `target/wasm32-wasip2/release/<bin>.wasm` to `dist/<bin>.wasm`, or a `src/lib.rs` cdylib to `dist/<crate_name_underscored>.wasm`; `cargo test` stays native |
| `go.mod` (Go) | Exactly one `cmd/<name>` main package → `dist/<name>`, or root `main.go` → `dist/<module name>` | `go mod download` when `go.sum` exists (`go.sum` required if `require` is present), `go build -mod=readonly ./...`, `go vet -mod=readonly ./...`, `go test -mod=readonly ./...`, build into `dist/` | TinyGo `-target=wasip2 -wit-world wasip2` builds `dist/<name>.wasm` (commit `wit-bindgen-go` bindings and `go.sum`); `go test` stays ordinary Go; lint skipped |
| `pyproject.toml` (Python) | Single `[project.scripts]` target module → `["python3", "-m", <module>]`; else root `__main__.py` → `["python3", "__main__.py"]`; else single `(src/)?<pkg>/__main__.py` → `["python3", "-m", <pkg>]` | `python3 -m unittest discover -s tests` when `tests/*.py` exists else `python3 -m unittest discover` (exit code 5 for "no tests ran" on Python 3.12+ is treated as passing); typecheck/lint/build skipped; `requirements.txt` → `python3 -m pip install -r requirements.txt`; `uv.lock` without `scripts.install` fails (VM image has no uv) | No auto entrypoint; build skipped by default: supply `scripts.build` emitting `dist/<name>.wasm` (for example `componentize-py -d wit -w proxy componentize app -o dist/app.wasm` in the builder image) |

Notes:

- Python app mode needs `scripts.build` that copies source into `dist/` when there is no other build output. The guest VM has Python 3 with pip (`py3-pip`, no `ensurepip`/venv bootstrap and no uv); the builder image has pip, `uv` and `componentize-py`.
- Wasm entrypoints must be one `.wasm` path (an argv array must contain exactly one path). If `entrypoint` is omitted and `dist/` has one `.wasm`, it is selected; multiple `.wasm` files require an explicit `entrypoint`.
- Handler mode needs no entrypoint: it defaults to the built-in Node runner (`node /opt/hobwork/runner/main.ts`). A custom handler entrypoint is optional and must speak the invoke protocol.
- Node Wasm builds use only browser/web-standard globals and no Node built-ins; see [runtime-wasm](runtime-wasm.md)

## Examples

Node app:

```jsonc
{ "runtime": "container", "mode": "app", "entrypoint": ["node", "server.js"], "health": "/healthz" }
```

Go app (repo has `go.mod` and `cmd/server/main.go`; build outputs `dist/server`):

```jsonc
{ "mode": "app", "health": "/healthz" }
```

Python app in app mode (build copies source to `dist/__main__.py`):

```jsonc
{
  "mode": "app",
  "health": "/healthz",
  "scripts": { "build": "mkdir -p dist && cp __main__.py dist/__main__.py" }
}
```

Wasm Go handler component using TinyGo (toolchain pinned in builder image):

```jsonc
{ "runtime": "wasm", "scripts": { "test": "go test ./..." } }
```

See [modes](modes.md), [builds](builds.md) and [runtime-wasm](runtime-wasm.md).
