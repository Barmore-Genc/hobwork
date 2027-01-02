// The hobwork-wasm command: runs a Wasm hob's component locally for quick
// checks in a checkout, without a Hobwork host. It compiles and serves the
// component with the project's @bytecodealliance/jco, and gives the component
// a local internal API for ctx.log, ctx.db and ctx.files.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection, createServer as createNetServer } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseTree, printParseErrorCode } from 'jsonc-parser'
import { startInternalServer } from './internal.js'

const USAGE = `Usage: hobwork-wasm <command> [options]

  build                         build the hob (pnpm run build, or hobwork.json scripts.build)
  serve [component.wasm]        run the Wasm component locally over HTTP
        [--port N] [--host H] [--state-dir DIR]
  invoke <handler> [options]    invoke one handler in the component
        --component PATH        component file (default from hobwork.json or dist/*.wasm)
        --method GET|POST...    request method (default from the hobwork.json entry)
        --url PATH|URL          request URL (default the entry's route path)
        --param name=value      route parameter (repeatable)
        --params JSON           route parameters as a JSON object
        --header 'Name: value'  request header (repeatable)
        --body TEXT             request body
        --body-file PATH        request body from a file
        --payload JSON          invocation payload (crons, triggers, webhooks)
        --kind route|cron|webhook|trigger
        --name NAME             invocation name (default from hobwork.json)
        --secret NAME=VALUE     ctx.secrets entry (repeatable; literal value)
        --json                  print the full InvokeResult JSON
        --state-dir DIR         local DB and files (default node_modules/.hobwork-wasm)
  help                          show this help

Local runs use the project's @bytecodealliance/jco (or the CLI's own copy) and
store ctx.db and ctx.files under the state directory. ctx.ha, ctx.browser,
ctx.device, ctx.mail, notifications, secret substitution and the host egress
policy are not emulated; ctx.fetch reaches the network directly.`

const HANDLER_KINDS = ['route', 'cron', 'webhook', 'trigger']
const VALUED = new Set([
  'port',
  'host',
  'state-dir',
  'component',
  'method',
  'url',
  'name',
  'kind',
  'params',
  'body',
  'body-file',
  'payload',
  'payload-file',
])
const MULTI = new Set(['param', 'header', 'secret'])
const FLAGS = new Set(['json', 'help'])

class UsageError extends Error {}

function position(text, offset) {
  const lines = text.slice(0, offset).split('\n')
  return `line ${lines.length} column ${lines.at(-1).length + 1}`
}

function valueOf(node) {
  if (node.type === 'array') return node.children.map(valueOf)
  if (node.type !== 'object') return node.value
  const object = {}
  for (const property of node.children) {
    const [key, value] = property.children
    Object.defineProperty(object, key.value, { value: valueOf(value), enumerable: true, writable: true, configurable: true })
  }
  return object
}

export function parseHobworkJson(text) {
  const errors = []
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: false })
  const error = errors[0]
  if (error) {
    const message = printParseErrorCode(error.error)
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
    throw new SyntaxError(`${message[0].toUpperCase()}${message.slice(1)} at ${position(text, error.offset)}`)
  }
  return valueOf(tree)
}

export function loadProjectConfig(cwd) {
  const file = join(cwd, 'hobwork.json')
  if (!existsSync(file)) return {}
  return parseHobworkJson(readFileSync(file, 'utf8'))
}

function entriesOf(config, kind) {
  const field = `${kind}s`
  const entries = config?.[field]
  return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {}
}

export function allHandlers(config) {
  const handlers = new Set()
  for (const kind of HANDLER_KINDS) {
    for (const entry of Object.values(entriesOf(config, kind))) {
      if (entry && typeof entry.handler === 'string') handlers.add(entry.handler)
    }
  }
  return [...handlers]
}

function withoutDotSlash(path) {
  return path.replace(/^\.\//, '')
}

export function findHandlerEntry(config, handler) {
  const normalized = withoutDotSlash(handler)
  for (const kind of HANDLER_KINDS) {
    for (const [name, entry] of Object.entries(entriesOf(config, kind))) {
      if (!entry || typeof entry.handler !== 'string') continue
      if (entry.handler === handler) return { kind, name, handler: entry.handler, entry }
      if (withoutDotSlash(entry.handler) === normalized) return { kind, name, handler: entry.handler, entry }
    }
  }
  return undefined
}

function wasmComponentsIn(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.toLowerCase().endsWith('.wasm'))
    .filter((entry) => {
      try {
        return lstatSync(join(dir, entry)).isFile()
      } catch {
        return false
      }
    })
    .sort()
}

export function resolveComponent(cwd, config, explicit) {
  const distDir = join(cwd, 'dist')
  if (explicit !== undefined) {
    const full = resolve(cwd, explicit)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) throw new Error(`Component not found: ${explicit}`)
    if (!stat.isFile()) throw new Error(`${explicit} is not a regular file`)
    if (!full.toLowerCase().endsWith('.wasm')) throw new Error(`${explicit} is not a .wasm component`)
    return full
  }
  const entrypoint = config?.entrypoint
  if (entrypoint !== undefined) {
    const value = Array.isArray(entrypoint) ? entrypoint[0] : entrypoint
    if (Array.isArray(entrypoint) && entrypoint.length !== 1) {
      throw new Error('A Wasm entrypoint must be a path to one .wasm component, not an argv command')
    }
    if (typeof value !== 'string') throw new Error('A Wasm entrypoint must be a path to one .wasm component')
    const original = value
    let clean = value.replace(/^\.\//, '')
    if (clean.startsWith('dist/')) clean = clean.slice('dist/'.length)
    const full = resolve(distDir, clean)
    const base = resolve(distDir)
    if (full !== base && !full.startsWith(`${base}${sep}`)) {
      throw new Error(`entrypoint "${original}" is outside the build`)
    }
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) throw new Error(`entrypoint "${original}" was not found in the build. Check "entrypoint" in hobwork.json or the build output`)
    if (!stat.isFile()) throw new Error(`entrypoint "${original}" is not a regular file in the build`)
    if (!clean.toLowerCase().endsWith('.wasm')) throw new Error(`entrypoint "${original}" is not a .wasm component`)
    return full
  }
  const found = wasmComponentsIn(distDir)
  if (found.length === 0) {
    throw new Error('The build has no .wasm component in dist/. A Wasm hob must build a WASI Preview 2 component (for example dist/handler.wasm)')
  }
  if (found.length > 1) {
    throw new Error(`The build has multiple .wasm components (${found.join(', ')}). Set "entrypoint" in hobwork.json to choose the one to run`)
  }
  return join(distDir, found[0])
}

function parseArgs(args) {
  const options = {}
  const multi = { param: [], header: [], secret: [] }
  const positionals = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (arg === '-h') {
      options.help = true
      continue
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const body = arg.slice(2)
    const equals = body.indexOf('=')
    const name = equals === -1 ? body : body.slice(0, equals)
    const inline = equals === -1 ? undefined : body.slice(equals + 1)
    if (FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} does not take a value`)
      options[name] = true
      continue
    }
    if (!VALUED.has(name) && !MULTI.has(name)) throw new UsageError(`Unknown option --${name}`)
    let value = inline
    if (value === undefined) {
      i++
      value = args[i]
      if (value === undefined) throw new UsageError(`--${name} needs a value`)
    }
    if (MULTI.has(name)) multi[name].push(value)
    else options[name] = value
  }
  return { options, multi, positionals }
}

function findInNodeModules(startDir, relativePath) {
  let dir = resolve(startDir)
  for (;;) {
    const candidate = join(dir, 'node_modules', relativePath)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export function findJco(cwd, env = process.env) {
  if (env.HOBWORK_JCO) {
    const explicit = resolve(cwd, env.HOBWORK_JCO)
    const stat = statSync(explicit, { throwIfNoEntry: false })
    const candidate = stat?.isDirectory() ? join(explicit, 'dist', 'jco.js') : explicit
    if (!existsSync(candidate)) throw new Error(`HOBWORK_JCO does not exist: ${candidate}`)
    return candidate
  }
  const inProject = findInNodeModules(cwd, '@bytecodealliance/jco/dist/jco.js')
  if (inProject) return inProject
  try {
    const api = createRequire(import.meta.url).resolve('@bytecodealliance/jco')
    const candidate = join(dirname(api), 'jco.js')
    if (existsSync(candidate)) return candidate
  } catch {
    // Fall through to the error below.
  }
  throw new Error(
    'Cannot find @bytecodealliance/jco. Run pnpm install in the hob checkout, or set HOBWORK_JCO to the path of @bytecodealliance/jco/dist/jco.js',
  )
}

function resolveStateDir(cwd, flag, env) {
  const raw = flag ?? env.HOBWORK_WASM_STATE_DIR ?? join('node_modules', '.hobwork-wasm')
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

function relativePath(cwd, path) {
  const rel = relative(cwd, path)
  return rel && !rel.startsWith('..') ? rel : path
}

function freePort(host) {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, host, () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolvePort(port))
    })
  })
}

function tryConnect(host, port) {
  return new Promise((resolveConnect) => {
    const socket = createConnection({ host, port })
    const done = (value) => {
      socket.removeAllListeners()
      socket.destroy()
      resolveConnect(value)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function waitForPort(host, port, exited, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const failure = exited()
    if (failure) throw failure
    if (await tryConnect(host, port)) return
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the local Wasm server on ${host}:${port}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
}

function signalGroup(child, signal) {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The group is already gone; fall through to signaling the child.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Already exited.
  }
}

// jco serve spawns the actual component process in the same process group, so
// the group has to stop too or the component keeps the internal API open.
function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    signalGroup(child, 'SIGTERM')
    return Promise.resolve()
  }
  return new Promise((resolveStop) => {
    const timer = setTimeout(() => signalGroup(child, 'SIGKILL'), 2000)
    child.once('exit', () => {
      clearTimeout(timer)
      signalGroup(child, 'SIGTERM')
      resolveStop()
    })
    signalGroup(child, 'SIGTERM')
  })
}

async function startJcoServe({ cwd, component, host, port, internalUrl, env, out, err, forward }) {
  const jco = findJco(cwd, env)
  const patch = fileURLToPath(new URL('./patch.js', import.meta.url))
  const imported = `--import=${pathToFileURL(patch).href}`
  const nodeOptions = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${imported}` : imported
  const child = spawn(process.execPath, [jco, 'serve', component, '--port', String(port), '--host', host], {
    cwd,
    env: { ...env, HOBWORK_WASM_INTERNAL_URL: internalUrl, NODE_OPTIONS: nodeOptions },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let exited = false
  let exitInfo
  let spawnError
  let stderrText = ''
  child.stdout.on('data', (chunk) => {
    if (forward) out.write(chunk)
  })
  child.stderr.on('data', (chunk) => {
    stderrText = (stderrText + chunk.toString('utf8')).slice(-64_000)
    if (forward) err.write(chunk)
  })
  child.on('error', (error) => {
    spawnError = error
    exited = true
  })
  child.on('exit', (code, signal) => {
    exited = true
    exitInfo = { code, signal }
  })
  const exitedCheck = () => {
    if (!exited) return undefined
    if (spawnError) return new Error(`Could not start jco: ${spawnError.message}`)
    const stillborn = `${exitInfo?.code ?? exitInfo?.signal ?? 'unknown code'}`
    return new Error(`jco serve exited before listening (${stillborn})${stderrText.trim() ? `:\n${stderrText.trim()}` : ''}`)
  }
  try {
    await waitForPort(host, port, exitedCheck)
  } catch (error) {
    await stopChild(child)
    throw error
  }
  return { child, close: () => stopChild(child) }
}

function postJson(host, port, path, bodyText, headers = {}) {
  return new Promise((resolvePost, reject) => {
    const req = httpRequest(
      {
        host,
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bodyText),
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolvePost({ status: res.statusCode ?? 502, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.setTimeout(300_000, () => req.destroy(new Error('The handler did not finish within 5 minutes')))
    req.on('error', reject)
    req.end(bodyText)
  })
}

function base64(value) {
  return Buffer.from(value, 'utf8').toString('base64')
}

function splitPair(value, separator, what, trimValue = true) {
  const index = value.indexOf(separator)
  if (index <= 0) throw new UsageError(`${what} needs the form name${separator}value`)
  const entry = value.slice(index + separator.length)
  return [value.slice(0, index).trim(), trimValue ? entry.trim() : entry]
}

function parseHeaders(values) {
  return values.map((value) => splitPair(value, ':', '--header'))
}

function parseSecrets(values) {
  return Object.fromEntries(values.map((value) => splitPair(value, '=', '--secret', false)))
}

function parseParams(options, multi) {
  const params = {}
  if (options.params !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(options.params)
    } catch (error) {
      throw new UsageError(`--params must be a JSON object: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError('--params must be a JSON object')
    for (const [key, value] of Object.entries(parsed)) params[key] = String(value)
  }
  for (const value of multi.param) {
    const [key, entry] = splitPair(value, '=', '--param')
    params[key] = entry
  }
  return params
}

function normalizeUrl(value) {
  if (/^https?:\/\//i.test(value)) return value
  return `http://hobwork.internal${value.startsWith('/') ? value : `/${value}`}`
}

function routePath(path, params) {
  return path.replace(/:([A-Za-z0-9_]+)/g, (match, name) => (name in params ? encodeURIComponent(params[name]) : match))
}

function buildInvokeRequest(cwd, config, handlerInput, options, multi) {
  const entry = findHandlerEntry(config, handlerInput)
  const handler = entry?.handler ?? handlerInput
  const params = parseParams(options, multi)
  const kind = options.kind ?? entry?.kind ?? 'route'
  if (!HANDLER_KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${HANDLER_KINDS.join(', ')}`)
  const name = options.name ?? entry?.name ?? handler

  let routeMethod
  let routeUrl
  if (entry?.kind === 'route') {
    const match = /^([A-Z]+)\s+(\S+)$/.exec(entry.name)
    if (match) {
      routeMethod = match[1]
      routeUrl = routePath(match[2], params)
    }
  }

  let body
  if (options.body !== undefined && options['body-file'] !== undefined) {
    throw new UsageError('Pass either --body or --body-file, not both')
  }
  if (options.body !== undefined) body = options.body
  if (options['body-file'] !== undefined) body = readFileSync(resolve(cwd, options['body-file']), 'utf8')

  const headers = parseHeaders(multi.header)
  const wantsRequest =
    options.url !== undefined ||
    options.method !== undefined ||
    options.body !== undefined ||
    options['body-file'] !== undefined ||
    multi.header.length > 0 ||
    entry?.kind === 'route'

  let request
  if (wantsRequest) {
    const method = (options.method ?? routeMethod ?? (body !== undefined ? 'POST' : 'GET')).toUpperCase()
    const url = options.url !== undefined ? normalizeUrl(options.url) : normalizeUrl(routeUrl ?? '/')
    request = { method, url, headers, ...(body !== undefined ? { body: base64(body) } : {}) }
  }

  let payload
  if (options.payload !== undefined) {
    try {
      payload = JSON.parse(options.payload)
    } catch (error) {
      throw new UsageError(`--payload must be JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (options['payload-file'] !== undefined) {
    if (payload !== undefined) throw new UsageError('Pass either --payload or --payload-file, not both')
    try {
      payload = JSON.parse(readFileSync(resolve(cwd, options['payload-file']), 'utf8'))
    } catch (error) {
      throw new UsageError(`--payload-file must be JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const secrets = parseSecrets(multi.secret)
  const configHeader =
    allHandlers(config).length > 0 || Object.keys(secrets).length > 0
      ? base64(
          JSON.stringify({
            handlers: allHandlers(config),
            secrets,
            protocolVersion: 1,
          }),
        )
      : undefined

  return {
    handler,
    configHeader,
    message: {
      protocolVersion: 1,
      invocation: { id: 1, kind, name, manual: true },
      handler,
      ...(request ? { request } : {}),
      params,
      ...(payload !== undefined ? { payload } : {}),
      caller: null,
    },
  }
}

function printResult(result, out, err) {
  if (!result.ok) {
    const failure = result.error ?? {}
    err.write(`${failure.name ?? 'Error'}: ${failure.message ?? 'The handler failed'}\n`)
    return 1
  }
  const response = result.response
  const bytes = Buffer.from(response?.body ?? '', 'base64')
  const contentType = (response?.headers ?? []).find(([name]) => String(name).toLowerCase() === 'content-type')?.[1] ?? ''
  if (/^application\/json\b/i.test(String(contentType))) {
    try {
      out.write(`${JSON.stringify(JSON.parse(bytes.toString('utf8')), null, 2)}\n`)
      return 0
    } catch {
      // Fall through to raw bytes.
    }
  }
  out.write(bytes)
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) out.write('\n')
  return 0
}

async function buildCommand(args, context) {
  if (args.includes('-h') || args.includes('--help')) {
    context.out.write(`${USAGE}\n`)
    return 0
  }
  if (args.length > 0) throw new UsageError('build takes no arguments')
  const config = loadProjectConfig(context.cwd)
  const override = config?.scripts?.build
  if (typeof override === 'string' && override.trim()) {
    const result = spawnSync(override, { cwd: context.cwd, env: context.env, stdio: 'inherit', shell: true })
    if (result.error) throw new Error(`Could not run the build command: ${result.error.message}`)
    return result.status ?? 1
  }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(context.cwd, 'package.json'), 'utf8'))
  } catch {
    pkg = undefined
  }
  if (!pkg?.scripts?.build) throw new Error('No build script found in hobwork.json scripts.build or package.json scripts.build')
  const result = spawnSync('pnpm', ['run', 'build'], { cwd: context.cwd, env: context.env, stdio: 'inherit' })
  if (result.error) throw new Error(`Could not run pnpm run build: ${result.error.message}`)
  return result.status ?? 1
}

async function serveCommand(args, context) {
  const { options, positionals } = parseArgs(args)
  if (options.help) {
    context.out.write(`${USAGE}\n`)
    return 0
  }
  if (positionals.length > 1) throw new UsageError('serve takes at most one component path')
  if (positionals[0] !== undefined && options.component !== undefined) {
    throw new UsageError('Pass the component path once, not both as an argument and with --component')
  }
  const host = options.host ?? '127.0.0.1'
  const port = options.port === undefined ? 8080 : Number(options.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a whole number from 0 to 65535')
  const config = loadProjectConfig(context.cwd)
  const component = resolveComponent(context.cwd, config, positionals[0] ?? options.component)
  const stateDir = resolveStateDir(context.cwd, options['state-dir'], context.env)
  const internal = await startInternalServer({
    projectDir: context.cwd,
    stateDir,
    log: (line) => context.err.write(`${line}\n`),
  })
  let server
  try {
    const actualPort = port === 0 ? await freePort(host) : port
    server = await startJcoServe({
      cwd: context.cwd,
      component,
      host,
      port: actualPort,
      internalUrl: internal.url,
      env: context.env,
      out: context.out,
      err: context.err,
      forward: true,
    })
    context.err.write(
      `Serving ${relativePath(context.cwd, component)} at http://${host}:${actualPort} (ctx.db and ctx.files in ${relativePath(context.cwd, stateDir)})\n`,
    )
    return await new Promise((resolveServe) => {
      let stopping = false
      const finish = (code) => {
        if (stopping) return
        stopping = true
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        void (async () => {
          await server.close()
          await internal.close()
          resolveServe(code)
        })()
      }
      const onSignal = () => finish(0)
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      server.child.once('exit', (code, signal) => finish(code ?? (signal ? 1 : 0)))
    })
  } catch (error) {
    if (server) await server.close()
    await internal.close()
    throw error
  }
}

async function invokeCommand(args, context) {
  const { options, multi, positionals } = parseArgs(args)
  if (options.help) {
    context.out.write(`${USAGE}\n`)
    return 0
  }
  if (positionals.length !== 1) throw new UsageError('Give one handler path (for example src/greeting-route.ts)')
  const handlerInput = positionals[0]
  const config = loadProjectConfig(context.cwd)
  if (config.mode === 'app') {
    throw new Error('hobwork.json mode is "app"; invoke runs handler-mode components, so use "hobwork-wasm serve" instead')
  }
  const { handler, message, configHeader } = buildInvokeRequest(context.cwd, config, handlerInput, options, multi)
  const component = resolveComponent(context.cwd, config, options.component)
  const stateDir = resolveStateDir(context.cwd, options['state-dir'], context.env)
  const internal = await startInternalServer({
    projectDir: context.cwd,
    stateDir,
    log: (line) => context.err.write(`${line}\n`),
  })
  let server
  try {
    const port = await freePort('127.0.0.1')
    server = await startJcoServe({
      cwd: context.cwd,
      component,
      host: '127.0.0.1',
      port,
      internalUrl: internal.url,
      env: context.env,
      out: context.out,
      err: context.err,
      forward: false,
    })
    const response = await postJson(
      '127.0.0.1',
      port,
      '/invoke',
      JSON.stringify(message),
      configHeader ? { 'x-hobwork-config': configHeader } : {},
    )
    let result
    try {
      result = JSON.parse(response.text)
    } catch {
      throw new Error(`The local Wasm server answered HTTP ${response.status}: ${response.text.slice(0, 500)}`)
    }
    if (typeof result?.ok !== 'boolean') {
      throw new Error(result?.error ?? `The local Wasm server answered HTTP ${response.status} for ${handler}`)
    }
    if (options.json) {
      context.out.write(`${JSON.stringify(result, null, 2)}\n`)
      if (!result.ok) {
        const failure = result.error ?? {}
        context.err.write(`${failure.name ?? 'Error'}: ${failure.message ?? 'The handler failed'}\n`)
        return 1
      }
      return 0
    }
    return printResult(result, context.out, context.err)
  } finally {
    if (server) await server.close()
    await internal.close()
  }
}

export async function runCli(argv, context = {}) {
  const cwd = resolve(context.cwd ?? process.cwd())
  const env = context.env ?? process.env
  const io = {
    cwd,
    env,
    out: context.out ?? process.stdout,
    err: context.err ?? process.stderr,
  }
  const [command, ...args] = argv
  switch (command) {
    case 'build':
      return await buildCommand(args, io)
    case 'serve':
      return await serveCommand(args, io)
    case 'invoke':
      return await invokeCommand(args, io)
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      io.out.write(`${USAGE}\n`)
      return 0
    default:
      throw new UsageError(`Unknown command "${command}"`)
  }
}

export async function main(argv) {
  try {
    process.exitCode = await runCli(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`)
      process.exitCode = 2
    } else {
      process.stderr.write(`hobwork-wasm: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  }
}
