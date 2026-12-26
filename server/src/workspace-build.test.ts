import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { ensureAgent } from './agents.ts'
import { createDelivery } from './delivery.ts'
import { createProject } from './projects.ts'
import { createTestHost } from './test-host.ts'
import { fakePackageJson, seedBranch, seedMain } from './test-project.ts'
import { createPodmanBuildBackend } from './pipeline/podman-backend.ts'
import { fakePodmanRunner } from './container/test-podman.ts'
import { createWorkspaceBuildService } from './workspace-build.ts'
import { createWorkspaceApi } from './workspace-api.ts'
import { createWorkspaceManager, type ExecWorkspaceVm, type WorkspaceSession } from './workspaces.ts'

const CLI = resolve(import.meta.dirname, '../../packages/sdk/src/cli/main.ts')
const IMAGES = ['hobwork-builder:latest', 'hobwork-guard:latest', 'hobwork-runtime:latest']

let host: ReturnType<typeof createTestHost>

beforeEach(async () => {
  host = createTestHost()
  await createProject(host, 'filament')
})

afterEach(() => host.dispose())

test('runs canonical build and test in the builder container with the workspace checkout mounted', async () => {
  await seedMain(host, 'filament')
  const commit = await seedBranch(host, 'filament', 'spools', {
    'package.json': fakePackageJson(),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
  })
  expect(commit).toHaveLength(40)
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const workspace = await workspaces.open('filament', 'spools')
  // Uncommitted manifest change must not change the committed plan.
  writeFileSync(join(workspace.dir, 'package.json'), JSON.stringify({ name: 'changed', scripts: { build: 'echo hacked' } }))

  const commands: string[] = []
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (args, options) => {
      const command = args.at(-1)!
      commands.push(command)
      options.onOutput?.({ stream: 'stdout', text: `built ${command}\n` })
      return Promise.resolve({ exitCode: 0, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const service = createWorkspaceBuildService({ host, workspaces, backend })
  const result = await service.run('filament', 'spools', 'build')
  expect(result.ok).toBe(true)
  expect(result.output).toContain('$ pnpm run build')
  expect(commands).toEqual(['pnpm run build'])

  const builder = fake.findRun((args) => args.includes('hobwork-builder:latest'))
  expect(builder).toBeDefined()
  expect(builder!.args.some((arg) => arg.includes(`${workspace.dir}:/workspace:rw`))).toBe(true)
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)

  const testResult = await service.run('filament', 'spools', 'test')
  expect(testResult.ok).toBe(true)
  expect(commands).toEqual(['pnpm run build', 'pnpm run test'])
})

test('explains missing backends and that VM hobs build in their workspace VM', async () => {
  await seedMain(host, 'filament')
  await seedBranch(host, 'filament', 'vm-branch', {
    'package.json': fakePackageJson(),
    'hobwork.json': JSON.stringify({ runtime: 'vm' }),
  })
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const missing = createWorkspaceBuildService({ host, workspaces })
  expect(await missing.run('filament', 'vm-branch', 'build')).toMatchObject({ ok: false, output: expect.stringContaining('rootless Podman') })

  const fake = fakePodmanRunner({ images: IMAGES })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const service = createWorkspaceBuildService({ host, workspaces, backend })
  const vm = await service.run('filament', 'vm-branch', 'build')
  expect(vm.ok).toBe(false)
  expect(vm.output).toContain('inside the workspace VM')
  expect(fake.calls).toHaveLength(0)
})

test('refuses unsafe install settings in the committed tree before starting a builder', async () => {
  await seedMain(host, 'filament')
  await seedBranch(host, 'filament', 'spools', {
    'package.json': fakePackageJson(),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
    '.npmrc': 'registry=https://evil.example\n',
  })
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const fake = fakePodmanRunner({ images: IMAGES })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const service = createWorkspaceBuildService({ host, workspaces, backend })
  const result = await service.run('filament', 'spools', 'build')
  expect(result.ok).toBe(false)
  expect(result.output).toContain('.npmrc')
  expect(fake.calls).toHaveLength(0)
})

test('reports a failed build with exit status and frozen install hint', async () => {
  await seedMain(host, 'filament')
  await seedBranch(host, 'filament', 'spools', {
    'package.json': fakePackageJson(),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
  })
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (_args, options) => {
      options.onOutput?.({ stream: 'stderr', text: "ERR_PNPM_OUTDATED_LOCKFILE Cannot install with 'frozen-lockfile'\n" })
      return Promise.resolve({ exitCode: 1, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const service = createWorkspaceBuildService({ host, workspaces, backend })
  const result = await service.run('filament', 'spools', 'test')
  expect(result.ok).toBe(false)
  expect(result.output).toContain('exit code: 1')
  expect(result.output).toContain('pnpm-lock.yaml')
})

test('exposes hobwork build and test through the workspace API and CLI', async () => {
  await seedMain(host, 'filament')
  await seedBranch(host, 'filament', 'spools', {
    'package.json': fakePackageJson(),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
  })
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const delivery = createDelivery(host, { workspaces })
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (_args, options) => {
      options.onOutput?.({ stream: 'stdout', text: 'ok from builder\n' })
      return Promise.resolve({ exitCode: 0, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const build = createWorkspaceBuildService({ host, workspaces, backend })
  const handler = createWorkspaceApi({ host, workspaces, delivery, build })({ project: 'filament', branch: 'spools' })
  const session: WorkspaceSession = workspaces.openSession('filament', 'spools', ensureAgent(host.db, 'laptop'))
  const server: Server = createServer(async (req, res) => {
    const headers = new Headers(req.headers as Record<string, string>)
    headers.delete('transfer-encoding')
    headers.delete('connection')
    const response = await handler(
      new Request(`http://hobwork.internal${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' ? undefined : (Readable.toWeb(req) as ReadableStream),
        duplex: 'half',
      }),
    )
    res.writeHead(response.status, Object.fromEntries(response.headers))
    if (response.body) Readable.fromWeb(response.body as NodeReadableStream).pipe(res)
    else res.end()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const internalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const run = (args: string[]) =>
      new Promise<{ stdout: string; stderr: string; code: number }>((done) => {
        execFile(
          process.execPath,
          [CLI, ...args],
          { env: { PATH: process.env.PATH, HOBWORK_INTERNAL_URL: internalUrl, HOBWORK_SESSION: session.env.HOBWORK_SESSION ?? '' } },
          (err, stdout, stderr) => done({ stdout, stderr, code: err ? Number(err.code) : 0 }),
        )
      })
    const buildRun = await run(['build'])
    expect(buildRun).toMatchObject({ code: 0, stdout: expect.stringContaining('ok from builder') })
    const testRun = await run(['test'])
    expect(testRun).toMatchObject({ code: 0, stdout: expect.stringContaining('ok from builder') })
  } finally {
    session.close()
    await new Promise<void>((done) => server.close(() => done()))
  }
})


test('plans Wasm workspace commands from the committed runtime and language toolchain', async () => {
  await seedMain(host, 'filament')
  await seedBranch(host, 'filament', 'wasm-branch', {
    'go.mod': 'module example.com/house/tool\n\ngo 1.24\n',
    'go.sum': '',
    'cmd/tool/main.go': 'package main\nfunc main() {}\n',
    'hobwork.json': JSON.stringify({ runtime: 'wasm' }),
  })
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  const commands: string[] = []
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (args, options) => {
      commands.push(args.at(-1)!)
      options.onOutput?.({ stream: 'stdout', text: 'ok\n' })
      return Promise.resolve({ exitCode: 0, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: mkdtempSync(join(tmpdir(), 'hb-ws-')) })
  const service = createWorkspaceBuildService({ host, workspaces, backend })
  expect((await service.run('filament', 'wasm-branch', 'build')).ok).toBe(true)
  expect(commands).toContain(
    'mkdir -p dist && tinygo build -target=wasip2 -wit-world wasip2 -o dist/tool.wasm ./cmd/tool',
  )
  commands.length = 0
  expect((await service.run('filament', 'wasm-branch', 'test')).ok).toBe(true)
  expect(commands).toContain('go test -mod=readonly ./...')
})
