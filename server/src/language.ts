import { git } from './git.ts'
import { extraDependencies } from './platform.ts'
import type { AppMode, Entrypoint, ProjectScripts, RuntimeName, ScriptName } from './runtime/config.ts'

// Frozen install command for Node extras. `--ignore-pnpmfile` is a second line
// behind the validate step: a pnpmfile is code that runs during install and
// gets around allowBuilds.
export const FROZEN_INSTALL = 'pnpm install --frozen-lockfile --ignore-pnpmfile'
export const MISSING_LOCKFILE = 'pnpm-lock.yaml is missing. Run pnpm install in the workspace, then commit pnpm-lock.yaml'

export type LanguageName = 'node' | 'rust' | 'go' | 'python'

export const NPM_REGISTRY = 'registry.npmjs.org'

// Package registries needed by build toolchains. Pipeline and workspace build
// containers allow only these hosts for installs, never arbitrary egress.
export const REGISTRY_EGRESS: Record<LanguageName, string[]> = {
  node: [NPM_REGISTRY],
  rust: ['crates.io', 'index.crates.io', 'static.crates.io'],
  go: ['proxy.golang.org', 'sum.golang.org'],
  python: ['pypi.org', 'files.pythonhosted.org'],
}

export function buildEgress(language?: LanguageName): string[] {
  return language ? REGISTRY_EGRESS[language] : [NPM_REGISTRY]
}

// Containerfile RUN steps may install system packages or language dependencies
// from the usual public registries, still only through the host build proxy.
export const CONTAINERFILE_EGRESS = [
  ...new Set([
    ...Object.values(REGISTRY_EGRESS).flat(),
    'dl-cdn.alpinelinux.org',
    'deb.debian.org',
    'security.debian.org',
    'archive.ubuntu.com',
    'security.ubuntu.com',
    'registry-1.docker.io',
    'auth.docker.io',
    'production.cloudflare.docker.com',
    'ghcr.io',
    'pkg-containers.githubusercontent.com',
  ]),
]

export type LanguageInput = {
  // Every path in the candidate tree, relative to the hob root.
  paths: string[]
  // Contents of the manifests present in the tree.
  files: Partial<Record<'package.json' | 'Cargo.toml' | 'go.mod' | 'pyproject.toml' | 'pnpm-lock.yaml', string>>
  scripts?: ProjectScripts
  mode?: AppMode
  runtime?: RuntimeName
}

export type StepResolution =
  | { kind: 'run'; command: string; pnpmHint?: boolean }
  | { kind: 'skip'; output: string }
  | { kind: 'fail'; output: string }

export type BuildPlan = {
  language?: LanguageName
  // Present when more than one supported manifest exists and a step was not overridden.
  ambiguous?: string[]
  steps: Record<ScriptName, StepResolution>
  entrypoint?: Entrypoint
}

const MANIFESTS: readonly [LanguageName, 'package.json' | 'Cargo.toml' | 'go.mod' | 'pyproject.toml'][] = [
  ['node', 'package.json'],
  ['rust', 'Cargo.toml'],
  ['go', 'go.mod'],
  ['python', 'pyproject.toml'],
]

const NO_MANIFEST =
  'No package.json, Cargo.toml, go.mod or pyproject.toml was found. Add scripts in hobwork.json or add a language manifest'

const skip = (output: string): StepResolution => ({ kind: 'skip', output })
const run = (command: string, pnpmHint = false): StepResolution => ({ kind: 'run', command, ...(pnpmHint ? { pnpmHint: true } : {}) })
const fail = (output: string): StepResolution => ({ kind: 'fail', output })

function cargoTargets(toml: string): { packageName?: string; bins: string[] } {
  let section = ''
  let packageName: string | undefined
  const bins: string[] = []
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim()
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line)
    if (header) {
      section = header[1]!.trim()
      continue
    }
    if (section === 'package') {
      const match = /^name\s*=\s*"([^"]+)"/.exec(line)
      if (match) packageName = match[1]
    } else if (section === 'bin') {
      const match = /^name\s*=\s*"([^"]+)"/.exec(line)
      if (match) bins.push(match[1]!)
    }
  }
  return { ...(packageName ? { packageName } : {}), bins }
}

function goTargets(goMod: string, paths: string[]): { moduleName?: string; cmdDirs: string[]; rootMain: boolean } {
  const moduleName = /^module\s+(\S+)/m.exec(goMod)?.[1]?.split('/').at(-1)
  const cmdDirs = [
    ...new Set(
      paths
        .map((path) => /^cmd\/([^/]+)\/.+\.go$/.exec(path)?.[1])
        .filter((name): name is string => name !== undefined),
    ),
  ].sort()
  const rootMain = paths.includes('main.go')
  return { ...(moduleName ? { moduleName } : {}), cmdDirs, rootMain }
}

function pythonTargets(pyproject: string, paths: string[]): Entrypoint | undefined {
  let section = ''
  const scripts: string[] = []
  for (const raw of pyproject.split(/\r?\n/)) {
    const line = raw.trim()
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      section = header[1]!.trim()
      continue
    }
    if (section === 'project.scripts') {
      const match = /^[A-Za-z0-9_.-]+\s*=\s*"([^"]+)"/.exec(line)
      if (match) scripts.push(match[1]!)
    }
  }
  if (scripts.length === 1) {
    const module = scripts[0]!.split(':')[0]!.trim()
    if (module) return ['python3', '-m', module]
  }
  if (paths.includes('__main__.py')) return ['python3', '__main__.py']
  const packages = [
    ...new Set(
      paths
        .map((path) => /^(?:src\/)?([^/]+)\/__main__\.py$/.exec(path)?.[1])
        .filter((name): name is string => name !== undefined),
    ),
  ].sort()
  if (packages.length === 1) return ['python3', '-m', packages[0]!]
  return undefined
}

// The runtime mounts the stored dist/ contents at /app, so a repo path under
// dist/ is relative to the build root once it is deployed.
function buildPath(path: string): string {
  return path.replace(/^\.?\/?dist\//, '')
}

function nodeEntrypoint(pkg: Record<string, unknown>): Entrypoint | undefined {
  const bin = pkg.bin
  if (typeof bin === 'string' && bin) return ['node', buildPath(bin)]
  if (typeof bin === 'object' && bin !== null && !Array.isArray(bin)) {
    const values = Object.values(bin).filter((value): value is string => typeof value === 'string' && value.length > 0)
    if (values.length === 1) return ['node', buildPath(values[0]!)]
  }
  if (typeof pkg.main === 'string' && pkg.main) return ['node', buildPath(pkg.main)]
  const start = (pkg.scripts as Record<string, unknown> | undefined)?.start
  if (typeof start === 'string' && start.trim()) return ['sh', '-c', start]
  return undefined
}

// Works out what commands run the pipeline for a repo, from hobwork.json
// scripts and the language manifest. Explicit scripts always win.
export function planProject(input: LanguageInput): BuildPlan {
  const present = MANIFESTS.filter(([, path]) => input.paths.includes(path) || input.files[path] !== undefined)
  const scripts = input.scripts ?? {}
  const runtime = input.runtime ?? 'vm'
  const ambiguous = present.length > 1 ? present.map(([language]) => language) : undefined
  const language = present.length === 1 ? present[0]![0] : undefined

  const override = (name: ScriptName): StepResolution | undefined => {
    const command = scripts[name]
    return typeof command === 'string' && command.trim() !== '' ? run(command) : undefined
  }
  const missing = (name: ScriptName): StepResolution =>
    ambiguous
      ? fail(
          `Multiple language manifests found (${ambiguous.join(', ')}). Set "scripts.${name}" in hobwork.json to choose how to run it`,
        )
      : fail(NO_MANIFEST)

  const plans: Record<ScriptName, StepResolution> = {
    install: skip('No dependencies to install'),
    typecheck: missing('typecheck'),
    lint: missing('lint'),
    test: missing('test'),
    build: missing('build'),
  }

  let entrypoint: Entrypoint | undefined
  if (language === 'node') {
    let pkg: Record<string, unknown> | undefined
    try {
      pkg = JSON.parse(input.files['package.json'] ?? '{}') as Record<string, unknown>
    } catch (err) {
      const problem = fail(`package.json is not valid JSON: ${(err as Error).message}`)
      plans.install = problem
      plans.typecheck = problem
      plans.lint = problem
      plans.test = problem
      plans.build = problem
    }
    if (pkg) {
      const extras = extraDependencies(pkg)
      const hasLock = input.paths.includes('pnpm-lock.yaml') || input.files['pnpm-lock.yaml'] !== undefined
      plans.install =
        extras.length === 0
          ? skip('No extra dependencies. Platform packages come with the VM.')
          : hasLock
            ? run(FROZEN_INSTALL, true)
            : fail(MISSING_LOCKFILE)
      plans.typecheck = run('pnpm run typecheck')
      plans.lint = run('pnpm run lint')
      plans.test = run('pnpm run test')
      plans.build = run('pnpm run build')
      // A Wasm TypeScript/JavaScript hob builds a component from the Vite
      // handler bundle; its entrypoint is the resulting dist/*.wasm file,
      // chosen automatically (or explicitly with hobwork.json entrypoint).
      if (input.mode === 'app' && runtime !== 'wasm') entrypoint = nodeEntrypoint(pkg)
    }
  } else if (language === 'rust') {
    const cargo = input.files['Cargo.toml'] ?? ''
    const { packageName, bins } = cargoTargets(cargo)
    const mainTarget = bins.length === 1 ? bins[0] : bins.length === 0 && packageName && input.paths.includes('src/main.rs') ? packageName : undefined
    const libTarget = bins.length === 0 && packageName && !mainTarget && input.paths.includes('src/lib.rs') ? packageName.replace(/-/g, '_') : undefined
    const copyTargets = bins.length > 0 ? bins : mainTarget ? [mainTarget] : []
    if (runtime === 'wasm') {
      // cdylib Wasm components (the usual wit-bindgen proxy shape) land in
      // target/wasm32-wasip2/release under the crate lib name.
      const wasmName = mainTarget ?? libTarget
      if (wasmName) entrypoint = `${wasmName}.wasm`
      plans.install = input.paths.includes('Cargo.lock')
        ? run('cargo fetch --locked')
        : fail('Cargo.lock is missing. Run cargo fetch in the workspace, then commit Cargo.lock')
      plans.typecheck = run('cargo check --locked --target wasm32-wasip2')
      plans.lint = run('cargo clippy --all-targets --locked --target wasm32-wasip2')
      plans.test = run('cargo test --locked')
      plans.build = run(
        wasmName
          ? `mkdir -p dist && cargo build --release --locked --target wasm32-wasip2 && cp target/wasm32-wasip2/release/${wasmName}.wasm dist/${wasmName}.wasm`
          : 'cargo build --release --locked --target wasm32-wasip2',
      )
    } else {
      if (mainTarget) entrypoint = mainTarget
      plans.install = input.paths.includes('Cargo.lock')
        ? run('cargo fetch --locked')
        : fail('Cargo.lock is missing. Run cargo fetch in the workspace, then commit Cargo.lock')
      plans.typecheck = run('cargo check --locked')
      plans.lint = run('cargo clippy --all-targets --locked')
      plans.test = run('cargo test --locked')
      plans.build = run(
        copyTargets.length > 0
          ? `mkdir -p dist && cargo build --release --locked && cp ${copyTargets.map((name) => `target/release/${name} dist/${name}`).join(' ')}`
          : 'cargo build --release --locked',
      )
    }
  } else if (language === 'go') {
    const goMod = input.files['go.mod'] ?? ''
    const { moduleName, cmdDirs, rootMain } = goTargets(goMod, input.paths)
    const requires = /^\s*require\b/m.test(goMod)
    const target = cmdDirs.length === 1 ? cmdDirs[0] : cmdDirs.length === 0 && rootMain ? moduleName : undefined
    if (runtime === 'wasm') {
      if (target) entrypoint = `${target}.wasm`
      plans.install =
        input.paths.includes('go.sum')
          ? run('go mod download')
          : requires
            ? fail('go.sum is missing. Run go mod tidy in the workspace, then commit go.sum')
            : skip('No Go dependencies to install')
      plans.typecheck = cmdDirs.length === 1
        ? run(`tinygo build -target=wasip2 -wit-world wasip2 -o /tmp/hobwork-check.wasm ./cmd/${cmdDirs[0]}`)
        : cmdDirs.length === 0 && rootMain && moduleName
          ? run('tinygo build -target=wasip2 -wit-world wasip2 -o /tmp/hobwork-check.wasm .')
          : fail('A Wasm Go hob needs one main package in cmd/<name> or main.go, or set "scripts.typecheck" and "scripts.build" in hobwork.json')
      plans.lint = skip('TinyGo has no separate lint step; set "scripts.lint" in hobwork.json to run one')
      plans.test = run('go test -mod=readonly ./...')
      plans.build = cmdDirs.length === 1
        ? run(`mkdir -p dist && tinygo build -target=wasip2 -wit-world wasip2 -o dist/${cmdDirs[0]}.wasm ./cmd/${cmdDirs[0]}`)
        : cmdDirs.length === 0 && rootMain && moduleName
          ? run(`mkdir -p dist && tinygo build -target=wasip2 -wit-world wasip2 -o dist/${moduleName}.wasm .`)
          : fail('A Wasm Go hob needs one main package in cmd/<name> or main.go, or set "scripts.build" in hobwork.json')
    } else {
      if (target) entrypoint = target
      plans.install =
        input.paths.includes('go.sum')
          ? run('go mod download')
          : requires
            ? fail('go.sum is missing. Run go mod tidy in the workspace, then commit go.sum')
            : skip('No Go dependencies to install')
      plans.typecheck = run('go build -mod=readonly ./...')
      plans.lint = run('go vet -mod=readonly ./...')
      plans.test = run('go test -mod=readonly ./...')
      plans.build = run(
        cmdDirs.length === 1
          ? `mkdir -p dist && go build -mod=readonly -o dist/${cmdDirs[0]} ./cmd/${cmdDirs[0]}`
          : cmdDirs.length === 0 && rootMain && moduleName
            ? `mkdir -p dist && go build -mod=readonly -o dist/${moduleName} .`
            : 'go build -mod=readonly ./...',
      )
    }
  } else if (language === 'python') {
    const pyproject = input.files['pyproject.toml'] ?? ''
    if (runtime !== 'wasm') entrypoint = pythonTargets(pyproject, input.paths)
    plans.install = input.paths.includes('requirements.txt')
      ? run('python3 -m pip install -r requirements.txt')
      : input.paths.includes('uv.lock')
        ? fail('uv is not installed in the VM image. Set "scripts.install" in hobwork.json to install Python dependencies')
        : skip('No Python dependencies to install')
    plans.typecheck = skip('No Python typecheck command; set "scripts.typecheck" in hobwork.json to run one')
    plans.lint = skip('No Python lint command; set "scripts.lint" in hobwork.json to run one')
    // Python 3.12+ exits 5 when unittest discovers no tests; a project without
    // tests should still pass its test step.
    const unittest = input.paths.some((path) => /^tests\/.+\.py$/.test(path))
      ? 'python3 -m unittest discover -s tests'
      : 'python3 -m unittest discover'
    plans.test = run(`${unittest} || [ $? -eq 5 ]`)
    plans.build = runtime === 'wasm'
      ? skip('No Python Wasm build command; set "scripts.build" in hobwork.json to emit dist/<name>.wasm (for example with componentize-py)')
      : skip('No Python build command; set "scripts.build" in hobwork.json to produce dist/')
  }

  // Explicit overrides win over every detected default.
  for (const name of ['install', 'typecheck', 'lint', 'test', 'build'] as const) {
    plans[name] = override(name) ?? plans[name]
  }

  return {
    ...(language ? { language } : {}),
    ...(ambiguous ? { ambiguous } : {}),
    steps: plans,
    ...(entrypoint ? { entrypoint } : {}),
  }
}

export function artifactKindForRuntime(runtime: string): 'dist' | 'wasm-component' | 'container-image' {
  if (runtime === 'wasm') return 'wasm-component'
  if (runtime === 'container') return 'container-image'
  return 'dist'
}

// Reads the manifests and lockfiles from git, never from a checkout the VM can write.
export async function readLanguageInput(
  gitDir: string,
  commit: string,
  scripts: ProjectScripts | undefined,
  mode: AppMode | undefined,
  runtime?: RuntimeName,
): Promise<LanguageInput> {
  const tree = await git(['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', commit])
  const paths = tree.split('\n').filter(Boolean)
  const present = new Set(paths)
  const wanted = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'pnpm-lock.yaml'] as const
  const files: LanguageInput['files'] = {}
  await Promise.all(
    wanted.map(async (path) => {
      if (!present.has(path)) return
      const content = await git(['--git-dir', gitDir, 'show', `${commit}:${path}`])
      files[path] = content
    }),
  )
  return { paths, files, ...(scripts ? { scripts } : {}), ...(mode ? { mode } : {}), ...(runtime ? { runtime } : {}) }
}

// For callers that already have the scripts/mode from hobwork.json (runtime and builds).
export async function planProjectAtCommit(
  gitDir: string,
  commit: string,
  scripts: ProjectScripts | undefined,
  mode: AppMode | undefined,
  runtime?: RuntimeName,
): Promise<BuildPlan> {
  return planProject(await readLanguageInput(gitDir, commit, scripts, mode, runtime))
}
