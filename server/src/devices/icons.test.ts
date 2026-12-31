import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createAuth } from '../auth/auth.ts'
import { createTestHost } from '../test-host.ts'
import { signedIn, startTestApp } from '../test-web.ts'
import { createDevices, type Devices } from './devices.ts'
import { createDeviceRoutes } from './routes.ts'
import { pairDevice } from './test-devices.ts'

const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const allowlist = { emails: ['kaan@example.com'], subjects: [] }

let host: ReturnType<typeof createTestHost>
let app: Awaited<ReturnType<typeof startTestApp>>
let devices: Devices
let server: Server
let base: string
let dir: string
let asked: { project: string; size: number }[]

beforeEach(async () => {
  host = createTestHost()
  devices = createDevices({ host, allowlist })
  app = await startTestApp(host, { devices, web: { allowlist } })
  dir = mkdtempSync(join(tmpdir(), 'icons-'))
  writeFileSync(join(dir, 'icon-1024.png'), PNG)
  asked = []
  const routes = createDeviceRoutes({
    db: host.db,
    auth: createAuth({ db: host.db, publicUrl: 'http://localhost', allowlist }),
    allowlist,
    publicUrl: 'http://localhost',
    devices,
    projectIcon: async (project, size) => {
      asked.push({ project, size })
      return project === 'sower' ? join(dir, `icon-${size}.png`) : undefined
    },
  })
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    void routes(req, res, url.pathname, url.searchParams).then((handled) => handled || res.writeHead(404).end())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  devices.close()
  await app.close()
  host.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const get = (path: string, token?: string) => fetch(`${base}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {})

test('a paired device gets a hob icon as PNG, 1024 px unless it asks for another size', async () => {
  const { token } = await pairDevice(app.base, signedIn(host).cookie)
  const res = await get('/api/devices/icons/sower', token)
  expect(res.status).toBe(200)
  expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG)
  expect((await get('/api/devices/icons/sower?size=64', token)).status).toBe(404)
  expect((await get('/api/devices/icons/sower?size=7', token)).status).toBe(200)
  expect(asked).toEqual([
    { project: 'sower', size: 1024 },
    { project: 'sower', size: 64 },
    { project: 'sower', size: 1024 },
  ])
})

test('a hob without a rendered icon is a 404, and the icon needs a device token', async () => {
  const { token } = await pairDevice(app.base, signedIn(host).cookie)
  expect((await get('/api/devices/icons/unbuilt', token)).status).toBe(404)
  expect((await get('/api/devices/icons/sower')).status).toBe(401)
  expect((await get('/api/devices/icons/sower', 'hwd_wrong')).status).toBe(401)
  expect(asked).toEqual([{ project: 'unbuilt', size: 1024 }])
})
