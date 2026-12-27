import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createDevices, type Devices } from '../devices/devices.ts'
import { createRelayPush } from '../devices/push/relay.ts'
import { createWebPush } from '../devices/push/web-push.ts'
import { createPairingCode, exchangePairingCode, recordHello, type Platform } from '../devices/store.ts'
import { pkce } from '../devices/test-devices.ts'
import { startFakeRelay, testPushKeys } from '../devices/test-relay.ts'
import { createBranch } from '../repo.ts'
import { startHostPipelineVm } from '../pipeline/host-backend.ts'
import { createProject, requireProject } from '../projects.ts'
import { createRuntime } from '../runtime/runtime.ts'
import { fakeRuntimeSandboxes } from '../runtime/test-sandbox.ts'
import { createTestHost } from '../test-host.ts'
import { fakePackageJson, seedMain } from '../test-project.ts'
import { appSessionCookie, sendTo, signedIn, startTestApp, TEST_PUBLIC_URL, writeHeaders } from '../test-web.ts'
import { recordVersion } from '../versions.ts'

const FILAMENT = 'http://filament.apps.hobwork.test'
const PUSH = `${FILAMENT}/_hobwork/push`

let host: ReturnType<typeof createTestHost>
let relay: Awaited<ReturnType<typeof startFakeRelay>>
let devices: Devices
let app: Awaited<ReturnType<typeof startTestApp>>
let userId: number
let hobwork: string
let cookie: string
let routed: { project: string; path: string }[]
// What Apple was asked to show, per address, as the icon decrypts it.
let shown: { endpoint: string; notification: Record<string, unknown> }[]
let status: number

function icon(name: string) {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const auth = Buffer.alloc(16, 7)
  const endpoint = `https://web.push.apple.com/${name}`
  icons.set(endpoint, { ecdh, auth })
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } }
}
const icons = new Map<string, { ecdh: ReturnType<typeof createECDH>; auth: Buffer }>()

function decrypt(endpoint: string, body: Buffer): string {
  const { ecdh, auth } = icons.get(endpoint)!
  const hkdf = (key: Buffer, salt: Buffer, info: string | Buffer, size: number) => Buffer.from(hkdfSync('sha256', key, salt, info, size))
  const sender = body.subarray(21, 86)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender])
  const ikm = hkdf(ecdh.computeSecret(sender), auth, info, 32)
  const salt = body.subarray(0, 16)
  const cipher = createDecipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12))
  cipher.setAuthTag(body.subarray(-16))
  const plain = Buffer.concat([cipher.update(body.subarray(86, -16)), cipher.final()])
  expect(plain.at(-1)).toBe(2)
  return plain.subarray(0, -1).toString('utf8')
}

beforeEach(async () => {
  host = createTestHost()
  const keys = testPushKeys()
  relay = await startFakeRelay(keys)
  routed = []
  shown = []
  status = 201
  for (const name of ['filament', 'notify']) {
    await createProject(host, name)
    await seedMain(host, name, { 'hobwork.json': '{}' })
  }
  const user = signedIn(host)
  userId = user.user.id
  hobwork = user.cookie
  cookie = appSessionCookie(host, hobwork, 'filament')
  devices = createDevices({
    host,
    relay: createRelayPush({ url: relay.url, keys }),
    webPush: createWebPush({
      key: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey,
      subject: TEST_PUBLIC_URL,
      fetch: async (url, init) => {
        const { web_push, notification } = JSON.parse(decrypt(String(url), Buffer.from(init!.body as Uint8Array)))
        expect(web_push).toBe(8030)
        shown.push({ endpoint: String(url), notification })
        return new Response('', { status })
      },
    }),
    appOrigin: (project) => `http://${project}.apps.hobwork.test`,
    triggers: async () => ({}),
    invokeRoute: async (project, request) => {
      routed.push({ project, path: request.path })
      return 200
    },
  })
  app = await startTestApp(host, { devices, web: { allowlist: { emails: ['kaan@example.com', 'ada@example.com'], subjects: [] } } })
})

afterEach(async () => {
  await app.close()
  devices.close()
  await relay.close()
  host.dispose()
})

function pair(name: string, platform: Platform = 'ios') {
  const { verifier, challenge } = pkce()
  const { device } = exchangePairingCode(host.db, createPairingCode(host.db, { userId, name, platform, codeChallenge: challenge }), verifier)
  recordHello(host.db, device.id, { appVersion: '1.0', capabilities: ['notifications'], push: relay.appPush(`grant-${name}`) })
}

const inHobwork = () => relay.received.filter((r) => r.path.endsWith('/push'))

function turnOn(subscription: unknown, options: { device?: string; cookie?: string; url?: string } = {}) {
  const url = options.url ?? PUSH
  return sendTo(app.base, url, {
    method: 'POST',
    headers: writeHeaders(options.cookie ?? cookie, new URL(url).origin),
    body: JSON.stringify({ subscription, device: options.device }),
  })
}

test('an icon with notifications on gets them instead of the Hobwork app, and a tap opens it', async () => {
  pair('phone')
  await devices.notifyPerson('filament', userId, { title: 'Before' })
  expect(inHobwork()).toHaveLength(1)

  const on = await turnOn(icon('a'))
  expect(on.status, on.body).toBe(200)
  expect(shown).toMatchObject([{ notification: { title: 'Notifications are on', navigate: `${FILAMENT}/` } }])
  // Opening the icon again says nothing.
  expect((await turnOn({ endpoint: 'https://web.push.apple.com/a', keys: icon('a').keys })).status).toBe(200)
  expect(shown).toHaveLength(1)

  const sent = await devices.notifyPerson('filament', userId, { id: 'low', title: 'Low on PLA', body: '40 g left', open: '/spool/3' })
  expect(sent.devices).toEqual([{ device: 'phone', delivery: 'push', icon: true }])
  expect(shown[1]!.notification).toEqual({
    title: 'Low on PLA',
    body: '40 g left',
    navigate: `${FILAMENT}/spool/3`,
    tag: expect.any(String),
    app_badge: '1',
  })
  await devices.notifyPerson('filament', userId, { title: 'Quiet', interruptionLevel: 'passive' })
  expect(shown[2]!.notification).toMatchObject({ silent: true, app_badge: '2', navigate: `${FILAMENT}/` })
  // Not in the Hobwork app too, and an update makes no second alert.
  await devices.updateNotification('filament', 'low', { body: '30 g left' })
  expect(shown).toHaveLength(3)
  expect(inHobwork()).toHaveLength(1)

  // Opening the icon clears its number.
  await turnOn({ endpoint: 'https://web.push.apple.com/a', keys: icon('a').keys })
  await devices.notifyPerson('filament', userId, { title: 'After' })
  expect(shown[3]!.notification).toMatchObject({ app_badge: '1' })
})

test('the notify hob reaches the icon of the hob it sends for', async () => {
  pair('phone')
  await turnOn(icon('a'))
  await devices.notifyPerson('notify', userId, { title: 'Spool', icon: '/api/projects/filament/icon?size=64', open: '/log' })
  expect(shown[1]!.notification).toMatchObject({ title: 'Spool', navigate: `${FILAMENT}/` })
  // Its own, and those for hobs whose icon is off, stay in the Hobwork app.
  await devices.notifyPerson('notify', userId, { title: 'Own' })
  await devices.notifyPerson('notify', userId, { title: 'Other', icon: '/api/projects/gone/icon' })
  expect(shown).toHaveLength(2)
  expect(inHobwork()).toHaveLength(2)
})

test('a notification with buttons keeps them in the icon of the hob it is sent for', async () => {
  pair('phone')
  await turnOn(icon('a'))
  const actions = [
    { id: 'pause', title: 'Pause', route: '/pause' },
    { id: 'log', title: 'Log', open: '/log' },
  ]
  await devices.notifyPerson('notify', userId, { title: 'Printing', icon: '/api/projects/filament/icon', open: '/status', actions })
  const url = String(shown[1]!.notification.navigate)
  expect(url).toMatch(/^http:\/\/filament\.apps\.hobwork\.test\/_hobwork\/alert\/[0-9a-f-]{36}$/)
  const page = await sendTo(app.base, url, { headers: { accept: 'text/html', cookie } })
  expect(page.status).toBe(200)
  // Paths of the sender stay on the sender; without one, this icon's start page.
  expect(page.body).toContain(`data-hobwork-action="pause" data-then="${FILAMENT}/"`)
  expect(page.body).toContain('href="http://notify.apps.hobwork.test/log"')
  expect(page.body).not.toContain('/status')
  const tap = await sendTo(app.base, url, { method: 'POST', headers: writeHeaders(cookie, FILAMENT), body: JSON.stringify({ action: 'pause' }) })
  expect(tap.status).toBe(200)
  expect(routed).toEqual([{ project: 'notify', path: '/pause' }])

  // One that was not sent for this hob stays closed to it.
  await devices.notifyPerson('notify', userId, { id: 'own', title: 'Own', actions })
  const own = String(host.db.prepare('SELECT id FROM notifications WHERE key = ?').get('own')!.id)
  const refused = await sendTo(app.base, `${FILAMENT}/_hobwork/alert/${own}`, { headers: { accept: 'text/html', cookie } })
  expect([refused.status, refused.headers.location]).toEqual([302, '/'])
})

test('the Hobwork app shows it when the icon cannot', async () => {
  pair('phone')
  await turnOn(icon('a'))
  status = 503
  await devices.notifyPerson('filament', userId, { title: 'Busy' })
  expect(inHobwork()).toHaveLength(1)
  // Deleted from the home screen: not tried again.
  status = 410
  await devices.notifyPerson('filament', userId, { title: 'Gone' })
  await devices.notifyPerson('filament', userId, { title: 'Still gone' })
  expect(shown.map((s) => s.notification.title)).toEqual(['Notifications are on', 'Busy', 'Gone'])
  expect(inHobwork()).toHaveLength(3)
})

test('signing the icon out turns its notifications off', async () => {
  pair('phone')
  await turnOn(icon('a'))
  await sendTo(app.base, `${TEST_PUBLIC_URL}/auth/logout`, { method: 'POST', headers: writeHeaders(hobwork) })
  await devices.notifyPerson('filament', userId, { title: 'Later' })
  expect(shown).toHaveLength(1)
  expect(inHobwork()).toHaveLength(1)
})

test('with several phones the person says which one the icon is on', async () => {
  pair('phone')
  pair('tablet')
  pair('mac', 'macos')
  const asked = await turnOn(icon('a'))
  expect(asked.status).toBe(409)
  expect(JSON.parse(asked.body)).toEqual({ choose: ['phone', 'tablet'] })
  expect((await turnOn(icon('a'), { device: 'mac' })).status).toBe(409)
  expect((await turnOn(icon('a'), { device: 'tablet' })).status).toBe(200)
  // Not asked again.
  expect((await turnOn(icon('a'))).status).toBe(200)
  await devices.notifyPerson('filament', userId, { title: 'Both' })
  expect(shown.map((s) => s.notification.title)).toEqual(['Notifications are on', 'Both'])
  expect(inHobwork().map((r) => r.path).sort()).toEqual(['/v1/grants/grant-mac/push', '/v1/grants/grant-phone/push'])
})

test('a notification with buttons opens a page that has them', async () => {
  pair('phone')
  await turnOn(icon('a'))
  await devices.notifyPerson('filament', userId, {
    title: 'Tray 3 <ran out>?',
    open: '/print',
    actions: [
      { id: 'empty', title: 'It ran out', route: '/trays/3/empty' },
      { id: 'pick', title: 'Pick a spool', open: '/tray/3' },
    ],
  })
  const url = String(shown[1]!.notification.navigate)
  expect(url).toMatch(/^http:\/\/filament\.apps\.hobwork\.test\/_hobwork\/alert\/[0-9a-f-]{36}$/)
  const html = { accept: 'text/html', cookie }
  const page = await sendTo(app.base, url, { headers: html })
  expect(page.status).toBe(200)
  expect(page.body).toContain('Tray 3 &#60;ran out&#62;?')
  expect(page.body).toContain(`data-hobwork-action="empty" data-then="${FILAMENT}/print"`)
  expect(page.body).toContain(`href="${FILAMENT}/tray/3"`)

  const tap = (action: string, headers = writeHeaders(cookie, FILAMENT)) => sendTo(app.base, url, { method: 'POST', headers, body: JSON.stringify({ action }) })
  expect((await tap('nope')).status).toBe(400)
  expect((await tap('empty', { cookie, 'content-type': 'application/json' })).status).toBe(403)
  expect(routed).toEqual([])
  expect((await tap('empty')).status).toBe(200)
  await tap('empty')
  expect(routed).toEqual([{ project: 'filament', path: '/trays/3/empty' }])
  expect((await sendTo(app.base, url, { headers: html })).body).toContain('already taken care of')

  // Someone else's, or one that is gone, only opens the hob.
  const ada = appSessionCookie(host, signedIn(host, 'ada@example.com').cookie, 'filament')
  const other = await sendTo(app.base, url, { headers: { accept: 'text/html', cookie: ada } })
  expect([other.status, other.headers.location]).toEqual([302, '/'])
  expect((await sendTo(app.base, `${FILAMENT}/_hobwork/alert/nope`, { headers: html })).headers.location).toBe('/')
})

test('only a signed-in person turns notifications on, from the hob itself', async () => {
  pair('phone')
  const good = icon('a')
  expect((await turnOn(good, { cookie: '' })).status).toBe(401)
  const cross = await sendTo(app.base, PUSH, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ subscription: good }) })
  expect(cross.status).toBe(403)
  for (const bad of [null, {}, { ...good, endpoint: 'https://example.com/a' }, { ...good, keys: { p256dh: 'AAAA', auth: good.keys.auth } }, { ...good, keys: {} }]) {
    expect((await turnOn(bad)).status, JSON.stringify(bad)).toBe(400)
  }
  await createBranch(host, 'filament', 'next')
  const url = 'http://next--filament.apps.hobwork.test/_hobwork/push'
  expect((await turnOn(good, { url, cookie: appSessionCookie(host, hobwork, 'filament', 'next') })).status).toBe(404)
  expect(shown).toEqual([])
})

test('a hob asks only when it sends notifications', async () => {
  pair('phone')
  const state = async () => JSON.parse((await sendTo(app.base, PUSH, { headers: { cookie } })).body)
  expect(await state()).toEqual({ hob: 'filament', key: expect.stringMatching(/^[\w-]{87}$/), ask: false })
  await devices.notifyPerson('notify', userId, { title: 'Spool', icon: '/api/projects/filament/icon' })
  expect(await state()).toMatchObject({ ask: true })
  const script = await sendTo(app.base, `${FILAMENT}/_hobwork/push.js`)
  expect(script.headers['content-type']).toContain('text/javascript')
  new Function(script.body)
})

test("the hob's pages load the script that asks, and branch previews do not", async () => {
  const sandboxes = fakeRuntimeSandboxes()
  const runtime = createRuntime(host, { createSandbox: sandboxes.factory, image: '/nonexistent-image', startBuildVm: startHostPipelineVm })
  const withPages = await startTestApp(host, { devices, runtime })
  try {
    const build = `mkdir -p dist && printf '<html><head><title>x</title></head><body></body></html>' > dist/index.html`
    const commit = await seedMain(host, 'filament', { 'package.json': fakePackageJson({ build }), 'hobwork.json': '{}' })
    recordVersion(host, { projectId: requireProject(host, 'filament').id, commit, summary: 'Page' })
    const load = async (url: string, branch?: string) =>
      (await sendTo(withPages.base, url, { headers: { accept: 'text/html', cookie: appSessionCookie(host, hobwork, 'filament', branch) } })).body
    expect(await load(`${FILAMENT}/`)).toContain('<title>x</title><script src="/_hobwork/push.js" defer></script></head>')
    await createBranch(host, 'filament', 'next')
    const preview = await load('http://next--filament.apps.hobwork.test/', 'next')
    expect(preview).toContain('<title>x</title>')
    expect(preview).not.toContain('push.js')
  } finally {
    await withPages.close()
    await runtime.stop()
  }
}, 30_000)

test('without an iPhone in Hobwork, turning them on says what to do', async () => {
  const res = await turnOn(icon('a'))
  expect(res.status).toBe(409)
  expect(JSON.parse(res.body).error).toContain('Open the Hobwork app')
})
