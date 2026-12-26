import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders } from 'node:http'

// Where the host reaches a runtime entrypoint. VM ingress is TCP today;
// container and Wasm backends can provide a Unix socket without changing the
// host runtime or the guest env contract (HOBWORK_SOCKET).
export type RuntimeTransport = { kind: 'tcp'; url: string } | { kind: 'unix'; socketPath: string }

export function tcpTransport(url: string): RuntimeTransport {
  return { kind: 'tcp', url }
}

export function unixTransport(socketPath: string): RuntimeTransport {
  return { kind: 'unix', socketPath }
}

type HeaderInit = Headers | [string, string][] | Record<string, string>

function normalizeHeaders(headers: HeaderInit | undefined): Record<string, string> {
  if (!headers) return {}
  if (headers instanceof Headers) return Object.fromEntries(headers.entries())
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)]))
}

function requestOptions(
  transport: RuntimeTransport,
  path: string,
  method: string,
  headers: Record<string, string>,
) {
  if (transport.kind === 'unix') {
    return { socketPath: transport.socketPath, path, method, headers }
  }
  const base = new URL(transport.url)
  const url = new URL(path, `${base.protocol}//${base.host}${base.pathname.endsWith('/') ? base.pathname.slice(0, -1) : base.pathname}`)
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method,
    headers,
  }
}

// Starts a request to the runtime entrypoint. Callers attach response/error
// handlers; this is what lets app-mode proxying stream both ways and still
// work over either TCP or a Unix socket.
export function requestTransport(
  transport: RuntimeTransport,
  options: {
    path: string
    method: string
    headers?: Record<string, string>
    signal?: AbortSignal
  },
): ClientRequest {
  const req = httpRequest(requestOptions(transport, options.path, options.method, options.headers ?? {}))
  if (options.signal) {
    const abort = () => {
      const reason: unknown = options.signal!.reason
      req.destroy(reason instanceof Error || (reason && typeof reason === 'object' && 'name' in reason) ? (reason as Error) : new Error('Aborted'))
    }
    if (options.signal.aborted) abort()
    else options.signal.addEventListener('abort', abort, { once: true })
    req.on('close', () => options.signal?.removeEventListener('abort', abort))
  }
  return req
}

// Fetch-style request used for readiness checks and handler invocation results.
export async function transportFetch(
  transport: RuntimeTransport,
  path: string,
  init: { method?: string; headers?: HeaderInit; body?: string | Uint8Array; signal?: AbortSignal } = {},
): Promise<Response> {
  const method = init.method ?? 'GET'
  const headers = normalizeHeaders(init.headers)
  let body: Buffer | undefined
  if (init.body !== undefined) {
    body = typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(init.body)
    headers['content-length'] = String(body.length)
  }
  return new Promise<Response>((resolve, reject) => {
    const req = requestTransport(transport, { path, method, headers, ...(init.signal ? { signal: init.signal } : {}) })
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const status = res.statusCode ?? 502
        const responseHeaders: [string, string][] = []
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue
          if (Array.isArray(value)) for (const item of value) responseHeaders.push([name, item])
          else responseHeaders.push([name, value])
        }
        const empty = status === 204 || status === 304 || status < 200
        resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: responseHeaders }))
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

export function incomingHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    out[name] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}
