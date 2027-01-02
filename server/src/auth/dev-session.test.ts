import { afterEach, beforeEach, expect, test } from 'vitest'
import { parseTrustedProxies } from '../client-address.ts'
import { createTestHost } from '../test-host.ts'
import { startTestApp } from '../test-web.ts'
import { DEV_SESSION_PATH } from './routes.ts'
import { deleteDevSessions } from './sessions.ts'
import { DEV_SESSION_EMAIL } from './users.ts'

const token = 'temporary-dev-session-token'

let host: ReturnType<typeof createTestHost>

beforeEach(() => {
  host = createTestHost()
})

afterEach(() => host.dispose())

function cookieOf(res: Response): string | undefined {
  const header = res.headers.getSetCookie().find((c) => c.startsWith('hobwork_session='))
  return header ? `hobwork_session=${header.split(';')[0]!.slice('hobwork_session='.length)}` : undefined
}

test('the temporary link signs in a local developer without an allowlist', async () => {
  const app = await startTestApp(host, {
    web: { allowlist: { emails: [], subjects: [] }, devSession: { token } },
  })
  try {
    const res = await fetch(`${app.base}${DEV_SESSION_PATH}?token=${token}&returnTo=${encodeURIComponent('/settings')}`, {
      redirect: 'manual',
    })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/settings')
    const cookie = cookieOf(res)
    expect(cookie).toBeTruthy()
    const session = await (await fetch(`${app.base}/api/session`, { headers: { cookie: cookie! } })).json()
    expect(session).toMatchObject({ user: { name: 'Local developer', email: DEV_SESSION_EMAIL } })
    expect(host.db.prepare('SELECT count(*) AS n FROM users WHERE email = ?').get(DEV_SESSION_EMAIL)?.n).toBe(1)

    const again = await fetch(`${app.base}${DEV_SESSION_PATH}?token=${token}`, { redirect: 'manual' })
    expect(again.status).toBe(303)
    expect(host.db.prepare('SELECT count(*) AS n FROM users WHERE email = ?').get(DEV_SESSION_EMAIL)?.n).toBe(1)
  } finally {
    await app.close()
  }
})

test('the link refuses a wrong token and a cross-site navigation', async () => {
  const app = await startTestApp(host, { web: { devSession: { token } } })
  try {
    expect((await fetch(`${app.base}${DEV_SESSION_PATH}?token=wrong`, { redirect: 'manual' })).status).toBe(403)
    const crossSite = await fetch(`${app.base}${DEV_SESSION_PATH}?token=${token}`, {
      redirect: 'manual',
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)
    expect(host.db.prepare('SELECT count(*) AS n FROM users').get()?.n).toBe(0)
  } finally {
    await app.close()
  }
})

test('the link only works from a loopback client and when dev sessions are on', async () => {
  const app = await startTestApp(host, {
    web: { devSession: { token }, trustedProxies: parseTrustedProxies('127.0.0.1') },
  })
  try {
    const remote = await fetch(`${app.base}${DEV_SESSION_PATH}?token=${token}`, {
      redirect: 'manual',
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    expect(remote.status).toBe(403)
  } finally {
    await app.close()
  }

  const off = await startTestApp(host)
  try {
    expect((await fetch(`${off.base}${DEV_SESSION_PATH}?token=${token}`, { redirect: 'manual' })).status).toBe(404)
  } finally {
    await off.close()
  }
})

test('a dev session stops being valid when dev sessions are off or cleared', async () => {
  const app = await startTestApp(host, {
    web: { allowlist: { emails: [], subjects: [] }, devSession: { token } },
  })
  let cookie = ''
  try {
    const res = await fetch(`${app.base}${DEV_SESSION_PATH}?token=${token}`, { redirect: 'manual' })
    cookie = cookieOf(res)!
  } finally {
    await app.close()
  }

  const off = await startTestApp(host, { web: { allowlist: { emails: [], subjects: [] } } })
  try {
    const session = (await (await fetch(`${off.base}/api/session`, { headers: { cookie } })).json()) as { user: unknown }
    expect(session.user).toBeNull()
  } finally {
    await off.close()
  }

  deleteDevSessions(host.db)
  expect(host.db.prepare('SELECT count(*) AS n FROM sessions').get()?.n).toBe(0)
})
