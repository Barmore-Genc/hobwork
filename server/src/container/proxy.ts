import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createConnection as createTcpConnection, createServer as createNetServer, isIP, type Socket } from 'node:net'
import { promises as dns } from 'node:dns'
import { Duplex } from 'node:stream'
import { mkdirSync, rmSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { rootCertificates, TLSSocket, createSecureContext, type SecureContext } from 'node:tls'
import type { SandboxPolicy } from '../sandbox/policy.ts'
import { INTERNAL_HOST } from '../sandbox/sandbox.ts'
import { buildDnsResponse, dnsAddressesFor, parseDnsQuestion } from './dns.ts'
import { caBundle, leafCertificate } from './ca.ts'

const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'proxy-authorization'])
const TLS_TIMEOUT_MS = 5 * 60 * 1000

export type ContainerProxyOptions = {
  // Test seams. Production resolves on the host with dns.lookup and checks
  // addresses with SandboxPolicy.allowsAddress.
  resolve?: (hostname: string) => Promise<string[]>
  checkAddress?: (hostname: string, ip: string, port: number) => boolean
  // Extra upstream CA for tests. Production uses the host trust store.
  extraCa?: string
  streamInternal?: (request: Request) => boolean
  // Runtime traffic is MITM-terminated so secrets can be filled over HTTPS.
  // Build traffic has no secrets and can be decrypted only to the CONNECT
  // hostname, so it uses a raw tunnel after hostname/address policy checks.
  mitm?: boolean
}

export type ContainerProxy = {
  dir: string
  proxySocketPath: string
  dnsSocketPath: string
  ingressSocketPath: string
  close(): Promise<void>
}

type Target = { hostname: string; port: number; protocol: 'http:' | 'https:' }

async function defaultResolve(hostname: string): Promise<string[]> {
  if (isIP(hostname)) return [hostname]
  const found = await dns.lookup(hostname, { all: true, verbatim: true })
  return found.map((entry) => entry.address)
}

function hostPort(host: string, defaultPort: number): { hostname: string; port: number } | undefined {
  const text = host.trim()
  if (!text) return undefined
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end === -1) return undefined
    const hostname = text.slice(1, end)
    const rest = text.slice(end + 1)
    if (!rest) return { hostname, port: defaultPort }
    if (!rest.startsWith(':')) return undefined
    const port = Number(rest.slice(1))
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { hostname, port } : undefined
  }
  const last = text.lastIndexOf(':')
  if (last === -1) return { hostname: text, port: defaultPort }
  if (text.indexOf(':') !== last) return { hostname: text, port: defaultPort }
  const hostname = text.slice(0, last)
  const port = Number(text.slice(last + 1))
  if (!hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  return { hostname, port }
}

function headersFromNode(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    if (Array.isArray(value)) for (const item of value) headers.append(name, item)
    else headers.set(name, value)
  }
  return headers
}

function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of response.headers) {
      if (name.toLowerCase() === 'set-cookie') continue
      headers[name.toLowerCase()] = value
    }
    const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    if (cookies.length) headers['set-cookie'] = cookies
    res.writeHead(response.status, headers)
    if (!response.body) {
      res.end()
      return resolve()
    }
    const reader = response.body.getReader()
    const pump = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!res.write(Buffer.from(value))) await new Promise<void>((r) => res.once('drain', r))
      }
      res.end()
      resolve()
    }
    pump().catch(reject)
  })
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.destroy()
  const body = Buffer.from(JSON.stringify({ error: message }))
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length), 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return undefined
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_PROXY_BODY_BYTES) throw new Error('proxy body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function firstChunk(socket: Socket): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const done = (chunk: Buffer | undefined): void => {
      socket.off('data', onData)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
      socket.off('error', onEnd)
      socket.pause()
      resolve(chunk)
    }
    const onData = (chunk: Buffer): void => done(chunk)
    const onEnd = (): void => done(undefined)
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('close', onEnd)
    socket.on('error', onEnd)
    socket.resume()
  })
}

function socketDuplex(socket: Socket, head: Buffer): Duplex {
  let paused = false
  const duplex = new Duplex({
    read() {
      if (paused) {
        paused = false
        socket.resume()
      }
    },
    write(chunk, encoding, callback) {
      socket.write(chunk, encoding, callback)
    },
    final(callback) {
      socket.end(callback)
    },
    destroy(err, callback) {
      socket.destroy()
      callback(err)
    },
  })
  socket.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) {
      paused = true
      socket.pause()
    }
  })
  socket.on('end', () => duplex.push(null))
  socket.on('error', (err) => duplex.destroy(err))
  socket.on('close', () => duplex.destroy())
  if (head.length) duplex.push(head)
  return duplex
}

async function startDnsServer(
  socketPath: string,
  resolve: (hostname: string) => Promise<string[]>,
): Promise<{ close(): Promise<void> }> {
  const sockets = new Set<Socket>()
  const server = createNetServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffered = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (buffered.length < 2) return
        const length = buffered.readUInt16BE(0)
        if (buffered.length < 2 + length) return
        const query = buffered.subarray(2, 2 + length)
        buffered = buffered.subarray(2 + length)
        const parsed = parseDnsQuestion(query)
        const answer = async (): Promise<Buffer> => {
          if (!parsed) return buildDnsResponse(query, [], { nxdomain: true })
          if (parsed.name === INTERNAL_HOST) {
            const local = dnsAddressesFor(parsed.name, [])
            return buildDnsResponse(query, local.addresses, { nxdomain: false })
          }
          let addresses: string[] = []
          try {
            addresses = await resolve(parsed.name)
          } catch {
            addresses = []
          }
          const result = dnsAddressesFor(parsed.name, addresses)
          return buildDnsResponse(query, result.addresses, { nxdomain: result.nxdomain })
        }
        void answer()
          .then((response) => {
            if (!response.length) return
            const prefix = Buffer.alloc(2)
            prefix.writeUInt16BE(response.length)
            socket.write(Buffer.concat([prefix, response]))
          })
          .catch(() => socket.destroy())
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolveListen())
  })
  return {
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolveClose())
      }),
  }
}

export async function startContainerProxy(
  dir: string,
  policy: SandboxPolicy,
  options: ContainerProxyOptions = {},
): Promise<ContainerProxy> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const proxySocketPath = join(dir, 'proxy.sock')
  const dnsSocketPath = join(dir, 'dns.sock')
  const ingressSocketPath = join(dir, 'ingress.sock')
  for (const path of [proxySocketPath, dnsSocketPath, ingressSocketPath]) {
    if (existsSync(path)) unlinkSync(path)
  }
  const resolve = options.resolve ?? defaultResolve
  const checkAddress = options.checkAddress ?? ((hostname: string, ip: string, port: number) => policy.allowsAddress(hostname, ip, port))
  const mitm = options.mitm !== false
  const caCert = mitm ? (await caBundle()).caCert : ''
  const leafCache = new Map<string, SecureContext>()
  const contextFor = async (hostname: string): Promise<SecureContext> => {
    const cached = leafCache.get(hostname)
    if (cached) return cached
    const leaf = await leafCertificate(hostname)
    const context = createSecureContext({ key: leaf.keyPem, cert: `${leaf.certPem}\n${caCert}` })
    if (leafCache.size >= 256) {
      const oldest = leafCache.keys().next().value
      if (oldest !== undefined) leafCache.delete(oldest)
    }
    leafCache.set(hostname, context)
    return context
  }

  async function checkedAddresses(target: Target): Promise<string[] | undefined> {
    if (target.hostname === INTERNAL_HOST) return ['127.0.0.1']
    let addresses: string[]
    try {
      addresses = await resolve(target.hostname)
    } catch (err) {
      throw new Error(`Could not resolve ${target.hostname}: ${(err as Error).message}`)
    }
    const allowed = addresses.filter((address) => checkAddress(target.hostname, address, target.port))
    return allowed.length ? allowed : undefined
  }

  const mitmServer = createHttpServer(requestHandler)

  async function forward(
    res: ServerResponse,
    target: Target,
    request: Request,
    body: Buffer | undefined,
    addresses: string[],
  ): Promise<void> {
    let filled: Request
    try {
      filled = await policy.fillSecrets(new Request(request.url, { method: request.method, headers: request.headers }))
    } catch (err) {
      sendJsonError(res, 403, (err as Error).message)
      return
    }
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of filled.headers) {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) || lower === 'content-length') continue
      headers[lower] = value
    }
    const url = new URL(request.url)
    headers.host = url.host
    if (body) headers['content-length'] = String(body.length)
    const address = addresses[0]!
    const family = isIP(address) === 6 ? 6 : 4
    await new Promise<void>((resolveForward) => {
      const isHttps = target.protocol === 'https:'
      const requestFn = isHttps ? httpsRequest : httpRequest
      const outgoing = requestFn(
        {
          method: request.method,
          hostname: target.hostname,
          port: target.port,
          path: `${url.pathname}${url.search}`,
          headers,
          timeout: TLS_TIMEOUT_MS,
          lookup: (_hostname, lookupOptions, callback) => {
            if (lookupOptions && typeof lookupOptions === 'object' && 'all' in lookupOptions && lookupOptions.all) {
              ;(callback as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(null, [{ address, family }])
            } else {
              callback(null, address, family)
            }
          },
          ...(isHttps
            ? {
                servername: isIP(target.hostname) ? undefined : target.hostname,
                rejectUnauthorized: true,
                ...(options.extraCa ? { ca: [...rootCertificates, options.extraCa] } : {}),
              }
            : {}),
        },
        (upstream) => {
          const outHeaders: Record<string, string | string[]> = {}
          for (let i = 0; i < upstream.rawHeaders.length; i += 2) {
            const name = upstream.rawHeaders[i]!.toLowerCase()
            const value = upstream.rawHeaders[i + 1]!
            if (HOP_BY_HOP.has(name) || name === 'content-length') continue
            const existing = outHeaders[name]
            outHeaders[name] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value]
          }
          if (!res.headersSent) res.writeHead(upstream.statusCode ?? 502, outHeaders)
          upstream.pipe(res)
          upstream.on('error', () => res.destroy())
          upstream.on('end', () => resolveForward())
          upstream.on('close', () => resolveForward())
        },
      )
      outgoing.on('timeout', () => outgoing.destroy(new Error('upstream timed out')))
      outgoing.on('error', (err) => {
        if (!res.headersSent) sendJsonError(res, 502, `The upstream request failed: ${err.message}`)
        else res.destroy()
        resolveForward()
      })
      res.on('close', () => outgoing.destroy())
      if (body) outgoing.write(body)
      outgoing.end()
    })
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse, override?: Target): Promise<void> {
    let target: Target
    let requestUrl: string
    if (override) {
      target = override
      const path = req.url ?? '/'
      requestUrl = /^https?:\/\//i.test(path)
        ? path
        : `${target.protocol}//${target.hostname}${target.port === (target.protocol === 'https:' ? 443 : 80) ? '' : `:${target.port}`}${path}`
    } else if (/^https?:\/\//i.test(req.url ?? '')) {
      const parsed = new URL(req.url!)
      target = {
        hostname: parsed.hostname,
        port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
        protocol: parsed.protocol === 'https:' ? 'https:' : 'http:',
      }
      requestUrl = parsed.toString()
    } else {
      const host = req.headers.host
      if (!host) return sendJsonError(res, 400, 'Proxy requests need a Host header or an absolute URL')
      const split = hostPort(host, 80)
      if (!split) return sendJsonError(res, 400, `Invalid Host header: ${host}`)
      target = { ...split, protocol: 'http:' }
      requestUrl = `http://${host}${req.url ?? '/'}`
    }
    if (!policy.allowsHost(target.hostname, target.port)) {
      return sendJsonError(res, 403, `Blocked by Hobwork: ${target.hostname}:${target.port} is not in the egress allowlist`)
    }
    const streamingInternal =
      target.hostname === INTERNAL_HOST && (options.streamInternal?.(new Request(requestUrl, { method: req.method })) ?? false)
    let body: Buffer | undefined
    let request: Request
    try {
      if (!streamingInternal) {
        body = await readBody(req)
        const method = req.method ?? 'GET'
        request = new Request(requestUrl, {
          method,
          headers: headersFromNode(req),
          body: body && method !== 'GET' && method !== 'HEAD' ? new Uint8Array(body) : undefined,
        })
      } else {
        const headers = headersFromNode(req)
        request = new Request(requestUrl, {
          method: req.method,
          headers,
          body: req as unknown as Uint8Array,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' })
      }
    } catch (err) {
      return sendJsonError(res, 413, (err as Error).message)
    }
    const handled = await policy.beforeRequest(request)
    if (handled) {
      await writeWebResponse(res, handled)
      return
    }
    let addresses: string[] | undefined
    try {
      addresses = await checkedAddresses(target)
    } catch (err) {
      return sendJsonError(res, 502, (err as Error).message)
    }
    if (!addresses) {
      return sendJsonError(res, 403, `Blocked by Hobwork: ${target.hostname}:${target.port} resolves to a private address`)
    }
    await forward(res, target, request, body, addresses)
  }

  function requestHandler(req: IncomingMessage, res: ServerResponse): void {
    const target = (req.socket as Socket & { hobworkTarget?: Target }).hobworkTarget
    void handleRequest(req, res, target).catch((err: unknown) => {
      sendJsonError(res, 500, (err as Error).message)
    })
  }

  const proxyServer = createHttpServer(requestHandler)
  proxyServer.on('connect', (req, clientSocket: Socket, head: Buffer) => {
    void (async () => {
      const parsed = hostPort(req.url ?? '', 443)
      if (!parsed) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      const target: Target = { ...parsed, protocol: 'https:' }
      if (!policy.allowsHost(target.hostname, target.port)) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      let addresses: string[] | undefined
      try {
        addresses = await checkedAddresses(target)
      } catch {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        return
      }
      if (!addresses) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      if (!mitm) {
        const address = addresses[0]!
        const upstream = createTcpConnection({ host: address, port: target.port })
        upstream.once('connect', () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length) upstream.write(head)
          clientSocket.pipe(upstream)
          upstream.pipe(clientSocket)
        })
        const close = (): void => {
          clientSocket.destroy()
          upstream.destroy()
        }
        clientSocket.on('error', close)
        upstream.on('error', close)
        clientSocket.on('close', () => upstream.destroy())
        upstream.on('close', () => clientSocket.destroy())
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      const initial = head.length > 0 ? head : await firstChunk(clientSocket)
      if (!initial) return
      // Node's fetch tunnels plain HTTP through CONNECT as well, so the tunnel
      // carries either TLS or a plain HTTP request. The first byte tells them
      // apart: 0x16 is a TLS handshake record.
      if (initial[0] !== 0x16) {
        clientSocket.pause()
        clientSocket.unshift(initial)
        target.protocol = 'http:'
        ;(clientSocket as Socket & { hobworkTarget?: Target }).hobworkTarget = target
        clientSocket.on('error', () => clientSocket.destroy())
        clientSocket.on('close', () => clientSocket.destroy())
        mitmServer.emit('connection', clientSocket)
        clientSocket.resume()
        return
      }
      const context = await contextFor(target.hostname)
      const duplex = socketDuplex(clientSocket, initial)
      clientSocket.resume()
      const tlsSocket = new TLSSocket(duplex, {
        isServer: true,
        secureContext: context,
        ALPNProtocols: ['http/1.1'],
      })
      ;(tlsSocket as Socket & { hobworkTarget?: Target }).hobworkTarget = target
      tlsSocket.on('error', () => {
        clientSocket.destroy()
      })
      tlsSocket.on('close', () => clientSocket.destroy())
      mitmServer.emit('connection', tlsSocket)
    })().catch(() => clientSocket.destroy())
  })

  await new Promise<void>((resolveListen, reject) => {
    proxyServer.once('error', reject)
    proxyServer.listen(proxySocketPath, () => resolveListen())
  })
  const dnsServer = await startDnsServer(dnsSocketPath, resolve)

  return {
    dir,
    proxySocketPath,
    dnsSocketPath,
    ingressSocketPath,
    async close() {
      await new Promise<void>((resolveClose) => {
        proxyServer.close(() => resolveClose())
        proxyServer.closeAllConnections?.()
      })
      await dnsServer.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
