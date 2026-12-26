// Browser/WebAssembly-safe handler runtime.
//
// This is the same invoke protocol and ctx surface as runner.ts, but it only
// uses Web-standard globals: Request/Response, fetch, streams, timers, TextEncoder
// and base64. No node:http, async_hooks, crypto, fs, path, util, Buffer or
// process. wasm-entry.ts adapts it to wasi:http/incoming-handler.
import type { Context, Handler, Invocation, LogLevel, Logger } from '../index.ts'
import { base64ToBytes, bytesToBase64, concatBytes } from './base64.ts'
import { createBrowserClient } from './browser-client.ts'
import { createDbClient } from './db-client.ts'
import { createDeviceClient } from './device-client.ts'
import { createFetchSenders } from './fetch-senders.ts'
import { createFilesClient } from './files-client.ts'
import { createHaClient } from './ha-client.ts'
import { createHostClient, type HostClient } from './host-client.ts'
import { createMailClient } from './mail-client.ts'
import {
  MAX_RESPONSE_BODY_BYTES,
  RUNNER_PROTOCOL_VERSION,
  type InvokeRequest,
  type InvokeResult,
  type SerializedError,
  type SerializedRequest,
  type SerializedResponse,
} from './protocol.ts'

const MAX_BODY_BYTES = 10 * 1024 * 1024
const DROPPED_RESPONSE_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection'])
const CONSOLE_LEVELS: Record<string, LogLevel> = {
  debug: 'debug',
  trace: 'debug',
  log: 'info',
  info: 'info',
  warn: 'warn',
  error: 'error',
}
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type WasmRunnerConfig = {
  handlers: string[]
  secrets: Record<string, string>
  protocolVersion: number
}

export type WasmRunner = {
  handle(request: Request): Promise<Response>
  installConsole(): void
  flush(): Promise<void>
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return value.toString()
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  if (value === null) return 'null'
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

// Small util.format-like helper; handler logs read the same as in the VM runner
// for the common cases.
export function formatMessage(...args: unknown[]): string {
  if (args.length === 0) return ''
  const first = args[0]
  if (typeof first !== 'string') return args.map(describeValue).join(' ')
  let index = 1
  let out = ''
  for (let i = 0; i < first.length; i++) {
    const ch = first[i]!
    if (ch !== '%') {
      out += ch
      continue
    }
    const next = first[i + 1]
    if (next === '%') {
      out += '%'
      i++
      continue
    }
    if (next === undefined || index >= args.length) {
      out += ch
      continue
    }
    if (next === 's') {
      out += describeValue(args[index++])
      i++
    } else if (next === 'd' || next === 'i' || next === 'f') {
      const value = args[index++]
      const number = typeof value === 'bigint' ? Number(value) : Number(value)
      out += Number.isNaN(number) ? 'NaN' : String(next === 'f' ? number : Math.trunc(number))
      i++
    } else if (next === 'j') {
      const value = args[index++]
      try {
        out += JSON.stringify(value)
      } catch {
        out += '[Circular]'
      }
      i++
    } else if (next === 'o' || next === 'O') {
      out += describeValue(args[index++])
      i++
    } else {
      out += ch
    }
  }
  while (index < args.length) out += ` ${describeValue(args[index++])}`
  return out
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) return { name: err.name, message: err.message, stack: err.stack }
  return { name: 'Error', message: `Non-error thrown: ${describeValue(err)}` }
}

function toRequest(serialized: SerializedRequest): Request {
  const method = serialized.method.toUpperCase()
  const body = serialized.body && method !== 'GET' && method !== 'HEAD' ? base64ToBytes(serialized.body) : undefined
  return new Request(serialized.url, { method, headers: serialized.headers, body })
}

async function readLimited(response: Response): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  if (response.body) {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error(`The response body is larger than ${MAX_RESPONSE_BODY_BYTES / 1024 / 1024}MB`)
      }
      chunks.push(value)
    }
  }
  return concatBytes(chunks, size)
}

async function toSerializedResponse(value: unknown): Promise<SerializedResponse> {
  if (value instanceof Response) {
    const headers = [...value.headers].filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name))
    const body = bytesToBase64(await readLimited(value))
    return { status: value.status, headers, body }
  }
  if (value === undefined) return { status: 204, headers: [], body: '' }
  return {
    status: 200,
    headers: [['content-type', 'application/json']],
    body: bytesToBase64(encoder.encode(JSON.stringify(value))),
  }
}

function parseConfig(request: Request, handlers: Record<string, unknown>): WasmRunnerConfig {
  const raw = request.headers.get('x-hobwork-config')
  if (raw) {
    try {
      const parsed = JSON.parse(decoder.decode(base64ToBytes(raw))) as Partial<WasmRunnerConfig>
      return {
        handlers: Array.isArray(parsed.handlers) ? parsed.handlers.filter((name): name is string => typeof name === 'string') : [],
        secrets: parsed.secrets && typeof parsed.secrets === 'object' ? parsed.secrets : {},
        protocolVersion: typeof parsed.protocolVersion === 'number' ? parsed.protocolVersion : RUNNER_PROTOCOL_VERSION,
      }
    } catch {
      // Fall through to the defaults below; the request still works if the
      // header is malformed or missing (for example in app-mode components).
    }
  }
  return { handlers: Object.keys(handlers), secrets: {}, protocolVersion: RUNNER_PROTOCOL_VERSION }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function createWasmRunner(options: {
  handlers: Record<string, unknown>
  internalUrl?: string
  fetchImpl?: typeof fetch
}): WasmRunner {
  const handlers = options.handlers
  const internalUrl = options.internalUrl ?? 'http://hobwork.internal'
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const current: { invocation?: Invocation } = {}
  const client: HostClient = createHostClient(internalUrl, fetchImpl)
  const senders = createFetchSenders(internalUrl, fetchImpl, () => current.invocation?.id)
  const db = createDbClient(senders.db)
  const ha = createHaClient(senders.ha)
  const devices = createDeviceClient(senders.device)
  const files = createFilesClient(internalUrl, fetchImpl)
  const mail = createMailClient(senders.mail)

  function installConsole(): void {
    const original = {
      debug: console.debug,
      trace: console.trace,
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
    } as unknown as Record<string, (...args: unknown[]) => void>
    for (const [method, level] of Object.entries(CONSOLE_LEVELS)) {
      ;(console as unknown as Record<string, (...args: unknown[]) => void>)[method] = (...args: unknown[]) => {
        const invocation = current.invocation
        if (invocation) client.log(invocation.id, level, formatMessage(...args))
        // Top-level/module-scope output has no invocation to attach to and may
        // run at componentize/Wizer time, so it goes to the engine's console.
        else original[method]?.apply(console, args)
      }
    }
  }

  async function invoke(message: InvokeRequest, config: WasmRunnerConfig): Promise<InvokeResult> {
    if (
      message.protocolVersion !== undefined &&
      (!Number.isInteger(message.protocolVersion) || message.protocolVersion > RUNNER_PROTOCOL_VERSION)
    ) {
      return {
        ok: false,
        error: {
          name: 'ProtocolError',
          message: `Unsupported invoke protocol version ${String(message.protocolVersion)}; this runner supports up to ${RUNNER_PROTOCOL_VERSION}`,
        },
      }
    }
    const { invocation } = message
    const log = Object.fromEntries(
      (['debug', 'info', 'warn', 'error'] as const).map((level) => [
        level,
        (...args: unknown[]) => client.log(invocation.id, level, formatMessage(...args)),
      ]),
    ) as Logger
    const secrets = Object.freeze({ ...config.secrets })
    const browser = createBrowserClient(senders.browser, secrets)
    current.invocation = invocation
    try {
      const handler = handlers[message.handler]
      if (typeof handler !== 'function') {
        throw new Error(`${message.handler} is not part of this Wasm build or does not default-export a handler function`)
      }
      const ctx: Context = {
        invocation,
        request: message.request ? toRequest(message.request) : undefined,
        params: message.params ?? {},
        caller: message.caller ?? null,
        payload: message.payload,
        fetch: fetchImpl,
        log,
        db,
        files,
        ha,
        browser,
        mail,
        device: devices.device,
        devices: devices.devices,
        people: devices.people,
        person: devices.person,
        notifications: devices.notifications,
        liveActivities: devices.liveActivities,
        secrets,
      }
      const value = await (handler as Handler)(ctx)
      return { ok: true, response: await toSerializedResponse(value) }
    } catch (err) {
      return { ok: false, error: serializeError(err) }
    } finally {
      current.invocation = undefined
      await client.flush()
    }
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/ready') {
      const config = parseConfig(request, handlers)
      const missing = config.handlers.filter((name) => typeof handlers[name] !== 'function')
      if (missing.length) {
        return jsonResponse(
          { ok: false, error: `${missing[0]} is not part of this Wasm build or does not default-export a handler function` },
          500,
        )
      }
      return jsonResponse({ ok: true, protocolVersion: RUNNER_PROTOCOL_VERSION })
    }
    if (request.method === 'POST' && url.pathname === '/invoke') {
      const config = parseConfig(request, handlers)
      let text: string
      try {
        const bytes = new Uint8Array(await request.arrayBuffer())
        if (bytes.byteLength > MAX_BODY_BYTES) throw new Error('Request body too large')
        text = decoder.decode(bytes)
      } catch (err) {
        return jsonResponse({ ok: false, error: serializeError(err) }, 400)
      }
      let message: InvokeRequest
      try {
        message = JSON.parse(text) as InvokeRequest
      } catch (err) {
        return jsonResponse({ ok: false, error: serializeError(err) }, 400)
      }
      return jsonResponse(await invoke(message, config))
    }
    return jsonResponse({ error: 'not found' }, 404)
  }

  return { handle, installConsole, flush: () => client.flush() }
}
