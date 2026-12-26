import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, test } from 'vitest'
import { Podman } from './podman.ts'
import { containerImages, ensureContainerImage } from './images.ts'
import { createContainerRuntimeBackend } from './runtime-backend.ts'
import { fakePackageJson, seedBranch, seedMain } from '../test-project.ts'
import { createProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { git } from '../git.ts'
import { repoPath } from '../host.ts'
import { runPipeline } from '../pipeline/runner.ts'
import { createPodmanBuildBackend } from '../pipeline/podman-backend.ts'
import { createWorkspaceBuildService } from '../workspace-build.ts'
import { createWorkspaceManager, type ExecWorkspaceVm } from '../workspaces.ts'
import { parseProjectConfig } from '../runtime/config.ts'
import { transportFetch } from '../runtime/transport.ts'

// Runs against real rootless Podman and the pinned images from
// images/container/build.sh. Enable with `pnpm -C server test:podman`.
// The images and rootless Podman are required; rootful Podman is refused.
const enabled = process.env.HOBWORK_PODMAN_TESTS === '1'
const dirs: string[] = []
const stops: (() => Promise<void>)[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-live-'))
  dirs.push(dir)
  return dir
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check().catch(() => false)) return
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const APP = `const http = require('node:http')
const net = require('node:net')
const port = Number(process.env.HOBWORK_PORT)
const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200); res.end('ok'); return }
  if (req.url === '/env') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ key: process.env.API_KEY, proxy: process.env.HTTPS_PROXY, data: process.env.HOBWORK_DATA_DIR }))
    return
  }
  if (req.url === '/direct') {
    const socket = net.connect(80, '1.1.1.1')
    const done = (value) => { socket.destroy(); res.end(value) }
    socket.setTimeout(1500, () => done('timeout'))
    socket.on('connect', () => done('connected'))
    socket.on('error', (err) => done('blocked:' + err.code))
    return
  }
  if (req.url === '/blocked') {
    const req2 = http.get({ host: '127.0.0.1', port: 3128, path: 'http://blocked.example/' }, (res2) => {
      res.end('status:' + res2.statusCode); res2.resume()
    })
    req2.on('error', (err) => { res.writeHead(500); res.end(err.message) })
    return
  }
  if (req.url === '/internal') {
    const req2 = http.get({ host: '127.0.0.1', port: 3128, path: 'http://hobwork.internal/v1/echo' }, (res2) => {
      const chunks = []
      res2.on('data', (c) => chunks.push(c))
      res2.on('end', () => res.end(Buffer.concat(chunks)))
    })
    req2.on('error', (err) => { res.writeHead(500); res.end(err.message) })
    return
  }
  res.end('not found')
})
server.listen(port, '127.0.0.1')
`

describe.runIf(enabled)('rootless Podman container runtime and builder', { timeout: 180_000 }, () => {
  const podman = new Podman()
  const images = containerImages()

  beforeAll(async () => {
    await podman.ensureAvailable()
    await ensureContainerImage(podman, 'guard', images.guard)
    await ensureContainerImage(podman, 'runtime', images.runtime)
    await ensureContainerImage(podman, 'builder', images.builder)
  })

  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test('runs a stock Node app with proxy, DNS, ingress, secrets, CA trust and no direct network', async () => {
    const buildDir = tempDir()
    const dataDir = join(tempDir(), 'data')
    writeFileSync(join(buildDir, 'server.js'), APP)
    const internalSeen: string[] = []
    const config = parseProjectConfig(JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'], health: '/healthz' }))
    const backend = createContainerRuntimeBackend({ podman, tmpBase: tempDir() })
    const handle = await backend.start({
      project: 'liveapp',
      version: 1,
      config,
      commit: 'live',
      buildDir,
      dataDir,
      entrypoint: ['node', 'server.js'],
      port: 8080,
      label: 'runtime liveapp v1',
      egress: ['api.example.com'],
      secrets: { API_KEY: { value: 'super-secret-value', hosts: ['api.example.com'] } },
      resources: { memoryMb: 256, cpus: 0.5 },
      env: {},
      internal: async (request) => {
        internalSeen.push(new URL(request.url).pathname)
        return Response.json({ from: 'host', path: new URL(request.url).pathname })
      },
      onOutput: () => {},
    })
    stops.push(() => backend.stopAll())

    await waitFor(async () => (await transportFetch(handle.transport, '/healthz')).status === 200)

    const env = (await (await transportFetch(handle.transport, '/env')).json()) as { key: string; proxy: string; data: string }
    expect(env.key).toMatch(/^GONDOLIN_SECRET_/)
    expect(env.key).not.toContain('super-secret-value')
    expect(env.proxy).toBe('http://127.0.0.1:3128')
    expect(env.data).toBe('/data')

    const direct = await (await transportFetch(handle.transport, '/direct')).text()
    expect(direct).not.toBe('connected')
    expect(direct.startsWith('blocked:')).toBe(true)

    const blocked = await (await transportFetch(handle.transport, '/blocked')).text()
    expect(blocked).toBe('status:403')

    const internal = await (await transportFetch(handle.transport, '/internal')).text()
    expect(JSON.parse(internal)).toEqual({ from: 'host', path: '/v1/echo' })
    expect(internalSeen).toEqual(['/v1/echo'])

    await handle.stop()
    await expect(handle.exited).resolves.toBeDefined()
  })

  test('pipeline builds and tests a container hob in a fresh builder container and stores dist', async () => {
    const host = createTestHost()
    try {
      await createProject(host, 'buildapp')
      const commit = await seedMain(host, 'buildapp', {
        'package.json': fakePackageJson({ test: 'echo passed-in-container', build: 'mkdir -p dist && echo built > dist/server.js' }),
        'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
      })
      const backend = createPodmanBuildBackend({ podman, tmpBase: tempDir() })
      const run = await runPipeline(host, { backend }, {
        project: 'buildapp',
        gitDir: repoPath(host, 'buildapp'),
        commit,
        runtime: 'container',
      })
      expect(run.status).toBe('passed')
      expect(run.steps.find((step) => step.name === 'test')?.output).toContain('passed-in-container')
      const tree = (await git(['--git-dir', repoPath(host, 'buildapp'), 'rev-parse', `${commit}^{tree}`])).trim()
      expect(readFileSync(join(host.dataDir, 'builds', 'buildapp', tree, 'server.js'), 'utf8')).toContain('built')
    } finally {
      host.dispose()
    }
  }, 180_000)

  test('workspace build service runs against uncommitted workspace files and enforces timeouts', async () => {
    const host = createTestHost()
    let live: ReturnType<typeof createPodmanBuildBackend> | undefined
    try {
      await createProject(host, 'wsapp')
      await seedMain(host, 'wsapp')
      await seedBranch(host, 'wsapp', 'work', {
        'package.json': fakePackageJson({ build: 'mkdir -p dist && echo ws > dist/out.txt', test: 'test -f package.json' }),
        'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
      })
      const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
      const workspace = await workspaces.open('wsapp', 'work')
      const backend = createPodmanBuildBackend({ podman, tmpBase: tempDir() })
      live = backend
      const service = createWorkspaceBuildService({ host, workspaces, backend })
      // Uncommitted change in the checkout is visible to the builder container.
      mkdirSync(join(workspace.dir, 'uncommitted'), { recursive: true })
      writeFileSync(join(workspace.dir, 'uncommitted', 'flag.txt'), 'x')
      const build = await service.run('wsapp', 'work', 'build')
      expect(build.ok).toBe(true)
      expect(readFileSync(join(workspace.dir, 'dist', 'out.txt'), 'utf8').trim()).toBe('ws')
      const testRun = await service.run('wsapp', 'work', 'test')
      expect(testRun.ok).toBe(true)

      const timed = await backend.runWorkspaceCommand({
        dir: workspace.dir,
        project: 'wsapp',
        runtime: 'container',
        commands: ['sleep 30'],
        timeoutMs: 500,
      })
      expect(timed.ok).toBe(false)
      expect(timed.output).toContain('Timed out')
    } finally {
      await live?.stopAll().catch(() => undefined)
      host.dispose()
    }
  }, 180_000)

  test('Containerfile builds produce an image keyed by tree that cleanup removes', async () => {
    const host = createTestHost()
    try {
      await createProject(host, 'imageapp')
      const commit = await seedMain(host, 'imageapp', {
        'package.json': fakePackageJson({ test: 'true', build: 'true' }),
        'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
        Containerfile: 'FROM scratch\nCOPY hello.txt /hello.txt\n',
        'hello.txt': 'hello\n',
      })
      const backend = createPodmanBuildBackend({ podman, tmpBase: tempDir() })
      const context = tempDir()
      writeFileSync(join(context, 'hello.txt'), 'hello\n')
      const target = await backend.saveArtifact({
        host,
        project: 'imageapp',
        gitDir: repoPath(host, 'imageapp'),
        commit,
        dir: context,
        kind: 'container-image',
        runtime: 'container',
      })
      const ref = readFileSync(join(target, 'image-ref'), 'utf8').trim()
      expect(ref).toMatch(/^localhost\/hobwork-imageapp-/)
      expect(await podman.imageExists(ref)).toBe(true)
      await podman.removeImage(ref)
      expect(await podman.imageExists(ref)).toBe(false)
    } finally {
      host.dispose()
    }
  }, 180_000)
})
