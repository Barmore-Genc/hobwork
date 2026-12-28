import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createBuilder } from 'vite'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { componentize } from '@bytecodealliance/componentize-js'
import { hobworkViteConfig } from '../../../packages/sdk/src/vite.js'
import { createDelivery } from '../delivery.ts'
import { repoPath } from '../host.ts'
import { createProjectData, type ProjectData } from '../data/project-data.ts'
import { createProject } from '../projects.ts'
import { caBundle, leafCertificate } from '../container/ca.ts'
import { createSecretStore, type Actor } from '../secrets.ts'
import { createTestHost } from '../test-host.ts'
import { fakePackageJson, seedBranch, seedMain } from '../test-project.ts'
import { testComponent } from '../test-wasm.ts'
import { recordVersion } from '../versions.ts'
import { createWorkspaceManager, type ExecWorkspaceVm } from '../workspaces.ts'
import { createRuntime, type Runtime } from './runtime.ts'
import { transportFetch } from './transport.ts'
import { createWasmRuntimeBackend, locateWasmRuntimeBinary } from './wasm-backend.ts'
import { queryLogs } from './logs.ts'
import { buildDir, treeOf } from './builds.ts'

vi.setConfig({ testTimeout: 60_000 })

const HOST_ACTOR: Actor = { kind: 'host' }
const WIT_DIR = resolve(import.meta.dirname, '../../../packages/sdk/wit')

const sidecar = (() => {
  try {
    return locateWasmRuntimeBinary()
  } catch {
    return undefined
  }
})()

const dirs: string[] = []
const closers: (() => Promise<void>)[] = []
let host: ReturnType<typeof createTestHost>
let runtime: Runtime | undefined
let data: ProjectData | undefined
let tmpBase: string

beforeEach(async () => {
  host = createTestHost()
  await createProject(host, 'filament')
  tmpBase = mkdtempSync(join(tmpdir(), 'hobwork-wasm-test-'))
  dirs.push(tmpBase)
})

afterEach(async () => {
  await runtime?.stop()
  runtime = undefined
  await data?.stop()
  data = undefined
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  host.dispose()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-wasm-test-'))
  dirs.push(dir)
  return dir
}

async function listen(server: ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  closers.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())))
  return (server.address() as { port: number }).port
}

const HANDLER = `
let instanceCount = 0

export default async (ctx) => {
  const kind = ctx.params.kind
  if (kind === 'json') {
    return {
      method: ctx.request?.method,
      path: new URL(ctx.request.url).pathname,
      body: await ctx.request?.text(),
      secret: ctx.secrets.API_KEY,
      real: ctx.secrets.API_KEY === 'real-secret-value',
    }
  }
  if (kind === 'big') {
    return { text: 'x'.repeat(Number(ctx.params.size ?? 10_000)) }
  }
  if (kind === 'echo') {
    return new Response('echo ' + await ctx.request.text(), {
      status: 201,
      headers: { 'x-test': 'yes' },
    })
  }
  if (kind === 'log') {
    console.log('handler log line', ctx.invocation.id)
    return { logged: true }
  }
  if (kind === 'db') {
    const rows = await ctx.db.query('SELECT 1 AS n')
    return { n: rows[0].n }
  }
  if (kind === 'files') {
    const info = await ctx.files.put('notes/hello.txt', 'file body')
    const stored = await ctx.files.get('notes/hello.txt')
    return { size: info.size, text: await stored.text() }
  }
  if (kind === 'fetch') {
    const headers = ctx.params.auth === '1' ? { authorization: 'Bearer ' + ctx.secrets.API_KEY } : undefined
    const res = await ctx.fetch(ctx.params.url, { headers })
    return { status: res.status, body: await res.text() }
  }
  if (kind === 'throw') throw new Error('handler exploded')
  if (kind === 'loop') {
    while (true) {}
  }
  if (kind === 'memory') {
    const chunks: Uint8Array[] = []
    for (;;) chunks.push(new Uint8Array(16 * 1024 * 1024))
  }
  if (kind === 'count') {
    instanceCount += 1
    return { count: instanceCount }
  }
  if (kind === 'slow') {
    await new Promise((resolve) => setTimeout(resolve, Number(ctx.params.ms ?? 60)))
    console.log('slow', ctx.params.tag)
    return { tag: ctx.params.tag }
  }
  return { kind: null }
}
`

function projectFiles(where = 'main'): Record<string, string> {
  return {
    'package.json': fakePackageJson({ build: 'true' }),
    'hobwork.json': JSON.stringify({
      runtime: 'wasm',
      routes: { 'GET /test': { handler: 'src/test.ts' }, 'POST /echo': { handler: 'src/test.ts' } },
      resources: { runtime: { memoryMb: 128 } },
    }),
    'src/test.ts': where === 'main' ? HANDLER : `export default async () => ({ where: '${where}' })\n`,
  }
}

async function buildProject(files: Record<string, string>): Promise<string> {
  const dir = tempDir()
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  const builder = await createBuilder({ ...hobworkViteConfig(dir), root: dir, configFile: false, logLevel: 'silent' })
  await builder.buildApp()
  return join(dir, 'dist')
}

async function seedBuiltProject(project: string, files: Record<string, string>, builtDist: string): Promise<{ commit: string; version: number }> {
  const commit = await seedMain(host, project, files)
  const tree = await treeOf(repoPath(host, project), commit)
  const target = buildDir(host, project, tree)
  cpSync(builtDist, target, { recursive: true })
  return { commit, version: recordVersionFor(commit) }
}

function recordVersionFor(commit: string): number {
  const { id } = host.db.prepare('SELECT id FROM projects WHERE name = ?').get('filament') as { id: number }
  return recordVersion(host, { projectId: id, commit, summary: 'Wasm' }).number
}

let extraCa: string | undefined

async function startRuntime(
  options: Partial<Parameters<typeof createRuntime>[1]> = {},
  backendOptions: Parameters<typeof createWasmRuntimeBackend>[0] = {},
): Promise<{ runtime: Runtime; backend: ReturnType<typeof createWasmRuntimeBackend> }> {
  const backend = createWasmRuntimeBackend({
    ...(sidecar ? { binary: sidecar } : {}),
    tmpBase,
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
    ...(extraCa ? { extraCa } : {}),
    ...backendOptions,
  })
  runtime = createRuntime(host, {
    runtimeBackends: { wasm: backend },
    ...(data ? { data } : {}),
    ...options,
  })
  return { runtime, backend }
}

function b64(value: string): string {
  return Buffer.from(value).toString('base64')
}

function responseBody(outcome: Awaited<ReturnType<Runtime['invoke']>>): any {
  if (!outcome.ok) throw new Error(`${outcome.error.name}: ${outcome.error.message}`)
  return JSON.parse(Buffer.from(outcome.response.body, 'base64').toString('utf8'))
}

test('reports a missing Wasm sidecar clearly on deploy without affecting the version', async (context) => {
  if (!sidecar) return context.skip()
  const built = await buildProject(projectFiles())
  const { commit, version } = await seedBuiltProject('filament', projectFiles(), built)
  const backend = createWasmRuntimeBackend({ binary: '/definitely/missing/hobwork-wasm-runtime' })
  runtime = createRuntime(host, { runtimeBackends: { wasm: backend } })
  await expect(runtime.deploy({ project: 'filament', version, commit, reason: 'merge' })).rejects.toThrow(
    /Wasm runtime sidecar at \/definitely\/missing\/hobwork-wasm-runtime/,
  )
  expect(runtime.status('filament').version).toBe(version)
})

test('deploys and invokes componentized handlers with ctx, logs, secrets, egress and response bodies', async (context) => {
  if (!sidecar) return context.skip()
  const { caCert } = await caBundle()
  extraCa = caCert
  const leaf = await leafCertificate('secret.test')
  const seen: string[] = []
  const secureOrigin = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    seen.push(req.headers.authorization ?? '')
    const authorized = req.headers.authorization === 'Bearer real-secret-value'
    res.writeHead(authorized ? 200 : 401, { 'content-type': 'text/plain' })
    res.end(authorized ? 'authorized' : 'denied')
  })
  const securePort = await listen(secureOrigin as unknown as ReturnType<typeof createHttpServer>)
  const plainOrigin = createHttpServer((_req, res) => {
    res.writeHead(200)
    res.end('plain')
  })
  const plainPort = await listen(plainOrigin)

  data = createProjectData(host)
  const secrets = createSecretStore(host, randomBytes(32))
  const secret = secrets.create({ name: 'API', value: 'real-secret-value', hosts: ['secret.test'] }, HOST_ACTOR)
  secrets.assign('filament', secret.id, 'API_KEY', HOST_ACTOR)
  const built = await buildProject(projectFiles())
  const files = projectFiles()
  const { commit, version } = await seedBuiltProject('filament', files, built)
  const { runtime: rt } = await startRuntime(
    { data, secrets, readyTimeoutMs: 15_000, invocationTimeoutMs: 10_000 },
    { cpuMs: 400 },
  )
  await rt.deploy({ project: 'filament', version, commit, reason: 'merge' })

  const invoke = (params: Record<string, string>, extra: Partial<Parameters<Runtime['invoke']>[1]> = {}) =>
    rt.invoke('filament', { kind: 'route', name: 'GET /test', manual: true, params, ...extra })

  const json = await invoke({ kind: 'json' }, {
    request: { method: 'POST', url: 'http://localhost/test?x=1', headers: [], body: b64('hello') },
  })
  expect(json.ok).toBe(true)
  expect(responseBody(json)).toEqual({
    method: 'POST',
    path: '/test',
    body: 'hello',
    secret: expect.stringMatching(/^GONDOLIN_SECRET_/),
    real: false,
  })

  const echo = await invoke({ kind: 'echo' }, {
    request: { method: 'POST', url: 'http://localhost/echo', headers: [], body: b64('body') },
  })
  expect(echo.ok).toBe(true)
  expect(echo.ok && echo.response.status).toBe(201)
  expect(echo.ok && echo.response.headers).toContainEqual(['x-test', 'yes'])
  expect(echo.ok && Buffer.from(echo.response.body, 'base64').toString()).toBe('echo body')

  const big = await invoke({ kind: 'big' })
  expect(big.ok).toBe(true)
  expect(responseBody(big).text).toHaveLength(10_000)

  const logged = await invoke({ kind: 'log' })
  expect(logged.ok).toBe(true)
  expect(
    queryLogs(host, { project: 'filament', invocationId: logged.invocationId, limit: 10 }).map((line) => line.message),
  ).toContain(`handler log line ${logged.invocationId}`)

  const db = await invoke({ kind: 'db' })
  expect(responseBody(db)).toEqual({ n: 1 })

  const filesOutcome = await invoke({ kind: 'files' })
  expect(responseBody(filesOutcome)).toEqual({ size: 9, text: 'file body' })

  const fetched = await invoke({ kind: 'fetch', url: `https://secret.test:${securePort}/api`, auth: '1' })
  expect(responseBody(fetched)).toEqual({ status: 200, body: 'authorized' })
  expect(seen).toEqual(['Bearer real-secret-value'])

  // A placeholder over plain HTTP is refused by the shared secret guard.
  const insecure = await invoke({ kind: 'fetch', url: `http://secret.test:${plainPort}/api`, auth: '1' })
  expect(responseBody(insecure)).toMatchObject({ status: 403 })
  expect(responseBody(insecure).body).toContain('only sends API_KEY over https')

  const blockedLogs = queryLogs(host, { project: 'filament', limit: 100 })
  expect(blockedLogs.some((line) => line.event === 'secret' && line.message.includes('secret.test'))).toBe(true)
  const refused = await invoke({ kind: 'fetch', url: 'http://blocked.test/api' })
  expect(responseBody(refused)).toMatchObject({ status: 403 })
  expect(responseBody(refused).body).toContain('not in the egress allowlist')
  expect(queryLogs(host, { project: 'filament', limit: 100 }).some((line) => line.event === 'egress-blocked' && line.message.includes('blocked.test'))).toBe(true)

  const thrown = await invoke({ kind: 'throw' })
  expect(thrown.ok).toBe(false)
  if (!thrown.ok) expect(thrown.error.message).toContain('handler exploded')

  // Handler mode keeps one persistent instance for the hob, so module state persists.
  expect(responseBody(await invoke({ kind: 'count' }))).toEqual({ count: 1 })
  expect(responseBody(await invoke({ kind: 'count' }))).toEqual({ count: 2 })

  // Concurrent invocations keep their logs attributed to the right invocation.
  const [slowA, slowB] = await Promise.all([
    invoke({ kind: 'slow', ms: '80', tag: 'a' }),
    invoke({ kind: 'slow', ms: '20', tag: 'b' }),
  ])
  expect(responseBody(slowA)).toEqual({ tag: 'a' })
  expect(responseBody(slowB)).toEqual({ tag: 'b' })
  expect(queryLogs(host, { project: 'filament', invocationId: slowA.invocationId, limit: 10 }).map((l) => l.message)).toContain('slow a')
  expect(queryLogs(host, { project: 'filament', invocationId: slowB.invocationId, limit: 10 }).map((l) => l.message)).toContain('slow b')

  // CPU and memory limits stop the guest, but the sidecar stays up for later invocations.
  const loop = await invoke({ kind: 'loop' })
  expect(loop.ok).toBe(false)
  if (!loop.ok) expect(loop.error.message).toMatch(/CPU limit/)
  const memory = await invoke({ kind: 'memory' })
  expect(memory.ok).toBe(false)
  expect(responseBody(await invoke({ kind: 'json' }, {
    request: { method: 'GET', url: 'http://localhost/test', headers: [] },
  }))).toMatchObject({ path: '/test' })

  await rt.stop()
  runtime = undefined
  expect(readdirSync(tmpBase)).toEqual([])
})

test('cancels a timed-out instance and starts a fresh one next time without losing the shared sidecar', async (context) => {
  if (!sidecar) return context.skip()
  const built = await buildProject(projectFiles())
  const { commit, version } = await seedBuiltProject('filament', projectFiles(), built)
  const { runtime: rt } = await startRuntime(
    { invocationTimeoutMs: 120, readyTimeoutMs: 15_000 },
    { cpuMs: 30_000 },
  )
  await rt.deploy({ project: 'filament', version, commit, reason: 'merge' })
  const slow = await rt.invoke('filament', {
    kind: 'route',
    name: 'GET /test',
    manual: true,
    params: { kind: 'slow', ms: '2000', tag: 'long' },
  })
  expect(slow.ok).toBe(false)
  if (!slow.ok) expect(slow.error.name).toBe('TimeoutError')
  const quick = await rt.invoke('filament', {
    kind: 'route',
    name: 'GET /test',
    manual: true,
    params: { kind: 'json' },
    request: { method: 'GET', url: 'http://localhost/test', headers: [] },
  })
  expect(quick.ok).toBe(true)
})

test('runs branch previews on the same Wasm backend with their own builds and shuts them down', async (context) => {
  if (!sidecar) return context.skip()
  const mainFiles = projectFiles('main')
  const branchFiles = projectFiles('branch')
  branchFiles['hobwork.json'] = JSON.stringify({
    runtime: 'wasm',
    routes: { 'GET /where': { handler: 'src/test.ts' } },
  })
  mainFiles['hobwork.json'] = JSON.stringify({
    runtime: 'wasm',
    routes: { 'GET /where': { handler: 'src/test.ts' } },
  })
  mainFiles['src/test.ts'] = `export default async () => ({ where: 'main' })\n`
  const mainBuilt = await buildProject(mainFiles)
  const branchBuilt = await buildProject(branchFiles)
  const main = await seedBuiltProject('filament', mainFiles, mainBuilt)
  const branchCommit = await seedBranch(host, 'filament', 'feature', branchFiles)
  const branchTree = await treeOf(repoPath(host, 'filament'), branchCommit)
  cpSync(branchBuilt, buildDir(host, 'filament', branchTree), { recursive: true })
  const { runtime: rt } = await startRuntime({ readyTimeoutMs: 15_000 })
  await rt.deploy({ project: 'filament', version: main.version, commit: main.commit, reason: 'merge' })

  const mainOutcome = await rt.invoke('filament', { kind: 'route', name: 'GET /where', manual: true })
  expect(responseBody(mainOutcome)).toEqual({ where: 'main' })
  const previewOutcome = await rt.invoke('filament', {
    kind: 'route',
    name: 'GET /where',
    manual: true,
    branch: 'feature',
  })
  expect(responseBody(previewOutcome)).toEqual({ where: 'branch' })
  expect(rt.previewStatus('filament', 'feature').running).toBe(true)
  await rt.removePreview('filament', 'feature')
  expect(rt.previewStatus('filament', 'feature').running).toBe(false)
  expect(responseBody(await rt.invoke('filament', { kind: 'route', name: 'GET /where', manual: true }))).toEqual({
    where: 'main',
  })
})

test('auto-reverts a merged Wasm version whose component fails to start', async (context) => {
  if (!sidecar) return context.skip()
  const built = await buildProject(projectFiles())
  const good = await seedBuiltProject('filament', projectFiles(), built)
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  let delivery: ReturnType<typeof createDelivery> | undefined
  const { runtime: rt } = await startRuntime({
    readyTimeoutMs: 15_000,
    autoRevert: { windowMs: 60_000, minFailures: 3, minFailingMs: 0 },
    revert: (request) => delivery!.restore(request),
  })
  delivery = createDelivery(host, { workspaces, deploy: rt.deploy })
  await rt.deploy({ project: 'filament', version: good.version, commit: good.commit, reason: 'merge' })

  const badFiles = { ...projectFiles(), description: 'broken component' }
  const badCommit = await seedMain(host, 'filament', badFiles)
  const badTree = await treeOf(repoPath(host, 'filament'), badCommit)
  const badBuild = buildDir(host, 'filament', badTree)
  mkdirSync(badBuild, { recursive: true })
  writeFileSync(join(badBuild, 'handler.wasm'), testComponent({ imports: ['local:custom/host@1.0.0'] }))
  const badVersion = recordVersionFor(badCommit)
  await expect(
    rt.deploy({ project: 'filament', version: badVersion, commit: badCommit, reason: 'merge' }),
  ).rejects.toThrow(`Restoring version ${good.version} automatically`)
  await vi.waitFor(() => expect(rt.status('filament').version).toBe(good.version + 2))
  // Wait for the restored deployment to finish logging so it cannot race with
  // the next test's host teardown.
  await vi.waitFor(() =>
    expect(
      queryLogs(host, { project: 'filament', limit: 100 }).some(
        (line) => line.event === 'deploy' && line.message === `Version ${good.version + 2} is live`,
      ),
    ).toBe(true),
    { timeout: 20_000 },
  )
  const revert = queryLogs(host, { project: 'filament', limit: 100 }).find((line) => line.event === 'auto-revert')
  expect(revert?.message).toContain(`Version ${badVersion} is broken`)
})

test('shares one sidecar between app-mode components, isolates their instances and keeps it up until the last stops', async (context) => {
  if (!sidecar) return context.skip()
  const source = `
import { Fields, OutgoingBody, OutgoingResponse, ResponseOutparam } from 'wasi:http/types@0.2.12'
const encoder = new TextEncoder()
const disposeSymbol = Symbol.dispose || Symbol.for('dispose')
function dispose(resource) {
  if (!resource) return
  try { const method = resource[disposeSymbol]; if (method) method.call(resource) } catch {}
}
let count = 0
export const incomingHandler = {
  async handle(request, responseOut) {
    count += 1
    const path = request.pathWithQuery() || '/'
    console.log('app-output ' + path + ' ' + count)
    const text = path + ' ' + count
    const headers = new Fields()
    headers.append('content-type', encoder.encode('text/plain'))
    const response = new OutgoingResponse(headers)
    response.setStatusCode(200)
    const bytes = encoder.encode(text)
    const body = response.body()
    const stream = body.write()
    ResponseOutparam.set(responseOut, { tag: 'ok', val: response })
    try { stream.blockingWriteAndFlush(bytes) } finally { dispose(stream) }
    OutgoingBody.finish(body, undefined)
  },
}
`
  const dir = tempDir()
  const sourcePath = join(dir, 'app.js')
  writeFileSync(sourcePath, source)
  const result = await componentize({
    sourcePath,
    witPath: WIT_DIR,
    worldName: 'wasi:http/proxy@0.2.12',
    disableFeatures: ['fetch-event'],
  })
  const componentDir = join(dir, 'build')
  mkdirSync(componentDir)
  writeFileSync(join(componentDir, 'app.wasm'), result.component)
  const backend = createWasmRuntimeBackend({ ...(sidecar ? { binary: sidecar } : {}), tmpBase })
  const outputs = new Map<number, string>()
  const startApp = (port: number) =>
    backend.start({
      project: 'filament',
      version: 1,
      config: {
        runtime: 'wasm',
        mode: 'app',
        scripts: {},
        routes: {},
        crons: {},
        webhooks: {},
        triggers: {},
        egress: [],
        browser: { sites: [] },
        csp: {},
        crossAppRequests: [],
        static: [],
        uploads: {},
        idleTimeoutMs: 60_000,
        resources: {},
        devices: [],
        intents: [],
        share: [],
        appLinks: { exclude: [] },
      },
      commit: 'a'.repeat(40),
      buildDir: componentDir,
      port,
      label: `app test ${port}`,
      egress: [],
      secrets: {},
      resources: { memoryMb: 128, cpus: 1 },
      env: {},
      internal: async () => new Response(null, { status: 204 }),
      onOutput: (chunk) => {
        outputs.set(port, (outputs.get(port) ?? '') + chunk.text)
      },
    })
  const waitReady = async (handle: Awaited<ReturnType<typeof startApp>>): Promise<void> => {
    for (let i = 0; i < 600; i++) {
      try {
        const res = await transportFetch(handle.transport, '/')
        if (res.ok) {
          await res.body?.cancel()
          return
        }
      } catch {
        // Sidecar socket not ready yet.
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25))
    }
    throw new Error('app did not answer')
  }
  const first = await startApp(8080)
  const second = await startApp(8081)
  try {
    await waitReady(first)
    await waitReady(second)
    expect(readdirSync(tmpBase).filter((name) => name.startsWith('s-'))).toHaveLength(1)

    expect(await (await transportFetch(first.transport, '/first-only')).text()).toBe('/first-only 2')
    expect(await (await transportFetch(second.transport, '/second-only')).text()).toBe('/second-only 2')
    await vi.waitFor(() => {
      expect(outputs.get(8080)).toContain('app-output /first-only 2')
      expect(outputs.get(8080)).not.toContain('/second-only')
      expect(outputs.get(8081)).toContain('app-output /second-only 2')
      expect(outputs.get(8081)).not.toContain('/first-only')
    })

    await first.stop()
    const stillUp = await transportFetch(second.transport, '/hello?x=1')
    expect(stillUp.status).toBe(200)
    expect(await stillUp.text()).toBe('/hello?x=1 3')
    await vi.waitFor(() => expect(outputs.get(8081)).toContain('app-output /hello?x=1 3'))
  } finally {
    await first.stop()
    await second.stop()
    await backend.stopAll()
  }
  expect(existsSync(join(tmpBase))).toBe(true)
  expect(readdirSync(tmpBase)).toEqual([])
})

test('lets a lone CPU-bound guest burst to a whole core until its fuel runs out', async (context) => {
  if (!sidecar) return context.skip()
  const files = projectFiles()
  files['hobwork.json'] = JSON.stringify({
    runtime: 'wasm',
    routes: { 'GET /test': { handler: 'src/test.ts' } },
    resources: { runtime: { memoryMb: 128, cpus: 0.1 } },
  })
  const built = await buildProject(files)
  const { commit, version } = await seedBuiltProject('filament', files, built)
  const { runtime: rt } = await startRuntime(
    { readyTimeoutMs: 15_000, invocationTimeoutMs: 10_000 },
    { cpuMs: 3000 },
  )
  await rt.deploy({ project: 'filament', version, commit, reason: 'merge' })
  const started = Date.now()
  const outcome = await rt.invoke('filament', {
    kind: 'route',
    name: 'GET /test',
    manual: true,
    params: { kind: 'loop' },
  })
  const elapsed = Date.now() - started
  expect(outcome.ok).toBe(false)
  if (!outcome.ok) expect(outcome.error.message).toMatch(/CPU limit/)
  expect(elapsed).toBeGreaterThanOrEqual(700)
})

beforeAll(() => {
  // no-op hook keeps imports grouped for type-only helpers in some editors
})
