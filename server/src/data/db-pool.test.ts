import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { DbRequest } from '../../../packages/sdk/src/runner/protocol.ts'
import { createDbPool, type DbPool } from './db-pool.ts'

let dir: string
let path: string
let pools: DbPool[]

function newPool(options: { idleMs?: number; timeoutMs?: number } = {}): DbPool {
  const pool = createDbPool(options)
  pools.push(pool)
  return pool
}

// Handlers cannot create tables; migrations do.
function seedTable() {
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE spools (id INTEGER PRIMARY KEY, color TEXT NOT NULL) STRICT')
  db.close()
}

function sql(...statements: string[]): DbRequest {
  return { statements: statements.map((s) => ({ sql: s })), transaction: statements.length > 1 }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-db-pool-'))
  path = join(dir, 'db.sqlite')
  pools = []
  seedTable()
})

afterEach(async () => {
  await Promise.all(pools.map((pool) => pool.closeAll()))
  rmSync(dir, { recursive: true, force: true })
})

test('a query that lands as the connection closes still runs', async () => {
  const pool = newPool()
  await pool.execute(path, sql("INSERT INTO spools (color) VALUES ('red')"))
  // The close message reaches the worker first, exactly like the idle timer
  // firing just before the first query of an invocation.
  const [, execution] = await Promise.all([pool.close(path), pool.execute(path, sql('SELECT color FROM spools'))])
  expect(execution).toEqual({ response: { ok: true, results: [{ rows: [{ color: 'red' }], changes: 0, lastInsertRowid: 0 }] }, timings: expect.any(Array) })
})

test('a query that arrives while the connection is closing gets a new one', async () => {
  const pool = newPool()
  const closing = pool.close(path)
  const execution = await pool.execute(path, sql("INSERT INTO spools (color) VALUES ('blue')"))
  await closing
  expect(execution.response.ok).toBe(true)
  expect(await pool.execute(path, sql('SELECT color FROM spools'))).toMatchObject({ response: { results: [{ rows: [{ color: 'blue' }] }] } })
})

test('queries keep working while the idle timer fires between them', async () => {
  const pool = newPool({ idleMs: 15 })
  for (let i = 0; i < 20; i++) {
    await pool.execute(path, sql("INSERT INTO spools (color) VALUES ('red')"))
    await sleep(15)
    const outcome = await pool.execute(path, sql('SELECT count(*) AS n FROM spools'))
    expect(outcome.response).toMatchObject({ ok: true, results: [{ rows: [{ n: i + 1 }] }] })
  }
})

test('the worker is gone after the idle close and the next query reads the file', async () => {
  const pool = newPool({ idleMs: 20 })
  await pool.execute(path, sql("INSERT INTO spools (color) VALUES ('red')"))
  await sleep(80)
  expect(await pool.execute(path, sql('SELECT color FROM spools'))).toMatchObject({ response: { results: [{ rows: [{ color: 'red' }] }] } })
})

test('closing twice settles once', async () => {
  const pool = newPool()
  await Promise.all([pool.close(path), pool.close(path)])
  expect(await pool.execute(path, sql('SELECT count(*) AS n FROM spools'))).toMatchObject({ response: { ok: true } })
})

test('a SQL error is a response with the failing statement, not a thrown error', async () => {
  const pool = newPool()
  const outcome = await pool.execute(path, { statements: [{ sql: 'SELECT 1' }, { sql: 'SELECT * FROM nope' }], transaction: true })
  expect(outcome.response).toMatchObject({ ok: false, error: { message: expect.stringContaining('no such table: nope'), statement: 1 } })
})
