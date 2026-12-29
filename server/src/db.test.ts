import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createDbPool, type DbPool } from './data/db-pool.ts'
import { openDb, openHostDb, reclaimFreePages } from './db.ts'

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

function fillAndDelete(db: DatabaseSync, table: string, rows: number): void {
  db.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, pad TEXT) STRICT`)
  const insert = db.prepare(`INSERT INTO ${table} (pad) VALUES (?)`)
  db.exec('BEGIN')
  for (let i = 0; i < rows; i++) insert.run('x'.repeat(1000))
  db.exec('COMMIT')
  db.exec(`DELETE FROM ${table}`)
}

test('a host DB turns on incremental auto-vacuum', () => {
  const db = openHostDb(join(dir, 'host.sqlite'))
  expect(db.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
  db.close()
})

test('the first open of a host DB compacts the free space it already has', () => {
  const hostPath = join(dir, 'host.sqlite')
  const old = new DatabaseSync(hostPath)
  old.exec('PRAGMA journal_mode = WAL')
  fillAndDelete(old, 'old', 3_000)
  old.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  old.close()
  const sizeBefore = statSync(hostPath).size
  const db = openHostDb(hostPath)
  expect(db.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
  expect(db.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 })
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  expect(statSync(hostPath).size).toBeLessThan(sizeBefore / 2)
  db.close()
})

test('reclaimFreePages returns the space of deleted rows to the file system', async () => {
  const db = openHostDb(join(dir, 'host.sqlite'))
  db.exec('CREATE TABLE rows_ (id INTEGER PRIMARY KEY, pad TEXT) STRICT')
  const insert = db.prepare('INSERT INTO rows_ (pad) VALUES (?)')
  db.exec('BEGIN')
  for (let i = 0; i < 3_000; i++) insert.run('x'.repeat(1000))
  db.exec('COMMIT')
  db.exec('DELETE FROM rows_ WHERE id > 10')
  const pagesBefore = Number(db.prepare('PRAGMA page_count').get()!.page_count)
  const freeBefore = Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count)
  expect(freeBefore).toBeGreaterThan(500)
  await reclaimFreePages(db)
  expect(db.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 })
  const pagesAfter = Number(db.prepare('PRAGMA page_count').get()!.page_count)
  expect(pagesAfter).toBeLessThanOrEqual(pagesBefore - freeBefore + 10)
  db.close()
})

test('reclaimFreePages gives up on a DB that cannot shrink incrementally', async () => {
  const db = openDb(join(dir, 'plain.sqlite'))
  fillAndDelete(db, 'rows_', 1_000)
  const free = Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count)
  expect(free).toBeGreaterThan(0)
  await reclaimFreePages(db)
  expect(db.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: free })
  db.close()
})
