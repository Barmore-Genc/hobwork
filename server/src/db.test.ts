import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createDbPool, type DbPool } from './data/db-pool.ts'

let dir: string
let path: string
let pool: DbPool | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-db-'))
  path = join(dir, 'db.sqlite')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE t (n INTEGER) STRICT')
  db.close()
})

afterEach(async () => {
  await pool?.closeAll()
  pool = undefined
  rmSync(dir, { recursive: true, force: true })
})

// Another process takes an exclusive lock and keeps it until told to let go,
// like a closing DB worker that checkpoints and removes the WAL while a new
// worker opens the same file.
async function holdExclusiveLock(): Promise<{ release(): Promise<void> }> {
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    db.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (1)')
    console.log('locked')
    process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(0) })
  `
  const child = spawn(process.execPath, ['-e', script, path], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = new Promise<void>((resolve, reject) =>
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`The lock holder ended with ${code}`)))),
  )
  await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()))
  return {
    async release() {
      child.stdin.end('go')
      await exited
    },
  }
}

// The DB worker opens its connection off the main thread, so the lock can be
// let go while it waits.
test('a DB worker that opens while another connection holds the lock waits for it instead of failing', async () => {
  const lock = await holdExclusiveLock()
  pool = createDbPool()
  const query = pool.execute(path, { statements: [{ sql: 'SELECT count(*) AS n FROM t' }], transaction: false })
  // Long enough for the worker to start and reach the lock, well inside the busy timeout.
  await sleep(500)
  await lock.release()
  expect((await query).response).toMatchObject({ ok: true, results: [{ rows: [{ n: 1 }] }] })
  const db = new DatabaseSync(path)
  expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
  db.close()
})
