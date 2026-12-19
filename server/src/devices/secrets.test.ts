import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createProject } from '../projects.ts'
import { createSecretStore, type Actor, type SecretStore } from '../secrets.ts'
import { createTestHost } from '../test-host.ts'
import { sendTo, signedIn, startTestApp } from '../test-web.ts'
import { createDevices, type Devices } from './devices.ts'
import { pairDevice } from './test-devices.ts'

let host: ReturnType<typeof createTestHost>
let devices: Devices
let store: SecretStore
let app: Awaited<ReturnType<typeof startTestApp>>
let token: string

const HOST: Actor = { kind: 'host' }
const VALUE = 'sk-live-0000-TEST-0001'

beforeEach(async () => {
  host = createTestHost()
  store = createSecretStore(host, randomBytes(32))
  devices = createDevices({ host, triggers: async () => ({}) })
  await createProject(host, 'filament')
  await createProject(host, 'taproot')
  app = await startTestApp(host, { devices, secrets: store, web: { allowlist: { emails: ['kaan@example.com'], subjects: [] } } })
  token = (await pairDevice(app.base, signedIn(host).cookie)).token
})

afterEach(async () => {
  await app.close()
  devices.close()
  host.dispose()
})

async function call(path: string, method = 'GET', auth = `Bearer ${token}`) {
  const res = await sendTo(app.base, `${app.base}${path}`, { method, headers: { authorization: auth } })
  return { status: res.status, text: res.body, json: () => JSON.parse(res.body) as Record<string, unknown> }
}

test('the device list names keys and who uses them, never a value, and an old key shows no test', async () => {
  const made = store.create({ name: 'Spoolman key', value: VALUE, hosts: ['api.example.com'], headers: [], assign: { project: 'filament', envName: 'SPOOLMAN' } }, HOST)
  const res = await call('/api/devices/secrets')
  expect(res.status).toBe(200)
  expect(res.text).not.toContain(VALUE)
  expect(res.text).not.toContain(VALUE.slice(-4))
  const [listed] = (res.json().secrets as { id: number; name: string; assignments: { project: string }[]; lastTestedAt: unknown; lastTestResult: unknown }[])
  expect(listed).toMatchObject({ id: made.id, name: 'Spoolman key', lastTestedAt: null, lastTestResult: null })
  expect(listed!.assignments.map((a) => a.project)).toEqual(['filament'])
  expect((await call('/api/devices/secrets', 'GET', 'Bearer nope')).status).toBe(401)
})

test('a key without a check address stores nothing; one with it stores ok or failed and never the value', async () => {
  const made = store.create({ name: 'Check me', value: VALUE, hosts: ['api.example.com'], headers: [] }, HOST)
  expect(await store.test(made.id)).toEqual({ tested: false })
  expect(store.get(made.id)).toMatchObject({ lastTestedAt: null, lastTestResult: null })

  expect(() => store.update(made.id, { testUrl: 'http://api.example.com/me' }, HOST)).toThrow(/https/)
  expect(() => store.update(made.id, { testUrl: 'https://evil.example.org/me' }, HOST)).toThrow(/hosts/)
  store.update(made.id, { testUrl: 'https://api.example.com/me' }, HOST)

  const sent: { url: string; auth: string }[] = []
  const ok = await store.test(made.id, (async (url: string, init: { headers: Record<string, string> }) => {
    sent.push({ url, auth: init.headers.authorization! })
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch)
  expect(ok).toMatchObject({ tested: true, result: 'ok' })
  expect(sent).toEqual([{ url: 'https://api.example.com/me', auth: `Bearer ${VALUE}` }])
  expect(store.get(made.id)).toMatchObject({ lastTestResult: 'ok' })

  const failed = await store.test(made.id, (async () => {
    throw new Error(`refused ${VALUE}`)
  }) as unknown as typeof fetch)
  expect(failed).toMatchObject({ tested: true, result: 'failed' })
  const kept = store.get(made.id)!
  expect(kept.lastTestResult).toBe('failed')
  expect(JSON.stringify(kept)).not.toContain(VALUE)
  expect((kept.lastTestMessage ?? '').length).toBeLessThanOrEqual(120)
})

test('removing a key apps still use answers 409 with their names unless forced', async () => {
  const made = store.create({ name: 'In use', value: VALUE, hosts: ['api.example.com'], headers: [], assign: { project: 'taproot', envName: 'KEY' } }, HOST)
  const refused = await call(`/api/devices/secrets/${made.id}`, 'DELETE')
  expect(refused.status).toBe(409)
  expect(refused.json().apps).toEqual(['taproot'])
  expect(store.get(made.id)).toBeDefined()
  expect((await call(`/api/devices/secrets/${made.id}?force=true`, 'DELETE')).status).toBe(204)
  expect(store.get(made.id)).toBeUndefined()
  const free = store.create({ name: 'Unused', value: VALUE, hosts: [], headers: [] }, HOST)
  expect((await call(`/api/devices/secrets/${free.id}`, 'DELETE')).status).toBe(204)
  expect((await call(`/api/devices/secrets/${free.id}/test`, 'POST', 'Bearer nope')).status).toBe(401)
})
