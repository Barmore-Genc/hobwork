import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { parseProjectConfig } from '../runtime/config.ts'
import { RuntimeUnavailable, type RuntimeStartSpec } from '../runtime/backend.ts'
import { createContainerRuntimeBackend } from './runtime-backend.ts'
import { Podman, cpuShares } from './podman.ts'
import { fakeCgroupIo } from '../sandbox/test-cgroup.ts'
import { fakePodmanRunner } from './test-podman.ts'
import { createRuntime } from '../runtime/runtime.ts'
import { createProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { fakePackageJson, seedMain } from '../test-project.ts'
import { recordVersion } from '../versions.ts'
import { saveBuild } from '../runtime/builds.ts'
import { startHostPipelineVm } from '../pipeline/host-backend.ts'

vi.setConfig({ testTimeout: 30_000 })

const dirs: string[] = []
const stops: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-container-test-'))
  dirs.push(dir)
  return dir
}

function envMap(args: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env' && args[i + 1]) {
      const value = args[i + 1]!
      const eq = value.indexOf('=')
      out[value.slice(0, eq)] = value.slice(eq + 1)
    }
  }
  return out
}

function spec(overrides: Partial<RuntimeStartSpec> = {}): RuntimeStartSpec {
  const config = parseProjectConfig(JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }))
  return {
    project: 'filament',
    version: 1,
    config,
    commit: 'abc123',
    buildDir: tempDir(),
    entrypoint: ['node', 'server.js'],
    port: 8080,
    label: 'runtime filament v1',
    egress: ['api.example.com'],
    secrets: { API_KEY: { value: 'real-secret-value', hosts: ['api.example.com'] } },
    resources: { memoryMb: 384, cpus: 0.5 },
    env: {},
    internal: async () => new Response('ok'),
    onOutput: () => {},
    ...overrides,
  }
}

const IMAGES = { images: ['hobwork-guard:latest', 'hobwork-runtime:latest', 'hobwork-builder:latest'] }

test('starts an app in a rootless pod with a guard, CA trust, proxies and secret placeholders', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const dataDir = join(tempDir(), 'data')
  const handle = await backend.start(spec({ dataDir }))
  stops.push(() => backend.stopAll())

  const podCreate = fake.calls.find((call) => call.args[0] === 'pod' && call.args[1] === 'create')
  expect(podCreate?.args).toEqual(expect.arrayContaining(['--network', 'none', '--share', 'net']))
  const guard = fake.findRun((args) => args.includes('/opt/hobwork/guard/main.ts'))
  expect(guard).toBeDefined()
  expect(guard!.args).toContain('--read-only')
  expect(guard!.args).toContain('--cap-drop=ALL')
  expect(guard!.args).toContain('--cap-add=NET_BIND_SERVICE')
  expect(guard!.args).toContain('--security-opt=no-new-privileges')
  expect(guard!.args).toEqual(expect.arrayContaining(['--volume', expect.stringContaining(':/run/hobwork/net:rw')]))

  const app = fake.findRun((args) => args.includes('hobwork-runtime:latest'))
  expect(app).toBeDefined()
  expect(app!.args).toContain('--pod')
  expect(app!.args).toContain('--read-only')
  expect(app!.args).toContain('--cap-drop=ALL')
  expect(app!.args).toContain('--security-opt=no-new-privileges')
  expect(app!.args).toContain('--pids-limit=256')
  expect(app!.args).toContain('--memory=384M')
  expect(app!.args).toContain('--cpu-shares=1287')
  expect(app!.args).not.toContain('--device')
  expect(app!.args).not.toContain('--group-add=keep-groups')
  expect(app!.args).toContain(`--volume`)
  expect(app!.args.some((arg) => arg.includes(':/app:ro'))).toBe(true)
  expect(app!.args.some((arg) => arg.includes(`${dataDir}:/data:rw`))).toBe(true)
  expect(app!.args.some((arg) => arg.includes(':/run/hobwork/ca.crt:ro'))).toBe(true)
  expect(app!.args.some((arg) => arg.includes(':/run/hobwork/ca-bundle.crt:ro'))).toBe(true)
  expect(app!.args.some((arg) => arg.includes(':/etc/resolv.conf:ro'))).toBe(true)
  expect(app!.args.join(' ')).not.toContain('real-secret-value')

  const env = envMap(app!.args)
  expect(env.API_KEY).toMatch(/^GONDOLIN_SECRET_/)
  expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128')
  expect(env.NO_PROXY).not.toContain('hobwork.internal')
  expect(env.NODE_USE_ENV_PROXY).toBe('1')
  expect(env.NODE_EXTRA_CA_CERTS).toBe('/run/hobwork/ca.crt')
  expect(env.SSL_CERT_FILE).toBe('/run/hobwork/ca-bundle.crt')
  expect(env.NODE_EXTRA_CA_CERTS).not.toBe(env.API_KEY)
  expect(env.HOBWORK_DATA_DIR).toBe('/data')
  expect(env.HOBWORK_PORT).toBe('8080')
  expect(handle.transport.kind).toBe('unix')
  if (handle.transport.kind === 'unix') expect(handle.transport.socketPath.endsWith('ingress.sock')).toBe(true)

  // Only the certificate is injected; the host CA key never enters the mount.
  const caDirArg = app!.args.find((arg) => arg.includes(':/run/hobwork/ca.crt:ro'))!
  const caHost = caDirArg.split(':')[0]!
  const caText = readFileSync(caHost, 'utf8')
  expect(caText).toContain('BEGIN CERTIFICATE')
  expect(caText).not.toContain('PRIVATE KEY')

  await handle.stop()
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)
  await expect(handle.exited).resolves.toBeDefined()
})

test('passes the device nodes a hob lists to its app container, not to the guard', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const config = parseProjectConfig(
    JSON.stringify({
      runtime: 'container',
      mode: 'app',
      entrypoint: ['node', 'server.js'],
      devices: [{ host: '/dev/null' }, { host: '/dev/zero', container: '/dev/dri/renderD128' }],
    }),
  )
  const handle = await backend.start(spec({ config }))
  stops.push(() => backend.stopAll())

  const app = fake.findRun((args) => args.includes('hobwork-runtime:latest'))!
  expect(app.args).toEqual(expect.arrayContaining(['--device', '/dev/null:/dev/null']))
  expect(app.args).toEqual(expect.arrayContaining(['--device', '/dev/zero:/dev/dri/renderD128']))
  expect(app.args).toContain('--group-add=keep-groups')
  expect(app.args).toContain('--cap-drop=ALL')
  expect(app.args).toContain('--read-only')
  expect(app.args).toContain('--security-opt=no-new-privileges')
  expect(app.args).toContain('--pids-limit=256')

  const guard = fake.findRun((args) => args.includes('/opt/hobwork/guard/main.ts'))!
  expect(guard.args).not.toContain('--device')
  expect(guard.args).not.toContain('--group-add=keep-groups')
  await handle.stop()
})

test('a device missing on the host fails the start before a pod or budget is taken', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const acquired: unknown[] = []
  const backend = createContainerRuntimeBackend({
    runner: fake.runner,
    tmpBase: tempDir(),
    scheduler: {
      acquire: async (request) => {
        acquired.push(request)
        return { ...request, release: () => {} }
      },
    },
  })
  const config = parseProjectConfig(
    JSON.stringify({
      runtime: 'container',
      mode: 'app',
      entrypoint: ['node', 'server.js'],
      devices: [{ host: '/dev/hobwork-no-such-device' }],
    }),
  )
  await expect(backend.start(spec({ config }))).rejects.toBeInstanceOf(RuntimeUnavailable)
  await expect(backend.start(spec({ config }))).rejects.toThrow(
    /\/dev\/hobwork-no-such-device that this hob asks for in hobwork\.json does not exist on this host/,
  )
  expect(acquired).toEqual([])
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'create')).toBe(false)
  expect(fake.calls.some((call) => call.args[0] === 'run')).toBe(false)
})

test('handler mode mounts the runner, writes a token file and runs the runner entrypoint', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const config = parseProjectConfig(JSON.stringify({ runtime: 'container', mode: 'handler', routes: { 'GET /a': { handler: 'src/a.ts' } } }))
  const handle = await backend.start(spec({ config, entrypoint: undefined, token: 'runner-token', port: 8080 }))
  stops.push(() => backend.stopAll())
  const app = fake.findRun((args) => args.includes('hobwork-runtime:latest'))!
  expect(app.args).toEqual(expect.arrayContaining(['node', '/opt/hobwork/runner/main.ts']))
  expect(app.args.some((arg) => arg.includes(':/opt/hobwork/runner:ro'))).toBe(true)
  const tokenMount = app.args.find((arg) => arg.includes(':/run/hobwork/runner:rw'))!
  const tokenHost = tokenMount.split(':')[0]!
  expect(readFileSync(join(tokenHost, 'token'), 'utf8')).toBe('runner-token')
  const env = envMap(app.args)
  expect(env.HOBWORK_RUNNER_TOKEN_FILE).toBe('/run/hobwork/runner/token')
  expect(env.HOBWORK_HANDLERS).toBe('["src/a.ts"]')
  expect(env.HOBWORK_PROTOCOL_VERSION).toBe('1')
  expect(handle.token).toBe('runner-token')
  await handle.stop()
})

test('a Containerfile image artifact runs from its image instead of mounting dist', async () => {
  const buildDir = tempDir()
  writeFileSync(join(buildDir, 'image-ref'), 'localhost/hobwork-x-1234:latest\n')
  const fake = fakePodmanRunner({
    images: ['hobwork-guard:latest', 'localhost/hobwork-x-1234:latest'],
  })
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const handle = await backend.start(spec({ buildDir, entrypoint: undefined }))
  stops.push(() => backend.stopAll())
  const app = fake.findRun((args) => args.includes('localhost/hobwork-x-1234:latest'))!
  expect(app.args.some((arg) => arg.includes(':/app:ro'))).toBe(false)
  expect(app.args.at(-1)).toBe('localhost/hobwork-x-1234:latest')
  await handle.stop()
})

test('refuses rootful podman, missing podman and missing images with clear RuntimeUnavailable errors', async () => {
  const rootful = fakePodmanRunner({ info: { rootless: false } })
  const backend = createContainerRuntimeBackend({ runner: rootful.runner, tmpBase: tempDir() })
  await expect(backend.start(spec())).rejects.toBeInstanceOf(RuntimeUnavailable)
  await expect(backend.start(spec())).rejects.toThrow(/rootless Podman/)
  expect(rootful.calls.some((call) => call.args[0] === 'pod')).toBe(false)

  const missing = fakePodmanRunner({ versionFail: 'ENOENT: podman not found' })
  await expect(createContainerRuntimeBackend({ runner: missing.runner }).start(spec())).rejects.toThrow(/Podman is not installed/)

  const noImage = fakePodmanRunner({ images: ['hobwork-guard:latest'] })
  await expect(createContainerRuntimeBackend({ runner: noImage.runner, tmpBase: tempDir() }).start(spec())).rejects.toThrow(
    /images\/container\/build\.sh/,
  )
})

test('reserves app and guard budget and releases it when stopped or crashed', async () => {
  const lease = { release: () => void releases++ }
  let releases = 0
  const acquired: unknown[] = []
  const fake = fakePodmanRunner(IMAGES)
  const backend = createContainerRuntimeBackend({
    runner: fake.runner,
    tmpBase: tempDir(),
    scheduler: {
      acquire: async (request) => {
        acquired.push(request)
        return { ...request, release: lease.release }
      },
    },
  })
  const handle = await backend.start(spec())
  expect(acquired).toEqual([
    { kind: 'runtime', project: 'filament', memoryMb: 384 + 128, cpus: 0.5 + 0.25 },
  ])
  fake.crashApp(7)
  await expect(handle.exited).resolves.toEqual({ exitCode: 7 })
  await handle.stop()
  expect(releases).toBe(1)
})

test('starts a preview pod with its own label and releases it on stop', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const handle = await backend.start(spec({ branch: 'feature/x', version: null, label: 'preview filament/feature/x' }))
  expect(handle.transport.kind).toBe('unix')
  await handle.stop()
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)
})


test('runtime deploys a container app and auto-reverts a failed deploy', async () => {
  const host = createTestHost()
  const ingressServers: Server[] = []
  const fake = fakePodmanRunner({
    ...IMAGES,
    onGuardReady: (netDir) => {
      const server = createServer((_req, res) => {
        res.writeHead(200)
        res.end('ok')
      })
      ingressServers.push(server)
      server.on('error', () => {})
      server.listen(join(netDir, 'ingress.sock'))
    },
    onRun: (args) => {
      if (!args.includes('hobwork-runtime:latest')) return undefined
      failedRuns += 1
      if (failedRuns >= 2) {
        return Promise.resolve({ exitCode: 125, timedOut: false, killed: false, stdout: '', stderr: 'boom' })
      }
      return undefined
    },
  })
  let failedRuns = 0
  const backend = createContainerRuntimeBackend({ runner: fake.runner, tmpBase: tempDir() })
  const revertCalls: { version: number }[] = []
  const runtime = createRuntime(host, {
    buildBackend: {
      async start(options) {
        return startHostPipelineVm(options)
      },
      async saveArtifact(input) {
        return saveBuild(host, input)
      },
    },
    runtimeBackends: { container: backend },
    revert: async ({ version }) => {
      revertCalls.push({ version })
    },
  })
  try {
    await createProject(host, 'filament')
    const files = {
      'package.json': fakePackageJson({ build: 'mkdir -p dist && echo ok > dist/server.js' }),
      'hobwork.json': JSON.stringify({
        runtime: 'container',
        mode: 'app',
        entrypoint: ['node', 'server.js'],
        devices: [{ host: '/dev/null' }],
      }),
    }
    const commit1 = await seedMain(host, 'filament', files)
    const project = host.db.prepare('SELECT id FROM projects WHERE name = ?').get('filament') as { id: number }
    const v1 = recordVersion(host, { projectId: project.id, commit: commit1, summary: 'v1' })
    await runtime.deploy({ project: 'filament', version: v1.number, commit: commit1, reason: 'merge' })
    expect(runtime.status('filament')).toMatchObject({ version: v1.number, running: true })
    expect(fake.calls.some((call) => call.args.includes('hobwork-runtime:latest'))).toBe(true)
    const deployedApp = fake.findRun((args) => args.includes('hobwork-runtime:latest'))!
    expect(deployedApp.args).toEqual(expect.arrayContaining(['--device', '/dev/null:/dev/null']))

    // A second version whose app container refuses to start is reverted.
    const commit2 = await seedMain(host, 'filament', { ...files, 'src/b.ts': 'export const b = 1\n' })
    const v2 = recordVersion(host, { projectId: project.id, commit: commit2, summary: 'v2' })
    await expect(runtime.deploy({ project: 'filament', version: v2.number, commit: commit2, reason: 'merge' })).rejects.toThrow(
      /Could not start the container app/,
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(revertCalls).toEqual([{ version: v1.number }])
    await runtime.stop()
    expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)
  } finally {
    await runtime.stop().catch(() => {})
    await backend.stopAll().catch(() => {})
    for (const server of ingressServers) server.close()
    host.dispose()
  }
})

test('a pod runs under the shared guest slice at its weight and leaves no cgroup behind', async () => {
  const fake = fakePodmanRunner(IMAGES)
  const io = fakeCgroupIo({
    files: {
      '/sys/fs/cgroup/hobwork.service/guests/cgroup.controllers': 'cpu memory',
    },
  })
  const guest = { quota: { mode: 'cgroup', base: '/sys/fs/cgroup/hobwork.service', mount: '/sys/fs/cgroup' } as const, maxCpus: 8 }
  const podman = new Podman(fake.runner, { cgroup: { guest, io } })
  const backend = createContainerRuntimeBackend({ podman, tmpBase: tempDir() })
  const handle = await backend.start(spec())
  stops.push(() => backend.stopAll())

  const podCreate = fake.calls.find((call) => call.args[1] === 'pod' && call.args[2] === 'create')!
  const podName = podCreate.args[podCreate.args.indexOf('--name') + 1]!
  expect(podCreate.args[0]).toBe('--cgroup-manager=cgroupfs')
  expect(podCreate.args).toContain('--cpu-shares=' + cpuShares(0.75))
  expect(podCreate.args).toContain(`--cgroup-parent=hobwork.service/guests/${podName}`)
  expect(io.read('/sys/fs/cgroup/hobwork.service/guests/cpu.max')).toBe('800000 100000')
  expect(io.read('/sys/fs/cgroup/hobwork.service/guests/cgroup.subtree_control')).toBe('+cpu +memory')
  expect(io.read(`/sys/fs/cgroup/hobwork.service/guests/${podName}/cpu.weight`)).toBe('75')
  expect(io.read(`/sys/fs/cgroup/hobwork.service/guests/${podName}/cgroup.subtree_control`)).toBe('+cpu')
  const guard = fake.findRun((args) => args.includes('/opt/hobwork/guard/main.ts'))!
  expect(guard.args).toContain('--cpu-shares=632')
  const app = fake.findRun((args) => args.includes('hobwork-runtime:latest'))!
  expect(app.args).toContain('--cpu-shares=1287')
  expect(fake.calls.filter((call) => call.args[0] === '--cgroup-manager=cgroupfs').length).toBe(fake.calls.length)

  await handle.stop()
  expect(io.dirs).not.toContain(`/sys/fs/cgroup/hobwork.service/guests/${podName}`)
})
