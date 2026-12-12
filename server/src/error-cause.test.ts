import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { loadBackupConfig } from './backup/config.ts'
import { loadConfig } from './config.ts'
import { loadPushKeys } from './devices/push/keys.ts'
import { loadWebPushKey } from './devices/push/web-push.ts'

// A clearer message on top must not lose the original error: its stack says where the problem started.
function thrown(fn: () => unknown): Error {
  try {
    fn()
  } catch (err) {
    return err as Error
  }
  throw new Error('did not throw')
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-cause-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const BACKUP = {
  HOBWORK_BACKUP_S3_BUCKET: 'backups',
  HOBWORK_BACKUP_S3_ACCESS_KEY_ID: 'AKIA1234',
  HOBWORK_BACKUP_S3_SECRET_ACCESS_KEY: 'secret-key',
  HOBWORK_BACKUP_PASSWORD: 'repo-password',
}

test('a bad backup schedule keeps the cron error as its cause', () => {
  const err = thrown(() => loadBackupConfig({ ...BACKUP, HOBWORK_BACKUP_SCHEDULE: '0 25 * * *' }))
  expect(err.message).toMatch(/^HOBWORK_BACKUP_SCHEDULE: /)
  expect(err.cause).toBeInstanceOf(Error)
  expect(err.message).toContain((err.cause as Error).message)
})

test('a bad AI model keeps the settings error as its cause', () => {
  const err = thrown(() => loadConfig({ HOBWORK_AI_MODEL: 'not a model' }))
  expect(err.message).toContain('HOBWORK_AI_MODEL')
  expect(err.cause).toBeInstanceOf(Error)
  expect(err.message).toContain((err.cause as Error).message)
})

test('a bad private egress rule keeps the parse error as its cause', () => {
  const err = thrown(() => loadConfig({ HOBWORK_PRIVATE_EGRESS: 'nonsense' }))
  expect(err.message).toMatch(/^HOBWORK_PRIVATE_EGRESS: /)
  expect(err.cause).toBeInstanceOf(Error)
  expect(err.message).toContain((err.cause as Error).message)
})

test('unreadable push keys keep the read error as their cause', () => {
  writeFileSync(join(dir, 'keys.json'), '{ not json')
  const err = thrown(() => loadPushKeys(dir))
  expect(err.message).toContain('cannot be read')
  expect(err.cause).toBeInstanceOf(SyntaxError)
})

test('an unreadable web push key keeps the read error as its cause', () => {
  writeFileSync(join(dir, 'web-push.json'), '{ not json')
  const err = thrown(() => loadWebPushKey(dir))
  expect(err.message).toContain('cannot be read')
  expect(err.cause).toBeInstanceOf(SyntaxError)
})
