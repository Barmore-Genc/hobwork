import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  cleanLockfile,
  compareExtras,
  extrasOf,
  findRealPnpm,
  HOST_PLATFORM_PACKAGES,

  isMutatingCommand,
  parseLockfileImporter,
  platformOverrides,
  platformPackagesIn,
  prepareInstall,
  unlinkedPlatformPackages,
} from '../src/cli/pnpm.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@hobwork/sdk':
        specifier: latest
        version: 1.1.1
      left-pad:
        specifier: 1.3.0
        version: 1.3.0
      react:
        specifier: 19.3.0
        version: 19.3.0
    devDependencies:
      vitest:
        specifier: 4.1.11
        version: 4.1.11
      zod:
        specifier: 4.6.5
        version: 4.6.5
`

test('lists platform packages from the image node_modules', () => {
  const platform = tempDir('hobwork-platform-')
  mkdirSync(join(platform, 'react'), { recursive: true })
  mkdirSync(join(platform, '@hobwork/sdk'), { recursive: true })
  mkdirSync(join(platform, '@hobwork/theme'), { recursive: true })
  mkdirSync(join(platform, '.pnpm'), { recursive: true })
  writeFileSync(join(platform, '.modules.yaml'), '')
  const names = platformPackagesIn(platform)
  expect([...names].sort()).toEqual(['@hobwork/sdk', '@hobwork/theme', 'react'])
  expect(platformOverrides(platform, names)).toEqual({
    '@hobwork/sdk': `link:${join(platform, '@hobwork/sdk')}`,
    '@hobwork/theme': `link:${join(platform, '@hobwork/theme')}`,
    react: `link:${join(platform, 'react')}`,
  })
})

test('keeps only dependencies outside the platform set', () => {
  const platform = new Set(['react', 'vitest', '@hobwork/sdk'])
  expect(
    extrasOf(
      {
        dependencies: { react: '19.3.0', 'left-pad': '1.3.0', '@hobwork/sdk': 'latest' },
        devDependencies: { vitest: '4.1.11', 'test-extra': '2.0.0' },
      },
      platform,
    ),
  ).toEqual({
    dependencies: { 'left-pad': '1.3.0' },
    devDependencies: { 'test-extra': '2.0.0' },
  })
})

test('reads the root importer dependencies from a pnpm lockfile', () => {
  expect(parseLockfileImporter(LOCKFILE)).toEqual({
    dependencies: { '@hobwork/sdk': 'latest', 'left-pad': '1.3.0', react: '19.3.0' },
    devDependencies: { vitest: '4.1.11', zod: '4.6.5' },
  })
  expect(parseLockfileImporter('lockfileVersion: 6\n')).toBeUndefined()
})

test('compares only the extra dependencies against the lockfile', () => {
  const platform = new Set(['react', 'vitest', '@hobwork/sdk', 'zod'])
  const manifest = extrasOf(
    { dependencies: { react: '19.3.0', 'left-pad': '1.3.0' }, devDependencies: { vitest: '4.1.11' } },
    platform,
  )
  const locked = parseLockfileImporter(LOCKFILE)!
  expect(compareExtras(manifest, locked, platform)).toEqual({ ok: true })

  const changed = compareExtras(
    { dependencies: { 'left-pad': '1.4.0' }, devDependencies: { 'test-extra': '1.0.0' } },
    locked,
    platform,
  )
  expect(changed.ok).toBe(false)
  if (!changed.ok) {
    expect(changed.details.join('\n')).toContain('left-pad (lockfile: 1.3.0, package.json: 1.4.0)')
    expect(changed.details.join('\n')).toContain('test-extra@1.0.0 was added')
  }
})

test('finds the real pnpm binary next to the wrapper', () => {
  expect(findRealPnpm({ HOBWORK_PNPM_REAL: '/opt/custom/pnpm' }, (path) => path === '/opt/custom/pnpm')).toEqual({
    command: '/opt/custom/pnpm',
    prefixArgs: [],
  })
  expect(findRealPnpm({}, (path) => path === '/usr/local/lib/node_modules/pnpm/pnpm')).toEqual({
    command: '/usr/local/lib/node_modules/pnpm/pnpm',
    prefixArgs: [],
  })
  expect(findRealPnpm({}, (path) => path === '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs')).toEqual({
    command: process.execPath,
    prefixArgs: ['--disable-warning=ExperimentalWarning', '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs'],
  })
  expect(findRealPnpm({}, () => false)).toBeUndefined()
})

test('prepares an install that links the platform packages and checks the extras lockfile', () => {
  const project = tempDir('hobwork-project-')
  const platformDir = tempDir('hobwork-platform-')
  mkdirSync(join(platformDir, 'react'), { recursive: true })
  mkdirSync(join(platformDir, '@hobwork/sdk'), { recursive: true })
  mkdirSync(join(platformDir, 'vitest'), { recursive: true })
  mkdirSync(join(platformDir, 'zod'), { recursive: true })
  const pkg = {
    name: 'hob',
    scripts: { test: 'vitest run' },
    dependencies: { '@hobwork/sdk': 'latest', react: '19.3.0', 'left-pad': '1.3.0' },
  }
  writeFileSync(join(project, 'package.json'), JSON.stringify(pkg, null, 2))
  const args = ['install', '--frozen-lockfile', '--ignore-pnpmfile']

  expect(prepareInstall(args, project, { CI: 'true' }, platformDir)).toMatchObject({
    kind: 'error',
    message: expect.stringContaining('ERR_PNPM_NO_LOCKFILE'),
  })

  writeFileSync(join(project, 'pnpm-lock.yaml'), LOCKFILE)
  const run = prepareInstall(args, project, { CI: 'true' }, platformDir)
  expect(run).toMatchObject({
    kind: 'run',
    projectRoot: project,
    overrides: {
      '@hobwork/sdk': `link:${join(platformDir, '@hobwork/sdk')}`,
      react: `link:${join(platformDir, 'react')}`,
    },
  })
  if (run.kind === 'run') {
    expect(run.args).toEqual(['install', '--ignore-pnpmfile', '--no-frozen-lockfile'])
    expect(run.frozen).toBe(true)
  }

  writeFileSync(join(project, 'package.json'), JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, 'left-pad': '1.4.0' } }))
  const outdated = prepareInstall(args, project, { CI: 'true' }, platformDir)
  expect(outdated).toMatchObject({ kind: 'error', message: expect.stringContaining('ERR_PNPM_OUTDATED_LOCKFILE') })

  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'hob', scripts: { test: 'vitest run' }, dependencies: { react: '19.3.0' } }))
  rmSync(join(project, 'pnpm-lock.yaml'))
  const noExtras = prepareInstall(['install'], project, { CI: 'true' }, platformDir)
  expect(noExtras).toMatchObject({ kind: 'run', args: ['install', '--no-frozen-lockfile'] })

  expect(prepareInstall(['run', 'test'], project, { CI: 'true' }, platformDir)).toEqual({ kind: 'pass' })
})

test('the wrapper runs pnpm in a staged project and passes the platform overrides', () => {
  const root = tempDir('hobwork-wrap-')
  const project = join(root, 'project')
  const platformDir = join(root, 'platform')
  mkdirSync(join(project, 'src'), { recursive: true })
  mkdirSync(join(platformDir, 'react'), { recursive: true })
  mkdirSync(join(platformDir, '@hobwork/sdk'), { recursive: true })
  mkdirSync(join(platformDir, 'vitest'), { recursive: true })
  mkdirSync(join(platformDir, 'zod'), { recursive: true })
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'hob', dependencies: { react: '19.3.0', 'left-pad': '1.3.0' } }),
  )
  writeFileSync(join(project, 'pnpm-lock.yaml'), LOCKFILE)
  writeFileSync(join(project, 'src/index.ts'), 'export const x = 1\n')
  const log = join(root, 'pnpm-call.json')
  const real = join(root, 'fake-pnpm')
  writeFileSync(
    real,
    `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
  overrides: process.env.pnpm_config_overrides,
  modulesDir: process.env.pnpm_config_modules_dir,
  hasManifest: fs.existsSync('package.json'),
  hasLockfile: fs.existsSync('pnpm-lock.yaml'),
  hasSourceLink: fs.existsSync('src/index.ts'),
  hasNodeModules: fs.existsSync('node_modules'),
}))
`,
  )
  chmodSync(real, 0o755)
  const script = resolve(import.meta.dirname, '../src/cli/pnpm.ts')
  const result = spawnSync(process.execPath, [script, 'install', '--frozen-lockfile'], {
    cwd: project,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      CI: 'true',
      HOBWORK_PNPM_REAL: real,
      HOBWORK_PLATFORM_DIR: platformDir,
    },
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  const call = JSON.parse(readFileSync(log, 'utf8')) as {
    cwd: string
    args: string[]
    overrides: string
    modulesDir: string
    hasManifest: boolean
    hasLockfile: boolean
    hasSourceLink: boolean
    hasNodeModules: boolean
  }
  expect(call.cwd).not.toBe(project)
  expect(call.cwd).toContain('hobwork-pnpm-')
  expect(call.args).toEqual(['install', '--no-frozen-lockfile'])
  expect(JSON.parse(call.overrides)).toEqual({
    '@hobwork/sdk': `link:${join(platformDir, '@hobwork/sdk')}`,
    react: `link:${join(platformDir, 'react')}`,
    vitest: `link:${join(platformDir, 'vitest')}`,
    zod: `link:${join(platformDir, 'zod')}`,
  })
  expect(call.modulesDir).toBe(join(realpathSync(project), 'node_modules'))
  expect(call).toMatchObject({ hasManifest: true, hasLockfile: true, hasSourceLink: true, hasNodeModules: false })
  expect(existsSync(call.cwd)).toBe(false)
})

test('cleans the wrapper overrides and platform links from a lockfile', () => {
  const raw = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false

overrides:
  '@hobwork/sdk': link:/node_modules/@hobwork/sdk
  react: link:/node_modules/react
  zod: 4.6.5

importers:

  .:
    dependencies:
      '@hobwork/sdk':
        specifier: link:/node_modules/@hobwork/sdk
        version: link:../../node_modules/@hobwork/sdk
      is-number:
        specifier: 7.0.0
        version: 7.0.0
      react:
        specifier: link:/node_modules/react
        version: link:../../node_modules/react
    devDependencies:
      vitest:
        specifier: 4.1.11
        version: 4.1.11

packages:

  is-number@7.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  is-number@7.0.0: {}
`
  const cleaned = cleanLockfile(raw, new Set(['@hobwork/sdk', 'react', 'vitest']))
  expect(cleaned).toBe(`lockfileVersion: '9.0'

settings:
  autoInstallPeers: false
  excludeLinksFromLockfile: false

overrides:
  zod: 4.6.5

importers:

  .:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0

packages:

  is-number@7.0.0:
    resolution: {integrity: sha512-x}

snapshots:

  is-number@7.0.0: {}
`)
  const platformOnly = cleanLockfile(
    `lockfileVersion: '9.0'

overrides:
  react: link:/node_modules/react

importers:

  .:
    dependencies:
      react:
        specifier: link:/node_modules/react
        version: link:../../node_modules/react

packages: {}
`,
    new Set(['react']),
  )
  expect(platformOnly).toBe(`lockfileVersion: '9.0'

importers:

  .: {}

packages: {}
`)
})

test('runs add in a staged project and copies the manifest and cleaned lockfile back', () => {
  const root = tempDir('hobwork-add-')
  const project = join(root, 'project')
  const platformDir = join(root, 'platform')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(platformDir, 'react'), { recursive: true })
  mkdirSync(join(platformDir, '@hobwork/sdk'), { recursive: true })
  mkdirSync(join(platformDir, 'typescript/bin'), { recursive: true })
  writeFileSync(join(platformDir, 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '6.0.3', bin: { tsc: 'bin/tsc' } }))
  writeFileSync(join(platformDir, 'typescript/bin/tsc'), '#!/usr/bin/env node\n', { mode: 0o755 })
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'hob', dependencies: { react: '19.3.0', typescript: '6.0.3' } }, null, 2) + '\n',
  )
  const real = join(root, 'fake-pnpm')
  writeFileSync(
    real,
    `#!/usr/bin/env node
const fs = require('node:fs')
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const staged = { ...manifest.dependencies }
manifest.dependencies['left-pad'] = '1.3.0'
fs.writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\\n')
fs.writeFileSync('pnpm-lock.yaml', \`lockfileVersion: '9.0'

overrides:
  react: link:/node_modules/react

importers:

  .:
    dependencies:
      left-pad:
        specifier: 1.3.0
        version: 1.3.0
      react:
        specifier: link:/node_modules/react
        version: link:../../node_modules/react

packages:

  left-pad@1.3.0: {}
\`)
fs.writeFileSync(${JSON.stringify(join(root, 'call.json'))}, JSON.stringify({ args: process.argv.slice(2), overrides: process.env.pnpm_config_overrides, modulesDir: process.env.pnpm_config_modules_dir, virtualStore: process.env.pnpm_config_virtual_store_dir, staged }))
`,
  )
  chmodSync(real, 0o755)
  const script = resolve(import.meta.dirname, '../src/cli/pnpm.ts')
  const result = spawnSync(process.execPath, [script, 'add', 'left-pad@1.3.0'], {
    cwd: project,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOBWORK_PNPM_REAL: real, HOBWORK_PLATFORM_DIR: platformDir },
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))).toMatchObject({
    dependencies: { 'left-pad': '1.3.0', react: '19.3.0', typescript: '6.0.3' },
  })
  const lockfile = readFileSync(join(project, 'pnpm-lock.yaml'), 'utf8')
  expect(lockfile).not.toContain('overrides:')
  expect(lockfile).not.toContain('link:')
  expect(lockfile).toContain('left-pad:')
  const call = JSON.parse(readFileSync(join(root, 'call.json'), 'utf8')) as {
    args: string[]
    overrides: string
    modulesDir: string
    virtualStore: string
    staged: Record<string, string>
  }
  expect(call.args).toEqual(['add', 'left-pad@1.3.0'])
  expect(JSON.parse(call.overrides)).toEqual({
    '@hobwork/sdk': `link:${join(platformDir, '@hobwork/sdk')}`,
    react: `link:${join(platformDir, 'react')}`,
  })
  expect(call.staged).toEqual({ react: '19.3.0' })
  expect(call.modulesDir).toBe(join(realpathSync(project), 'node_modules'))
  expect(call.virtualStore).toBe(join(realpathSync(project), 'node_modules', '.pnpm'))
  expect(isMutatingCommand(['add', 'x'])).toBe(true)
  expect(isMutatingCommand(['install'])).toBe(false)

  const blocked = spawnSync(process.execPath, [script, 'add', 'react@18.0.0'], {
    cwd: project,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOBWORK_PNPM_REAL: real, HOBWORK_PLATFORM_DIR: platformDir },
    encoding: 'utf8',
  })
  expect(blocked.status).toBe(1)
  expect(blocked.stderr).toContain('react is a platform package provided by Hobwork')
})

test('does not link platform packages with bins, even executable ones', () => {
  const platformDir = tempDir('hobwork-platform-')
  const project = tempDir('hobwork-project-')
  mkdirSync(join(platformDir, 'react'), { recursive: true })
  writeFileSync(join(platformDir, 'react', 'package.json'), JSON.stringify({ name: 'react', version: '19.3.0' }))
  mkdirSync(join(platformDir, 'typescript/bin'), { recursive: true })
  writeFileSync(join(platformDir, 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '6.0.3', bin: { tsc: 'bin/tsc' } }))
  writeFileSync(join(platformDir, 'typescript/bin/tsc'), '#!/usr/bin/env node\n', { mode: 0o755 })
  const unlinked = unlinkedPlatformPackages(platformDir, platformPackagesIn(platformDir))
  expect(unlinked.has('typescript')).toBe(true)
  expect(unlinked.has('zundo')).toBe(true)
  expect(unlinked.has('react')).toBe(false)
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'hob', dependencies: { react: '19.3.0', typescript: '6.0.3', zundo: '2.3.0' } }),
  )
  const prepared = prepareInstall(['install', '--frozen-lockfile'], project, { CI: 'true' }, platformDir)
  expect(prepared.kind).toBe('run')
  if (prepared.kind !== 'run') return
  expect(prepared.overrides).toEqual({ react: `link:${join(platformDir, 'react')}` })
  expect(prepared.omit.sort()).toEqual(['typescript', ...HOST_PLATFORM_PACKAGES.filter((name) => name !== 'react' && name !== 'typescript')].sort())
})

test('installs when the image lacks a platform package and has one whose bin cannot be made executable', () => {
  const platformDir = tempDir('hobwork-platform-')
  const project = tempDir('hobwork-project-')
  const tool = join(platformDir, '@bytecodealliance/componentize-js')
  mkdirSync(tool, { recursive: true })
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ name: '@bytecodealliance/componentize-js', version: '0.25.1', bin: { tool: 'cli.js' } }))
  writeFileSync(join(tool, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o644 })
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'hob', dependencies: { '@bytecodealliance/componentize-js': '0.25.1', zundo: '2.3.0' } }),
  )
  const script = resolve(import.meta.dirname, '../src/cli/pnpm.ts')
  const result = spawnSync(process.execPath, [script, 'install', '--frozen-lockfile'], {
    cwd: project,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tempDir('hobwork-home-'), HOBWORK_PNPM_REAL: spawnSync('which', ['pnpm'], { encoding: 'utf8' }).stdout.trim(), HOBWORK_PLATFORM_DIR: platformDir },
    encoding: 'utf8',
  })
  expect(result.stderr + result.stdout).not.toContain('ERR_')
  expect(result.status).toBe(0)
  // Left alone, since the image resolves it from the platform directory.
  expect(statSync(join(tool, 'cli.js')).mode & 0o777).toBe(0o644)
})

test('the shipped platform list matches the image', () => {
  const image = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../images/platform/package.json'), 'utf8'))
  expect(HOST_PLATFORM_PACKAGES).toEqual(Object.keys(image.dependencies).sort())
})
