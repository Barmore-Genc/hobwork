import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { startHostPipelineVm } from '../pipeline/host-backend.ts'
import type { StartPipelineVm } from '../pipeline/runner.ts'
import type { PipelineBackend } from '../pipeline/backend.ts'
import { createProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { fakePackageJson, seedMain } from '../test-project.ts'
import { createBuilder, saveBuild } from './builds.ts'
import { testComponent } from '../test-wasm.ts'

vi.setConfig({ testTimeout: 30_000 })

let host: ReturnType<typeof createTestHost>

beforeEach(async () => {
  host = createTestHost()
  await createProject(host, 'filament')
})

afterEach(() => host.dispose())

function withIcons(iconsCommand: string): StartPipelineVm {
  return async (options) => ({ ...(await startHostPipelineVm(options)), iconsCommand })
}

async function build(startVm: StartPipelineVm): Promise<string> {
  const commit = await seedMain(host, 'filament', {
    'package.json': fakePackageJson({ build: 'mkdir -p dist && printf page > dist/index.html' }),
    'hobwork.json': '{}',
  })
  return createBuilder(host, startVm).ensure('filament', commit)
}

test('renders the icon into the build', async () => {
  const dir = await build(withIcons(`sh -c 'mkdir -p dist/_hobwork/icons && printf "$0" > dist/_hobwork/icons/icon-32.png'`))
  expect(readFileSync(join(dir, '_hobwork/icons/icon-32.png'), 'utf8')).toBe('filament')
})

test('a build whose icon fails is kept without icons', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const dir = await build(withIcons('false'))
  expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe('page')
  expect(existsSync(join(dir, '_hobwork'))).toBe(false)
})

test('refuses a build output that contains a symbolic link', async () => {
  const commit = await seedMain(host, 'filament', {
    'package.json': fakePackageJson({ build: 'mkdir -p dist && printf page > dist/index.html && ln -s /etc/passwd dist/passwd' }),
    'hobwork.json': '{}',
  })
  await expect(createBuilder(host, startHostPipelineVm).ensure('filament', commit)).rejects.toThrow(/symbolic link at passwd/)
})

test('refuses a dist that is a symbolic link', async () => {
  const commit = await seedMain(host, 'filament', {
    'package.json': fakePackageJson({ build: 'ln -s /etc dist' }),
    'hobwork.json': '{}',
  })
  await expect(createBuilder(host, startHostPipelineVm).ensure('filament', commit)).rejects.toThrow('dist must be a directory')
})

test('refuses extras without a lockfile', async () => {
  const commit = await seedMain(host, 'filament', {
    'package.json': JSON.stringify({ ...JSON.parse(fakePackageJson()), dependencies: { 'left-pad': '1' } }),
    'hobwork.json': '{}',
  })
  await expect(createBuilder(host, startHostPipelineVm).ensure('filament', commit)).rejects.toThrow(
    'commit pnpm-lock.yaml',
  )
})


test('keeps execute bits on built entrypoints', async () => {
  const commit = await seedMain(host, 'filament', {
    'package.json': fakePackageJson({ build: 'mkdir -p dist && printf "#!/bin/sh\\n" > dist/server && chmod 755 dist/server' }),
    'hobwork.json': '{}',
  })
  const dir = await createBuilder(host, startHostPipelineVm).ensure('filament', commit)
  expect(statSync(join(dir, 'server')).mode & 0o111).not.toBe(0)
})


test('validates Wasm components before storing a build', async () => {
  const project = {
    'package.json': fakePackageJson({ build: 'true' }),
    'hobwork.json': JSON.stringify({ runtime: 'wasm', routes: { 'GET /x': { handler: 'src/x.ts' } } }),
  }
  const makeBackend = (bytes: Uint8Array): PipelineBackend => ({
    runtime: 'wasm',
    async start(options) {
      return {
        async stop() {},
        async exec(command, execOptions) {
          const vm = await startHostPipelineVm(options)
          const result = await vm.exec(command, execOptions)
          mkdirSync(join(options.dir, 'dist'), { recursive: true })
          writeFileSync(join(options.dir, 'dist', 'handler.wasm'), bytes)
          return result
        },
      }
    },
    async saveArtifact(input) {
      return saveBuild(input.host, input)
    },
  })
  const commit = await seedMain(host, 'filament', project)
  const dir = await createBuilder(host, makeBackend(testComponent())).ensure('filament', commit)
  expect(existsSync(join(dir, 'handler.wasm'))).toBe(true)

  const badCommit = await seedMain(host, 'filament', { ...project, description: 'bad' })
  await expect(createBuilder(host, makeBackend(testComponent({ exports: [] }))).ensure('filament', badCommit)).rejects.toThrow(
    /does not export/,
  )
})
