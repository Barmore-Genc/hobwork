import { expect, test } from 'vitest'
import { artifactKindForRuntime, FROZEN_INSTALL, MISSING_LOCKFILE, planProject } from './language.ts'

test('keeps Node scripts and pnpm install protections', () => {
  const pkg = JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', lint: 'oxlint', test: 'vitest run', build: 'vite build' } })
  const plain = planProject({ paths: ['package.json'], files: { 'package.json': pkg }, mode: 'handler' })
  expect(plain.language).toBe('node')
  expect(plain.steps.install).toEqual({ kind: 'skip', output: 'No extra dependencies. Platform packages come with the VM.' })
  expect(plain.steps.typecheck).toEqual({ kind: 'run', command: 'pnpm run typecheck' })
  expect(plain.steps.build).toEqual({ kind: 'run', command: 'pnpm run build' })

  const extras = JSON.stringify({ scripts: {}, dependencies: { 'left-pad': '1' } })
  expect(planProject({ paths: ['package.json'], files: { 'package.json': extras } }).steps.install).toEqual({
    kind: 'fail',
    output: MISSING_LOCKFILE,
  })
  expect(
    planProject({ paths: ['package.json', 'pnpm-lock.yaml'], files: { 'package.json': extras } }).steps.install,
  ).toEqual({ kind: 'run', command: FROZEN_INSTALL, pnpmHint: true })
})

test('explicit scripts override detection for every step', () => {
  const plan = planProject({
    paths: ['package.json'],
    files: { 'package.json': '{}' },
    scripts: { install: 'make deps', typecheck: 'make check', lint: 'make lint', test: 'make test', build: 'make dist' },
  })
  for (const step of ['install', 'typecheck', 'lint', 'test', 'build'] as const) {
    expect(plan.steps[step]).toEqual({ kind: 'run', command: `make ${step === 'install' ? 'deps' : step === 'build' ? 'dist' : step === 'typecheck' ? 'check' : step}` })
  }
})

test('detects Rust manifests and entrypoint', () => {
  const plan = planProject({
    paths: ['Cargo.toml', 'Cargo.lock', 'src/main.rs'],
    files: { 'Cargo.toml': '[package]\nname = "spool-sync"\nversion = "0.1.0"\n' },
    mode: 'app',
  })
  expect(plan.language).toBe('rust')
  expect(plan.entrypoint).toBe('spool-sync')
  expect(plan.steps.install).toEqual({ kind: 'run', command: 'cargo fetch --locked' })
  expect(plan.steps.typecheck).toEqual({ kind: 'run', command: 'cargo check --locked' })
  expect(plan.steps.build).toEqual({
    kind: 'run',
    command: 'mkdir -p dist && cargo build --release --locked && cp target/release/spool-sync dist/spool-sync',
  })
  expect(
    planProject({ paths: ['Cargo.toml'], files: { 'Cargo.toml': '[package]\nname = "x"\n' } }).steps.install.kind,
  ).toBe('fail')
})

test('detects Go manifests, command layout and entrypoint', () => {
  const plan = planProject({
    paths: ['go.mod', 'go.sum', 'cmd/tool/main.go'],
    files: { 'go.mod': 'module example.com/house/tool\n\ngo 1.24\n\nrequire example.com/x v1.0.0\n' },
    mode: 'app',
  })
  expect(plan.language).toBe('go')
  expect(plan.entrypoint).toBe('tool')
  expect(plan.steps.install).toEqual({ kind: 'run', command: 'go mod download' })
  expect(plan.steps.test).toEqual({ kind: 'run', command: 'go test -mod=readonly ./...' })
  expect(plan.steps.build).toEqual({ kind: 'run', command: 'mkdir -p dist && go build -mod=readonly -o dist/tool ./cmd/tool' })

  const root = planProject({
    paths: ['go.mod', 'main.go'],
    files: { 'go.mod': 'module example.com/house/server\n\ngo 1.24\n' },
    mode: 'app',
  })
  expect(root.entrypoint).toBe('server')
  expect(root.steps.install.kind).toBe('skip')
  expect(root.steps.build).toEqual({ kind: 'run', command: 'mkdir -p dist && go build -mod=readonly -o dist/server .' })

  const missingSum = planProject({
    paths: ['go.mod', 'main.go'],
    files: { 'go.mod': 'module x\n\nrequire example.com/a v1.0.0\n' },
    mode: 'app',
  })
  expect(missingSum.steps.install).toMatchObject({ kind: 'fail', output: expect.stringContaining('go.sum is missing') })
})

test('detects Python manifests, scripts and entrypoint', () => {
  const plan = planProject({
    paths: ['pyproject.toml', 'src/tool/__main__.py', 'tests/test_tool.py'],
    files: { 'pyproject.toml': '[project]\nname = "tool"\n\n[project.scripts]\ntool = "tool.cli:main"\n' },
    mode: 'app',
  })
  expect(plan.language).toBe('python')
  expect(plan.entrypoint).toEqual(['python3', '-m', 'tool.cli'])
  expect(plan.steps.test).toEqual({
    kind: 'run',
    command: 'python3 -m unittest discover -s tests || [ $? -eq 5 ]',
  })
  expect(
    planProject({
      paths: ['pyproject.toml'],
      files: { 'pyproject.toml': '[project]\nname = "tool"\n' },
    }).steps.test,
  ).toEqual({ kind: 'run', command: 'python3 -m unittest discover || [ $? -eq 5 ]' })
  expect(plan.steps.typecheck.kind).toBe('skip')
  expect(plan.steps.build.kind).toBe('skip')
  expect(plan.steps.install.kind).toBe('skip')
  expect(
    planProject({
      paths: ['pyproject.toml', 'requirements.txt'],
      files: { 'pyproject.toml': '[project]\nname = "tool"\n' },
    }).steps.install,
  ).toEqual({ kind: 'run', command: 'python3 -m pip install -r requirements.txt' })
  expect(
    planProject({ paths: ['pyproject.toml', 'uv.lock'], files: { 'pyproject.toml': '[project]\nname = "tool"\n' } }).steps.install,
  ).toMatchObject({ kind: 'fail', output: expect.stringContaining('scripts.install') })
})

test('detects app entrypoints from package.json', () => {
  const withMain = planProject({
    paths: ['package.json'],
    files: { 'package.json': JSON.stringify({ main: 'dist/server.js' }) },
    mode: 'app',
  })
  expect(withMain.entrypoint).toEqual(['node', 'server.js'])
  const withStart = planProject({
    paths: ['package.json'],
    files: { 'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }) },
    mode: 'app',
  })
  expect(withStart.entrypoint).toEqual(['sh', '-c', 'node server.js'])
  // Handler mode keeps the built-in runner as the Node default.
  expect(planProject({ paths: ['package.json'], files: { 'package.json': JSON.stringify({ main: 'x.js' }) }, mode: 'handler' }).entrypoint).toBeUndefined()
})

test('multiple manifests are ambiguous unless scripts override them', () => {
  const plan = planProject({
    paths: ['package.json', 'go.mod'],
    files: { 'package.json': '{}', 'go.mod': 'module x\n' },
    scripts: { build: 'make dist' },
  })
  expect(plan.language).toBeUndefined()
  expect(plan.steps.build).toEqual({ kind: 'run', command: 'make dist' })
  expect(plan.steps.test).toMatchObject({ kind: 'fail', output: expect.stringContaining('Multiple language manifests') })
})

test('unknown manifests fail steps clearly unless scripts are set', () => {
  const plan = planProject({ paths: ['README.md'], files: {}, scripts: { build: 'make dist' } })
  expect(plan.steps.install.kind).toBe('skip')
  expect(plan.steps.build).toEqual({ kind: 'run', command: 'make dist' })
  expect(plan.steps.test).toMatchObject({ kind: 'fail', output: expect.stringContaining('No package.json') })
})


test('Wasm plans use component artifacts and language-specific Wasm toolchains', () => {
  expect(artifactKindForRuntime('wasm')).toBe('wasm-component')
  expect(artifactKindForRuntime('container')).toBe('container-image')
  expect(artifactKindForRuntime('vm')).toBe('dist')

  const node = planProject({
    paths: ['package.json'],
    files: { 'package.json': JSON.stringify({ scripts: { build: 'vite build' } }) },
    runtime: 'wasm',
    mode: 'handler',
  })
  expect(node.steps.build).toEqual({ kind: 'run', command: 'pnpm run build' })
  expect(node.entrypoint).toBeUndefined()
  expect(planProject({ paths: ['package.json'], files: { 'package.json': '{}' }, runtime: 'wasm', mode: 'app' }).entrypoint)
    .toBeUndefined()

  const rust = planProject({
    paths: ['Cargo.toml', 'Cargo.lock', 'src/main.rs'],
    files: { 'Cargo.toml': '[package]\nname = "spool-wasm"\nversion = "0.1.0"\n' },
    runtime: 'wasm',
  })
  expect(rust.language).toBe('rust')
  expect(rust.entrypoint).toBe('spool-wasm.wasm')
  expect(rust.steps.typecheck).toEqual({ kind: 'run', command: 'cargo check --locked --target wasm32-wasip2' })
  expect(rust.steps.lint).toEqual({ kind: 'run', command: 'cargo clippy --all-targets --locked --target wasm32-wasip2' })
  expect(rust.steps.build).toEqual({
    kind: 'run',
    command: 'mkdir -p dist && cargo build --release --locked --target wasm32-wasip2 && cp target/wasm32-wasip2/release/spool-wasm.wasm dist/spool-wasm.wasm',
  })
  const rustLib = planProject({
    paths: ['Cargo.toml', 'Cargo.lock', 'src/lib.rs'],
    files: { 'Cargo.toml': '[package]\nname = "spool-wasm"\nversion = "0.1.0"\n' },
    runtime: 'wasm',
  })
  expect(rustLib.entrypoint).toBe('spool_wasm.wasm')
  expect(rustLib.steps.build).toEqual({
    kind: 'run',
    command: 'mkdir -p dist && cargo build --release --locked --target wasm32-wasip2 && cp target/wasm32-wasip2/release/spool_wasm.wasm dist/spool_wasm.wasm',
  })
  expect(
    planProject({ paths: ['Cargo.toml'], files: { 'Cargo.toml': '[package]\nname = "x"\n' }, runtime: 'wasm' }).steps.install.kind,
  ).toBe('fail')

  const go = planProject({
    paths: ['go.mod', 'go.sum', 'cmd/tool/main.go'],
    files: { 'go.mod': 'module example.com/house/tool\n\ngo 1.24\n\nrequire example.com/x v1.0.0\n' },
    runtime: 'wasm',
  })
  expect(go.entrypoint).toBe('tool.wasm')
  expect(go.steps.test).toEqual({ kind: 'run', command: 'go test -mod=readonly ./...' })
  expect(go.steps.typecheck).toEqual({ kind: 'run', command: 'tinygo build -target=wasip2 -wit-world wasip2 -o /tmp/hobwork-check.wasm ./cmd/tool' })
  expect(go.steps.build).toEqual({ kind: 'run', command: 'mkdir -p dist && tinygo build -target=wasip2 -wit-world wasip2 -o dist/tool.wasm ./cmd/tool' })
  expect(go.steps.lint.kind).toBe('skip')
  expect(
    planProject({
      paths: ['go.mod', 'main.go'],
      files: { 'go.mod': 'module example.com/x\n\nrequire example.com/a v1.0.0\n' },
      runtime: 'wasm',
    }).steps.install,
  ).toMatchObject({ kind: 'fail', output: expect.stringContaining('go.sum is missing') })

  const python = planProject({
    paths: ['pyproject.toml'],
    files: { 'pyproject.toml': '[project]\nname = "tool"\n' },
    runtime: 'wasm',
  })
  expect(python.entrypoint).toBeUndefined()
  expect(python.steps.build).toMatchObject({ kind: 'skip', output: expect.stringContaining('componentize-py') })
})

test('Wasm plans are driven by the runtime field when reading scripts and manifests', async () => {
  // The plan itself is pure; this guards against callers dropping `runtime`
  // when parsing hobwork.json/config in pipeline and runtime code.
  const wasm = planProject({
    paths: ['package.json'],
    files: { 'package.json': JSON.stringify({ scripts: { build: 'true' } }) },
    runtime: 'wasm',
  })
  const vm = planProject({
    paths: ['package.json'],
    files: { 'package.json': JSON.stringify({ scripts: { build: 'true' } }) },
    runtime: 'vm',
  })
  expect(wasm.steps.build).toEqual(vm.steps.build)
})
