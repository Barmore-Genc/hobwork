import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBuilder } from 'vite'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { hobworkViteConfig } from '../../sdk/src/vite.js'
import { parseHobworkJson, resolveComponent, runCli } from '../src/main.js'

const BIN = fileURLToPath(new URL('../bin/hobwork-wasm.js', import.meta.url))
const dirs = []

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = 'hobwork-wasm-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function writeFiles(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
}

function memoryStream() {
  const chunks = []
  return {
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return true
    },
    text() {
      return Buffer.concat(chunks).toString('utf8')
    },
  }
}

async function run(dir, args, extraEnv = {}) {
  const out = memoryStream()
  const err = memoryStream()
  let code
  try {
    code = await runCli(args, { cwd: dir, env: { ...process.env, ...extraEnv }, out, err })
  } catch (error) {
    code = error instanceof Error && error.name === 'UsageError' ? 2 : 1
    err.write(`${error instanceof Error ? error.message : String(error)}\n`)
  }
  return { code, out: out.text(), err: err.text() }
}

const MIGRATION = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;\n'
const HELLO = `export default async (ctx: any) => {
  ctx.log.info('hello', ctx.params.name)
  const note = await ctx.db.run('INSERT INTO notes (body) VALUES (?)', [ctx.params.name])
  await ctx.files.put('hello.txt', 'hi ' + ctx.params.name)
  const file = await ctx.files.get('hello.txt')
  const previous = await ctx.db.get('SELECT count(*) AS n FROM notes')
  return {
    greeting: 'hello ' + ctx.params.name,
    id: note.lastInsertRowid,
    count: previous?.n,
    file: file ? await file.text() : null,
    secret: ctx.secrets.API ?? null,
  }
}
`
const BOOM = `export default async () => {
  throw new Error('kaboom')
}
`
const ECHO = `export default async (ctx: any) => ({
  method: ctx.request?.method,
  body: ctx.request ? await ctx.request.text() : null,
  header: ctx.request?.headers.get('x-test') ?? null,
})
`
const CRON = `export default async (ctx: any) => ({ cron: true, payload: ctx.payload })
`
const CONFIG = {
  runtime: 'wasm',
  routes: {
    'GET /hello/:name': { handler: 'src/hello.ts' },
    'GET /boom': { handler: 'src/boom.ts' },
    'POST /echo': { handler: 'src/echo.ts' },
  },
  crons: { nightly: { schedule: '0 0 * * *', handler: 'src/cron.ts' } },
}

let project

beforeAll(async () => {
  project = tempDir()
  writeFiles(project, {
    'hobwork.json': JSON.stringify(CONFIG),
    'migrations/0001_init.sql': MIGRATION,
    'src/hello.ts': HELLO,
    'src/boom.ts': BOOM,
    'src/echo.ts': ECHO,
    'src/cron.ts': CRON,
  })
  const builder = await createBuilder({ ...hobworkViteConfig(project), root: project, configFile: false, logLevel: 'silent' })
  await builder.buildApp()
}, 120_000)

test(
  'invokes a route handler with ctx.db, ctx.files and logs, keeping state on disk',
  { timeout: 60_000 },
  async () => {
    const state = join(tempDir(), 'state')
    const first = await run(project, ['invoke', 'src/hello.ts', '--param', 'name=world', '--state-dir', state])
    expect(first.code).toBe(0)
    expect(first.err).toContain('Applied migration migrations/0001_init.sql')
    expect(first.err).toContain('#1 [info] hello world')
    expect(JSON.parse(first.out)).toEqual({
      greeting: 'hello world',
      id: 1,
      count: 1,
      file: 'hi world',
      secret: null,
    })

    const second = await run(project, ['invoke', './src/hello.ts', '--param', 'name=again', '--state-dir', state, '--json'])
    expect(second.code).toBe(0)
    const result = JSON.parse(second.out)
    expect(result.ok).toBe(true)
    expect(result.response.status).toBe(200)
    expect(JSON.parse(Buffer.from(result.response.body, 'base64').toString('utf8'))).toMatchObject({
      greeting: 'hello again',
      id: 2,
      count: 2,
      file: 'hi again',
    })
  },
)

test(
  'passes secrets, headers, bodies and payloads, and reports handler errors',
  { timeout: 60_000 },
  async () => {
    const state = join(tempDir(), 'state')
    const secret = await run(project, ['invoke', 'src/hello.ts', '--param', 'name=s', '--secret', 'API=top-secret', '--state-dir', state])
    expect(secret.code).toBe(0)
    expect(JSON.parse(secret.out).secret).toBe('top-secret')

    const echo = await run(project, [
      'invoke',
      'src/echo.ts',
      '--method',
      'POST',
      '--url',
      '/echo',
      '--header',
      'X-Test: yes',
      '--body',
      'body text',
      '--state-dir',
      state,
    ])
    expect(echo.code).toBe(0)
    expect(JSON.parse(echo.out)).toEqual({ method: 'POST', body: 'body text', header: 'yes' })

    const cron = await run(project, ['invoke', 'src/cron.ts', '--payload', '{"n":4}', '--state-dir', state])
    expect(cron.code).toBe(0)
    expect(JSON.parse(cron.out)).toEqual({ cron: true, payload: { n: 4 } })

    const boom = await run(project, ['invoke', 'src/boom.ts', '--state-dir', state])
    expect(boom.code).toBe(1)
    expect(boom.out).toBe('')
    expect(boom.err).toContain('Error: kaboom')

    const boomJson = await run(project, ['invoke', 'src/boom.ts', '--state-dir', state, '--json'])
    expect(boomJson.code).toBe(1)
    expect(JSON.parse(boomJson.out)).toMatchObject({ ok: false, error: { name: 'Error', message: 'kaboom' } })
  },
)

test(
  'serve runs the component over HTTP with the local internal API',
  { timeout: 60_000 },
  async () => {
    const state = join(tempDir(), 'state')
    const child = spawn(process.execPath, [BIN, 'serve', '--port', '0', '--state-dir', state], {
      cwd: project,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const port = await new Promise((resolvePort, reject) => {
        let stderr = ''
        const timer = setTimeout(() => reject(new Error(`serve did not start:\n${stderr}`)), 20_000)
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8')
          const match = /Serving .* at http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)
          if (match) {
            clearTimeout(timer)
            resolvePort(Number(match[1]))
          }
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`serve exited with ${code}:\n${stderr}`))
        })
      })
      const config = Buffer.from(JSON.stringify({ handlers: ['src/hello.ts'], secrets: {}, protocolVersion: 1 })).toString('base64')
      const body = JSON.stringify({
        protocolVersion: 1,
        invocation: { id: 1, kind: 'route', name: 'GET /hello/:name', manual: true },
        handler: 'src/hello.ts',
        request: { method: 'GET', url: 'http://hobwork.internal/hello/serve', headers: [] },
        params: { name: 'serve' },
      })
      const response = await new Promise((resolveResponse, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path: '/invoke',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'x-hobwork-config': config,
            },
          },
          (res) => {
            const chunks = []
            res.on('data', (chunk) => chunks.push(chunk))
            res.on('end', () => resolveResponse(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
          },
        )
        req.on('error', reject)
        req.end(body)
      })
      expect(response.ok).toBe(true)
      expect(JSON.parse(Buffer.from(response.response.body, 'base64').toString('utf8'))).toMatchObject({
        greeting: 'hello serve',
        file: 'hi serve',
      })
    } finally {
      child.kill('SIGTERM')
      await new Promise((resolveExit) => child.once('exit', resolveExit))
    }
  },
)

test('build runs scripts.build from hobwork.json', { timeout: 60_000 }, async () => {
  const dir = tempDir()
  writeFiles(dir, {
    'hobwork.json': JSON.stringify({ scripts: { build: `node -e "require('fs').writeFileSync('built.txt', 'ok')"` } }),
  })
  const result = await run(dir, ['build'])
  expect(result.code).toBe(0)
  expect(readFileSync(join(dir, 'built.txt'), 'utf8')).toBe('ok')
})

test('resolves components and parses hobwork.json with comments', () => {
  const dir = tempDir()
  const one = join(dir, 'dist/one.wasm')
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(one, 'wasm')
  expect(resolveComponent(dir, {})).toBe(one)

  const config = parseHobworkJson(`{
    // comment
    "runtime": "wasm",
    "entrypoint": "dist/one.wasm",
  }`)
  expect(config.runtime).toBe('wasm')
  expect(resolveComponent(dir, config)).toBe(one)

  writeFileSync(join(dir, 'dist/two.wasm'), 'wasm')
  expect(() => resolveComponent(dir, {})).toThrow(/multiple \.wasm components/)
  expect(resolveComponent(dir, config)).toBe(one)
  expect(existsSync(one)).toBe(true)
  writeFileSync(join(dir, 'dist/other.txt'), 'not wasm')
  expect(() => resolveComponent(dir, { entrypoint: 'dist/other.txt' })).toThrow(/not a \.wasm component/)
})
