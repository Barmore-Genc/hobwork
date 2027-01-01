import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { git, HOBWORK_IDENTITY } from './git.ts'
import { repoPath } from './host.ts'
import { platformDependencies, HOBWORK_PACKAGE_VERSION } from './platform.ts'
import { addPlatformDependencies, applyPlatformSetup, hobworkRegistryUrl, PLATFORM_SETUP_COMMIT, setHobworkRegistry } from './platform-setup.ts'
import { ALLOW_MAIN_ENV, createProject } from './projects.ts'
import { createTestHost } from './test-host.ts'
import { seedMain } from './test-project.ts'

const hosts: ReturnType<typeof createTestHost>[] = []
const root = resolve(import.meta.dirname, '../..')

afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose()
})

function testHost(): ReturnType<typeof createTestHost> {
  const host = createTestHost()
  hosts.push(host)
  return host
}

test('the project template lists every platform dependency the image provides', () => {
  const template = JSON.parse(readFileSync(join(root, 'templates/project/package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  expect(template.dependencies).toEqual({
    ...platformDependencies(),
    '@hobwork/sdk': HOBWORK_PACKAGE_VERSION,
    '@hobwork/theme': HOBWORK_PACKAGE_VERSION,
  })
  expect(platformDependencies()['@hobwork/sdk']).toMatch(/^1\.\d+\.\d+$/)
  expect(platformDependencies()['@hobwork/theme']).toMatch(/^1\.\d+\.\d+$/)
  expect(existsSync(join(root, 'templates/project/pnpm-lock.yaml'))).toBe(false)
})

test('adds the platform dependencies, keeps extras and sorts dependencies', () => {
  const raw = `${JSON.stringify(
    { name: 'filament', scripts: { test: 'vitest run' }, dependencies: { 'left-pad': '1.3.0', react: '0.0.0' } },
    null,
    2,
  )}\n`
  const { content, changed } = addPlatformDependencies(raw)
  expect(changed).toBe(true)
  const pkg = JSON.parse(content) as { name: string; scripts: Record<string, string>; dependencies: Record<string, string> }
  expect(pkg.name).toBe('filament')
  expect(pkg.scripts).toEqual({ test: 'vitest run' })
  expect(pkg.dependencies['left-pad']).toBe('1.3.0')
  expect(pkg.dependencies.react).toBe(platformDependencies().react)
  expect(pkg.dependencies['@hobwork/sdk']).toBe(platformDependencies()['@hobwork/sdk'])
  expect(Object.keys(pkg.dependencies)).toEqual(Object.keys(pkg.dependencies).sort())
  expect(content.endsWith('\n')).toBe(true)
  expect(addPlatformDependencies(content)).toEqual({ content, changed: false })

  expect(() => addPlatformDependencies('{ "dependencies": ["react"] }')).toThrow('dependencies must be an object')
  expect(() => addPlatformDependencies('null')).toThrow('must contain an object')
})

test('sets the host @hobwork registry and keeps the other .npmrc lines', () => {
  const url = 'https://hobwork.example/npm/'
  expect(setHobworkRegistry(undefined, url)).toEqual({
    content: `@hobwork:registry=${url}\n`,
    changed: true,
  })
  expect(setHobworkRegistry('', url)).toEqual({
    content: `@hobwork:registry=${url}\n`,
    changed: true,
  })
  expect(setHobworkRegistry(`${`@hobwork:registry=${url}\n`}`, url).changed).toBe(false)

  const existing = [
    '# local settings',
    'registry=https://registry.npmjs.org/',
    '@HOBWORK:registry=https://old.example/npm/',
    '@hobwork:registry=https://second.example/npm/',
    'auto-install-peers=true',
  ].join('\n')
  const updated = setHobworkRegistry(existing, url)
  expect(updated.changed).toBe(true)
  expect(updated.content).toBe(
    ['# local settings', 'registry=https://registry.npmjs.org/', `@hobwork:registry=${url}`, 'auto-install-peers=true'].join('\n') + '\n',
  )
})

test('the host registry URL ends with the npm route', () => {
  expect(hobworkRegistryUrl('https://hobwork.example')).toBe('https://hobwork.example/npm/')
  expect(hobworkRegistryUrl('https://hobwork.example///')).toBe('https://hobwork.example/npm/')
})

test('commits the platform setup on main without touching checkouts', async () => {
  const host = testHost()
  host.publicUrl = 'https://hobwork.example'
  await createProject(host, 'filament')
  const oldPackage = `${JSON.stringify({ name: 'filament', scripts: { test: 'true' }, dependencies: { 'left-pad': '1.3.0' } }, null, 2)}\n`
  const oldMain = await seedMain(host, 'filament', {
    'package.json': oldPackage,
    '.npmrc': 'registry=https://registry.npmjs.org/\n',
    'src/a.ts': 'export const a = 1\n',
  })
  const repo = repoPath(host, 'filament')

  expect(await applyPlatformSetup(host, 'filament')).toBe(true)
  const main = (await git(['--git-dir', repo, 'rev-parse', 'refs/heads/main'])).trim()
  expect(main).not.toBe(oldMain)
  expect((await git(['--git-dir', repo, 'rev-parse', 'main^'])).trim()).toBe(oldMain)
  expect(await git(['--git-dir', repo, 'log', '-1', '--format=%s', 'main'])).toBe(`${PLATFORM_SETUP_COMMIT}\n`)
  const pkg = JSON.parse(await git(['--git-dir', repo, 'show', 'main:package.json'])) as { dependencies: Record<string, string> }
  expect(pkg.dependencies).toEqual(
    Object.fromEntries(Object.entries({ ...platformDependencies(), 'left-pad': '1.3.0' }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  )
  expect(await git(['--git-dir', repo, 'show', 'main:.npmrc'])).toBe(
    'registry=https://registry.npmjs.org/\n@hobwork:registry=https://hobwork.example/npm/\n',
  )
  expect(await git(['--git-dir', repo, 'show', 'main:src/a.ts'])).toBe('export const a = 1\n')

  const before = main
  expect(await applyPlatformSetup(host, 'filament')).toBe(false)
  expect((await git(['--git-dir', repo, 'rev-parse', 'refs/heads/main'])).trim()).toBe(before)
})

test('the platform setup needs the host public URL and a main branch', async () => {
  const host = testHost()
  await createProject(host, 'filament')
  const repo = repoPath(host, 'filament')
  const before = (await git(['--git-dir', repo, 'rev-parse', 'refs/heads/main'])).trim()
  expect(await applyPlatformSetup(host, 'filament')).toBe(false)
  expect(await applyPlatformSetup({ ...host, publicUrl: 'https://hobwork.example' }, 'missing')).toBe(false)
  expect((await git(['--git-dir', repo, 'rev-parse', 'refs/heads/main'])).trim()).toBe(before)
})

test('keeps the executable mode of a file it updates', async () => {
  const host = testHost()
  host.publicUrl = 'https://hobwork.example'
  await createProject(host, 'filament')
  await seedMain(host, 'filament', { 'package.json': '{"name":"filament"}\n', '.npmrc': '' })
  const repo = repoPath(host, 'filament')
  const work = join(host.dataDir, 'mode-work')
  await git(['clone', '--quiet', '-b', 'main', repo, work])
  await git(['update-index', '--chmod=+x', '.npmrc'], { cwd: work })
  await git(['commit', '--quiet', '-m', 'Make .npmrc executable'], { cwd: work, env: HOBWORK_IDENTITY })
  await git(['push', '--quiet', 'origin', 'main:refs/heads/main'], { cwd: work, env: ALLOW_MAIN_ENV })
  expect((await git(['--git-dir', repo, 'ls-tree', 'main', '.npmrc'])).split(' ')[0]).toBe('100755')

  expect(await applyPlatformSetup(host, 'filament')).toBe(true)
  expect((await git(['--git-dir', repo, 'ls-tree', 'main', '.npmrc'])).split(' ')[0]).toBe('100755')
})
