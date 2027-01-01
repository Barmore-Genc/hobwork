import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { DEV_SESSION_EMAIL, getUser, type User } from './users.ts'

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60

// Session tokens are 256 random bits, so an unsalted hash is enough to make a
// leaked DB useless.
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

// With deviceId, the session belongs to that device's web view and replaces
// the one it had before. `client` is the hob of a hob app on the device (left
// out for the Hobwork app): each app keeps its own session, so signing one in
// does not sign the other out.
export function createSession(db: DatabaseSync, userId: number, now = Date.now(), deviceId?: number, client?: string): string {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date(now).toISOString())
  if (deviceId !== undefined) {
    db.prepare('DELETE FROM sessions WHERE device_id = ? AND device_client IS ?').run(deviceId, client ?? null)
  }
  const token = randomBytes(32).toString('base64url')
  db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at, device_id, device_client) VALUES (?, ?, ?, ?, ?)').run(
    userId,
    hashToken(token),
    new Date(now + SESSION_TTL_SECONDS * 1000).toISOString(),
    deviceId ?? null,
    deviceId === undefined ? null : (client ?? null),
  )
  return token
}

export type SessionRecord = { id: number; user: User; expiresAt: string }

export function findSessionRecord(db: DatabaseSync, token: string, now = Date.now()): SessionRecord | undefined {
  const row = db
    .prepare('SELECT id, user_id, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .get(hashToken(token), new Date(now).toISOString())
  const user = row && getUser(db, Number(row.user_id))
  return user && { id: Number(row.id), user, expiresAt: String(row.expires_at) }
}

export function findSession(db: DatabaseSync, token: string, now = Date.now()): User | undefined {
  return findSessionRecord(db, token, now)?.user
}

// Dev sessions last only for the host run that printed their temporary link.
export function deleteDevSessions(db: DatabaseSync): void {
  db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = ?)').run(DEV_SESSION_EMAIL)
}

export function deleteSession(db: DatabaseSync, token: string): void {
  // A signed-out home screen icon shows no more notifications.
  db.prepare('DELETE FROM web_push_subscriptions WHERE session_id = (SELECT id FROM sessions WHERE token_hash = ?)').run(hashToken(token))
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token))
}
