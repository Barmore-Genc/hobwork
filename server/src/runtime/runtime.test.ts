import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAgentToken } from '../agents.ts'
import { createAiGateway, OPENROUTER_HOSTS } from '../ai/gateway.ts'
import { DEFAULT_LIMITS, saveHostAiSettings } from '../ai/settings.ts'
import { createApp } from '../app.ts'
import { onChange, publishChange, type Change } from '../changes.ts'
import { randomBytes } from 'node:crypto'
import { createProjectData, type ProjectData } from '../data/project-data.ts'
import { getBranchBrowserApproval, grantBranchBrowser } from '../browser/approvals.ts'
import type { BrowserCall, BrowserService } from '../browser/service.ts'
import { createDelivery } from '../delivery.ts'
import { createDevices } from '../devices/devices.ts'
import type { DeviceConnection } from '../devices/registry.ts'
import { createPairingCode, exchangePairingCode, recordHello } from '../devices/store.ts'
import { pkce } from '../devices/test-devices.ts'
import { setHaServices } from '../homeassistant/services.ts'
import { createHomeAssistant, type HomeAssistant } from '../homeassistant/client.ts'
import { startFakeHomeAssistant } from '../homeassistant/fake-ha.ts'
import { startFakeImap } from '../mail/fake-imap.ts'
import { git } from '../git.ts'
import { repoPath } from '../host.ts'
import { startHostPipelineVm } from '../pipeline/host-backend.ts'
import { createProject, DEFAULT_BRANCH } from '../projects.ts'
import { HostBusyError } from '../sandbox/scheduler.ts'
import { createTestHost } from '../test-host.ts'
import { fakePackageJson, seedBranch, seedMain, type Files } from '../test-project.ts'
import { appSessionCookie, sendTo, signedIn, TEST_APPS_DOMAIN, TEST_PUBLIC_URL } from '../test-web.ts'
import { createSecretStore, type Actor } from '../secrets.ts'
import { recordVersion } from '../versions.ts'
import { createWorkspaceManager, type ExecWorkspaceVm } from '../workspaces.ts'
import { triggerRegistryLogger } from './homeassistant.ts'
import { callRoute } from './http.ts'
import { getInvocation, listInvocations, queryLogs, startInvocation } from './logs.ts'
import { createRuntime, type Runtime, type RuntimeOptions } from './runtime.ts'
import { FAKE_PLACEHOLDER_PREFIX, fakeRuntimeSandboxes, type FakeRuntimeSandboxes } from './test-sandbox.ts'
import { rotateWebhookToken } from './webhooks.ts'

const HOST_ACTOR: Actor = { kind: 'host' }

// Every test builds and starts runners as host processes, which is slow when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })

let host: ReturnType<typeof createTestHost>
let sandboxes: FakeRuntimeSandboxes
let runtime: Runtime
let server: Server | undefined
let data: ProjectData | undefined

const HOBWORK_JSON = {
  routes: {
    'GET /spools': { handler: 'src/spools.ts' },
    'GET /spools/:id': { handler: 'src/spool.ts' },
    'POST /fail': { handler: 'src/fail.ts' },
    'GET /page': { handler: 'src/page.ts' },
  },
  crons: { tick: { schedule: '0 8 * * *', handler: 'src/tick.ts' } },
  webhooks: { scanned: { handler: 'src/scanned.ts' }, page: { handler: 'src/page.ts' } },
  idleTimeout: '1h',
}

const HANDLERS: Files = {
  'handlers/spools.js': `export default async () => [{ id: 1, color: 'red' }]`,
  'handlers/spool.js': `export default async (ctx) => ({ id: ctx.params.id, query: new URL(ctx.request.url).search })`,
  'handlers/fail.js': `export default async () => { console.error('failing now'); throw new Error('no spools today') }`,
  'handlers/page.js': `export default async () => new Response('<script>fetch("/api/session")</script>', {
    headers: [['Content-Type', 'text/html'], ['Content-Security-Policy', 'default-src *'], ['X-Content-Type-Options', 'other'], ['Set-Cookie', 'a=1'], ['set-cookie', 'b=2']],
  })`,
  'handlers/tick.js': `export default async (ctx) => { console.log('tick', ctx.invocation.manual); ctx.log.info('done') }`,
  'handlers/scanned.js': `export default async (ctx) => new Response('scanned ' + (await ctx.request.text()), { status: 202 })`,
}

// Stands in for `vite build`: copies the plain JS handlers to where the runner loads them.
const BUILD = 'mkdir -p dist/handlers/src && cp handlers/*.js dist/handlers/src/'

function projectFiles(overrides: { hobwork?: object; handlers?: Files } = {}): Files {
  return {
    'package.json': fakePackageJson({ build: BUILD }),
    'hobwork.json': JSON.stringify(overrides.hobwork ?? HOBWORK_JSON),
    ...HANDLERS,
    ...overrides.handlers,
  }
}

function start(options: Partial<RuntimeOptions> = {}) {
  runtime = createRuntime(host, {
    createSandbox: sandboxes.factory,
    image: '/nonexistent-image',
    startBuildVm: startHostPipelineVm,
    ...options,
  })
  return runtime
}

// Commits the files to main as a new version, the way a merge would.
async function release(files: Files, summary = 'Release'): Promise<{ version: number; commit: string }> {
  const commit = await seedMain(host, 'filament', files)
  const { id } = host.db.prepare('SELECT id FROM projects WHERE name = ?').get('filament') as { id: number }
  const version = recordVersion(host, { projectId: id, commit, summary })
  return { version: version.number, commit }
}

async function deploy(files: Files = projectFiles()) {
  const { version, commit } = await release(files)
  await runtime.deploy({ project: 'filament', version, commit, reason: 'merge' })
  return version
}

const TEST_APPS_DOMAIN_LOCALHOST = 'apps.localhost'

async function listenApp(): Promise<string> {
  server = createApp(host, { runtime })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function until(check: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 20))
  }
}

beforeEach(async () => {
  host = createTestHost()
  sandboxes = fakeRuntimeSandboxes()
  await createProject(host, 'filament')
})

afterEach(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server!.close(resolve))
    server = undefined
  }
  await runtime?.stop()
  await data?.stop()
  data = undefined
  host.dispose()
})

test('signed-in users call routes on the app origin, with the CSRF header for writes', async () => {
  start()
  await deploy()
  server = createApp(host, {
    runtime,
    web: { publicUrl: TEST_PUBLIC_URL, allowlist: { emails: ['kaan@example.com'], subjects: [] }, anyHost: true },
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { cookie } = signedIn(host)
  const appCookie = appSessionCookie(host, cookie, 'filament')
  const origin = `http://filament.${TEST_APPS_DOMAIN}`
  const send = (path: string, init: Parameters<typeof sendTo>[2] = {}) => sendTo(base, `${origin}${path}`, init)

  expect((await send('/api/spools', { headers: { cookie: 'hobwork_app=forged' } })).status).toBe(401)
  expect((await send('/api/spools', { headers: { cookie: appCookie } })).status).toBe(200)
  expect((await send('/api/fail', { method: 'POST', headers: { cookie: appCookie } })).status).toBe(403)
  const write = await send('/api/fail', { method: 'POST', headers: { cookie: appCookie, 'x-hobwork-csrf': '1', origin } })
  expect(write.status).toBe(500)

  const [project] = (await (await fetch(`${base}/api/projects`, { headers: { cookie } })).json()) as unknown[]
  expect(project).toMatchObject({ name: 'filament', status: 'running', currentVersion: { number: 2 } })
})

test('serves routes over HTTP for agents and records the invocation', async () => {
  start()
  const version = await deploy()
  const base = await listenApp()
  const { token } = createAgentToken(host.db, 'claude')
  const auth = { authorization: `Bearer ${token}` }

  expect((await fetch(`${base}/p/filament/api/spools`)).status).toBe(401)
  const res = await fetch(`${base}/p/filament/api/spools`, { headers: auth })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual([{ id: 1, color: 'red' }])

  const one = await fetch(`${base}/p/filament/api/spools/7?full=1`, { headers: auth })
  expect(await one.json()).toEqual({ id: '7', query: '?full=1' })
  expect((await fetch(`${base}/p/filament/api/nope`, { headers: auth })).status).toBe(404)
  expect((await fetch(`${base}/p/filament/api/spools`, { method: 'DELETE', headers: auth })).status).toBe(405)

  const [latest] = listInvocations(host, { project: 'filament', limit: 1 })
  expect(latest).toMatchObject({ kind: 'route', name: 'GET /spools/:id', version, status: 'ok', httpStatus: 200 })
  expect(sandboxes.created).toHaveLength(1)
  expect(sandboxes.created[0]?.mounts?.['/app']?.readonly).toBe(true)
})

test('a limited agent token calls routes only on its projects, and a read-only one only with GET', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const call = (token: string, method = 'GET') =>
    fetch(`${base}/p/filament/api/${method === 'GET' ? 'spools' : 'fail'}`, { method, headers: { authorization: `Bearer ${token}` } })
  const reader = createAgentToken(host.db, 'reader', { readOnly: true, projects: ['filament'] }).token
  expect((await call(reader)).status).toBe(200)
  expect((await call(reader, 'POST')).status).toBe(403)
  host.db.prepare("INSERT INTO projects (name) VALUES ('garden')").run()
  const elsewhere = createAgentToken(host.db, 'gardener', { readOnly: false, projects: ['garden'] }).token
  expect((await call(elsewhere)).status).toBe(403)
  const writer = createAgentToken(host.db, 'writer', { readOnly: false, projects: ['filament'] }).token
  expect((await call(writer, 'POST')).status).toBe(500)
})

test('records a thrown error with its stack trace and console output', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const { token } = createAgentToken(host.db, 'claude')
  const res = await fetch(`${base}/p/filament/api/fail`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  expect(res.status).toBe(500)
  const { invocation } = (await res.json()) as { invocation: number }
  const record = getInvocation(host, invocation)
  expect(record).toMatchObject({ status: 'error', error: 'Error: no spools today' })
  expect(record?.stack).toContain('fail.js')
  const lines = queryLogs(host, { project: 'filament', invocationId: invocation, limit: 10 })
  expect(lines.map((l) => [l.source, l.level, l.message.split('\n')[0]])).toEqual([
    ['handler', 'error', 'failing now'],
    ['runtime', 'error', 'route "POST /fail" failed: Error: no spools today'],
  ])
})

test('runs crons by hand with their log lines', async () => {
  start()
  await deploy()
  const outcome = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  expect(outcome.ok).toBe(true)
  const lines = queryLogs(host, { project: 'filament', invocationId: outcome.invocationId, limit: 10 })
  expect(lines.map((l) => l.message)).toEqual(['tick true', 'done'])
  expect(runtime.crons('filament')).toEqual([expect.objectContaining({ name: 'tick', schedule: '0 8 * * *' })])
  await expect(runtime.invoke('filament', { kind: 'cron', name: 'nope', manual: true })).rejects.toThrow('has no cron "nope"')
})

test('a per-person cron runs at the time in each person’s zone, with the person as payload', async () => {
  const people = [{ id: 7, name: 'Kaan', email: null, timeZone: 'Europe/Istanbul' }]
  start({ people: () => people })
  const hobwork = { crons: { morning: { schedule: '0 8 * * *', timeZone: 'person', handler: 'src/morning.ts' } } }
  await deploy(
    projectFiles({
      hobwork,
      handlers: { 'handlers/morning.js': 'export default async (ctx) => { console.log("morning", ctx.payload.person.name) }' },
    }),
  )
  expect(runtime.crons('filament')).toEqual([expect.objectContaining({ name: 'morning', timeZone: 'person' })])
  // Half a second before 08:00 in Istanbul. A people change reschedules from then.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: new Date('2026-10-09T04:59:59.500Z') })
  try {
    publishChange(host.db, { kind: 'people' })
    await until(() => listInvocations(host, { project: 'filament', kind: 'cron', limit: 1 }).some((i) => i.status === 'ok'))
  } finally {
    vi.useRealTimers()
  }
  const [run] = listInvocations(host, { project: 'filament', kind: 'cron', limit: 1 })
  expect(run).toMatchObject({ name: 'morning', manual: false })
  expect(queryLogs(host, { project: 'filament', invocationId: run!.id, limit: 10 }).map((l) => l.message)).toEqual(['morning Kaan'])
})

test('webhooks need their current token', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const hook = (name: string, token: string, init: Parameters<typeof sendTo>[2] = { method: 'POST' }) =>
    sendTo(base, `http://filament.${TEST_APPS_DOMAIN_LOCALHOST}/_hobwork/hooks/${name}/${token}`, init)
  expect((await hook('scanned', 'wrong')).status).toBe(404)
  const token = rotateWebhookToken(host, 'filament', 'scanned')
  const res = await hook('scanned', token, { method: 'POST', body: 'spool 3' })
  expect(res.status).toBe(202)
  expect(res.body).toBe('scanned spool 3')
  rotateWebhookToken(host, 'filament', 'scanned')
  expect((await hook('scanned', token)).status).toBe(404)
})

test('a webhook token also works as a bearer token, so a hob can keep it in a secret', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const url = `http://filament.${TEST_APPS_DOMAIN_LOCALHOST}/_hobwork/hooks/scanned`
  const call = (authorization?: string) =>
    sendTo(base, url, { method: 'POST', body: 'spool 3', headers: authorization === undefined ? {} : { authorization } })
  const token = rotateWebhookToken(host, 'filament', 'scanned')
  const res = await call(`Bearer ${token}`)
  expect(res.status).toBe(202)
  expect(res.body).toBe('scanned spool 3')
  expect((await call()).status).toBe(404)
  expect((await call('Bearer ')).status).toBe(404)
  expect((await call('Bearer wrong')).status).toBe(404)
  expect((await call(token)).status).toBe(404)
  // A trailing slash is an empty path token, and the header still counts.
  expect((await sendTo(base, `${url}/`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(202)
  rotateWebhookToken(host, 'filament', 'scanned')
  expect((await call(`Bearer ${token}`)).status).toBe(404)
})

test('the old webhook URL on the Hobwork origin is refused with the new shape', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const token = rotateWebhookToken(host, 'filament', 'scanned')
  const res = await fetch(`${base}/hooks/filament/scanned/${token}`, { method: 'POST' })
  expect(res.status).toBe(410)
  const { error } = (await res.json()) as { error: string }
  expect(error).toContain('/_hobwork/hooks/<webhook>/<token>')
  expect(error).not.toContain(token)
})

test('handler pages on the Hobwork origin are sandboxed and cannot set cookies', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const { token } = createAgentToken(host.db, 'claude')
  const route = await fetch(`${base}/p/filament/api/page`, { headers: { authorization: `Bearer ${token}` } })
  expect(route.headers.get('content-type')).toBe('text/html')
  expect(await route.text()).toContain('<script>')
  expect(route.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
  expect(route.headers.get('x-content-type-options')).toBe('nosniff')
  expect(route.headers.getSetCookie()).toEqual([])
})

test('webhook pages on the app origin are sandboxed and cannot set cookies', async () => {
  start()
  await deploy()
  const base = await listenApp()
  const hook = await sendTo(base, `http://filament.${TEST_APPS_DOMAIN_LOCALHOST}/_hobwork/hooks/page/${rotateWebhookToken(host, 'filament', 'page')}`)
  expect(hook.headers['content-type']).toBe('text/html')
  expect(hook.body).toContain('<script>')
  expect(hook.headers['content-security-policy']).toBe("sandbox; default-src 'none'")
  expect(hook.headers['x-content-type-options']).toBe('nosniff')
  expect(hook.headers['set-cookie']).toBeUndefined()
})

test('app origin handler responses are not sandboxed', async () => {
  start()
  await deploy()
  server = createApp(host, {
    runtime,
    web: { publicUrl: TEST_PUBLIC_URL, allowlist: { emails: ['kaan@example.com'], subjects: [] }, anyHost: true },
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const appCookie = appSessionCookie(host, signedIn(host).cookie, 'filament')
  const res = await sendTo(base, `http://filament.${TEST_APPS_DOMAIN}/api/page`, { headers: { cookie: appCookie } })
  expect(res.headers['content-security-policy']).not.toContain('sandbox')
})

test('a deploy starts the new version, then stops the old one', async () => {
  start()
  await deploy()
  const first = [...sandboxes.running][0]
  const version = await deploy(projectFiles({ handlers: { 'handlers/spools.js': 'export default async () => "v2"' } }))
  expect(sandboxes.running.size).toBe(1)
  expect([...sandboxes.running][0]).not.toBe(first)
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(outcome.ok && Buffer.from(outcome.response.body, 'base64').toString()).toBe('"v2"')
  expect(outcome.version).toBe(version)
  const events = queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).map((l) => l.event)
  expect(events).toEqual(expect.arrayContaining(['deploy', 'start', 'stop']))
})

test('starts on demand after a host restart and stops when idle', async () => {
  await release(projectFiles({ hobwork: { ...HOBWORK_JSON, idleTimeout: '200ms' } }))
  start()
  await runtime.start()
  expect(sandboxes.running.size).toBe(0)
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(outcome.ok).toBe(true)
  expect(sandboxes.running.size).toBe(1)
  await until(() => sandboxes.running.size === 0)
  const stop = queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).find((l) => l.event === 'stop')
  expect(stop?.message).toContain('idle')
})

test('a cron that has to boot the VM stops it as soon as the tick ends', async () => {
  await release(projectFiles())
  start()
  await runtime.start()
  expect(sandboxes.running.size).toBe(0)
  const outcome = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: false })
  expect(outcome.ok).toBe(true)
  await until(() => sandboxes.running.size === 0)
  const stop = () => queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).find((l) => l.event === 'stop')
  await until(() => stop() !== undefined)
  expect(stop()?.message).toContain('a cron started it')
})

test('a cron leaves a VM that was already up for its idle timeout', async () => {
  await release(projectFiles())
  start()
  await runtime.start()
  expect((await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })).ok).toBe(true)
  expect(sandboxes.running.size).toBe(1)
  expect((await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).ok).toBe(true)
  expect(sandboxes.running.size).toBe(1)
})

test('a cron leaves a VM that another invocation used while it ran', async () => {
  const handlers = {
    ...HANDLERS,
    'handlers/tick.js': `export default async () => { await new Promise((resolve) => setTimeout(resolve, 500)) }`,
  }
  await release(projectFiles({ handlers }))
  start()
  await runtime.start()
  const cron = runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  await until(() => sandboxes.running.size === 1)
  expect((await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })).ok).toBe(true)
  expect((await cron).ok).toBe(true)
  expect(sandboxes.running.size).toBe(1)
})

test('stops an idle runtime VM when the VM budget asks for its room', async () => {
  await release(projectFiles())
  start()
  await runtime.start()
  expect((await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })).ok).toBe(true)
  expect(sandboxes.running.size).toBe(1)
  expect(await runtime.retireIfIdle('filament')).toBe(true)
  expect(sandboxes.running.size).toBe(0)
  expect(queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).map((l) => l.message)).toContainEqual(
    expect.stringContaining('the VM budget needed the room'),
  )
})

test('leaves a runtime VM that is serving an invocation for the VM budget', async () => {
  const handlers = {
    ...HANDLERS,
    'handlers/slow.js': `export default async (ctx) => { ctx.log.info('started'); await new Promise((resolve) => setTimeout(resolve, 500)) }`,
  }
  const hobwork = { ...HOBWORK_JSON, routes: { ...HOBWORK_JSON.routes, 'GET /slow': { handler: 'src/slow.js' } } }
  start()
  await deploy(projectFiles({ hobwork, handlers }))
  const running = runtime.invoke('filament', slow(0))
  await until(() => queryLogs(host, { project: 'filament', limit: 50 }).some((l) => l.message === 'started'))
  expect(await runtime.retireIfIdle('filament')).toBe(false)
  expect(sandboxes.running.size).toBe(1)
  expect((await running).ok).toBe(true)
})

test('tells open pages when the runtime starts and stops and when invocations run', async () => {
  const changes: Change[] = []
  onChange(host.db, (change) => changes.push(change))
  await release(projectFiles({ hobwork: { ...HOBWORK_JSON, idleTimeout: '200ms' } }))
  start()
  await runtime.start()
  changes.length = 0
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  await until(() => sandboxes.running.size === 0)
  const id = outcome.invocationId
  expect(changes.filter((c) => c.kind !== 'logs')).toEqual([
    { kind: 'invocations', project: 'filament', id },
    { kind: 'project', project: 'filament' },
    { kind: 'invocations', project: 'filament', id },
    { kind: 'project', project: 'filament' },
  ])
  expect(changes).toContainEqual({ kind: 'logs', project: 'filament' })
})

test('the VM a deploy starts stops when nothing uses it', async () => {
  start()
  await deploy(projectFiles({ hobwork: { ...HOBWORK_JSON, idleTimeout: '200ms' } }))
  expect(sandboxes.running.size).toBe(1)
  await until(() => sandboxes.running.size === 0)
})

test('a crashed runtime is logged and replaced on the next invocation', async () => {
  start()
  await deploy()
  ;[...sandboxes.running][0]!.crash()
  await until(() => queryLogs(host, { project: 'filament', limit: 50 }).some((l) => l.event === 'crash'))
  const outcome = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  expect(outcome.ok).toBe(true)
  expect(sandboxes.created).toHaveLength(2)
})

test('invocations fail with an explanation when no runtime backend is configured', async () => {
  runtime = createRuntime(host, { startBuildVm: startHostPipelineVm })
  await deploy()
  const outcome = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  expect(outcome.ok).toBe(false)
  expect(!outcome.ok && outcome.error.message).toContain('no runtime VM backend')
})

const APP_PY = `import base64, json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get('HOBWORK_PORT', os.environ.get('PORT', '8080')))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def answer(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        if self.path == '/set-cookie':
            self.send_header('set-cookie', 'app=yes')
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        if self.path == '/healthz':
            return self.answer(200, {'ok': True})
        self.answer(200, {
            'method': 'GET', 'path': self.path,
            'cookie': self.headers.get('cookie'), 'authorization': self.headers.get('authorization'),
        })
    def do_POST(self):
        length = int(self.headers.get('content-length', '0'))
        body = self.rfile.read(length).decode()
        self.answer(200, {
            'method': 'POST', 'path': self.path, 'body': body,
            'cookie': self.headers.get('cookie'), 'authorization': self.headers.get('authorization'),
        })

HTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
`

function pythonApp(overrides: Partial<{ hobwork: object; extra: Files }> = {}): Files {
  return {
    'pyproject.toml': '[project]\nname = "pyapp"\nversion = "0.1.0"\n',
    '__main__.py': APP_PY,
    'hobwork.json': JSON.stringify({
      mode: 'app',
      health: '/healthz',
      scripts: { build: 'mkdir -p dist && cp __main__.py dist/__main__.py' },
      ...overrides.hobwork,
    }),
    ...overrides.extra,
  }
}

const HANDLER_PY = `#!/usr/bin/env python3
import base64, json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

token_file = os.environ['HOBWORK_RUNNER_TOKEN_FILE']
with open(token_file) as f:
    token = f.read().strip()
os.unlink(token_file)
port = int(os.environ.get('HOBWORK_RUNNER_PORT', os.environ.get('HOBWORK_PORT', '8080')))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def authorized(self):
        if self.headers.get('authorization') != 'Bearer ' + token:
            self.send_json(401, {'error': 'unauthorized'})
            return False
        return True
    def do_GET(self):
        if not self.authorized():
            return
        if self.path == '/ready':
            return self.send_json(200, {'ok': True, 'protocolVersion': 1})
        self.send_json(404, {'error': 'not found'})
    def do_POST(self):
        if not self.authorized():
            return
        if self.path != '/invoke':
            return self.send_json(404, {'error': 'not found'})
        length = int(self.headers.get('content-length', '0'))
        message = json.loads(self.rfile.read(length))
        body = {
            'handler': message['handler'],
            'name': message['invocation']['name'],
            'manual': message['invocation']['manual'],
            'protocolVersion': message.get('protocolVersion'),
            'handlers': json.loads(os.environ.get('HOBWORK_HANDLERS', '[]')),
        }
        encoded = base64.b64encode(json.dumps(body).encode()).decode()
        self.send_json(200, {'ok': True, 'response': {'status': 201, 'headers': [['content-type', 'application/json']], 'body': encoded}})

HTTPServer(('127.0.0.1', port), Handler).serve_forever()
`

test('runs a Python app-mode entrypoint, proxies the app origin and enforces Hobwork session rules', async () => {
  start()
  await deploy(pythonApp())
  server = createApp(host, {
    runtime,
    web: { publicUrl: TEST_PUBLIC_URL, allowlist: { emails: ['kaan@example.com'], subjects: [] }, anyHost: true },
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { cookie } = signedIn(host)
  const appCookie = appSessionCookie(host, cookie, 'filament')
  const origin = `http://filament.${TEST_APPS_DOMAIN}`
  const send = (path: string, init: Parameters<typeof sendTo>[2] = {}) => sendTo(base, `${origin}${path}`, init)

  // The app needs a Hobwork app session like any other hob origin.
  expect((await send('/api/echo')).status).toBe(401)
  // Writes need no Hobwork CSRF header in app mode, just a same-origin browser origin.
  const proxied = await send('/api/echo?x=1', {
    method: 'POST',
    headers: { cookie: `app_cookie=1; ${appCookie}`, origin, 'x-app': 'yes' },
    body: 'hello',
  })
  expect(proxied.status).toBe(200)
  expect(proxied.headers['content-security-policy']).toContain("default-src 'self'")
  expect(proxied.headers['x-content-type-options']).toBe('nosniff')
  expect(JSON.parse(proxied.body)).toEqual({
    method: 'POST',
    path: '/api/echo?x=1',
    body: 'hello',
    cookie: 'app_cookie=1',
    authorization: null,
  })
  // Non-/api page paths also go to the app, and its own cookies survive while Hobwork's do not.
  const page = await send('/set-cookie', { headers: { cookie: appCookie } })
  expect(page.status).toBe(200)
  expect(page.headers['set-cookie']).toEqual(['app=yes'])
  expect(JSON.parse(page.body)).toMatchObject({ path: '/set-cookie', cookie: null })

  // Agents call the same app through /p/<hob>/api, sandboxed and without Hobwork credentials.
  const { token } = createAgentToken(host.db, 'claude')
  const agent = await fetch(`${base}/p/filament/api/echo?x=2`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: 'agent',
  })
  expect(agent.status).toBe(200)
  expect(JSON.parse(await agent.text())).toEqual({
    method: 'POST',
    path: '/api/echo?x=2',
    body: 'agent',
    cookie: null,
    authorization: null,
  })
  expect(agent.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")

  // Handler invocation is a handler-mode feature; app mode refuses it clearly.
  await expect(runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).rejects.toThrow('runs in app mode')
  expect(sandboxes.created[0]?.mounts?.['/app']?.readonly).toBe(true)
  expect(sandboxes.created[0]?.mounts?.['/opt/hobwork/runner']).toBeUndefined()
})

test('app mode branch previews run the branch build with their own session', async () => {
  start()
  await deploy(pythonApp())
  const branchFiles = pythonApp()
  branchFiles['__main__.py'] = branchFiles['__main__.py']!.replace("'path': self.path,", "'path': self.path, 'where': 'branch',")
  await seedBranch(host, 'filament', 'app-preview', branchFiles)
  server = createApp(host, {
    runtime,
    web: { publicUrl: TEST_PUBLIC_URL, allowlist: { emails: ['kaan@example.com'], subjects: [] }, anyHost: true },
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { cookie } = signedIn(host)
  const previewCookie = appSessionCookie(host, cookie, 'filament', 'app-preview')
  const mainCookie = appSessionCookie(host, cookie, 'filament')
  const preview = `http://app-preview--filament.${TEST_APPS_DOMAIN}`
  const main = `http://filament.${TEST_APPS_DOMAIN}`

  const branch = await sendTo(base, `${preview}/api/echo`, { headers: { cookie: previewCookie } })
  expect(branch.status).toBe(200)
  expect(JSON.parse(branch.body)).toMatchObject({ where: 'branch', path: '/api/echo' })
  const deployed = await sendTo(base, `${main}/api/echo`, { headers: { cookie: mainCookie } })
  expect(JSON.parse(deployed.body)).not.toHaveProperty('where')
  expect((await sendTo(base, `${preview}/api/echo`, { headers: { cookie: mainCookie } })).status).toBe(401)
  expect(runtime.previewStatus('filament', 'app-preview').running).toBe(true)
})

test('runs a non-Node handler entrypoint with an explicit executable path and token file', async () => {
  start()
  const files: Files = {
    'handler.py': HANDLER_PY,
    'hobwork.json': JSON.stringify({
      entrypoint: 'dist/handler.py',
      routes: { 'GET /py': { handler: 'handlers/py.py' } },
      scripts: { build: 'mkdir -p dist && cp handler.py dist/handler.py && chmod +x dist/handler.py' },
    }),
  }
  await deploy(files)
  const base = await listenApp()
  const { token } = createAgentToken(host.db, 'claude')
  const res = await fetch(`${base}/p/filament/api/py`, { headers: { authorization: `Bearer ${token}` } })
  expect(res.status).toBe(201)
  expect(await res.json()).toEqual({
    handler: 'handlers/py.py',
    name: 'GET /py',
    manual: false,
    protocolVersion: 1,
    handlers: ['handlers/py.py'],
  })
})

test('app mode with a missing or non-executable entrypoint fails clearly without booting', async () => {
  start()
  const missing: Files = {
    'hobwork.json': JSON.stringify({
      mode: 'app',
      entrypoint: 'dist/server.js',
      scripts: { build: 'mkdir -p dist' },
    }),
  }
  await expect(deploy(missing)).rejects.toThrow('entrypoint "dist/server.js" was not found in the build')
  expect(sandboxes.created).toHaveLength(0)

  const notExec: Files = {
    'server.sh': '#!/bin/sh\n',
    'hobwork.json': JSON.stringify({
      mode: 'app',
      entrypoint: 'dist/server.sh',
      scripts: { build: 'mkdir -p dist && cp server.sh dist/server.sh' },
    }),
  }
  await expect(deploy(notExec)).rejects.toThrow('is not executable')
  expect(sandboxes.created).toHaveLength(0)
})

async function withDelivery(options: Partial<RuntimeOptions> = {}) {
  const workspaces = createWorkspaceManager<ExecWorkspaceVm>(host)
  let delivery: ReturnType<typeof createDelivery> | undefined
  start({
    revert: (request) => delivery!.restore(request),
    autoRevert: { windowMs: 60_000, minFailures: 3, minFailingMs: 0 },
    ...options,
  })
  delivery = createDelivery(host, { workspaces, deploy: runtime.deploy })
  return delivery
}

async function mainSummary(): Promise<string> {
  return (await git(['--git-dir', repoPath(host, 'filament'), 'log', '-1', '--format=%s', DEFAULT_BRANCH])).trim()
}

test('reverts a merged version whose runtime does not start', async () => {
  await withDelivery()
  const good = await deploy()
  const broken = projectFiles({ handlers: { 'handlers/tick.js': 'export const oops = 1' } })
  await expect(deploy(broken)).rejects.toThrow(`Restoring version ${good} automatically`)
  await until(() => runtime.status('filament').version === good + 2)
  expect(await mainSummary()).toBe(`Auto-revert to version ${good}: version ${good + 1} did not start`)
  const revert = queryLogs(host, { project: 'filament', limit: 100 }).find((l) => l.event === 'auto-revert')
  expect(revert?.message).toContain(`Version ${good + 1} is broken`)
  expect((await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).ok).toBe(true)
})

test('reverts a merged version when every invocation fails', async () => {
  await withDelivery()
  const good = await deploy()
  await deploy(projectFiles({ handlers: { 'handlers/spools.js': 'export default async () => { throw new Error("x") }' } }))
  for (let i = 0; i < 3; i++) await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  await until(() => runtime.status('filament').version === good + 2)
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(outcome.ok).toBe(true)
})

test('does not revert once a version had a successful invocation', async () => {
  await withDelivery()
  const good = await deploy()
  await deploy(projectFiles({ handlers: { 'handlers/spools.js': 'export default async () => { throw new Error("x") }' } }))
  expect((await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).ok).toBe(true)
  for (let i = 0; i < 4; i++) await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  await new Promise((r) => setTimeout(r, 100))
  expect(runtime.status('filament').version).toBe(good + 1)
})

test('a restore reuses the build of the restored tree', async () => {
  let builds = 0
  start({
    startBuildVm: async (options) => {
      builds++
      return startHostPipelineVm(options)
    },
  })
  const first = await deploy()
  await deploy(projectFiles({ handlers: { 'handlers/spools.js': 'export default async () => "v2"' } }))
  expect(builds).toBe(2)
  const delivery = createDelivery(host, { workspaces: createWorkspaceManager<ExecWorkspaceVm>(host), deploy: runtime.deploy })
  const restored = await delivery.restore({ project: 'filament', version: first })
  expect(restored.deployError).toBeUndefined()
  expect(builds).toBe(2)
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(outcome.version).toBe(restored.version.number)
  expect(outcome.ok && JSON.parse(Buffer.from(outcome.response.body, 'base64').toString())).toEqual([{ id: 1, color: 'red' }])
})

test('deploy syncs Home Assistant triggers and logs the ones that fail', async () => {
  const synced: [string, unknown][] = []
  start({
    triggers: {
      async syncProjectTriggers(project, triggers) {
        synced.push([project, triggers])
        return [{ name: 'button', status: 'failed', error: 'Unknown device' }]
      },
      removeProject: async () => [],
      active: () => [],
    },
  })
  const button = { homeassistant: { trigger: 'state', entity_id: 'binary_sensor.button' }, handler: 'src/tick.ts' }
  await deploy(projectFiles({ hobwork: { ...HOBWORK_JSON, triggers: { button } } }))
  expect(synced).toEqual([['filament', { button }]])
  const event = queryLogs(host, { project: 'filament', limit: 50 }).find((l) => l.event === 'trigger')
  expect(event).toMatchObject({ level: 'error', message: 'Trigger "button" could not be subscribed: Unknown device' })
  const outcome = await runtime.invoke('filament', { kind: 'trigger', name: 'button', manual: false, payload: { trigger: {} } })
  expect(outcome.ok).toBe(true)
})

test('warns about triggers only while Home Assistant stays disconnected', async () => {
  const ha = { status: 'connecting' } as HomeAssistant
  start({
    homeAssistant: ha,
    pendingTriggerGraceMs: 100,
    triggers: {
      syncProjectTriggers: async () => [{ name: 'button', status: 'pending' }],
      removeProject: async () => [],
      active: () => ['button'],
    },
  })
  const button = { homeassistant: { trigger: 'state', entity_id: 'binary_sensor.button' }, handler: 'src/tick.ts' }
  await deploy(projectFiles({ hobwork: { ...HOBWORK_JSON, triggers: { button } } }))
  const triggerLines = () => queryLogs(host, { project: 'filament', limit: 50 }).filter((l) => l.event === 'trigger')
  expect(triggerLines()[0]).toMatchObject({
    level: 'info',
    message: 'Trigger "button" is subscribed once Home Assistant is connected',
  })
  await vi.waitFor(() => expect(triggerLines()).toHaveLength(2))
  expect(triggerLines()[1]).toMatchObject({
    level: 'warn',
    message: expect.stringContaining('Trigger "button" is not active: Home Assistant has not connected'),
  })

  Object.assign(ha, { status: 'connected' })
  await deploy(
    projectFiles({ hobwork: { ...HOBWORK_JSON, triggers: { button } }, handlers: { 'src/extra.ts': 'export {}\n' } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(triggerLines().filter((l) => l.level === 'warn')).toHaveLength(1)
})

test('trigger registry messages go to the project log', () => {
  triggerRegistryLogger(host).error('Home Assistant refused trigger "button" of hob "filament": invalid')
  triggerRegistryLogger(host).error('Invoking trigger "a" of hob "missing" failed')
  const lines = queryLogs(host, { project: 'filament', limit: 10 })
  expect(lines).toEqual([expect.objectContaining({ event: 'trigger', level: 'error' })])
  expect(lines[0]?.message).toContain('refused trigger "button"')
})

function bodyOf(outcome: Awaited<ReturnType<Runtime['invoke']>>): unknown {
  if (!outcome.ok) throw new Error(`${outcome.error.name}: ${outcome.error.message}`)
  return JSON.parse(Buffer.from(outcome.response.body, 'base64').toString())
}

const COUNTER_JSON = { ...HOBWORK_JSON, routes: { ...HOBWORK_JSON.routes, 'POST /hits': { handler: 'src/hits.ts' } } }
const COUNTER = {
  'migrations/0001_hits.sql': 'CREATE TABLE hits (id INTEGER PRIMARY KEY, label TEXT NOT NULL) STRICT;',
  'handlers/hits.js': `export default async (ctx) => {
    await ctx.db.run('INSERT INTO hits (label) VALUES (?)', ['visit'])
    return ctx.db.get('SELECT count(*) AS n FROM hits')
  }`,
}

test('deploy applies migrations and handlers keep data in the project DB across invocations', async () => {
  data = createProjectData(host)
  start({ data })
  await deploy(projectFiles({ hobwork: COUNTER_JSON, handlers: COUNTER }))
  const hit = () => runtime.invoke('filament', { kind: 'route', name: 'POST /hits', manual: true })
  expect(bodyOf(await hit())).toEqual({ n: 1 })
  ;[...sandboxes.running][0]!.crash()
  await until(() => sandboxes.running.size === 0 || queryLogs(host, { project: 'filament', limit: 50 }).some((l) => l.event === 'crash'))
  expect(bodyOf(await hit())).toEqual({ n: 2 })
  const applied = queryLogs(host, { project: 'filament', limit: 50 }).find((l) => l.event === 'db')
  expect(applied?.message).toBe('Applied migrations: 0001_hits.sql')
})

test('a version whose migration fails on deploy is reverted', async () => {
  data = createProjectData(host)
  await withDelivery({ data })
  const good = await deploy(projectFiles({ hobwork: COUNTER_JSON, handlers: COUNTER }))
  const broken = projectFiles({
    hobwork: COUNTER_JSON,
    handlers: { ...COUNTER, 'migrations/0002_bad.sql': 'CREATE TABLE hits (id INTEGER PRIMARY KEY) STRICT;' },
  })
  await expect(deploy(broken)).rejects.toThrow(`Restoring version ${good} automatically`)
  await until(() => runtime.status('filament').version === good + 2)
  const failed = queryLogs(host, { project: 'filament', limit: 100 }).find((l) => l.event === 'migration')
  expect(failed?.message).toContain('0002_bad.sql failed: table hits already exists')
})

test('slow queries are logged with their invocation', async () => {
  data = createProjectData(host, { slowQueryMs: 0 })
  start({ data })
  await deploy(projectFiles({ hobwork: COUNTER_JSON, handlers: COUNTER }))
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'POST /hits', manual: true })
  const slow = queryLogs(host, { project: 'filament', invocationId: outcome.invocationId, limit: 10 }).filter((l) => l.event === 'db')
  expect(slow.map((l) => l.message.split(':')[1]?.trim())).toEqual([
    "INSERT INTO hits (label) VALUES (?). Add an index in a migration or narrow the query",
    'SELECT count(*) AS n FROM hits. Add an index in a migration or narrow the query',
  ])
  expect(data.status('filament').slowQueries.count).toBe(2)
})

test('secrets reach runtime VMs as placeholders, their hosts join egress, and a change starts a new VM', async () => {
  const secrets = createSecretStore(host, randomBytes(32))
  const spools = secrets.create({ name: 'Spools', value: 'real-value', hosts: ['api.spools.example'] }, HOST_ACTOR)
  secrets.assign('filament', spools.id, 'SPOOL_API_KEY', HOST_ACTOR)
  secrets.create(
    { name: 'Shared', value: 'shared', hosts: ['shared.example'], assign: { project: 'filament', envName: 'SHARED_TOKEN' } },
    HOST_ACTOR,
  )
  start({ secrets })
  await deploy(
    projectFiles({
      hobwork: { ...HOBWORK_JSON, egress: ['weather.example'] },
      handlers: { 'handlers/spools.js': 'export default async (ctx) => ctx.secrets' },
    }),
  )
  const [options] = sandboxes.created
  expect(options?.egress?.sort()).toEqual(['api.spools.example', 'shared.example', 'weather.example'])
  expect(options?.secrets).toEqual({
    SHARED_TOKEN: { value: 'shared', hosts: ['shared.example'], headers: [] },
    SPOOL_API_KEY: { value: 'real-value', hosts: ['api.spools.example'], headers: [] },
  })
  const route = () => runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(bodyOf(await route())).toEqual({
    SHARED_TOKEN: `${FAKE_PLACEHOLDER_PREFIX}SHARED_TOKEN`,
    SPOOL_API_KEY: `${FAKE_PLACEHOLDER_PREFIX}SPOOL_API_KEY`,
  })

  secrets.update(spools.id, { value: 'rotated' }, HOST_ACTOR)
  await route()
  expect(sandboxes.created).toHaveLength(2)
  expect(sandboxes.created[1]?.secrets?.SPOOL_API_KEY?.value).toBe('rotated')
  await until(() => sandboxes.running.size === 1)
  const stop = queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).find((l) => l.event === 'stop')
  expect(stop?.message).toContain('secrets changed')

  secrets.unassign('filament', 'SPOOL_API_KEY', HOST_ACTOR)
  expect(bodyOf(await route())).toEqual({ SHARED_TOKEN: `${FAKE_PLACEHOLDER_PREFIX}SHARED_TOKEN` })
  expect(sandboxes.created).toHaveLength(3)
  expect(sandboxes.created[2]?.egress?.sort()).toEqual(['shared.example', 'weather.example'])

  secrets.assign('filament', spools.id, 'SPOOLS', HOST_ACTOR)
  expect(bodyOf(await route())).toEqual({
    SHARED_TOKEN: `${FAKE_PLACEHOLDER_PREFIX}SHARED_TOKEN`,
    SPOOLS: `${FAKE_PLACEHOLDER_PREFIX}SPOOLS`,
  })
  expect(sandboxes.created).toHaveLength(4)
  expect(sandboxes.created[3]?.egress?.sort()).toEqual(['api.spools.example', 'shared.example', 'weather.example'])
})

test('runtime VMs send OpenRouter requests through the AI gateway', async () => {
  saveHostAiSettings(host.db, { model: 'google/gemini-2.5-flash', decisionModel: null, embeddingModel: null, visionModel: null, limits: { ...DEFAULT_LIMITS, requestsPerMinute: 1 } }, null)
  start({ ai: createAiGateway(host) })
  await deploy()
  const intercept = sandboxes.created[0]?.intercept
  expect(intercept?.hosts).toEqual(OPENROUTER_HOSTS)
  const models: unknown[] = []
  const send = () =>
    intercept!.handle(
      new Request('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: '{"model":"x-ai/grok-4"}' }),
      async (request) => {
        models.push(((await request.json()) as { model: unknown }).model)
        return Response.json({})
      },
    )
  expect((await send()).status).toBe(200)
  expect(models).toEqual(['google/gemini-2.5-flash'])
  expect((await send()).status).toBe(429)
  const line = queryLogs(host, { project: 'filament', limit: 50 }).find((l) => l.event === 'ai-limit')
  expect(line?.message).toContain('This hob sent 1 requests to OpenRouter in the last minute')
})

test('blocked egress is logged to the project log', async () => {
  start()
  await deploy()
  sandboxes.created[0]?.onEgressBlocked?.({ hostname: 'tracker.example', ip: '', port: 443 })
  const blocked = queryLogs(host, { project: 'filament', limit: 50 }).find((l) => l.event === 'egress-blocked')
  expect(blocked).toMatchObject({ level: 'warn', message: expect.stringContaining('tracker.example:443') })
})

test('handlers call Home Assistant through the host, logged with their invocation', async () => {
  const fake = await startFakeHomeAssistant()
  const ha = createHomeAssistant({ connection: () => ({ url: fake.url, token: fake.token }), logger: { info() {}, warn() {}, error() {} } })
  try {
    fake.responses.set('call_service', () => ({ context: { id: 'c1', parent_id: null, user_id: null } }))
    fake.responses.set('get_states', () => [{ entity_id: 'light.kitchen', state: 'on', attributes: {} }])
    ha.start()
    await ha.waitUntilConnected()
    start({ homeAssistant: ha })
    setHaServices(host, 'filament', ['light'], { kind: 'user', name: 'Kaan' })
    await deploy(
      projectFiles({
        handlers: {
          'handlers/spools.js': `export default async (ctx) => {
            try {
              await ctx.ha.callService('light', 'turn_on', { brightness: 50 }, { entity_id: 'light.kitchen' })
              return { state: (await ctx.ha.getState('light.kitchen')).state }
            } catch (err) {
              return { error: [err.name, err.code, err.message] }
            }
          }`,
        },
      }),
    )
    const route = () => runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
    const ok = await route()
    expect(bodyOf(ok)).toEqual({ state: 'on' })
    expect(fake.received.find((m) => m.type === 'call_service')).toMatchObject({
      domain: 'light',
      service: 'turn_on',
      service_data: { brightness: 50 },
      target: { entity_id: 'light.kitchen' },
    })
    const lines = queryLogs(host, { project: 'filament', invocationId: ok.invocationId, limit: 10 })
    expect(lines.map((l) => `${l.level} ${l.message}`)).toEqual([
      'info Home Assistant: light.turn_on {"brightness":50} target {"entity_id":"light.kitchen"}',
      'debug Home Assistant: get state of light.kitchen',
    ])

    fake.failures.set('call_service', { code: 'service_not_found', message: 'Action light.turn_on not found' })
    expect(bodyOf(await route())).toEqual({ error: ['HomeAssistantError', 'service_not_found', 'Action light.turn_on not found'] })

    // The endpoint is bound to the VM's project, so an invocation of another
    // project is not attributed.
    await createProject(host, 'other')
    const foreign = startInvocation(host, { project: 'other', version: null, kind: 'cron', name: 'x', manual: false })
    fake.failures.clear()
    await sandboxes.created[0]!.internal!(
      new Request('http://hobwork.internal/v1/ha', {
        method: 'POST',
        body: JSON.stringify({ action: 'callService', domain: 'light', service: 'turn_off', invocation: foreign }),
      }),
    )
    expect(queryLogs(host, { project: 'other', limit: 10 })).toEqual([])
    const unattributed = queryLogs(host, { project: 'filament', limit: 50 }).find((l) => l.message.includes('light.turn_off'))
    expect(unattributed?.invocationId).toBeNull()

    setHaServices(host, 'filament', ['switch'], { kind: 'user', name: 'Kaan' })
    const refused = await route()
    expect(bodyOf(refused)).toEqual({
      error: [
        'HomeAssistantError',
        'not_allowed',
        "This hob may not call the Home Assistant service light.turn_on. People change this on the hob's Home Assistant page in Hobwork",
      ],
    })
    const refusal = queryLogs(host, { project: 'filament', invocationId: refused.invocationId, limit: 10 })
    expect(refusal.map((l) => l.level)).toEqual(['warn'])
    expect(refusal[0]!.message).toContain('Home Assistant: denied light.turn_on')
  } finally {
    ha.stop()
    await fake.close()
  }
})

test('handlers notify devices, and a tapped notification action runs the device trigger', async () => {
  const devices = createDevices({
    host,
    triggers: async (project) => (await runtime.config(project)).config.triggers,
    invokeTrigger: (project, name, payload) => runtime.invoke(project, { kind: 'trigger', name, manual: false, payload }),
  })
  start({ devices })
  const { user } = signedIn(host)
  const { verifier, challenge } = pkce()
  const code = createPairingCode(host.db, { userId: user.id, name: 'kaan-iphone', platform: 'ios', codeChallenge: challenge })
  const { device } = exchangePairingCode(host.db, code, verifier)
  recordHello(host.db, device.id, { appVersion: '1.0', capabilities: ['notifications'] })
  // Stands in for the app's socket and shows every notification.
  const shown: unknown[] = []
  const app: DeviceConnection = {
    deviceId: device.id,
    send(message) {
      if (message.type !== 'call') return
      shown.push(message.args)
      queueMicrotask(() => devices.registry.result(app, { id: message.id, ok: true, value: null }))
    },
    close() {},
  }
  devices.registry.attach(app)

  await deploy(
    projectFiles({
      hobwork: { ...HOBWORK_JSON, triggers: { tapped: { device: { capability: 'notifications', event: 'action' }, handler: 'src/tapped.ts' } } },
      handlers: {
        'handlers/spools.js': `export default async (ctx) => {
          const sent = await ctx.device('kaan-iphone').notifications.send({ title: 'Spool low', actions: [{ id: 'order', title: 'Order' }], data: { spool: 4 } })
          return { sent, devices: (await ctx.devices()).map((d) => [d.name, d.connected]) }
        }`,
        'handlers/tapped.js': `export default async (ctx) => { console.log(JSON.stringify(ctx.payload)) }`,
      },
    }),
  )
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  const body = bodyOf(outcome) as { sent: { id: string; delivery: string }; devices: unknown[] }
  expect(body).toEqual({ sent: { id: expect.any(String), delivery: 'app' }, devices: [['kaan-iphone', true]] })
  expect(shown).toEqual([{ id: body.sent.id, project: 'filament', title: 'Spool low', actions: [{ id: 'order', title: 'Order' }] }])
  expect(queryLogs(host, { project: 'filament', invocationId: outcome.invocationId, limit: 10 }).map((l) => l.message)).toContain(
    'Device kaan-iphone: sent notification "Spool low" (to the Hobwork app)',
  )

  await devices.handleEvent(device.id, { capability: 'notifications', name: 'action', data: { id: body.sent.id, action: 'order' } })
  const runs = () => listInvocations(host, { project: 'filament', kind: 'trigger', limit: 5 })
  await until(() => runs()[0]?.status === 'ok')
  const [run] = runs()
  expect(run).toMatchObject({ name: 'tapped', status: 'ok', manual: false })
  const logged = queryLogs(host, { project: 'filament', invocationId: run!.id, limit: 5 }).map((l) => JSON.parse(l.message) as unknown)
  expect(logged).toEqual([
    { device: 'kaan-iphone', capability: 'notifications', event: 'action', notificationId: body.sent.id, action: 'order', data: { spool: 4 } },
  ])
})

test('a notification action runs its route as the person and device that tapped', async () => {
  const devices = createDevices({
    host,
    invokeRoute: async (project, request, caller) => {
      const outcome = await callRoute(runtime, project, { ...request, url: `http://filament.apps.test/api${request.path}`, caller })
      return outcome.ok ? outcome.response.status : 500
    },
  })
  start({ devices })
  const { user } = signedIn(host)
  const { verifier, challenge } = pkce()
  const code = createPairingCode(host.db, { userId: user.id, name: 'kaan-iphone', platform: 'ios', codeChallenge: challenge })
  const { device } = exchangePairingCode(host.db, code, verifier)
  recordHello(host.db, device.id, { appVersion: '1.0', capabilities: ['notifications'] })
  const shown: { id: string }[] = []
  const app: DeviceConnection = {
    deviceId: device.id,
    send(message) {
      if (message.type !== 'call') return
      shown.push(message.args as { id: string })
      queueMicrotask(() => devices.registry.result(app, { id: message.id, ok: true, value: null }))
    },
    close() {},
  }
  devices.registry.attach(app)

  await deploy(
    projectFiles({
      hobwork: { ...HOBWORK_JSON, routes: { ...HOBWORK_JSON.routes, 'POST /jobs/:id/claim': { handler: 'src/claim.ts' } } },
      handlers: {
        'handlers/spools.js': `export default async (ctx) => {
          const person = (await ctx.people())[0]
          return ctx.person(person.id).notifications.send({ id: 'print:42', title: 'Gojira stopped', actions: [{ id: 'claim', title: "I'm on it", route: '/jobs/42/claim' }] })
        }`,
        'handlers/claim.js': `export default async (ctx) => {
          console.log(JSON.stringify({ job: ctx.params.id, body: await ctx.request.json(), caller: ctx.caller }))
          await ctx.notifications.withdraw('print:42')
          return { ok: true }
        }`,
      },
    }),
  )
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(bodyOf(outcome)).toEqual({ id: 'print:42', scheduled: false, devices: [{ device: 'kaan-iphone', delivery: 'app' }] })

  await devices.handleEvent(device.id, { capability: 'notifications', name: 'action', data: { id: shown[0]!.id, action: 'claim' } })
  const runs = () => listInvocations(host, { project: 'filament', kind: 'route', limit: 5 }).filter((r) => r.name === 'POST /jobs/:id/claim')
  await until(() => runs()[0]?.status === 'ok')
  const logged = queryLogs(host, { project: 'filament', invocationId: runs()[0]!.id, limit: 5 }).map((l) => l.message)
  expect(logged).toContain('Withdrew notification "print:42"')
  expect(JSON.parse(logged.find((m) => m.startsWith('{'))!)).toEqual({
    job: '42',
    body: { notificationId: 'print:42', action: 'claim' },
    caller: { person: expect.objectContaining({ id: user.id, name: 'Kaan' }), device: { name: 'kaan-iphone', platform: 'ios' } },
  })
  await until(() => shown.length === 2)
  expect(shown[1]).toEqual({ ids: [shown[0]!.id] })
})

test('handlers run device commands and get the answer', async () => {
  const devices = createDevices({ host })
  start({ devices })
  const { user } = signedIn(host)
  const { verifier, challenge } = pkce()
  const code = createPairingCode(host.db, { userId: user.id, name: 'kaan-iphone', platform: 'ios', codeChallenge: challenge })
  const { device } = exchangePairingCode(host.db, code, verifier)
  recordHello(host.db, device.id, { appVersion: '1.0', capabilities: ['alarms'] })
  const calls: unknown[] = []
  const app: DeviceConnection = {
    deviceId: device.id,
    send(message) {
      if (message.type !== 'call') return
      calls.push({ capability: message.capability, method: message.method, args: message.args })
      queueMicrotask(() => devices.handleResult(device.id, { id: message.id, ok: true, value: { id: 'alarm-1' } }))
    },
    close() {},
  }
  devices.registry.attach(app)

  await deploy(
    projectFiles({
      hobwork: HOBWORK_JSON,
      handlers: {
        'handlers/spools.js': `export default async (ctx) => {
          const set = await ctx.device('kaan-iphone').alarms.set({ title: 'Print done', time: '07:00' })
          const refused = await ctx.device('kaan-iphone').alarms.set({ title: 'Print done' }).catch((err) => [err.name, err.code])
          return { set, refused }
        }`,
      },
    }),
  )
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(bodyOf(outcome)).toEqual({ set: { id: 'alarm-1' }, refused: ['DeviceError', 'bad_request'] })
  expect(calls).toEqual([{ capability: 'alarms', method: 'set', args: { title: 'Print done', time: '07:00', hob: 'filament' } }])
  expect(queryLogs(host, { project: 'filament', invocationId: outcome.invocationId, limit: 10 }).map((l) => l.message)).toContain(
    'Device kaan-iphone: alarms.set answered {"id":"alarm-1"}',
  )
})

const LIFETIME_JSON = {
  ...HOBWORK_JSON,
  routes: { ...HOBWORK_JSON.routes, 'GET /slow': { handler: 'src/slow.ts' }, 'GET /big': { handler: 'src/big.ts' } },
}

function lifetimeFiles(): Files {
  return projectFiles({
    hobwork: LIFETIME_JSON,
    handlers: {
      'handlers/slow.js': `export default async (ctx) => { await new Promise((r) => setTimeout(r, ctx.request.headers.get('x-delay') ?? 0)); return 'done' }`,
      'handlers/big.js': `export default async () => new Response(new Uint8Array(24 * 1024 * 1024), { headers: { 'x-big': 'x'.repeat(10 * 1024 * 1024) } })`,
    },
  })
}

const slow = (delay: number) => ({
  kind: 'route' as const,
  name: 'GET /slow',
  manual: true,
  request: { method: 'GET', url: 'http://x/slow', headers: [['x-delay', String(delay)]] as [string, string][] },
})

const lifetimeStops = () =>
  queryLogs(host, { project: 'filament', source: 'runtime', limit: 50 }).filter((l) => l.event === 'stop' && l.message.includes('maximum lifetime'))

test('replaces a runtime VM in use at its maximum lifetime before stopping it, letting running invocations finish', async () => {
  start({ maxLifetimeMs: 600 })
  await deploy(lifetimeFiles())
  const first = [...sandboxes.running][0]!
  const running = runtime.invoke('filament', slow(1200))
  // A hob that calls this one must never meet a cold start in between.
  let gaps = 0
  await until(() => {
    if (!runtime.status('filament').running) gaps++
    return sandboxes.created.length === 2 && sandboxes.running.size === 2
  })
  expect((await running).ok).toBe(true)
  await until(() => {
    if (!runtime.status('filament').running) gaps++
    return lifetimeStops().length > 0
  })
  expect(gaps).toBe(0)
  expect(sandboxes.running.has(first)).toBe(false)
  expect((await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).ok).toBe(true)
})

test('a runtime VM nothing used just stops at its maximum lifetime', async () => {
  start({ maxLifetimeMs: 300 })
  await deploy(lifetimeFiles())
  await until(() => lifetimeStops().length > 0)
  expect(sandboxes.created).toHaveLength(1)
  expect(runtime.status('filament').running).toBe(false)
})

test('a runtime VM still ends at its maximum lifetime when the next one cannot start', async () => {
  let starts = 0
  start({
    maxLifetimeMs: 600,
    createSandbox: (options) => (++starts === 2 ? Promise.reject(new Error('no room')) : sandboxes.factory(options)),
  })
  await deploy(lifetimeFiles())
  expect((await runtime.invoke('filament', slow(0))).ok).toBe(true)
  await until(() => lifetimeStops().length > 0)
  expect(runtime.status('filament').running).toBe(false)
  expect((await runtime.invoke('filament', slow(0))).ok).toBe(true)
})

test('a VM whose invocation timed out serves no further invocations', async () => {
  start({ invocationTimeoutMs: 300 })
  await deploy(lifetimeFiles())
  const first = [...sandboxes.running][0]!
  const timedOut = await runtime.invoke('filament', slow(5000))
  expect(!timedOut.ok && timedOut.error.name).toBe('TimeoutError')
  await until(() => !sandboxes.running.has(first))
  const next = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  expect(next.ok).toBe(true)
  expect(sandboxes.created).toHaveLength(2)
})

test('fails an invocation whose runner response is too large', async () => {
  start()
  await deploy(lifetimeFiles())
  const outcome = await runtime.invoke('filament', { kind: 'route', name: 'GET /big', manual: true })
  expect(!outcome.ok && outcome.error.message).toMatch(/response is larger than \d+MB/)
})

test('the runner only answers requests that carry its token', async () => {
  start()
  await deploy()
  const url = await [...sandboxes.running][0]!.ingress(8080)
  expect((await fetch(`${url}/ready`)).status).toBe(401)
  const message = { invocation: { id: 1, kind: 'cron', name: 'tick', manual: true }, handler: 'src/tick.ts' }
  expect((await fetch(`${url}/invoke`, { method: 'POST', body: JSON.stringify(message) })).status).toBe(401)
  expect((await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })).ok).toBe(true)
})

test('handlers read mail through the host with an assigned login, deployed and in previews', async () => {
  const raw = 'From: Bath & Body Works <bbw@e.bathandbodyworks.com>\r\nSubject: Candle Day\r\nContent-Type: text/plain\r\n\r\nAll 3-wick candles $12.95\r\n'
  const imap = await startFakeImap({ user: 'me@example.com', password: 'app password', mailboxes: { INBOX: [{ uid: 4, raw }] } })
  try {
    const secrets = createSecretStore(host, randomBytes(32))
    secrets.create(
      {
        name: 'Mail',
        value: `Basic ${Buffer.from('me@example.com:app password').toString('base64')}`,
        hosts: ['imap.example.com'],
        assign: { project: 'filament', envName: 'MAIL_LOGIN' },
      },
      HOST_ACTOR,
    )
    start({ secrets, mailConnect: imap.connect })
    await deploy(
      projectFiles({
        handlers: {
          'handlers/tick.js': `export default async (ctx) => {
            const found = await ctx.mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.example.com', from: 'bathandbodyworks' })
            let refused
            try {
              await ctx.mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.elsewhere.example' })
            } catch (err) {
              refused = [err.name, err.code]
            }
            return { subjects: found.messages.map((m) => m.subject), refused }
          }`,
        },
      }),
    )
    const tick = await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
    expect(bodyOf(tick)).toEqual({ subjects: ['Candle Day'], refused: ['MailError', 'not_allowed'] })
    const tickLines = queryLogs(host, { project: 'filament', invocationId: tick.invocationId, limit: 10 }).map((l) => `${l.level} ${l.message}`)
    expect(tickLines[0]).toBe('info Mail: 1 message from imap.example.com INBOX')
    expect(tickLines[1]).toContain('warn Mail: imap.elsewhere.example INBOX refused')
    const call = (sandbox: NonNullable<(typeof sandboxes.created)[number]['internal']>, invocation: number) =>
      sandbox(
        new Request('http://hobwork.internal/v1/mail', {
          method: 'POST',
          body: JSON.stringify({ action: 'fetch', login: 'MAIL_LOGIN', host: 'imap.example.com', invocation }),
        }),
      )
    const answer = (await (await call(sandboxes.created[0]!.internal!, 1)).json()) as { ok: boolean; result: { messages: { subject: string; text: string }[] } }
    expect(answer.ok).toBe(true)
    expect(answer.result.messages).toMatchObject([{ subject: 'Candle Day', text: 'All 3-wick candles $12.95\n' }])

    await seedBranch(host, 'filament', 'add-spools', projectFiles({ handlers: { 'handlers/spools.js': `export default async () => [{ id: 2 }]` } }))
    expect((await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true, branch: 'add-spools' })).ok).toBe(true)
    const preview = sandboxes.created.find((options) => options.label?.startsWith('preview'))?.internal
    expect(((await (await call(preview!, 2)).json()) as { ok: boolean }).ok).toBe(true)
    expect(imap.commands.filter((c) => c.startsWith('LOGIN'))).toHaveLength(3)
  } finally {
    await imap.close()
  }
})

test('handlers browse through the host, only for the sites hobwork.json declares, and previews need permission', async () => {
  const calls: BrowserCall[] = []
  const browser: BrowserService = {
    run: async (call) => {
      calls.push(call)
      return { id: 'a1b2c3d4e5f60718', url: 'https://shop.example.com/' }
    },
    status: () => ({ running: false, tabs: 0 }),
    tabsOf: async () => [],
    screenshotOf: async () => undefined,
    close: async () => {},
  }
  const secrets = createSecretStore(host, randomBytes(32))
  secrets.create(
    { name: 'Shop', value: 'hunter2', hosts: ['shop.example.com'], assign: { project: 'filament', envName: 'SHOP_PASSWORD' } },
    HOST_ACTOR,
  )
  start({ browser, secrets })
  const config = { ...HOBWORK_JSON, browser: { sites: ['shop.example.com'] } }
  await deploy(projectFiles({ hobwork: config }))

  const call = (sandbox: NonNullable<(typeof sandboxes.created)[number]['internal']>, invocation: number, url = 'https://shop.example.com/') =>
    sandbox(
      new Request('http://hobwork.internal/v1/browser', {
        method: 'POST',
        body: JSON.stringify({ action: 'open', url, invocation }),
      }),
    )

  const opened = await call(sandboxes.created[0]!.internal!, 1)
  expect(await opened.json()).toEqual({ ok: true, result: { id: 'a1b2c3d4e5f60718', url: 'https://shop.example.com/' } })
  // The endpoint hands the service the hob, the committed sites and the values
  // of its secrets, so a handler can type one into a form.
  expect(calls[0]).toMatchObject({ session: { project: 'filament' }, sites: ['shop.example.com'], request: { action: 'open' } })
  expect(calls[0]!.secrets).toEqual({ SHOP_PASSWORD: { value: 'hunter2', hosts: ['shop.example.com'] } })

  // A preview opens nothing until someone allows it for that branch.
  // The branch differs from main in a handler, which is what makes it a branch.
  await seedBranch(
    host,
    'filament',
    'add-spools',
    projectFiles({ hobwork: config, handlers: { 'handlers/spools.js': `export default async () => [{ id: 2 }]` } }),
  )
  expect((await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true, branch: 'add-spools' })).ok).toBe(true)
  const preview = sandboxes.created.find((options) => options.label?.startsWith('preview'))?.internal
  expect(preview).toBeDefined()
  const denied = await call(preview!, 2)
  expect(await denied.json()).toMatchObject({ ok: false, error: { code: 'not_approved' } })
  expect(calls).toHaveLength(1)
  const refusal = queryLogs(host, { project: 'filament', branch: 'add-spools', limit: 20 }).find((line) => line.level === 'warn')
  expect(refusal?.message).toContain('set_branch_browser')

  grantBranchBrowser(host, 'filament', 'add-spools', { userId: signedIn(host).user.id })
  expect(getBranchBrowserApproval(host, 'filament', 'add-spools')).toMatchObject({ byAgent: false })
  const allowed = await call(preview!, 3)
  expect(await allowed.json()).toMatchObject({ ok: true })
  expect(calls[1]).toMatchObject({ session: { project: 'filament', branch: 'add-spools' } })
})

test('a VM lost while the runner starts leaves no rejection unhandled', async () => {
  const unhandled: unknown[] = []
  const record = (reason: unknown) => void unhandled.push(reason)
  process.on('unhandledRejection', record)
  try {
    start({
      createSandbox: async (options) => ({
        ...(await sandboxes.factory(options)),
        exec: (command) => ({
          result: command.includes('main.ts')
            ? Promise.reject(new Error('the VM is gone'))
            : Promise.resolve({ exitCode: 0, timedOut: false, killed: false, stdout: '', stderr: '' }),
          async kill() {},
        }),
        // Fails before anything waits for the runner's result.
        async ingress() {
          await new Promise((resolve) => setImmediate(resolve))
          throw new Error('the VM is gone')
        },
      }),
    })
    // Going live starts the runtime.
    await expect(deploy()).rejects.toThrow('the VM is gone')
    await new Promise((resolve) => setImmediate(resolve))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', record)
  }
})

test('a merged version that finds no room on the host leaves the old one serving until there is', async () => {
  let full = false
  await withDelivery({
    deployRetryMs: 20,
    createSandbox: async (options) => {
      if (full) throw new HostBusyError('Hobwork is busy: there was no room to start a runtime VM for filament')
      return sandboxes.factory(options)
    },
  })
  const good = await deploy()
  await runtime.invoke('filament', { kind: 'cron', name: 'tick', manual: true })
  full = true
  const next = await deploy(projectFiles({ handlers: { 'handlers/spools.js': `export default async () => 'new'` } }))
  expect(runtime.status('filament').version).toBe(good)
  const during = await runtime.invoke('filament', { kind: 'route', name: 'GET /spools', manual: true })
  expect(during.ok).toBe(true)
  expect(queryLogs(host, { project: 'filament', limit: 100 }).some((l) => l.event === 'auto-revert')).toBe(false)

  full = false
  await until(() => runtime.status('filament').version === next)
})
