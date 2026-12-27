import type { DatabaseSync } from 'node:sqlite'
import type { Host } from '../host.ts'
import { getProject } from '../projects.ts'
import type { Content, NotificationRow } from './notifications.ts'
import { DeviceError } from './registry.ts'
import { MAX_WEB_PUSH_BYTES, isPushEndpoint, type WebPush, type WebPushTarget } from './push/web-push.ts'
import { markDeviceActive, type Device } from './store.ts'

// Notifications of a hob's home screen icon. One that turned them on gets the
// hob's notifications for its device instead of the Hobwork app there: they
// show the hob's name and icon, and a tap opens it.

export const PUSH_PATH = '/_hobwork/push'
export const PUSH_SCRIPT_PATH = '/_hobwork/push.js'
export const ALERT_PREFIX = '/_hobwork/alert/'

const TTL_S = 24 * 60 * 60
const SHORT_BODY = 400
const ICON = /^\/api\/projects\/([^/?]+)\/icon(\?|$)/

type Subscription = WebPushTarget & { id: number; unread: number }

export type Subscribe = { project: string; userId: number; sessionId: number; target: WebPushTarget; device?: string }
export type Subscribed = { device: string } | { choose: string[] }

// The hob a notification is from: the one its icon names (as the notify hob
// does for the hob it sends for), else the one that sent it.
export function hobOf(host: Host, project: string, content: Pick<Content, 'icon'>): string {
  const name = ICON.exec(content.icon ?? '')?.[1]
  if (name === undefined) return project
  try {
    return getProject(host, decodeURIComponent(name))?.name ?? project
  } catch {
    return project
  }
}

export function parseTarget(value: unknown): WebPushTarget | undefined {
  const { endpoint, keys } = (value ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
  if (typeof endpoint !== 'string' || endpoint.length > 1024 || !isPushEndpoint(endpoint)) return undefined
  const { p256dh, auth } = keys ?? {}
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return undefined
  const point = Buffer.from(p256dh, 'base64url')
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) return undefined
  return { endpoint, p256dh, auth }
}

export function createWebNotifications(deps: {
  host: Host
  webPush: WebPush
  appOrigin: (project: string) => string | undefined
  // A person's devices that show notifications.
  personDevices: (userId: number) => Device[]
  log: (project: string, message: string) => void
}) {
  const { host, webPush } = deps
  const db: DatabaseSync = host.db

  function find(project: string, deviceId: number): Subscription | undefined {
    const row = db
      .prepare(
        `SELECT w.* FROM web_push_subscriptions w JOIN projects p ON p.id = w.project_id WHERE p.name = ? AND w.device_id = ?`,
      )
      .get(project, deviceId)
    return row && { id: Number(row.id), unread: Number(row.unread), endpoint: String(row.endpoint), p256dh: String(row.p256dh), auth: String(row.auth) }
  }

  // True when the icon has it.
  async function push(hob: string, subscription: Subscription, notification: Record<string, unknown>, urgency: 'normal' | 'high'): Promise<boolean> {
    // Declarative Web Push: iOS shows this itself, so hobs need no service worker.
    const payload = JSON.stringify({ web_push: 8030, notification })
    let reason: string
    try {
      const result = await webPush.send(subscription, { payload, urgency, ttl: TTL_S })
      if (result.ok) return true
      reason = result.reason
      if (result.gone) db.prepare('DELETE FROM web_push_subscriptions WHERE id = ? AND endpoint = ?').run(subscription.id, subscription.endpoint)
    } catch (err) {
      reason = (err as Error).message
    }
    deps.log(hob, `A notification did not reach the home screen icon of ${hob}, so it goes to the Hobwork app: ${reason}`)
    return false
  }

  return {
    publicKey: webPush.publicKey,

    // Whether the device's icon took the notification. Otherwise the Hobwork app shows it.
    async deliver(device: Device, row: NotificationRow, mode: 'send' | 'update'): Promise<boolean> {
      const hob = hobOf(host, row.project, row.content)
      const subscription = find(hob, device.id)
      const origin = deps.appOrigin(hob)
      if (!subscription || !origin) return false
      // A web push always alerts, and an update must not. What a tap opens is current either way.
      if (mode === 'update') return true
      const { title, body, open, actions, interruptionLevel, sound } = row.content
      // iOS shows no buttons on these, so a tap opens a page that has them.
      // Another hob's `open` is not a path of this one.
      const path = actions.length ? `${ALERT_PREFIX}${row.id}` : hob !== row.project ? '/' : (open ?? '/')
      const unread = subscription.unread + 1
      const notification = {
        title,
        ...(body !== undefined ? { body } : {}),
        navigate: `${origin}${path}`,
        tag: row.id,
        app_badge: String(unread),
        ...(sound === 'none' ? { silent: true } : {}),
      }
      if (body !== undefined && Buffer.byteLength(JSON.stringify(notification)) > MAX_WEB_PUSH_BYTES - 100) notification.body = `${body.slice(0, SHORT_BODY)}…`
      const sent = await push(hob, subscription, notification, interruptionLevel === 'passive' ? 'normal' : 'high')
      if (sent) db.prepare('UPDATE web_push_subscriptions SET unread = unread + 1 WHERE id = ?').run(subscription.id)
      return sent
    },

    // Only hobs that send notifications ask to turn them on.
    sends(project: string): boolean {
      return db.prepare('SELECT p.name, n.content FROM notifications n JOIN projects p ON p.id = n.project_id').all().some(
        (row) => hobOf(host, String(row.name), JSON.parse(String(row.content)) as Content) === project,
      )
    },

    // Also on every opening of the icon, which clears the number on it. The
    // icon is on one of the person's iPhones or iPads; with several, the
    // person says which.
    async subscribe({ project, userId, sessionId, target, device: name }: Subscribe): Promise<Subscribed> {
      const projectId = getProject(host, project)!.id
      const devices = deps.personDevices(userId).filter((d) => d.platform === 'ios')
      const known = db.prepare('SELECT device_id FROM web_push_subscriptions WHERE project_id = ? AND endpoint = ?').get(projectId, target.endpoint)
      const device =
        name !== undefined
          ? devices.find((d) => d.name === name)
          : (devices.find((d) => d.id === Number(known?.device_id)) ?? (devices.length === 1 ? devices[0] : undefined))
      if (!device) {
        if (devices.length > 1) return { choose: devices.map((d) => d.name).sort() }
        throw new DeviceError('unreachable', 'Open the Hobwork app on this iPhone once and allow its notifications, then try again.')
      }
      markDeviceActive(db, device.id)
      const before = find(project, device.id)
      db.prepare(
        `INSERT INTO web_push_subscriptions (project_id, device_id, session_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, device_id) DO UPDATE SET session_id = excluded.session_id, endpoint = excluded.endpoint,
           p256dh = excluded.p256dh, auth = excluded.auth, unread = 0`,
      ).run(projectId, device.id, sessionId, target.endpoint, target.p256dh, target.auth)
      const subscription = find(project, device.id)!
      const origin = deps.appOrigin(project)
      if (!before && origin) {
        await push(
          project,
          subscription,
          { title: 'Notifications are on', body: `Alerts from ${project} show up like this.`, navigate: `${origin}/`, tag: 'hobwork-on' },
          'high',
        )
      }
      return { device: device.name }
    },

    // A notification one of the person's devices got, for the icon of `project`
    // there: its own, or one another hob (`sender`) sent for it.
    alert(project: string, userId: number, id: string): { deviceId: number; sender: string; content: Content; done: boolean } | undefined {
      const row = db
        .prepare(
          `SELECT s.name AS sender, n.content, n.withdrawn_at, nd.device_id, nd.answered_at FROM notifications n
           JOIN projects s ON s.id = n.project_id
           JOIN notification_deliveries nd ON nd.notification_id = n.id
           JOIN devices d ON d.id = nd.device_id
           JOIN web_push_subscriptions w ON w.device_id = d.id
           JOIN projects p ON p.id = w.project_id
           WHERE n.id = ? AND p.name = ? AND d.user_id = ? AND d.revoked_at IS NULL
           ORDER BY nd.delivered_at DESC LIMIT 1`,
        )
        .get(id, project, userId)
      if (!row) return undefined
      const sender = String(row.sender)
      const content = JSON.parse(String(row.content)) as Content
      if (sender !== project && hobOf(host, sender, content) !== project) return undefined
      return { deviceId: Number(row.device_id), sender, content, done: row.withdrawn_at !== null || row.answered_at !== null }
    },
  }
}

export type WebNotifications = ReturnType<typeof createWebNotifications>
