import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Caller } from '../../../packages/sdk/src/people.ts'
import { setTags } from '../project-list.ts'
import { createProject } from '../projects.ts'
import { queryLogs } from '../runtime/logs.ts'
import { createTestHost } from '../test-host.ts'
import { signedIn, startTestApp } from '../test-web.ts'
import { createDevices, type Devices } from './devices.ts'
import type { Declarations, RouteAnswer } from './hob-surfaces.ts'
import { devicesResponse } from './internal.ts'
import { PUSH_INTERVAL_MS, REFRESH_INTERVAL_MS, RESTART_AFTER_MS } from './live-activities.ts'
import { createRelayPush, liveActivitySize } from './push/relay.ts'
import type { HostMessage } from './registry.ts'
import { createPairingCode, exchangePairingCode, getDevice, appPush, markDeviceActive, recordHello, type Device, setAppPush, setPush } from './store.ts'
import { pairDevice, pkce } from './test-devices.ts'
import { startFakeRelay, testPushKeys } from './test-relay.ts'

type Call = Extract<HostMessage, { type: 'call' }>
type Routed = { project: string; request: { method: string; path: string; body?: unknown }; caller: Caller }

let host: ReturnType<typeof createTestHost>
let relay: Awaited<ReturnType<typeof startFakeRelay>>
let keys: ReturnType<typeof testPushKeys>
let devices: Devices
let clock: number
let routed: Routed[]
let userId: number
let declarations: Record<string, Declarations>
let answers: (request: { method: string; path: string; body?: unknown }) => RouteAnswer
// How the host reaches the relay, so a test can lose the answer to a push.
let relayFetch: typeof fetch

const ENDS = '2026-10-09T14:00:00.000Z'

beforeEach(async () => {
  host = createTestHost()
  keys = testPushKeys()
  relayFetch = fetch
  relay = await startFakeRelay(keys)
  clock = Date.parse('2026-10-09T10:00:00Z')
  routed = []
  userId = signedIn(host).user.id
  declarations = {}
  answers = () => ({ status: 200, body: {} })
  const now = () => clock
  devices = createDevices({
    host,
    relay: createRelayPush({ url: relay.url, keys, now, fetch: (...args) => relayFetch(...args) }),
    now,
    triggers: async () => ({}),
    invokeRoute: async (project, request, caller) => {
      routed.push({ project, request, caller })
      return 200
    },
    callRoute: async (project, request, caller) => {
      routed.push({ project, request, caller })
      return answers(request)
    },
    declarations: async (project) => {
      const found = declarations[project]
      if (!found) throw new Error('never deployed')
      return found
    },
  })
  await createProject(host, 'filament')
})

afterEach(async () => {
  devices.close()
  await relay.close()
  host.dispose()
})

function pair(name: string, options: { capabilities?: string[]; activeAt?: number; startToken?: string | null } = {}): Device {
  const { verifier, challenge } = pkce()
  const code = createPairingCode(host.db, { userId, name, platform: 'ios', codeChallenge: challenge })
  const { device } = exchangePairingCode(host.db, code, verifier)
  recordHello(host.db, device.id, {
    appVersion: '1.0',
    capabilities: options.capabilities ?? ['notifications', 'liveActivities', 'widgets'],
    push: relay.appPush(`grant-${name}`),
  })
  if (options.activeAt !== undefined) markDeviceActive(host.db, device.id, options.activeAt)
  const startToken = options.startToken === undefined ? `start-${name}` : options.startToken
  if (startToken) void devices.handleEvent(device.id, { capability: 'liveActivities', name: 'startToken', data: { token: startToken } })
  return getDevice(host.db, device.id)!
}

function connect(device: Device, answer: (call: Call) => unknown = (call) => (call.method === 'start' ? { activity: 'ak-1' } : { updated: true })) {
  const calls: Call[] = []
  const connection = {
    deviceId: device.id,
    send(message: HostMessage) {
      if (message.type !== 'call') return
      calls.push(message)
      queueMicrotask(() => devices.registry.result(connection, { id: message.id, ok: true, value: answer(message) }))
    },
    close() {},
  }
  devices.registry.attach(connection)
  return { calls, close: () => devices.registry.detach(connection) }
}

function pushes(name: string) {
  return relay.received.filter((r) => r.path === `/v1/grants/grant-${name}/push`)
}

function report(device: Device, data: Record<string, unknown>) {
  return devices.handleEvent(device.id, { capability: 'liveActivities', name: 'state', data })
}

const dryer = {
  id: 'dryer',
  title: 'Dryer · 65 °C',
  subtitle: '#90 Blue, #34 Space Grey',
  swatches: ['#1E5BD7', '#5B5E63'],
  endsAt: ENDS,
  startedAt: '2026-10-09T10:00:00Z',
  button: { title: '+2 h', route: '/dryer/extend' },
  open: '/dry',
  data: { run: 7 },
}

const dryerState = {
  title: 'Dryer · 65 °C',
  subtitle: '#90 Blue, #34 Space Grey',
  swatches: ['#1E5BD7', '#5B5E63'],
  endsAt: Date.parse(ENDS) / 1000,
  startedAt: Date.parse('2026-10-09T10:00:00Z') / 1000,
  button: { title: '+2 h', id: expect.any(String) as unknown as string },
  open: '/dry',
}

test('a start token reported before the new grant is kept', async () => {
  const phone = pair('kaan-iphone', { startToken: null })
  setPush(host.db, phone.id, null)
  await devices.handleEvent(phone.id, { capability: 'liveActivities', name: 'startToken', data: { token: 'start-again' } })
  setPush(host.db, phone.id, relay.appPush('grant-new'))
  expect(getDevice(host.db, phone.id)!.liveActivityStartToken).toBe('start-again')
  // A different grant after that does drop it: the relay keeps tokens per grant.
  setPush(host.db, phone.id, relay.appPush('grant-newer'))
  expect(getDevice(host.db, phone.id)!.liveActivityStartToken).toBeNull()
})

test('a person gets it on every device that allows it: started by the open app, or by push', async () => {
  const phone = pair('kaan-iphone', { activeAt: clock - 1000 })
  pair('kaan-ipad', { activeAt: clock - 5000 })
  pair('kaan-mini', { activeAt: clock - 9000, startToken: null })
  pair('kaan-watch', { capabilities: ['notifications'] })
  const app = connect(phone)

  const started = await devices.liveActivities.startForPerson('filament', userId, dryer)
  expect(started).toEqual({
    id: 'dryer',
    devices: [
      { device: 'kaan-iphone', delivery: 'app' },
      { device: 'kaan-ipad', delivery: 'push' },
      { device: 'kaan-mini', error: { code: 'unreachable', message: expect.stringContaining('Opening the Hobwork app on it once') } },
    ],
  })
  expect(app.calls).toHaveLength(1)
  expect(app.calls[0]).toMatchObject({ capability: 'liveActivities', method: 'start' })
  const args = app.calls[0]!.args as { id: string }
  expect(args).toEqual({ hob: 'filament', id: expect.stringMatching(/^[0-9a-f-]{36}$/), state: dryerState })

  const [push] = pushes('kaan-ipad')
  expect(push!.body).toMatchObject({ kind: 'liveactivity', event: 'start', activity: 'start-kaan-ipad', priority: 10 })
  expect(push!.body.collapseId).toBeUndefined()
  // Only the app can read what it shows.
  expect(push!.plaintext).toEqual({ v: 1, sentAt: clock / 1000, expiresAt: 0, aps: {}, hobwork: { liveActivity: { hob: 'filament', id: args.id, state: dryerState } } })
})

test('a person or device that cannot show them is refused', async () => {
  await expect(devices.liveActivities.startForPerson('filament', 999, dryer)).rejects.toMatchObject({ code: 'unknown_person' })
  pair('kaan-mac', { capabilities: ['notifications'] })
  await expect(devices.liveActivities.startForPerson('filament', userId, dryer)).rejects.toMatchObject({ code: 'unreachable' })
  await expect(devices.liveActivities.startOnDevice('filament', 'kaan-mac', dryer)).rejects.toMatchObject({ code: 'unsupported' })
})

test.each([
  [{ ...dryer, id: 'a b' }, 'id must be'],
  [{ ...dryer, title: '' }, 'title must be'],
  [{ ...dryer, swatches: ['blue'] }, 'swatches must be'],
  [{ ...dryer, swatches: ['#000000', '#000000', '#000000', '#000000', '#000000'] }, 'swatches must be'],
  [{ ...dryer, progress: 2 }, 'progress must be'],
  [{ ...dryer, endsAt: 'tonight' }, 'endsAt must be an ISO'],
  [{ ...dryer, button: { title: '+2 h' } }, 'button needs a route'],
  [{ ...dryer, button: { title: 'A button title that is long', route: '/a' } }, 'button.title must be'],
  [{ ...dryer, pastLimit: 'never' }, 'pastLimit must be'],
  [{ ...dryer, devices: 'all' }, 'only works with ctx.person'],
  [{ ...dryer, colour: '#000000' }, 'no field colour'],
])('%j is refused', async (activity, message) => {
  pair('kaan-iphone')
  await expect(devices.liveActivities.startOnDevice('filament', 'kaan-iphone', activity)).rejects.toMatchObject({
    code: 'bad_request',
    message: expect.stringContaining(message),
  })
})

async function startedByPush(name = 'kaan-iphone') {
  const device = pair(name)
  await devices.liveActivities.startOnDevice('filament', name, dryer)
  const id = (pushes(name)[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await report(device, { id, activity: 'ak-1', state: 'active', token: `update-${name}` })
  return { device, id }
}

test('updates push changes at once and hold back small progress steps for the push budget', async () => {
  await startedByPush()
  await devices.liveActivities.update('filament', 'dryer', { subtitle: '#90 Blue' }, 'all')
  let sent = pushes('kaan-iphone')
  expect(sent).toHaveLength(2)
  expect(sent[1]!.body).toMatchObject({ kind: 'liveactivity', event: 'update', activity: 'update-kaan-iphone', priority: 10 })
  expect((sent[1]!.plaintext.hobwork.liveActivity as { state: { subtitle: string } }).state.subtitle).toBe('#90 Blue')

  clock += 60_000
  expect(await devices.liveActivities.update('filament', 'dryer', { progress: 0.5 }, 'all')).toEqual({
    updated: true,
    devices: [{ device: 'kaan-iphone', delivery: 'push' }],
  })
  expect(pushes('kaan-iphone')[2]!.body.priority).toBe(5)
  clock += 60_000
  expect((await devices.liveActivities.update('filament', 'dryer', { progress: 0.51 }, 'all')).devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued' }])
  expect(pushes('kaan-iphone')).toHaveLength(3)
  clock += 60_000
  await devices.liveActivities.update('filament', 'dryer', { progress: 0.53 }, 'all')
  expect(pushes('kaan-iphone')).toHaveLength(4)

  clock += 60_000
  await devices.liveActivities.update('filament', 'dryer', { progress: 0.54 }, 'all')
  await devices.liveActivities.tick()
  expect(pushes('kaan-iphone')).toHaveLength(4)
  clock += PUSH_INTERVAL_MS
  await devices.liveActivities.tick()
  sent = pushes('kaan-iphone')
  expect(sent).toHaveLength(5)
  expect(sent[4]!.body.priority).toBe(5)
  expect((sent[4]!.plaintext.hobwork.liveActivity as { state: { progress: number } }).state.progress).toBe(0.54)
})

test('new numbers alone go at priority 10 once a minute, and at priority 5 in between', async () => {
  await startedByPush()
  const send = async (subtitle: string, seconds: number) => {
    clock += seconds * 1000
    await devices.liveActivities.update('filament', 'dryer', { subtitle, endsAt: new Date(clock + 600_000).toISOString() }, 'all')
    return pushes('kaan-iphone').at(-1)!.body.priority
  }
  expect(await send('Copying 41%', 0)).toBe(10)
  expect(await send('Copying 42%', 20)).toBe(5)
  expect(await send('Copying 43%', 20)).toBe(5)
  expect(await send('Copying 44%', 20)).toBe(10)
  // New words are news: they do not wait.
  expect(await send('Paused', 5)).toBe(10)
})

test('timestamps only go up, so an end right after an update is not dropped', async () => {
  await startedByPush()
  await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  const [, update, end] = pushes('kaan-iphone')
  expect(end!.body.timestamp as number).toBeGreaterThan(update!.body.timestamp as number)
})

test('a device whose app has not reported its token yet gets the latest content once it does', async () => {
  const device = pair('kaan-iphone')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  expect((await devices.liveActivities.update('filament', 'dryer', { subtitle: 'later' }, 'all')).devices).toEqual([
    { device: 'kaan-iphone', delivery: 'queued' },
  ])
  await report(device, { id, activity: 'ak-1', state: 'active', token: 'update-1' })
  const sent = pushes('kaan-iphone')
  expect(sent).toHaveLength(2)
  expect(sent[1]!.body).toMatchObject({ event: 'update', activity: 'update-1' })
})

test('the same token reported twice sends nothing more', async () => {
  const { device, id } = await startedByPush()
  await devices.liveActivities.update('filament', 'dryer', { subtitle: 'later' }, 'all')
  clock += 60_000
  await report(device, { id, activity: 'ak-1', state: 'active', token: 'update-kaan-iphone' })
  await report(device, { id, activity: 'ak-1', state: 'active', token: 'update-kaan-iphone' })
  expect(pushes('kaan-iphone')).toHaveLength(2)
})

test('an app coming to the front gets the content again, at most every few seconds', async () => {
  const { device, id } = await startedByPush()
  await devices.liveActivities.update('filament', 'dryer', { subtitle: 'later' }, 'all')
  const refresh = () => report(device, { id, activity: 'ak-1', state: 'active', token: 'update-kaan-iphone', refresh: true })
  await refresh()
  expect(pushes('kaan-iphone')).toHaveLength(2)
  clock += REFRESH_INTERVAL_MS
  await refresh()
  await refresh()
  const all = pushes('kaan-iphone')
  expect(all).toHaveLength(3)
  expect(all[2]!.body).toMatchObject({ event: 'update', activity: 'update-kaan-iphone', priority: 10 })
  expect(all[2]!.plaintext.hobwork.liveActivity).toEqual(all[1]!.plaintext.hobwork.liveActivity)
})

test('ending pushes the end with a dismissal date, and the activity is gone after', async () => {
  await startedByPush()
  const ended = await devices.liveActivities.end('filament', 'dryer', { content: { subtitle: 'Took them out' }, dismissAt: 'now' }, 'all')
  expect(ended).toEqual({ ended: true, devices: [{ device: 'kaan-iphone', delivery: 'push' }] })
  const end = pushes('kaan-iphone')[1]!
  expect(end.body).toMatchObject({ event: 'end', activity: 'update-kaan-iphone', dismissalDate: clock / 1000, priority: 10 })
  expect(await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')).toEqual({ updated: false, devices: [] })
  expect(await devices.liveActivities.end('filament', 'dryer', {}, 'all')).toEqual({ ended: false, devices: [] })
  await expect(devices.liveActivities.end('filament', 'dryer', { dismissAt: '2026-10-10T10:00:00Z' }, 'all')).resolves.toEqual({ ended: false, devices: [] })
})

test('a device where the person dismissed it does not get it again until it ends', async () => {
  const { device, id } = await startedByPush()
  await report(device, { id, activity: 'ak-1', state: 'dismissed' })
  expect((await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')).updated).toBe(false)
  const again = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(again.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'dismissed', message: expect.any(String) } }])

  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(pushes('kaan-iphone').at(-1)!.body.event).toBe('start')
})

test('reports about an activity the device replaced are ignored', async () => {
  const { device, id } = await startedByPush()
  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  await report(device, { id, activity: 'ak-1', state: 'ended' })
  await report(device, { id, activity: 'ak-2', state: 'active', token: 'update-2' })
  await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  expect(pushes('kaan-iphone').at(-1)!.body).toMatchObject({ event: 'update', activity: 'update-2' })
})

test('before the 8 hour limit it restarts with push-to-start', async () => {
  await startedByPush()
  clock += RESTART_AFTER_MS - 60_000
  await devices.liveActivities.tick()
  expect(pushes('kaan-iphone')).toHaveLength(1)
  clock += 60_000
  await devices.liveActivities.tick()
  const [, start, end] = pushes('kaan-iphone')
  expect(end!.body).toMatchObject({ event: 'end', activity: 'update-kaan-iphone', dismissalDate: clock / 1000 })
  expect(start!.body).toMatchObject({ event: 'start', activity: 'start-kaan-iphone' })
  expect((start!.plaintext.hobwork.liveActivity as { state: unknown }).state).toEqual(dryerState)
})

test('without push-to-start, or with stillRunning, it switches to "Still running" instead', async () => {
  const { device } = await startedByPush()
  await devices.handleEvent(device.id, { capability: 'liveActivities', name: 'startToken', data: { token: null } })
  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  const last = pushes('kaan-iphone').at(-1)!
  expect(last.body).toMatchObject({ event: 'update', priority: 10 })
  expect((last.plaintext.hobwork.liveActivity as { state: unknown }).state).toEqual({ ...dryerState, stillRunning: true })
  await devices.liveActivities.tick()
  expect(pushes('kaan-iphone')).toHaveLength(2)

  pair('kaan-ipad')
  await devices.liveActivities.startOnDevice('filament', 'kaan-ipad', { ...dryer, id: 'oven', pastLimit: 'stillRunning' })
  const ipad = pushes('kaan-ipad')
  const id = (ipad[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await report(getDevice(host.db, 2)!, { id, activity: 'ak-9', state: 'active', token: 'u-ipad' })
  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  expect(pushes('kaan-ipad').at(-1)!.body).toMatchObject({ event: 'update', activity: 'u-ipad' })
})

test('a token the relay says is gone is forgotten', async () => {
  await startedByPush()
  relay.answer(() => ({ status: 410, body: { error: 'activity_gone', message: 'The token is gone' } }))
  const updated = await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  expect(updated.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'push_failed', message: expect.stringContaining('activity_gone') } }])
  relay.answer(() => ({ status: 200 }))
  expect((await devices.liveActivities.update('filament', 'dryer', { subtitle: 'y' }, 'all')).devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued' }])
})

test('the button runs its route as the person who tapped it', async () => {
  const { device, id } = await startedByPush()
  await devices.handleEvent(device.id, { capability: 'liveActivities', name: 'action', data: { id } })
  expect(routed).toEqual([
    {
      project: 'filament',
      request: { method: 'POST', path: '/dryer/extend', body: { activityId: 'dryer', data: { run: 7 } } },
      caller: { person: expect.objectContaining({ id: userId }), device: { name: 'kaan-iphone', platform: 'ios' } },
    },
  ])
})

test('a press sent twice, made long ago or on a button that has changed does not run', async () => {
  const { device, id } = await startedByPush()
  const button = () => (pushes('kaan-iphone').at(-1)!.plaintext.hobwork.liveActivity as { state: { button: { id: string } } }).state.button.id
  const press = (data: Record<string, unknown>) => devices.handleEvent(device.id, { capability: 'liveActivities', name: 'action', data: { id, ...data } })
  const first = { press: '6a1d3b3e-8a55-4f4c-9d6f-0a2f5b0c7e11', at: clock / 1000, button: button() }
  await press(first)
  await press(first)
  expect(routed).toHaveLength(1)

  await press({ press: '7a1d3b3e-8a55-4f4c-9d6f-0a2f5b0c7e12', at: clock / 1000 - 13 * 60 * 60, button: button() })
  expect(routed).toHaveLength(1)

  await devices.liveActivities.update('filament', 'dryer', { button: { title: 'Done', route: '/dryer/stop' } }, 'all')
  await press({ press: '8a1d3b3e-8a55-4f4c-9d6f-0a2f5b0c7e13', at: clock / 1000, button: first.button })
  expect(routed).toHaveLength(1)

  // An app from before sends none of this.
  await press({})
  expect(routed).toHaveLength(2)
})

test('a second button runs its own route, and a flag that is not true or false is refused', async () => {
  const device = pair('kaan-iphone')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', {
    ...dryer,
    secondButton: { title: 'Blow out', route: '/dryer/stop' },
    countsUp: true,
  })
  const id = (pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await report(device, { id, activity: 'ak-1', state: 'active', token: 'update-1' })
  const state = (pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { state: Record<string, unknown> }).state
  expect(state).toMatchObject({ button: { title: '+2 h' }, secondButton: { title: 'Blow out' }, countsUp: true })
  await devices.handleEvent(device.id, { capability: 'liveActivities', name: 'action', data: { id, which: 'second' } })
  await devices.handleEvent(device.id, { capability: 'liveActivities', name: 'action', data: { id } })
  expect(routed.map((r) => (r as { request: { path: string } }).request.path)).toEqual(['/dryer/stop', '/dryer/extend'])
  await expect(devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, id: 'x', countsUp: 'yes' as never })).rejects.toThrow('countsUp must be')
})

// Noise, so compression cannot make it smaller than a real picture.
const image = `/9j/${randomBytes(1797).toString('base64')}`

test('a push that starts an activity leaves the picture to the update that follows', async () => {
  const device = pair('kaan-iphone')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, image })
  const start = pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string; state: Record<string, unknown> }
  expect(start.state).toEqual(dryerState)
  await report(device, { id: start.id, activity: 'ak-1', state: 'active', token: 'update-1' })
  const update = pushes('kaan-iphone')[1]!
  expect(update.body).toMatchObject({ event: 'update' })
  expect((update.plaintext.hobwork.liveActivity as { state: unknown }).state).toEqual({ ...dryerState, image })
})

test('the open app gets the picture with the start', async () => {
  const app = connect(pair('kaan-iphone'))
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, image })
  expect(app.calls[0]!.args).toMatchObject({ state: { image } })
})

test('a picture that is too long or not a JPEG or PNG is refused', async () => {
  pair('kaan-iphone')
  for (const bad of [`/9j/${'A'.repeat(2400)}`, 'R0lGODlhAQABAAAAACw=', 'https://example.com/a.jpg']) {
    await expect(devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, image: bad })).rejects.toThrow('image must be')
  }
  expect(pushes('kaan-iphone')).toHaveLength(0)
})

test('the open app gets updates and ends over its socket', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const update = await devices.liveActivities.update('filament', 'dryer', { progress: 0.1 }, { device: phone.id })
  expect(update.devices).toEqual([{ device: 'kaan-iphone', delivery: 'app' }])
  await devices.liveActivities.end('filament', 'dryer', { dismissAt: 'now' }, 'all')
  expect(app.calls.map((c) => c.method)).toEqual(['start', 'update', 'end'])
  expect(app.calls[2]!.args).toMatchObject({ dismissAt: clock / 1000 })
  expect(pushes('kaan-iphone')).toHaveLength(0)
})

test('update and end for a person only change their devices', async () => {
  await startedByPush()
  expect(await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, { person: userId + 1 })).toEqual({ updated: false, devices: [] })
  expect((await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, { person: userId })).updated).toBe(true)
})

test('the web bridge starts it on this device, which starts it itself', async () => {
  const phone = pair('kaan-iphone')
  const started = devices.liveActivities.startHere('filament', phone, { ...dryer, relevance: 50 })
  expect(started).toEqual({ id: 'dryer', activity: { hob: 'filament', id: expect.any(String), state: dryerState, relevance: 50 } })
  await report(phone, { id: started.activity.id, activity: 'ak-1', state: 'active', token: 'u-1' })
  await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  expect(pushes('kaan-iphone')[0]!.body).toMatchObject({ event: 'update', activity: 'u-1', relevanceScore: 50 })
})

test('handlers reach Live Activities through the internal endpoint', async () => {
  pair('kaan-iphone')
  const call = async (request: unknown) => (await devicesResponse(JSON.stringify(request), { devices, project: 'filament', access: 'full' })).json()
  expect(await call({ action: 'liveActivity', op: 'start', person: userId, args: dryer })).toEqual({
    ok: true,
    result: { id: 'dryer', devices: [{ device: 'kaan-iphone', delivery: 'push' }] },
  })
  expect(await call({ action: 'liveActivity', op: 'update', device: 'kaan-iphone', id: 'dryer', args: { subtitle: 'x' } })).toEqual({
    ok: true,
    result: { updated: true, devices: [{ device: 'kaan-iphone', delivery: 'queued' }] },
  })
  expect(await call({ action: 'liveActivity', op: 'start', args: dryer })).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  const readOnly = await devicesResponse(JSON.stringify({ action: 'liveActivity', op: 'end', id: 'dryer' }), { devices, project: 'filament', access: 'read' })
  expect(readOnly.status).toBe(403)
})

test('the size check matches the payload the relay builds', async () => {
  pair('kaan-iphone')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, relevance: 50, staleAt: ENDS })
  const { body } = pushes('kaan-iphone')[0]!
  const envelope = { hobwork: { v: 1, grant: 'grant-kaan-iphone', keyId: body.keyId, ciphertext: body.ciphertext } }
  // relay/src/payload.rs, live_activity()
  const built = {
    aps: {
      timestamp: body.timestamp,
      event: 'start',
      'content-state': envelope,
      'stale-date': body.staleDate,
      'relevance-score': body.relevanceScore,
      'attributes-type': 'HobworkActivityAttributes',
      attributes: envelope,
      alert: { title: 'Hobwork', body: 'A hob started a Live Activity.' },
      'input-push-token': 1,
    },
  }
  const id = (pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  const size = liveActivitySize(
    {
      activity: String(body.activity),
      event: 'start',
      priority: 10,
      timestamp: Number(body.timestamp),
      staleDate: Number(body.staleDate),
      relevanceScore: 50,
      expiresAt: 0,
      payload: { hob: 'filament', id, state: (pushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { state: typeof dryerState }).state },
    },
    clock,
    'grant-kaan-iphone',
    String(body.keyId),
  )
  expect(size).toBe(Buffer.byteLength(JSON.stringify(built)))
})

// Widgets and intents

test('widgets: the hob list, the content from the route, and reloads', async () => {
  const phone = pair('kaan-iphone')
  declarations.filament = {
    widget: '/widget',
    intents: [
      { id: 'scan', title: 'Open Scan', method: 'POST', parameters: [], opensApp: false, open: '/scan' },
      { id: 'where', title: 'Where is a spool', route: '/where', method: 'POST', parameters: [{ id: 'spool', title: 'Spool', type: 'number', optional: false }], opensApp: false },
    ],
  }
  expect(await devices.surfaces.hobs()).toEqual([
    {
      hob: 'filament',
      starred: false,
      tags: [],
      widget: true,
      intents: [
        { id: 'scan', title: 'Open Scan', parameters: [], opensApp: false, open: '/scan', runs: false },
        { id: 'where', title: 'Where is a spool', parameters: [{ id: 'spool', title: 'Spool', type: 'number', optional: false }], opensApp: false, runs: true },
      ],
      share: [],
      appLinks: { include: ['/*'], exclude: ['/api/*', '/_hobwork/*', '/theme/*', '/.well-known/*'] },
    },
  ])

  answers = () => ({
    status: 200,
    body: {
      title: 'Now',
      lines: [{ text: 'Dryer', detail: 'ends 19:10', swatches: ['#1E5BD7', 'blue'] }, { nope: 1 }],
      swatches: ['#000000'],
      open: '/now',
      refreshAt: '2026-10-09T10:01:00Z',
    },
  })
  expect(await devices.surfaces.widget(phone, 'filament')).toEqual({
    title: 'Now',
    lines: [{ text: 'Dryer', detail: 'ends 19:10', swatches: ['#1E5BD7'] }],
    swatches: ['#000000'],
    open: '/now',
    refreshAt: '2026-10-09T10:05:00.000Z',
  })
  expect(routed[0]).toMatchObject({ request: { method: 'GET', path: '/widget' }, caller: { device: { name: 'kaan-iphone' } } })
  answers = () => ({ status: 500, body: {} })
  await expect(devices.surfaces.widget(phone, 'filament')).rejects.toMatchObject({ status: 502 })
  await expect(devices.surfaces.widget(phone, 'nothing')).rejects.toMatchObject({ status: 404 })

  const reloaded = await devices.reloadWidgets({ person: userId })
  expect(reloaded).toEqual({ devices: [{ device: 'kaan-iphone', delivery: 'push' }] })
  const [push] = pushes('kaan-iphone')
  expect(push!.body).toMatchObject({ kind: 'background' })
  expect(push!.plaintext.hobwork).toEqual({ reloadWidgets: true })
  const app = connect(phone, () => ({}))
  expect(await devices.reloadWidgets({ device: 'kaan-iphone' })).toEqual({ devices: [{ device: 'kaan-iphone', delivery: 'app' }] })
  expect(app.calls[0]).toMatchObject({ capability: 'widgets', method: 'reload' })
})

test('intents run their route with the parameters and say what the route answers', async () => {
  const phone = pair('kaan-iphone')
  declarations.filament = {
    intents: [
      { id: 'where', title: 'Where is a spool', route: '/where', method: 'POST', parameters: [{ id: 'spool', title: 'Spool', type: 'number', optional: false }], opensApp: false },
      { id: 'dry', title: 'Start the dryer', route: '/dry/start', method: 'POST', parameters: [], opensApp: true, open: '/dry' },
      { id: 'scan', title: 'Open Scan', method: 'POST', parameters: [], opensApp: false, open: '/scan' },
    ],
  }
  answers = (request) => ({ status: 200, body: request.path === '/where' ? { say: 'Spool 78 is in Bin 4.' } : {} })
  expect(await devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'where', parameters: { spool: 78 } })).toEqual({ say: 'Spool 78 is in Bin 4.' })
  expect(routed[0]).toMatchObject({ request: { method: 'POST', path: '/where', body: { intent: 'where', parameters: { spool: 78 } } } })
  expect(await devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'dry' })).toEqual({ open: '/dry' })
  expect(await devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'scan' })).toEqual({ open: '/scan' })
  expect(routed).toHaveLength(2)
  await expect(devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'where', parameters: { spool: '78' } })).rejects.toMatchObject({ status: 400 })
  await expect(devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'where' })).rejects.toMatchObject({ message: 'Spool is required' })
  await expect(devices.surfaces.runIntent(phone, { hob: 'filament', intent: 'nope' })).rejects.toMatchObject({ status: 404 })
})

test('the app reaches Live Activities, widgets and intents over HTTP with its device token', async () => {
  const app = await startTestApp(host, { devices })
  try {
    const { token, deviceId } = await pairDevice(app.base, signedIn(host).cookie)
    const post = (path: string, body: unknown) =>
      fetch(`${app.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const get = (path: string) => fetch(`${app.base}${path}`, { headers: { authorization: `Bearer ${token}` } })

    let res = await post('/api/devices/live-activities', { hob: 'filament', op: 'start', args: dryer })
    expect(res.status).toBe(403)
    recordHello(host.db, deviceId, { appVersion: '1.0', capabilities: ['liveActivities', 'widgets'] })
    res = await post('/api/devices/live-activities', { hob: 'filament', op: 'start', args: dryer })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 'dryer', activity: { hob: 'filament', state: dryerState } })
    res = await post('/api/devices/live-activities', { hob: 'filament', op: 'update', id: 'dryer', args: { subtitle: 'x' } })
    expect(await res.json()).toEqual({ updated: true, devices: [{ device: 'kaan-iphone', delivery: 'queued' }] })
    res = await post('/api/devices/live-activities', { hob: 'filament', op: 'start', args: { id: 'x' } })
    expect(res.status).toBe(400)

    declarations.filament = { widget: '/widget', intents: [{ id: 'scan', title: 'Open Scan', method: 'POST', parameters: [], opensApp: false, open: '/scan' }] }
    answers = () => ({ status: 200, body: { title: 'Now' } })
    expect(await (await get('/api/devices/hobs')).json()).toMatchObject({ hobs: [{ hob: 'filament', widget: true }] })
    expect(await (await get('/api/devices/widgets/filament')).json()).toMatchObject({ title: 'Now' })
    expect((await get('/api/devices/widgets/other')).status).toBe(404)
    expect(await (await post('/api/devices/intents', { hob: 'filament', intent: 'scan' })).json()).toEqual({ ok: true, open: '/scan' })
    expect(await (await post('/api/devices/intents', { hob: 'filament', intent: 'nope' })).json()).toMatchObject({ ok: false, error: { code: 'unknown_intent' } })
    expect((await fetch(`${app.base}/api/devices/hobs`)).status).toBe(401)
  } finally {
    await app.close()
  }
})

test('hob list: every hob in web order with its star and tags; PUT starred moves it first', async () => {
  const phone = pair('kaan-iphone')
  declarations.filament = { intents: [] }
  declarations.bare = { intents: [] }
  await createProject(host, 'bare')
  setTags(host, 'bare', ['kitchen'])
  const list = async () => (await devices.surfaces.hobs()).map((h) => [h.hob, h.starred, h.tags, h.widget, h.intents, h.share])
  expect(await list()).toEqual([
    ['bare', false, ['kitchen'], false, [], []],
    ['filament', false, [], false, [], []],
  ])
  devices.surfaces.star('filament', true)
  expect((await list()).map((h) => h[0])).toEqual(['filament', 'bare'])
  expect(() => devices.surfaces.star('nothing', true)).toThrow(/no hob/)
  void phone
})

// A hob's own app

// The Filament app on the phone: its grant, and the start token it reports as itself.
async function hobApp(device: Device, startToken: string | null = `start-app-${device.name}`) {
  setAppPush(host.db, device.id, 'filament', relay.appPush(`grant-app-${device.name}`))
  if (startToken) await devices.handleEvent(device.id, { capability: 'liveActivities', name: 'startToken', data: { token: startToken }, app: 'filament' })
}

function reportFromApp(device: Device, data: Record<string, unknown>) {
  return devices.handleEvent(device.id, { capability: 'liveActivities', name: 'state', data, app: 'filament' })
}

const appPushes = (name: string) => pushes(`app-${name}`)
const sent = (list: ReturnType<typeof pushes>) => list.map((p) => [p.body.event, p.body.activity])

test("a hob app's start token is its own, and leaves the Hobwork app's alone", async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  expect(getDevice(host.db, phone.id)!.liveActivityStartToken).toBe('start-kaan-iphone')
})

test("a hob's card starts in its own app, also while the Hobwork app is connected", async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  expect(app.calls).toEqual([])
  expect(sent(appPushes('kaan-iphone'))).toEqual([['start', 'start-app-kaan-iphone']])
  expect(pushes('kaan-iphone')).toEqual([])
})

test("updates and ends go to the app that runs the card, with that app's grant", async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (appPushes('kaan-iphone')[0]?.plaintext.hobwork.liveActivity as { id: string } | undefined)?.id
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })
  // A report from the Hobwork app about a card it does not run changes nothing.
  await report(phone, { id, activity: 'ak-app', state: 'dismissed' })

  clock += PUSH_INTERVAL_MS
  const updated = await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  expect(updated.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  const ended = await devices.liveActivities.end('filament', 'dryer', undefined, 'all')
  expect(ended.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  expect(sent(appPushes('kaan-iphone')).slice(1)).toEqual([['update', 'update-app'], ['end', 'update-app']])
  expect(app.calls).toEqual([])
  expect(pushes('kaan-iphone')).toEqual([])
})

// A card started by push has no update token until the person taps Allow on the
// Lock Screen, so all of a short run can happen before the host can reach it.
test('a run that finished before the card could be reached ends it with the final content', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { id: 'copy', title: 'A book', progress: 0, value: '0%' })
  const id = (appPushes('kaan-iphone')[0]?.plaintext.hobwork.liveActivity as { id: string } | undefined)?.id
  const ended = await devices.liveActivities.end('filament', 'copy', { content: { title: 'Import finished', progress: 1, value: 'Done' } }, 'all')
  expect(ended.devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])

  // Hours later, long after the run: Allow was tapped, or the app was opened.
  clock += 3 * 60 * 60 * 1000
  await devices.liveActivities.tick()
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })

  const end = appPushes('kaan-iphone')[1]
  expect(end?.body).toMatchObject({ event: 'end', activity: 'update-app' })
  expect((end!.plaintext.hobwork.liveActivity as { state: unknown }).state).toMatchObject({ title: 'Import finished', progress: 1, value: 'Done' })
})

test('when the hob app cannot start the card, the Hobwork app does, and the log says why', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  relay.answer((r) => (r.path.includes('grant-app-') ? { status: 410, body: { error: 'activity_gone', message: 'The token is gone' } } : { status: 200 }))

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push' }])
  expect(sent(pushes('kaan-iphone'))).toEqual([['start', 'start-kaan-iphone']])
  expect(queryLogs(host, { project: 'filament', limit: 10 }).map((l) => l.message).join('\n')).toMatch(/Filament app on kaan-iphone.*Hobwork app.*activity_gone/)
})

// The relay takes the push, and its answer is lost on the way back.
function loseHobAppAnswers() {
  relayFetch = async (input, init) => {
    const res = await fetch(input, init)
    if (String(input).includes('grant-app-')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    return res
  }
}

const logged = () => queryLogs(host, { project: 'filament', limit: 20 }).map((l) => l.message).join('\n')

test('a hob app push with no answer in time sends nothing to the Hobwork app, so there are never two cards', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  loseHobAppAnswers()

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'push_failed', message: expect.stringContaining('timeout') } }])
  expect(sent(appPushes('kaan-iphone'))).toEqual([['start', 'start-app-kaan-iphone']])
  expect(pushes('kaan-iphone')).toEqual([])
  expect(app.calls).toEqual([])

  // The card may be there, so it is still starting: asking again waits for its token.
  relayFetch = fetch
  const again = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(again.devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  expect(relay.received).toHaveLength(1)

  // It did arrive, and the hob can still end it.
  const id = (appPushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })
  await devices.liveActivities.end('filament', 'dryer', undefined, 'all')
  // Asking again saved the content anew, so the token's report sends it first.
  expect(sent(appPushes('kaan-iphone')).slice(1)).toEqual([['update', 'update-app'], ['end', 'update-app']])
})

test.each([
  ['says it does not know what Apple did', { error: 'push_failed', message: 'APNs did not take the push: connection closed', apnsStatus: null }],
  ['is a proxy in front of the relay', undefined],
])('a 502 that %s does not fall back to the Hobwork app', async (_, body) => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  relay.answer(() => ({ status: 502, body }))

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'push_failed', message: expect.any(String) } }])
  expect(app.calls).toEqual([])
  expect(relay.received).toHaveLength(1)
  expect((await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')).devices).toEqual([
    { device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' },
  ])
})

test('a refusal from Apple falls back to the Hobwork app', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  relay.answer(() => ({ status: 502, body: { error: 'push_failed', message: 'APNs did not take the push: TooManyRequests', apnsStatus: 429 } }))

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', delivery: 'app' }])
  expect(app.calls.map((c) => c.method)).toEqual(['start'])
})

// What fetch throws when the connection was never made, as Node words each case.
const failed = (cause: object) => new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), cause) })

test.each([
  ['refused the connection', { code: 'ECONNREFUSED' }],
  ['has a certificate nobody signed', { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }],
  ['has an expired certificate', { code: 'CERT_HAS_EXPIRED' }],
  ['has a certificate for another name', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }],
  ['did not answer the connection', { code: 'ETIMEDOUT', syscall: 'connect' }],
  ['did not answer on any address', { code: 'ETIMEDOUT', errors: [{ syscall: 'connect' }, { syscall: 'connect' }] }],
])('a relay that %s was never reached, so the Hobwork app gets the card', async (_, cause) => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  relayFetch = async () => {
    throw failed(cause)
  }

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', delivery: 'app' }])
  expect(app.calls.map((c) => c.method)).toEqual(['start'])
})

test('a connection that timed out after it was made may have carried the push', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  relayFetch = async () => {
    throw failed({ code: 'ETIMEDOUT', syscall: 'read' })
  }

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'push_failed', message: expect.any(String) } }])
  expect(app.calls).toEqual([])
})

test('a start by the Hobwork app with no answer in time is still starting, and is not sent twice', async () => {
  pair('kaan-iphone')
  relayFetch = async (input, init) => {
    await fetch(input, init)
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }

  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', error: { code: 'push_failed', message: expect.stringContaining('timeout') } }])
  const again = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(again.devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued' }])
  expect(relay.received).toHaveLength(1)
})

test('a restart before the 8 hour limit with no answer in time sends nothing else', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (appPushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })
  loseHobAppAnswers()

  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  await devices.liveActivities.tick()
  // The old card's token is forgotten with the new start, so it is ended now or never.
  expect(sent(appPushes('kaan-iphone')).slice(1)).toEqual([['start', 'start-app-kaan-iphone'], ['end', 'update-app']])
  expect(pushes('kaan-iphone')).toEqual([])
})

// Apple drops a start push it could not deliver within an hour.
test('a card still starting after the push expired is sent again', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  loseHobAppAnswers()
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  relayFetch = fetch

  clock += 59 * 60_000
  expect((await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)).devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  expect(relay.received).toHaveLength(1)
  clock += 2 * 60_000
  expect((await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)).devices).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  expect(sent(appPushes('kaan-iphone'))).toEqual([['start', 'start-app-kaan-iphone'], ['start', 'start-app-kaan-iphone']])
})

const onlyUpdate = async (subtitle: string) => (await devices.liveActivities.update('filament', 'dryer', { subtitle }, 'all')).devices

// A hob told a start is on its way only updates from then on.
test('a hob that only updates gets the card at the first update after an unclear start expired, not before', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  loseHobAppAnswers()
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  relayFetch = fetch

  clock += 59 * 60_000
  expect(await onlyUpdate('a')).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  expect(relay.received).toHaveLength(1)
  clock += 2 * 60_000
  expect(await onlyUpdate('b')).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  expect(sent(appPushes('kaan-iphone'))).toEqual([['start', 'start-app-kaan-iphone'], ['start', 'start-app-kaan-iphone']])
})

// The card may well be on screen, with an app that was never woken to report it.
test('a start Apple accepted and the device never reported is not repeated', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)

  clock += 2 * 60 * 60_000
  expect(await onlyUpdate('a')).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(sent(appPushes('kaan-iphone'))).toEqual([['start', 'start-app-kaan-iphone']])
})

test('a restart whose push did not arrive comes back at the first update after an hour', async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (appPushes('kaan-iphone')[0]!.plaintext.hobwork.liveActivity as { id: string }).id
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })
  loseHobAppAnswers()
  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  relayFetch = fetch

  clock += 59 * 60_000
  expect(await onlyUpdate('a')).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  clock += 2 * 60_000
  expect(await onlyUpdate('b')).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])
  expect(sent(appPushes('kaan-iphone')).at(-1)).toEqual(['start', 'start-app-kaan-iphone'])
})

// The app has no card to update, which says nothing new about the lost start.
test('the open app answering that it has no such card does not stop an unclear start from being sent again', async () => {
  const phone = pair('kaan-iphone')
  relayFetch = async (input, init) => {
    await fetch(input, init)
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  relayFetch = fetch
  const app = connect(phone, (call) => (call.method === 'start' ? { activity: 'ak-1' } : { updated: false }))

  await onlyUpdate('a')
  clock += 61 * 60_000
  await onlyUpdate('b')
  expect(app.calls.map((c) => c.method)).toEqual(['update', 'start'])
})

async function startFromHandler(): Promise<string[]> {
  const lines: string[] = []
  const body = JSON.stringify({ action: 'liveActivity', op: 'start', device: 'kaan-iphone', args: dryer })
  await devicesResponse(body, { devices, project: 'filament', access: 'full', log: (entry) => lines.push(`${entry.level} ${entry.message}`) })
  return lines
}

test("the warning for a card that did not start says why, in the relay's words", async () => {
  pair('kaan-iphone')
  relay.answer(() => ({ status: 502, body: { error: 'push_failed', message: 'APNs did not take the push: TooManyProviderTokenUpdates', apnsStatus: 429 } }))
  expect(await startFromHandler()).toEqual([expect.stringMatching(/^warn Starting Live Activity "dryer" on kaan-iphone: kaan-iphone: push_failed \(.*TooManyProviderTokenUpdates\)$/)])
})

test('the warning for a device that cannot be reached says why', async () => {
  pair('kaan-iphone', { startToken: null })
  expect(await startFromHandler()).toEqual([expect.stringMatching(/kaan-iphone: unreachable \(.*Opening the Hobwork app on it once fixes that\)$/)])
})

// The relay words an unreachable Apple with the address it asked, which ends in the device's token.
test('no token or grant reaches the log or the hob in what the relay says', async () => {
  pair('kaan-iphone')
  const token = '80f1a9c3'.repeat(8)
  const grant = 'R3JhbnQtZm9yLXRoZS1hcHA1'
  const message = `APNs did not take the push: error sending request for url (https://api.push.apple.com/3/device/${token}) for ${token} and ${grant}`
  relay.answer(() => ({ status: 502, body: { error: 'push_failed', message, apnsStatus: null } }))
  const lines = (await startFromHandler()).join('\n') + logged()
  expect(lines).toContain('error sending request for url')
  expect(lines).not.toContain(token.slice(0, 16))
  expect(lines).not.toContain(grant)
  expect(lines).not.toContain('https://')
})

test('a card already running in the Hobwork app stays there', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  await hobApp(phone)

  const again = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, subtitle: 'x' })
  expect(again.devices).toEqual([{ device: 'kaan-iphone', delivery: 'app' }])
  expect(app.calls.map((c) => c.method)).toEqual(['start', 'update'])
  expect(appPushes('kaan-iphone')).toEqual([])
})

test("a hob app's card restarts in the hob app before the 8 hour limit", async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (appPushes('kaan-iphone')[0]?.plaintext.hobwork.liveActivity as { id: string } | undefined)?.id
  await reportFromApp(phone, { id, activity: 'ak-app', state: 'active', token: 'update-app' })

  clock += RESTART_AFTER_MS
  await devices.liveActivities.tick()
  expect(sent(appPushes('kaan-iphone')).slice(1)).toEqual([['start', 'start-app-kaan-iphone'], ['end', 'update-app']])
  expect(pushes('kaan-iphone')).toEqual([])
})

test('a page in a hob app starts the card there, ending the one the Hobwork app showed', async () => {
  const phone = pair('kaan-iphone')
  const app = connect(phone)
  await hobApp(phone)
  setAppPush(host.db, phone.id, 'filament', null)
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  await hobApp(phone)

  devices.liveActivities.startHere('filament', getDevice(host.db, phone.id)!, dryer, 'filament')
  await new Promise((r) => setTimeout(r, 20))
  expect(app.calls.map((c) => c.method)).toEqual(['start', 'end'])
  const updated = await devices.liveActivities.update('filament', 'dryer', { subtitle: 'x' }, 'all')
  // Waits for the hob app's update token, and does not go to the Hobwork app.
  expect(updated.devices).toEqual([{ device: 'kaan-iphone', delivery: 'queued', hobApp: 'filament' }])
  expect(app.calls.map((c) => c.method)).toEqual(['start', 'end'])
})

test("a hob app's token goes with its grant", async () => {
  const phone = pair('kaan-iphone')
  await hobApp(phone)
  // The same grant again, as on every launch, keeps it.
  setAppPush(host.db, phone.id, 'filament', appPush(host.db, phone.id, 'filament')!)
  expect((await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)).devices).toEqual([{ device: 'kaan-iphone', delivery: 'push', hobApp: 'filament' }])

  setAppPush(host.db, phone.id, 'filament', relay.appPush('grant-app2-kaan-iphone'))
  const next = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', { ...dryer, id: 'oven' })
  expect(next.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push' }])
  expect(pushes('app2-kaan-iphone')).toEqual([])
})

// The relay is out of reach: nothing is sent.
const relayDown = async () => {
  throw failed({ code: 'ECONNREFUSED' })
}

const ends = () => pushes('kaan-iphone').length

async function running() {
  const phone = pair('kaan-iphone')
  await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  const id = (host.db.prepare('SELECT id FROM live_activities').get() as { id: string }).id
  await report(phone, { id, activity: 'ak-1', state: 'active', token: 'update-1' })
  return { phone, id }
}

const states = () => host.db.prepare('SELECT state FROM live_activity_devices').all().map((r) => r.state)
const endedAt = () => host.db.prepare('SELECT ended_at FROM live_activities').get()!.ended_at

test('an end whose push failed stays owed, and asking again sends it', async () => {
  await running()
  relayFetch = relayDown
  const first = await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  expect(first.devices).toMatchObject([{ error: { code: 'push_failed' } }])
  expect(states()).toEqual(['ending'])
  expect(endedAt()).toBeNull()
  // No update goes to a card the hob ended.
  expect(await devices.liveActivities.update('filament', 'dryer', { title: 'x' }, 'all')).toEqual({ updated: false, devices: [] })

  relayFetch = fetch
  const before = ends()
  const second = await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  expect(second).toEqual({ ended: true, devices: [{ device: 'kaan-iphone', delivery: 'push' }] })
  expect(ends()).toBe(before + 1)
  expect(states()).toEqual(['ended'])
  expect(endedAt()).not.toBeNull()
})

test('an owed end is sent again by itself, with the dismissal time asked for, every few minutes until it goes out', async () => {
  await running()
  let tries = 0
  relayFetch = async () => {
    tries++
    throw failed({ code: 'ECONNREFUSED' })
  }
  await devices.liveActivities.end('filament', 'dryer', { dismissAt: 'now' }, 'all')
  const asked = clock
  await devices.liveActivities.tick()
  expect(tries).toBe(2)
  clock += 60_000
  await devices.liveActivities.tick()
  expect(tries).toBe(2)

  const sent: string[] = []
  relayFetch = (input, init) => {
    sent.push(String(init?.body))
    return fetch(input, init)
  }
  const before = ends()
  clock += PUSH_INTERVAL_MS
  await devices.liveActivities.tick()
  expect(ends()).toBe(before + 1)
  expect(sent).toHaveLength(1)
  expect(host.db.prepare('SELECT content FROM live_activities').get()!.content).toContain(`"endDismissAt":${asked / 1000}`)
  expect(states()).toEqual(['ended'])
  expect(endedAt()).not.toBeNull()
  await devices.liveActivities.tick()
  expect(ends()).toBe(before + 1)
})

test('an owed end is dropped once iOS has removed the card', async () => {
  await running()
  relayFetch = relayDown
  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  clock += 12 * 60 * 60 * 1000
  await devices.liveActivities.tick()
  expect(states()).toEqual(['ended'])
  expect(endedAt()).not.toBeNull()
})

test('a swipe on the device settles an owed end', async () => {
  const { phone, id } = await running()
  relayFetch = relayDown
  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  await report(phone, { id, activity: 'ak-1', state: 'dismissed' })
  expect(states()).toEqual(['dismissed'])
  expect(endedAt()).not.toBeNull()
})

test('the app reporting its token again gets the owed end, not an update', async () => {
  const { phone, id } = await running()
  relayFetch = relayDown
  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  relayFetch = fetch
  const before = ends()
  await report(phone, { id, activity: 'ak-1', state: 'active', token: 'update-2' })
  expect(ends()).toBe(before + 1)
  expect(states()).toEqual(['ended'])
  expect(endedAt()).not.toBeNull()
})

test('a new start while an end is owed makes a new card and ends the old one', async () => {
  await running()
  relayFetch = relayDown
  await devices.liveActivities.end('filament', 'dryer', {}, 'all')
  relayFetch = fetch
  const before = ends()
  const started = await devices.liveActivities.startOnDevice('filament', 'kaan-iphone', dryer)
  expect(started.devices).toEqual([{ device: 'kaan-iphone', delivery: 'push' }])
  // The start, and the end of the old card.
  expect(ends()).toBe(before + 2)
  expect(states()).toEqual(['starting'])
})
