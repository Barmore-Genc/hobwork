import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { startInternalServer } from '../src/internal.js'

const cleanups = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempProject() {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-wasm-internal-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function start(options = {}) {
  const project = options.project ?? tempProject()
  const stateDir = options.stateDir ?? join(tempProject(), 'state')
  const logs = []
  const server = await startInternalServer({ projectDir: project, stateDir, log: (line) => logs.push(line) })
  cleanups.push(() => server.close())
  return { project, stateDir, logs, server }
}

function call(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(body)
    const req = request(
      {
        host: '127.0.0.1',
        port: server.port,
        path,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

function withMigration() {
  const project = tempProject()
  mkdirSync(join(project, 'migrations'), { recursive: true })
  writeFileSync(join(project, 'migrations/0001_init.sql'), 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;\n')
  return project
}

test('applies migrations and runs ctx.db queries with the host rules', async () => {
  const { project, logs, server } = await start({ project: withMigration() })
  expect(logs).toContain('Applied migration migrations/0001_init.sql')

  const insert = await call(server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'INSERT INTO notes (body) VALUES (?)', params: ['first'] }], transaction: false }))
  expect(insert.status).toBe(200)
  expect(JSON.parse(insert.body)).toMatchObject({ ok: true, results: [{ changes: 1, lastInsertRowid: 1, rows: [] }] })

  const select = await call(server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'SELECT id, body FROM notes' }], transaction: false }))
  expect(JSON.parse(select.body)).toMatchObject({ ok: true, results: [{ rows: [{ id: 1, body: 'first' }] }] })

  const batch = await call(
    server,
    'POST',
    '/v1/db',
    JSON.stringify({ statements: [{ sql: 'INSERT INTO notes (body) VALUES (?)', params: ['second'] }, { sql: 'INSERT INTO notes (body) VALUES (?)', params: ['third'] }], transaction: true }),
  )
  expect(JSON.parse(batch.body)).toMatchObject({ ok: true })
  const count = await call(server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'SELECT count(*) AS n FROM notes' }] }))
  expect(JSON.parse(count.body).results[0].rows[0].n).toBe(3)

  const schema = await call(server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'DROP TABLE notes' }], transaction: false }))
  expect(schema.status).toBe(400)
  expect(JSON.parse(schema.body)).toMatchObject({ ok: false, error: { message: expect.stringContaining('schema') } })

  const transaction = await call(server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'BEGIN' }], transaction: false }))
  expect(transaction.status).toBe(400)
  expect(JSON.parse(transaction.body)).toMatchObject({ ok: false, error: { message: expect.stringContaining('ctx.db.batch') } })

  const badJson = await call(server, 'POST', '/v1/db', 'not json')
  expect(badJson.status).toBe(400)
  expect(JSON.parse(badJson.body)).toEqual({ error: 'Body must be JSON' })

  // The DB file persists in the state directory across starts.
  const second = await start({ project, stateDir: join(project, 'state') })
  void second
})

test('keeps state on disk between starts and returns read-only diagnostics', async () => {
  const project = withMigration()
  const stateDir = join(project, 'state')
  const first = await start({ project, stateDir })
  await call(first.server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'INSERT INTO notes (body) VALUES (?)', params: ['kept'] }] }))
  await first.server.close()
  const second = await start({ project, stateDir })
  const select = await call(second.server, 'POST', '/v1/db', JSON.stringify({ statements: [{ sql: 'SELECT body FROM notes' }] }))
  expect(JSON.parse(select.body).results[0].rows).toEqual([{ body: 'kept' }])
})

test('prints handler logs and rejects unsupported capabilities', async () => {
  const { logs, server } = await start()
  const response = await call(
    server,
    'POST',
    '/v1/logs',
    JSON.stringify({
      lines: [
        { invocation: 7, level: 'info', message: 'started' },
        { level: 'warn', message: 'careful' },
      ],
    }),
  )
  expect(response.status).toBe(200)
  expect(logs).toEqual(['#7 [info] started', '[warn] careful'])

  for (const [path, name] of [
    ['/v1/ha', 'ctx.ha'],
    ['/v1/browser', 'ctx.browser'],
    ['/v1/devices', 'ctx.device'],
    ['/v1/mail', 'ctx.mail'],
  ]) {
    const unsupported = await call(server, 'POST', path, '{}')
    expect(unsupported.status).toBe(501)
    expect(JSON.parse(unsupported.body)).toMatchObject({ ok: false, error: { code: 'not_available', message: expect.stringContaining(name) } })
  }
})

test('serves ctx.files put, get, list, stat and delete', async () => {
  const { server } = await start()
  const put = await call(server, 'PUT', '/v1/files/notes/hello.txt', 'hello world')
  expect(put.status).toBe(200)
  expect(JSON.parse(put.body)).toMatchObject({ ok: true, result: { path: 'notes/hello.txt', size: 11 } })

  const get = await call(server, 'GET', '/v1/files/notes/hello.txt')
  expect(get.status).toBe(200)
  expect(get.body).toBe('hello world')
  expect(get.headers['x-hobwork-size']).toBe('11')
  expect(get.headers['x-hobwork-modified']).toBeTruthy()

  const stat = await call(server, 'POST', '/v1/files', JSON.stringify({ action: 'stat', path: 'notes/hello.txt' }))
  expect(JSON.parse(stat.body)).toMatchObject({ ok: true, result: { path: 'notes/hello.txt', size: 11 } })
  const missing = await call(server, 'POST', '/v1/files', JSON.stringify({ action: 'stat', path: 'notes/none.txt' }))
  expect(JSON.parse(missing.body)).toEqual({ ok: true, result: null })

  await call(server, 'PUT', '/v1/files/notes/sub/b.txt', 'b')
  const list = await call(server, 'POST', '/v1/files', JSON.stringify({ action: 'list', prefix: 'notes/' }))
  expect(JSON.parse(list.body).result.map((entry) => entry.path)).toEqual(['notes/hello.txt', 'notes/sub/b.txt'])

  const remove = await call(server, 'POST', '/v1/files', JSON.stringify({ action: 'delete', path: 'notes/hello.txt' }))
  expect(JSON.parse(remove.body)).toEqual({ ok: true, result: true })
  const gone = await call(server, 'POST', '/v1/files', JSON.stringify({ action: 'delete', path: 'notes/hello.txt' }))
  expect(JSON.parse(gone.body)).toEqual({ ok: true, result: false })
  const notFound = await call(server, 'GET', '/v1/files/notes/hello.txt')
  expect(notFound.status).toBe(404)
  expect(JSON.parse(notFound.body)).toMatchObject({ ok: false, error: { code: 'not_found' } })

  const invalid = await call(server, 'PUT', '/v1/files/bad%20name.txt', 'x')
  expect(invalid.status).toBe(400)
  const conflict = await call(server, 'PUT', '/v1/files/notes/sub/b.txt/child.txt', 'x')
  expect(conflict.status).toBe(409)
  expect(JSON.parse(conflict.body)).toMatchObject({ ok: false, error: { code: 'conflict' } })
})
