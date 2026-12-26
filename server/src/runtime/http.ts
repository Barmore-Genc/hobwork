import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Caller } from '../../../packages/sdk/src/people.ts'
import type { SerializedRequest, SerializedResponse } from '../../../packages/sdk/src/runner/protocol.ts'
import type { Host } from '../host.ts'
import { getProjectOrRenamed, ProjectError } from '../projects.ts'
import { matchRoute } from './routes.ts'
import type { InvokeOutcome, Runtime } from './runtime.ts'
import { LEGACY_HOOKS_PREFIX } from './webhooks.ts'

export const PROJECT_PREFIX = '/p/'

const MAX_BODY_BYTES = 10 * 1024 * 1024

// Headers that authenticate the caller to Hobwork. The handler never sees them.
const PRIVATE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization'])
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade'])

// Decides who may call a project's routes on the Hobwork origin: agents with a
// bearer token. People call them from the project UI on its app origin.
export type RouteAuthorizer = (req: IncomingMessage, project: string) => 'allowed' | 'unauthenticated' | 'forbidden'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

async function serialize(req: IncomingMessage, url: string): Promise<SerializedRequest> {
  const headers: [string, string][] = []
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!.toLowerCase()
    if (!PRIVATE_HEADERS.has(name) && !HOP_BY_HOP.has(name)) headers.push([name, req.rawHeaders[i + 1]!])
  }
  const body = await readBody(req)
  return { method: req.method ?? 'GET', url, headers, ...(body.length ? { body: body.toString('base64') } : {}) }
}

// Handler output on the Hobwork origin is untrusted: agent-written code may
// reflect input into HTML. `sandbox` gives the page an opaque origin, so its
// script cannot call /api with the user's session, and cookies cannot be set.
const SANDBOXED_HEADERS = {
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
}

async function invokeAndRespond(
  res: ServerResponse,
  runtime: Runtime,
  project: string,
  input: Parameters<Runtime['invoke']>[1],
  extraHeaders: Record<string, string> = {},
  sandboxed = false,
): Promise<void> {
  const outcome = await runtime.invoke(project, input)
  if (!outcome.ok) {
    const unavailable = outcome.error.name === 'RuntimeUnavailable'
    return sendJson(
      res,
      unavailable ? 503 : 500,
      { error: unavailable ? outcome.error.message : 'The handler failed', invocation: outcome.invocationId },
      { ...extraHeaders, 'x-hobwork-invocation': String(outcome.invocationId) },
    )
  }
  const { status, headers, body } = outcome.response
  const out: Record<string, string | string[]> = { ...extraHeaders }
  for (const [name, value] of headers) {
    if (HOP_BY_HOP.has(name)) continue
    if (sandboxed && (name.toLowerCase() === 'set-cookie' || name.toLowerCase() in SANDBOXED_HEADERS)) continue
    const existing = out[name]
    out[name] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value]
  }
  if (sandboxed) Object.assign(out, SANDBOXED_HEADERS)
  out['x-hobwork-invocation'] = String(outcome.invocationId)
  res.writeHead(status, out)
  res.end(Buffer.from(body, 'base64'))
}

// Answers a request for one of the project's routes. `path` is the part after
// /api, without the query string; `url` is what the handler sees.
export async function serveRoute(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: Runtime,
  options: {
    project: string
    branch?: string
    path: string
    url: string
    headers?: Record<string, string>
    sandboxed?: boolean
    // Who is signed in to the app, handed to the handler as ctx.caller.
    caller?: Caller
  },
): Promise<void> {
  const { project, branch, path, url, headers, sandboxed, caller } = options
  const { routes } = await runtime.route(project, branch)
  const match = matchRoute(routes, req.method ?? 'GET', path)
  if (!match) return sendJson(res, 404, { error: `No route for ${req.method} ${path}` }, headers)
  if ('methodNotAllowed' in match) {
    return sendJson(res, 405, { error: 'Method not allowed' }, { ...headers, allow: match.methodNotAllowed.join(', ') })
  }
  const request = await serialize(req, url)
  await invokeAndRespond(
    res,
    runtime,
    project,
    { kind: 'route', name: match.route.key, manual: false, branch, request, params: match.params, ...(caller ? { caller } : {}) },
    headers,
    sandboxed,
  )
}

// Runs a route of the deployed version for the host itself, such as a
// notification action someone tapped, as JSON. Throws when no route matches.
export async function callRoute(
  runtime: Runtime,
  project: string,
  options: { method: string; path: string; url: string; body?: unknown; caller?: Caller },
): Promise<InvokeOutcome> {
  const { routes } = await runtime.route(project)
  const pathname = options.path.split('?')[0]!
  const match = matchRoute(routes, options.method, pathname)
  if (!match || 'methodNotAllowed' in match) throw new Error(`The hob has no route for ${options.method} ${pathname}`)
  const json = options.body === undefined ? undefined : JSON.stringify(options.body)
  const request: SerializedRequest = {
    method: options.method,
    url: options.url,
    headers: json === undefined ? [] : [['content-type', 'application/json']],
    ...(json === undefined ? {} : { body: Buffer.from(json).toString('base64') }),
  }
  return runtime.invoke(project, {
    kind: 'route',
    name: match.route.key,
    manual: false,
    request,
    params: match.params,
    ...(options.caller ? { caller: options.caller } : {}),
  })
}

// A route's answer as JSON, or undefined when it is not JSON.
export function jsonBody(response: SerializedResponse): unknown {
  try {
    return JSON.parse(Buffer.from(response.body, 'base64').toString('utf8'))
  } catch {
    return undefined
  }
}

// Calls a webhook whose token the caller has already checked. The response is
// sandboxed like a route response on the Hobwork origin: the webhook is not the
// hob's UI, so its output must not run as the app.
export async function serveWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: Runtime,
  options: { project: string; branch?: string; name: string; url: string },
): Promise<void> {
  const { project, branch, name, url } = options
  if (!(await runtime.webhookExists(project, name, branch))) return sendJson(res, 404, { error: 'not found' })
  const request = await serialize(req, url)
  await invokeAndRespond(res, runtime, project, { kind: 'webhook', name, manual: false, branch, request }, {}, true)
}

export function sendRuntimeError(res: ServerResponse, err: unknown) {
  if (res.headersSent) return void res.destroy()
  if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message })
  if (err instanceof ProjectError) return sendJson(res, 404, { error: err.message })
  console.error('Runtime HTTP request failed', err)
  sendJson(res, 500, { error: 'Internal server error' })
}

function segmentsOf(pathname: string, prefix: string): string[] {
  return pathname.slice(prefix.length).split('/')
}

// Serves project routes for agents (/p/<project>/api/...), sends old project
// UI links (/p/<project>/...) to the project's app origin and refuses the old
// webhook URLs. Returns false for other paths.
export function createRuntimeHttp(
  host: Host,
  runtime: Runtime,
  options: {
    authorizeRoute: RouteAuthorizer
    appOrigin: (project: string) => string | undefined
  },
) {
  async function handleProject(req: IncomingMessage, res: ServerResponse, pathname: string, search: string) {
    const [name = '', api, ...rest] = segmentsOf(pathname, PROJECT_PREFIX)
    const project = getProjectOrRenamed(host, name)?.name
    if (!project) return sendJson(res, 404, { error: 'not found' })
    if (api !== 'api') {
      const origin = options.appOrigin(project)
      if (!origin || (req.method !== 'GET' && req.method !== 'HEAD')) return sendJson(res, 404, { error: 'not found' })
      res.writeHead(302, { location: `${origin}/${[api ?? '', ...rest].join('/')}${search}`, 'cache-control': 'no-store' })
      return void res.end()
    }
    const authorized = options.authorizeRoute(req, project)
    if (authorized === 'forbidden') {
      return sendJson(res, 403, { error: 'This agent token has no access to this hob, or can only send GET requests' })
    }
    if (authorized === 'unauthenticated') {
      return sendJson(res, 401, { error: 'Send an agent token as "Authorization: Bearer <token>"' }, {
        'www-authenticate': 'Bearer realm="Hobwork"',
      })
    }
    if ((await runtime.mode(project)) === 'app') {
      await runtime.proxyApp(project, undefined, req, res, {
        path: `/api/${rest.join('/')}${search}`,
        sandboxed: true,
      })
      return
    }
    const url = `http://${req.headers.host ?? 'localhost'}${pathname}${search}`
    await serveRoute(req, res, runtime, { project, path: `/${rest.join('/')}`, url, sandboxed: true })
  }

  // Webhook tokens still work, but at the hob's app origin. The old URL differs
  // from the new one in host and path only, so the answer says how to rewrite it.
  const warned = new Set<string>()
  function handleLegacyWebhook(res: ServerResponse, pathname: string) {
    const [target = '', name = ''] = segmentsOf(pathname, LEGACY_HOOKS_PREFIX)
    const key = `${target}/${name}`
    if (warned.size < 1000 && !warned.has(key)) {
      warned.add(key)
      console.warn(`A request to the old webhook URL /hooks/${key}/... was refused. Webhooks are called at the hob's app address now.`)
    }
    sendJson(res, 410, {
      error:
        "Webhooks are no longer called on the Hobwork address. Call the same token at the hob's app address instead: <app origin of the hob>/_hobwork/hooks/<webhook>/<token>, for example https://<hob>.<apps host>/_hobwork/hooks/<webhook>/<token>. Hobwork shows the full URL when you create a new token.",
    })
  }

  return (req: IncomingMessage, res: ServerResponse, pathname: string, search: string): boolean => {
    if (pathname.startsWith(LEGACY_HOOKS_PREFIX)) {
      handleLegacyWebhook(res, pathname)
      return true
    }
    if (!pathname.startsWith(PROJECT_PREFIX)) return false
    handleProject(req, res, pathname, search).catch((err: unknown) => sendRuntimeError(res, err))
    return true
  }
}
