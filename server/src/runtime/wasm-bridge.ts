// Host-side HTTP policy bridge for the Wasm runtime sidecar.
//
// The sidecar's `wasi:http/outgoing-handler` hook sends every guest outgoing
// request here over a Unix socket as ordinary HTTP: target URL in
// `x-hobwork-target-url`, target method/headers/body preserved. This module
// applies the same shared `SandboxPolicy` as the VM and container backends
// (egress/private/port rules, blocked reporting, secret placeholder guard and
// HTTPS-only filling, hobwork.internal, interceptor), pins DNS to an allowed
// address, and makes the real TLS connection. Requests and response bodies
// stream; request bodies are bounded.
import { timingSafeEqual } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs'
import { rootCertificates } from 'node:tls'
import { dirname } from 'node:path'
import type { SandboxPolicy } from '../sandbox/policy.ts'
import { INTERNAL_HOST } from '../sandbox/sandbox.ts'

export const MAX_BRIDGE_REQUEST_BODY_BYTES = 64 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 5 * 60 * 1000
const TARGET_HEADER = 'x-hobwork-target-url'
const TOKEN_HEADER = 'x-hobwork-bridge-token'
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'transfer-encoding', 'upgrade', 'te', 'trailer'])

export type WasmBridgeOptions = {
  policy: SandboxPolicy
  socketPath: string
  token: string
  // Test seams. Production resolves with dns.lookup and checks addresses with
  // SandboxPolicy.allowsAddress.
  resolve?: (hostname: string) => Promise<string[]>
  checkAddress?: (hostname: string, ip: string, port: number) => boolean
  extraCa?: string
  maxBodyBytes?: number
}

export type WasmBridge = { close(): Promise<void> }

type Target = { hostname: string; port: number; protocol: 'http:' | 'https:' }

async function defaultResolve(hostname: string): Promise<string[]> {
  if (isIP(hostname)) return [hostname]
  const found = await dns.lookup(hostname, { all: true, verbatim: true })
  return found.map((entry) => entry.address)
}

function targetPort(url: URL): number {
  return Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
}

function tokenMatches(header: string | string[] | undefined, token: string): boolean {
  const given = Buffer.from(Array.isArray(header) ? (header[0] ?? '') : (header ?? ''))
  const expected = Buffer.from(token)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === 'host' || lower === 'content-length' || lower.startsWith('x-hobwork-')) continue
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
      resolve()
      return
    }
    const reader = response.body.getReader()
    const pump = async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!res.write(Buffer.from(value))) await new Promise<void>((resolveDrain) => res.once('drain', resolveDrain))
        }
        res.end()
        resolve()
      } catch (err) {
        res.destroy(err instanceof Error ? err : undefined)
        reject(err)
      }
    }
    void pump()
  })
}

function sendJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.destroy()
  const body = Buffer.from(JSON.stringify({ error: message }))
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') {
    req.resume()
    return undefined
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`request body is larger than ${Math.floor(maxBytes / 1024 / 1024)}MB`)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error(`request body is larger than ${Math.floor(maxBytes / 1024 / 1024)}MB`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export async function startWasmBridge(options: WasmBridgeOptions): Promise<WasmBridge> {
  const { policy, socketPath, token } = options
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BRIDGE_REQUEST_BODY_BYTES
  const resolve = options.resolve ?? defaultResolve
  const checkAddress =
    options.checkAddress ?? ((hostname: string, ip: string, port: number) => policy.allowsAddress(hostname, ip, port))

  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
  if (existsSync(socketPath)) unlinkSync(socketPath)

  async function checkedAddresses(target: Target): Promise<string[] | undefined> {
    let addresses: string[]
    try {
      addresses = await resolve(target.hostname)
    } catch (err) {
      throw new Error(`Could not resolve ${target.hostname}: ${(err as Error).message}`)
    }
    const allowed = addresses.filter((address) => checkAddress(target.hostname, address, target.port))
    return allowed.length ? allowed : undefined
  }

  async function forward(
    res: ServerResponse,
    target: Target,
    method: string,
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
      if (HOP_BY_HOP.has(lower) || lower === 'host' || lower === 'content-length') continue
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
          method,
          hostname: target.hostname,
          port: target.port,
          path: `${url.pathname}${url.search}`,
          headers,
          timeout: UPSTREAM_TIMEOUT_MS,
          lookup: (_hostname, lookupOptions, callback) => {
            if (lookupOptions && typeof lookupOptions === 'object' && 'all' in lookupOptions && lookupOptions.all) {
              ;(callback as unknown as (err: null, addresses: { address: string; family: number }[]) => void)(null, [
                { address, family },
              ])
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
      if (body && body.length) outgoing.write(body)
      outgoing.end()
    })
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== '/fetch') {
      req.resume()
      return sendJsonError(res, 404, 'not found')
    }
    if (!tokenMatches(req.headers[TOKEN_HEADER], token)) {
      req.resume()
      return sendJsonError(res, 401, 'unauthorized')
    }
    const rawTarget = req.headers[TARGET_HEADER]
    if (typeof rawTarget !== 'string' || !rawTarget) {
      req.resume()
      return sendJsonError(res, 400, `missing ${TARGET_HEADER}`)
    }
    let url: URL
    try {
      url = new URL(rawTarget)
    } catch {
      req.resume()
      return sendJsonError(res, 400, 'invalid target URL')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      req.resume()
      return sendJsonError(res, 400, 'only http and https URLs are allowed')
    }
    const target: Target = {
      hostname: url.hostname,
      port: targetPort(url),
      protocol: url.protocol,
    }
    if (!policy.allowsHost(target.hostname, target.port)) {
      req.resume()
      return sendJsonError(
        res,
        403,
        `Blocked by Hobwork: ${target.hostname}:${target.port} is not in the egress allowlist`,
      )
    }
    let body: Buffer | undefined
    try {
      body = await readBody(req, maxBodyBytes)
    } catch (err) {
      req.resume()
      return sendJsonError(res, 413, (err as Error).message)
    }
    const method = req.method ?? 'POST'
    const request = new Request(url, {
      method,
      headers: requestHeaders(req),
      body: body && method !== 'GET' && method !== 'HEAD' ? new Uint8Array(body) : undefined,
    })
    const handled = await policy.beforeRequest(request)
    if (handled) {
      await writeWebResponse(res, handled)
      return
    }
    if (target.hostname === INTERNAL_HOST) {
      return sendJsonError(res, 502, 'hobwork.internal is not available in this runtime')
    }
    let addresses: string[] | undefined
    try {
      addresses = await checkedAddresses(target)
    } catch (err) {
      return sendJsonError(res, 502, (err as Error).message)
    }
    if (!addresses) {
      return sendJsonError(
        res,
        403,
        `Blocked by Hobwork: ${target.hostname}:${target.port} resolves to a private address`,
      )
    }
    await forward(res, target, method, request, body, addresses)
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      sendJsonError(res, 500, (err as Error).message)
    })
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolveListen())
  })

  let closed = false
  return {
    async close() {
      if (closed) return
      closed = true
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
      try {
        unlinkSync(socketPath)
      } catch {
        // Already gone.
      }
    },
  }
}

export function removeBridgeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}
