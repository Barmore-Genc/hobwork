// Wasm component entry for TypeScript/JavaScript hobs.
//
// Vite bundles this module (with every handler from hobwork.json) into one ES
// module, then componentize-js compiles it to a wasi:http/proxy component. The
// component receives ordinary Web-standard Request/Response objects via the
// low-level wasi:http/types bindings below and delegates invoke handling to
// wasm-runner.ts.
import { Fields, IncomingRequest, OutgoingBody, OutgoingResponse, ResponseOutparam } from 'wasi:http/types@0.2.12'
import { handlers } from 'virtual:hobwork-handlers'
import { createWasmRunner } from './wasm-runner.ts'

const runner = createWasmRunner({ handlers })
runner.installConsole()

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const disposeSymbol = (Symbol as unknown as { dispose?: symbol }).dispose ?? Symbol.for('dispose')

function dispose(resource: object | undefined): void {
  if (!resource) return
  const method = (resource as Record<symbol, (() => void) | undefined>)[disposeSymbol]
  try {
    method?.call(resource)
  } catch {
    // Dropping a child resource that was already consumed is harmless here.
  }
}
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
])

function methodText(method: ReturnType<IncomingRequest['method']>): string {
  return method.tag === 'other' ? method.val : method.tag.toUpperCase()
}

function schemeText(scheme: ReturnType<IncomingRequest['scheme']>): string {
  if (!scheme) return 'http'
  if (scheme.tag === 'HTTP') return 'http'
  if (scheme.tag === 'HTTPS') return 'https'
  return scheme.val
}

function isClosedStream(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const value = err as { payload?: { tag?: string } | string; tag?: string }
  if (value.tag === 'closed') return true
  if (value.payload === 'closed') return true
  return typeof value.payload === 'object' && value.payload?.tag === 'closed'
}

function streamErrorText(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err)
  const value = err as { payload?: { tag?: string; val?: unknown }; message?: string }
  if (value.message) return value.message
  if (value.payload && typeof value.payload === 'object' && 'val' in value.payload) {
    const inner = value.payload.val as { message?: string; toDebugString?: () => string } | undefined
    if (inner?.message) return inner.message
    if (typeof inner?.toDebugString === 'function') return inner.toDebugString()
  }
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

async function readIncomingBody(request: IncomingRequest, method: string): Promise<Uint8Array | undefined> {
  if (method === 'GET' || method === 'HEAD') return undefined
  let incoming
  try {
    incoming = request.consume()
  } catch {
    return undefined
  }
  const stream = incoming.stream()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      let chunk: Uint8Array
      try {
        chunk = stream.blockingRead(64n * 1024n)
      } catch (err) {
        if (isClosedStream(err)) break
        throw err
      }
      if (!chunk || chunk.byteLength === 0) break
      chunks.push(chunk)
      total += chunk.byteLength
      // The invoke request is bounded by the host; this keeps a malformed direct
      // guest invocation from allocating without limit.
      if (total > 16 * 1024 * 1024) throw new Error('Request body is larger than 16MB')
    }
  } finally {
    dispose(stream)
    dispose(incoming)
  }
  if (!total) return undefined
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

async function toIncomingRequest(request: IncomingRequest): Promise<Request> {
  const method = methodText(request.method())
  const headers = new Headers()
  const requestHeaders = request.headers()
  try {
    for (const [name, value] of requestHeaders.entries()) {
      headers.append(name, decoder.decode(value))
    }
  } finally {
    dispose(requestHeaders)
  }
  const scheme = schemeText(request.scheme())
  const authority = request.authority() ?? 'hobwork.internal'
  const path = request.pathWithQuery() ?? '/'
  const body = await readIncomingBody(request, method)
  return new Request(`${scheme}://${authority}${path}`, {
    method,
    headers,
    ...(body ? { body } : {}),
  })
}

async function sendResponse(responseOut: ResponseOutparam, response: Response): Promise<void> {
  const fields = new Fields()
  for (const [name, value] of response.headers) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === 'content-length') continue
    // An invalid header from a handler response fails the guest response the
    // same way it would in Node's fetch; skip individually so one bad header
    // does not lose the rest of the response.
    try {
      fields.append(lower, encoder.encode(value))
    } catch {
      // Invalid header syntax.
    }
  }
  const outgoing = new OutgoingResponse(fields)
  outgoing.setStatusCode(response.status)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const hasBody = bytes.byteLength > 0 && response.status !== 204 && response.status !== 304 && response.status >= 200
  if (!hasBody) {
    ResponseOutparam.set(responseOut, { tag: 'ok', val: outgoing })
    return
  }
  // The body and its write stream must be taken from the outgoing response
  // before response-outparam.set consumes the response resource. Dropping the
  // output stream before finish is what lets wasmtime observe the finish
  // message instead of aborting with a protocol error.
  const body = outgoing.body()
  const stream = body.write()
  ResponseOutparam.set(responseOut, { tag: 'ok', val: outgoing })
  try {
    // WASI specifies blocking-write-and-flush writes up to 4096 bytes; larger
    // calls hang in the component runtime instead of flushing.
    const chunkSize = 4096
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      stream.blockingWriteAndFlush(bytes.subarray(offset, offset + chunkSize))
    }
  } finally {
    dispose(stream)
  }
  OutgoingBody.finish(body, undefined)
}

export const incomingHandler = {
  async handle(request: IncomingRequest, responseOut: ResponseOutparam): Promise<void> {
    try {
      const webRequest = await toIncomingRequest(request)
      const response = await runner.handle(webRequest)
      await sendResponse(responseOut, response)
    } catch (err) {
      const message = streamErrorText(err)
      ResponseOutparam.set(responseOut, {
        tag: 'err',
        val: { tag: 'internal-error', val: message },
      })
    }
  },
}
