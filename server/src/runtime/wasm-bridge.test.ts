import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { afterEach, expect, test } from 'vitest'
import { caBundle, leafCertificate } from '../container/ca.ts'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import { startWasmBridge, MAX_BRIDGE_REQUEST_BODY_BYTES } from './wasm-bridge.ts'

const dirs: string[] = []
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-wasm-bridge-'))
  dirs.push(dir)
  return dir
}

async function listen(server: ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return (server.address() as { port: number }).port
}

type BridgeReply = { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function bridgeRequest(
  socketPath: string,
  options: {
    path?: string
    method?: string
    target?: string
    token?: string
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<BridgeReply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      ...(options.target === undefined ? {} : { 'x-hobwork-target-url': options.target }),
      ...(options.token === undefined ? {} : { 'x-hobwork-bridge-token': options.token }),
      ...options.headers,
    }
    const req = httpRequest(
      { socketPath, path: options.path ?? '/fetch', method: options.method ?? 'POST', headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }))
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

test('forwards allowed requests with the target method, headers and body, and strips reserved headers', async () => {
  const seen: { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: string }[] = []
  const origin = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
      res.writeHead(201, { 'content-type': 'text/plain', 'x-upstream': 'yes', 'set-cookie': ['a=1', 'b=2'] })
      res.write('part1-')
      res.end('part2')
    })
  })
  const port = await listen(origin)
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const policy = createSandboxPolicy({ egress: [`origin.test:${port}`] })
  const bridge = await startWasmBridge({ policy, socketPath, token: 'secret-token', resolve: async () => ['127.0.0.1'], checkAddress: () => true })
  closers.push(() => bridge.close())

  const reply = await bridgeRequest(socketPath, {
    method: 'PATCH',
    target: `http://origin.test:${port}/items?q=1`,
    token: 'secret-token',
    headers: {
      'content-type': 'application/json',
      'x-test': 'yes',
      'x-hobwork-spoof': 'nope',
      connection: 'close',
    },
    body: '{"n":1}',
  })
  expect(reply.status).toBe(201)
  expect(reply.body).toBe('part1-part2')
  expect(reply.headers['x-upstream']).toBe('yes')
  expect(reply.headers['set-cookie']).toEqual(['a=1', 'b=2'])
  expect(seen).toHaveLength(1)
  expect(seen[0]).toMatchObject({ method: 'PATCH', url: '/items?q=1', body: '{"n":1}' })
  expect(seen[0]!.headers['x-test']).toBe('yes')
  expect(seen[0]!.headers['content-type']).toBe('application/json')
  expect(seen[0]!.headers['x-hobwork-spoof']).toBeUndefined()
  expect(seen[0]!.headers['x-hobwork-target-url']).toBeUndefined()
  expect(seen[0]!.headers['x-hobwork-bridge-token']).toBeUndefined()
  expect(seen[0]!.headers.host).toBe(`origin.test:${port}`)
})

test('blocks disallowed hosts, reports them, and refuses private resolved addresses', async () => {
  const blocked: unknown[] = []
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const policy = createSandboxPolicy({ egress: ['allowed.test:80', 'private.test:81'], onEgressBlocked: (event) => blocked.push(event) })
  const bridge = await startWasmBridge({
    policy,
    socketPath,
    token: 'tok',
    resolve: async (host) => (host === 'private.test' ? ['127.0.0.1'] : ['192.0.2.10']),
  })
  closers.push(() => bridge.close())

  const denied = await bridgeRequest(socketPath, { target: 'http://blocked.test:99/path', token: 'tok' })
  expect(denied.status).toBe(403)
  expect(denied.body).toContain('not in the egress allowlist')
  expect(blocked).toContainEqual({ hostname: 'blocked.test', ip: '', port: 99 })

  const privateTarget = await bridgeRequest(socketPath, { target: 'http://private.test:81/path', token: 'tok' })
  expect(privateTarget.status).toBe(403)
  expect(privateTarget.body).toContain('resolves to a private address')
  expect(blocked).toContainEqual({ hostname: 'private.test', ip: '127.0.0.1', port: 81, private: true })
})

test('serves hobwork.internal through the policy hook and falls back to 502 without a handler', async () => {
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const seen: { path: string; method: string; body: string; authorization: string | null }[] = []
  const policy = createSandboxPolicy({
    internal: async (request) => {
      seen.push({
        path: new URL(request.url).pathname,
        method: request.method,
        body: await request.text(),
        authorization: request.headers.get('authorization'),
      })
      return Response.json({ from: 'host' }, { headers: { 'x-internal': 'yes' } })
    },
  })
  const bridge = await startWasmBridge({ policy, socketPath, token: 'tok' })
  closers.push(() => bridge.close())
  const reply = await bridgeRequest(socketPath, {
    method: 'PUT',
    target: 'http://hobwork.internal/v1/db',
    token: 'tok',
    headers: { authorization: 'Bearer runner', 'content-type': 'application/json' },
    body: '{"statements":[]}',
  })
  expect(reply.status).toBe(200)
  expect(reply.body).toBe('{"from":"host"}')
  expect(reply.headers['x-internal']).toBe('yes')
  expect(seen).toEqual([{ path: '/v1/db', method: 'PUT', body: '{"statements":[]}', authorization: 'Bearer runner' }])

  const noInternalDir = tempDir()
  const noInternalSocket = join(noInternalDir, 'bridge.sock')
  const noInternal = await startWasmBridge({
    policy: createSandboxPolicy(),
    socketPath: noInternalSocket,
    token: 'tok',
  })
  closers.push(() => noInternal.close())
  const missing = await bridgeRequest(noInternalSocket, { target: 'http://hobwork.internal/v1/logs', token: 'tok' })
  expect(missing.status).toBe(502)
  expect(missing.body).toContain('hobwork.internal is not available in this runtime')
})

test('rejects bad paths, tokens, targets, protocols and oversized bodies', async () => {
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const bridge = await startWasmBridge({
    policy: createSandboxPolicy({ egress: ['origin.test'] }),
    socketPath,
    token: 'tok',
    maxBodyBytes: 8,
  })
  closers.push(() => bridge.close())

  expect((await bridgeRequest(socketPath, { path: '/nope', target: 'http://origin.test/', token: 'tok' })).status).toBe(404)
  expect((await bridgeRequest(socketPath, { target: 'http://origin.test/', token: 'wrong' })).status).toBe(401)
  expect((await bridgeRequest(socketPath, { target: 'http://origin.test/' })).status).toBe(401)
  expect((await bridgeRequest(socketPath, { token: 'tok' })).status).toBe(400)
  expect((await bridgeRequest(socketPath, { target: 'file:///etc/passwd', token: 'tok' })).status).toBe(400)
  expect((await bridgeRequest(socketPath, { target: 'not a url', token: 'tok' })).status).toBe(400)
  const large = await bridgeRequest(socketPath, { target: 'http://origin.test/', token: 'tok', body: '123456789' })
  expect(large.status).toBe(413)
  expect(large.body).toContain('larger than 0MB')
  expect(MAX_BRIDGE_REQUEST_BODY_BYTES).toBe(64 * 1024 * 1024)
})

test('fills secrets only over HTTPS in allowed headers and refuses misplaced placeholders', async () => {
  const { caCert } = await caBundle()
  const leaf = await leafCertificate('secret.test')
  const seen: string[] = []
  const origin = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    seen.push(`${req.headers.authorization ?? ''}|${req.headers['x-token'] ?? ''}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ authorization: req.headers.authorization ?? null }))
  })
  const port = await listen(origin as unknown as ReturnType<typeof createHttpServer>)
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const refused: string[] = []
  const policy = createSandboxPolicy({
    egress: [`secret.test:${port}`],
    secrets: { API_KEY: { value: 'real-secret-value', hosts: ['secret.test'] } },
    onSecretRefused: (event) => refused.push(`${event.hostname}:${event.message}`),
  })
  const placeholder = policy.env.API_KEY!
  const bridge = await startWasmBridge({
    policy,
    socketPath,
    token: 'tok',
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
    extraCa: caCert,
  })
  closers.push(() => bridge.close())

  const filled = await bridgeRequest(socketPath, {
    target: `https://secret.test:${port}/api`,
    token: 'tok',
    headers: { authorization: `Bearer ${placeholder}` },
  })
  expect(filled.status).toBe(200)
  expect(JSON.parse(filled.body)).toEqual({ authorization: 'Bearer real-secret-value' })
  expect(seen).toEqual(['Bearer real-secret-value|'])

  const misplaced = await bridgeRequest(socketPath, {
    target: `https://secret.test:${port}/api`,
    token: 'tok',
    headers: { 'x-token': placeholder },
  })
  expect(misplaced.status).toBe(403)
  expect(misplaced.body).toContain('hobwork_secret_not_allowed')
  expect(misplaced.body).not.toContain('real-secret-value')
  expect(refused.some((entry) => entry.includes('secret.test'))).toBe(true)

  const plain = await bridgeRequest(socketPath, {
    target: `http://secret.test:${port}/api`,
    token: 'tok',
    headers: { authorization: `Bearer ${placeholder}` },
  })
  expect(plain.status).toBe(403)
  expect(plain.body).toContain('only sends API_KEY over https')
})

test('routes intercepted hosts through the shared policy interceptor before DNS or forwarding', async () => {
  const dir = tempDir()
  const socketPath = join(dir, 'bridge.sock')
  const seen: (string | null)[] = []
  const policy = createSandboxPolicy({
    egress: ['openrouter.test:443'],
    secrets: { API_KEY: { value: 'real-secret-value', hosts: ['openrouter.test'] } },
    intercept: {
      hosts: ['openrouter.test'],
      async handle(request) {
        seen.push(request.headers.get('authorization'))
        return Response.json({ intercepted: new URL(request.url).pathname })
      },
    },
  })
  const placeholder = policy.env.API_KEY!
  const bridge = await startWasmBridge({
    policy,
    socketPath,
    token: 'tok',
    resolve: async () => {
      throw new Error('the interceptor must answer before DNS')
    },
  })
  closers.push(() => bridge.close())
  const reply = await bridgeRequest(socketPath, {
    target: 'https://openrouter.test/api/v1/chat',
    token: 'tok',
    headers: { authorization: `Bearer ${placeholder}` },
  })
  expect(reply.status).toBe(200)
  expect(JSON.parse(reply.body)).toEqual({ intercepted: '/api/v1/chat' })
  expect(seen).toEqual([`Bearer ${placeholder}`])
  expect(reply.body).not.toContain('real-secret-value')
})
