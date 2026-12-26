import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Context } from '../src/index.ts'
import type { InvokeRequest, SerializedRequest } from '../src/runner/protocol.ts'
import { bytesToBase64 } from '../src/runner/base64.ts'
import { createWasmRunner, formatMessage, serializeError } from '../src/runner/wasm-runner.ts'

function config(handlers: string[], secrets: Record<string, string> = {}): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify({ handlers, secrets, protocolVersion: 1 })))
}

function message(handler: string, extra: Partial<InvokeRequest> = {}): InvokeRequest {
  return {
    protocolVersion: 1,
    invocation: { id: 7, kind: 'route', name: 'GET /test', manual: false },
    handler,
    ...extra,
  }
}

async function invoke(
  runner: ReturnType<typeof createWasmRunner>,
  body: InvokeRequest,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const res = await runner.handle(
    new Request('http://localhost/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hobwork-config': config(['src/test.ts']), ...headers },
      body: JSON.stringify(body),
    }),
  )
  return { status: res.status, json: await res.json() }
}

test('answers readiness from the build-time handler list and config header', async () => {
  const runner = createWasmRunner({ handlers: { 'src/a.ts': () => ({ ok: true }) } })
  const ready = await runner.handle(
    new Request('http://localhost/ready', { headers: { 'x-hobwork-config': config(['src/a.ts']) } }),
  )
  expect(ready.status).toBe(200)
  expect(await ready.json()).toEqual({ ok: true, protocolVersion: 1 })

  const missing = await runner.handle(
    new Request('http://localhost/ready', { headers: { 'x-hobwork-config': config(['src/a.ts', 'src/missing.ts']) } }),
  )
  expect(missing.status).toBe(500)
  expect(await missing.json()).toEqual({
    ok: false,
    error: 'src/missing.ts is not part of this Wasm build or does not default-export a handler function',
  })

  // A malformed config header falls back to the bundled handler names instead of crashing.
  const fallback = await runner.handle(
    new Request('http://localhost/ready', { headers: { 'x-hobwork-config': 'not-base64!' } }),
  )
  expect(fallback.status).toBe(200)
})

test('invokes handlers with the serialized request, params, payload, caller and secrets', async () => {
  let seen: any
  const runner = createWasmRunner({
    handlers: {
      'src/test.ts': async (ctx: Context) => {
        seen = {
          method: ctx.request?.method,
          url: ctx.request?.url,
          body: await ctx.request?.text(),
          params: ctx.params,
          caller: ctx.caller,
          payload: ctx.payload,
          secret: ctx.secrets.API_KEY,
          frozen: Object.isFrozen(ctx.secrets),
        }
        return { ok: true }
      },
    },
  })
  const request: SerializedRequest = {
    method: 'POST',
    url: 'http://localhost/test',
    headers: [['content-type', 'text/plain']],
    body: bytesToBase64(new TextEncoder().encode('hello')),
  }
  const result = await invoke(runner, message('src/test.ts', {
    request,
    params: { id: '42' },
    caller: { person: { id: 1, name: 'Kaan', email: null, timeZone: 'UTC' }, device: null },
    payload: { tag: 'x' },
  }), { 'x-hobwork-config': config(['src/test.ts'], { API_KEY: 'GONDOLIN_SECRET_test' }) })
  expect(result.status).toBe(200)
  expect(seen).toEqual({
    method: 'POST',
    url: 'http://localhost/test',
    body: 'hello',
    params: { id: '42' },
    caller: { person: { id: 1, name: 'Kaan', email: null, timeZone: 'UTC' }, device: null },
    payload: { tag: 'x' },
    secret: 'GONDOLIN_SECRET_test',
    frozen: true,
  })
  expect(result.json.ok).toBe(true)
  expect(result.json.response).toEqual({
    status: 200,
    headers: [['content-type', 'application/json']],
    body: bytesToBase64(new TextEncoder().encode('{"ok":true}')),
  })
})

test('serializes Response values, undefined as 204 and thrown errors with stacks', async () => {
  const runner = createWasmRunner({
    handlers: {
      'src/test.ts': async (ctx: Context) => {
        if (ctx.params.kind === 'response') {
          return new Response('echo', { status: 201, headers: { 'x-test': 'yes', 'content-length': '999' } })
        }
        if (ctx.params.kind === 'empty') return undefined
        if (ctx.params.kind === 'throw') throw new TypeError('spools is not iterable')
        return new Response(null, { status: 204 })
      },
    },
  })
  const response = await invoke(runner, message('src/test.ts', { params: { kind: 'response' } }))
  expect(response.json.response).toEqual({
    status: 201,
    headers: [['content-type', 'text/plain;charset=UTF-8'], ['x-test', 'yes']],
    body: bytesToBase64(new TextEncoder().encode('echo')),
  })
  expect((await invoke(runner, message('src/test.ts', { params: { kind: 'empty' } }))).json.response.status).toBe(204)
  expect((await invoke(runner, message('src/test.ts', { params: { kind: 'none' } }))).json.response.status).toBe(204)
  const thrown = await invoke(runner, message('src/test.ts', { params: { kind: 'throw' } }))
  expect(thrown.json.ok).toBe(false)
  expect(thrown.json.error).toMatchObject({ name: 'TypeError', message: 'spools is not iterable' })
  expect(thrown.json.error.stack).toContain('wasm-runner')
})

test('rejects future protocol versions and malformed invoke messages', async () => {
  const runner = createWasmRunner({ handlers: { 'src/test.ts': () => ({ ok: true }) } })
  const future = await invoke(runner, { ...message('src/test.ts'), protocolVersion: 999 })
  expect(future.json).toMatchObject({ ok: false, error: { name: 'ProtocolError' } })

  const bad = await runner.handle(new Request('http://localhost/invoke', { method: 'POST', body: '{' }))
  expect(bad.status).toBe(400)
  const missing = await runner.handle(new Request('http://localhost/nope'))
  expect(missing.status).toBe(404)
})

test('sends db, log and browser calls through fetch and flushes logs before returning', async () => {
  const calls: { url: string; body: any }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, body })
    if (url.endsWith('/v1/db')) {
      return Response.json({
        ok: true,
        results: [{ rows: [{ blob: { $blob: 'Bw==' }, n: { $bigint: '42' } }], changes: 0, lastInsertRowid: 0 }],
      })
    }
    if (url.endsWith('/v1/logs')) return new Response(null, { status: 204 })
    if (url.endsWith('/v1/browser')) return Response.json({ ok: true, result: { id: 'tab-1' } })
    return Response.json({ ok: true, result: null })
  }
  const runner = createWasmRunner({
    handlers: {
      'src/test.ts': async (ctx: Context) => {
        const rows = await ctx.db.query('SELECT ? AS blob', [new Uint8Array([7])])
        ctx.log.warn('rows %d', rows.length)
        await ctx.browser.open('https://example.test/')
        return rows.map((row) => ({ blob: Array.from((row.blob ?? []) as Uint8Array), n: String(row.n) }))
      },
    },
    fetchImpl,
  })
  const result = await invoke(runner, message('src/test.ts'))
  expect(result.json.ok).toBe(true)
  const decoded = JSON.parse(Buffer.from(result.json.response.body, 'base64').toString())
  expect(decoded).toEqual([{ blob: [7], n: '42' }])
  const dbCall = calls.find((call) => call.url === 'http://hobwork.internal/v1/db')
  expect(dbCall?.body).toMatchObject({
    statements: [{ sql: 'SELECT ? AS blob', params: [{ $blob: 'Bw==' }] }],
    transaction: false,
    invocation: 7,
  })
  expect(calls.find((call) => call.url === 'http://hobwork.internal/v1/logs')?.body).toMatchObject({
    lines: [expect.objectContaining({ invocation: 7, level: 'warn', message: 'rows 1' })],
  })
  expect(calls.some((call) => call.url === 'http://hobwork.internal/v1/browser')).toBe(true)
})

test('formats common console messages and serializes non-errors', () => {
  expect(formatMessage('a %s b %d %j %%', 'x', 4.9, { ok: true })).toBe('a x b 4 {"ok":true} %')
  expect(formatMessage('value', 1, null)).toBe('value 1 null')
  expect(serializeError('bad')).toEqual({ name: 'Error', message: 'Non-error thrown: bad' })
})

test('the Wasm runtime shim has no Node-only imports or globals', () => {
  const files = [
    'runner/wasm-runner.ts',
    'runner/wasm-entry.ts',
    'runner/base64.ts',
    'runner/internal-post.ts',
    'runner/internal-http.ts',
    'runner/fetch-senders.ts',
    'runner/http-senders.ts',
    'runner/browser-client.ts',
    'runner/db-client.ts',
    'runner/device-client.ts',
    'runner/ha-client.ts',
    'runner/host-client.ts',
    'runner/mail-client.ts',
    'runner/files-client.ts',
  ]
  for (const file of files) {
    const source = readFileSync(join(import.meta.dirname, '../src', file), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n')
    expect(source, file).not.toMatch(/from ['"]node:/)
    expect(source, file).not.toMatch(/\bBuffer\b/)
    expect(source, file).not.toMatch(/\bprocess\./)
  }
})
