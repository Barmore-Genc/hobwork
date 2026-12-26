import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, createServer as createNetServer } from 'node:net'
import { afterEach, expect, test } from 'vitest'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import { caBundle, leafCertificate } from './ca.ts'
import { buildDnsResponse, parseDnsQuestion } from './dns.ts'
import { startContainerProxy } from './proxy.ts'

const dirs: string[] = []
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-proxy-test-'))
  dirs.push(dir)
  return dir
}

async function listen(server: ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return (server.address() as { port: number }).port
}

function proxyRequest(
  socketPath: string,
  target: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path: target,
        method: options.method ?? 'GET',
        headers: { host: new URL(target).host, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
        )
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

function connectTunnel(socketPath: string, host: string, port: number): Promise<import('node:net').Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let preamble = ''
    const onData = (chunk: Buffer): void => {
      preamble += chunk.toString('latin1')
      const end = preamble.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.off('data', onData)
      if (!preamble.startsWith('HTTP/1.1 200')) {
        socket.destroy()
        reject(new Error(`CONNECT refused: ${preamble.split('\r\n')[0]}`))
        return
      }
      resolve(socket)
    }
    socket.once('connect', () => socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`))
    socket.on('data', onData)
    socket.on('error', reject)
  })
}

function tunnelRequest(socketPath: string, host: string, port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buffer = ''
    let connected = false
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1')
      if (connected) return
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) return
      if (!buffer.startsWith('HTTP/1.1 200')) {
        socket.destroy()
        reject(new Error(`CONNECT refused: ${buffer.slice(0, end)}`))
        return
      }
      buffer = buffer.slice(end + 4)
      connected = true
      socket.write(request)
    })
    socket.on('error', reject)
    socket.on('close', () => resolve(buffer))
    socket.once('connect', () => socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`))
  })
}

function tlsRequest(
  socketPath: string,
  host: string,
  port: number,
  ca: string,
  request: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    connectTunnel(socketPath, host, port)
      .then((socket) => {
        return import('node:tls').then(({ connect: tlsConnect }) => {
          const tlsSocket = tlsConnect({ socket, ca: [ca], servername: host })
          const chunks: Buffer[] = []
          tlsSocket.once('secureConnect', () => tlsSocket.write(request))
          tlsSocket.on('data', (chunk: Buffer) => chunks.push(chunk))
          tlsSocket.on('error', reject)
          tlsSocket.on('close', () => resolve(Buffer.concat(chunks).toString()))
        })
      })
      .catch(reject)
  })
}

test('proxy allows allowed HTTP hosts, blocks others, and serves hobwork.internal internally', async () => {
  const origin = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`origin ${req.method} ${req.url} ${req.headers['x-test'] ?? ''}`)
  })
  const port = await listen(origin)
  const dir = tempDir()
  const blocked: unknown[] = []
  const internalSeen: { path: string; auth: string | null; body: string }[] = []
  const policy = createSandboxPolicy({
    egress: [`origin.test:${port}`],
    internal: async (request) => {
      internalSeen.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get('authorization'),
        body: await request.text(),
      })
      return Response.json({ from: 'host', path: new URL(request.url).pathname })
    },
    onEgressBlocked: (event) => blocked.push(event),
  })
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
  })
  closers.push(() => proxy.close())

  const allowed = await proxyRequest(proxy.proxySocketPath, `http://origin.test:${port}/hello?x=1`, {
    method: 'POST',
    headers: { 'x-test': 'yes' },
    body: 'body',
  })
  expect(allowed.status).toBe(200)
  expect(allowed.body).toBe('origin POST /hello?x=1 yes')

  const denied = await proxyRequest(proxy.proxySocketPath, `http://blocked.test:${port}/`)
  expect(denied.status).toBe(403)
  expect(blocked).toEqual([{ hostname: 'blocked.test', ip: '', port }])

  const internal = await proxyRequest(proxy.proxySocketPath, 'http://hobwork.internal/v1/logs', {
    method: 'POST',
    headers: { authorization: 'Bearer runner' },
    body: '{"lines":[]}',
  })
  expect(internal.status).toBe(200)
  expect(JSON.parse(internal.body)).toEqual({ from: 'host', path: '/v1/logs' })
  expect(internalSeen).toEqual([{ path: '/v1/logs', auth: 'Bearer runner', body: '{"lines":[]}' }])
})

test('proxy MITM fills secrets only over HTTPS and refuses misplaced placeholders', async () => {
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
  const refused: string[] = []
  const policy = createSandboxPolicy({
    egress: [`secret.test:${port}`, `plain.test:${port}`],
    secrets: { API_KEY: { value: 'real-secret-value', hosts: ['secret.test'] } },
    onSecretRefused: (event) => refused.push(`${event.hostname}:${event.message}`),
  })
  const placeholder = policy.env.API_KEY!
  expect(placeholder).toMatch(/^GONDOLIN_SECRET_/)
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
    extraCa: caCert,
  })
  closers.push(() => proxy.close())

  const response = await tlsRequest(
    proxy.proxySocketPath,
    'secret.test',
    port,
    caCert,
    `GET /api HTTP/1.1\r\nHost: secret.test:${port}\r\nAuthorization: Bearer ${placeholder}\r\nConnection: close\r\n\r\n`,
  )
  expect(response).toContain('200 OK')
  expect(response).toContain('real-secret-value')
  expect(seen).toEqual(['Bearer real-secret-value|'])

  const misplaced = await tlsRequest(
    proxy.proxySocketPath,
    'secret.test',
    port,
    caCert,
    `GET /api HTTP/1.1\r\nHost: secret.test:${port}\r\nX-Token: ${placeholder}\r\nConnection: close\r\n\r\n`,
  )
  expect(misplaced).toContain('403')
  expect(misplaced).not.toContain('real-secret-value')
  expect(refused.some((entry) => entry.includes('secret.test'))).toBe(true)

  const plain = await proxyRequest(proxy.proxySocketPath, `http://secret.test:${port}/api`, {
    headers: { authorization: `Bearer ${placeholder}` },
  })
  expect(plain.status).toBe(403)
  expect(plain.body).toContain('hobwork_secret_not_allowed')
})

test('proxy DNS socket resolves hobwork.internal and answers A questions', async () => {
  const dir = tempDir()
  const policy = createSandboxPolicy({ egress: ['example.test'] })
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async (name) => (name === 'example.test' ? ['192.0.2.10'] : []),
    checkAddress: () => true,
  })
  closers.push(() => proxy.close())

  // Build an A query for hobwork.internal.
  const question = Buffer.concat([
    Buffer.from([7]),
    Buffer.from('hobwork'),
    Buffer.from([8]),
    Buffer.from('internal'),
    Buffer.from([0]),
    Buffer.from([0, 1, 0, 1]),
  ])
  const query = Buffer.concat([Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]), question])
  const answer = await new Promise<Buffer>((resolve, reject) => {
    const socket = connect(proxy.dnsSocketPath)
    const chunks: Buffer[] = []
    socket.once('connect', () => {
      const length = Buffer.alloc(2)
      length.writeUInt16BE(query.length)
      socket.write(Buffer.concat([length, query]))
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (all.length >= 2 && all.length >= 2 + all.readUInt16BE(0)) resolve(all.subarray(2, 2 + all.readUInt16BE(0)))
    })
    socket.on('error', reject)
  })
  expect(answer.includes(Buffer.from([127, 0, 0, 1]))).toBe(true)
  const parsed = parseDnsQuestion(answer)
  expect(parsed?.name).toBe('hobwork.internal')
  const response = buildDnsResponse(query, ['192.0.2.10'])
  expect(response.includes(Buffer.from([192, 0, 2, 10]))).toBe(true)
})

test('proxy tunnel mode allows CONNECT without MITM termination', async () => {
  const origin = createNetServer((socket) => {
    socket.once('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
      socket.end()
    })
  })
  await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise<void>((resolve) => origin.close(() => resolve())))
  const port = (origin.address() as { port: number }).port
  const dir = tempDir()
  const policy = createSandboxPolicy({ egress: [`tunnel.test:${port}`] })
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
    mitm: false,
  })
  closers.push(() => proxy.close())
  const socket = await connectTunnel(proxy.proxySocketPath, 'tunnel.test', port)
  const reply = await new Promise<string>((resolve) => {
    socket.once('data', (chunk: Buffer) => {
      socket.end()
      resolve(chunk.toString())
    })
    socket.write('hello')
  })
  expect(reply).toBe('echo:hello')
  socket.destroy()
})

test('proxy blocks allowed names resolved to private addresses and reports the target', async () => {
  const dir = tempDir()
  const blocked: unknown[] = []
  const policy = createSandboxPolicy({ egress: ['private.test:81'], onEgressBlocked: (event) => blocked.push(event) })
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async () => ['127.0.0.1'],
  })
  closers.push(() => proxy.close())
  const res = await proxyRequest(proxy.proxySocketPath, 'http://private.test:81/api')
  expect(res.status).toBe(403)
  expect(res.body).toContain('resolves to a private address')
  expect(blocked).toEqual([{ hostname: 'private.test', ip: '127.0.0.1', port: 81, private: true }])
})

test('proxy MITM handles plain HTTP sent inside a CONNECT tunnel', async () => {
  const origin = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`origin ${req.method} ${req.url} ${req.headers['x-test'] ?? ''}`)
  })
  const port = await listen(origin)
  const dir = tempDir()
  const policy = createSandboxPolicy({
    egress: [`origin.test:${port}`],
    internal: async (request) => Response.json({ from: 'host', path: new URL(request.url).pathname }),
  })
  const proxy = await startContainerProxy(dir, policy, {
    resolve: async () => ['127.0.0.1'],
    checkAddress: () => true,
  })
  closers.push(() => proxy.close())

  const plain = await tunnelRequest(
    proxy.proxySocketPath,
    'origin.test',
    port,
    `GET /inside?x=1 HTTP/1.1\r\nHost: origin.test:${port}\r\nX-Test: yes\r\nConnection: close\r\n\r\n`,
  )
  expect(plain).toContain('200 OK')
  expect(plain).toContain('origin GET /inside?x=1 yes')

  const body = '{"lines":[]}'
  const internal = await tunnelRequest(
    proxy.proxySocketPath,
    'hobwork.internal',
    80,
    `POST /v1/logs HTTP/1.1\r\nHost: hobwork.internal\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
  )
  expect(internal).toContain('200 OK')
  expect(internal).toContain('{"from":"host","path":"/v1/logs"}')
})
