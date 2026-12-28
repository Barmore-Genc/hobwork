import { parseHobworkJson } from '../../../packages/sdk/src/hobwork-json.js'
import { filePathProblem, MAX_FILE_BYTES } from '../../../packages/sdk/src/runner/protocol.ts'
import { DEFAULT_UPLOAD_BYTES } from '../../../packages/sdk/src/uploads.ts'
import { git, GitError } from '../git.ts'
import { repoPath, type Host } from '../host.ts'
import type { TriggerEntry } from '../homeassistant/triggers.ts'
import { ProjectError } from '../projects.ts'
import type { ResourceRequest } from '../sandbox/budget.ts'
import { parseDevices, type HostDevice } from '../container/devices.ts'
import type { CspSources } from './csp.ts'
import type { CronEntry } from './scheduler.ts'
import type { StaticMount } from './files.ts'
import type { InvocationKind } from './logs.ts'
import { listVersions } from '../versions.ts'

export type RuntimeName = 'vm' | 'wasm' | 'container'
export type AppMode = 'app' | 'handler'
export type ScriptName = 'install' | 'typecheck' | 'lint' | 'test' | 'build'
export type ProjectScripts = Partial<Record<ScriptName, string>>
export type Entrypoint = string | string[]

export const SCRIPT_NAMES: readonly ScriptName[] = ['install', 'typecheck', 'lint', 'test', 'build']
export const RUNTIME_NAMES: readonly RuntimeName[] = ['vm', 'wasm', 'container']

export type Entry = { handler: string }

// An `uploads` entry: files go under `prefix` (ending in "/").
export type UploadEntry = { prefix: string; maxBytes: number; types: string[] }

export type IntentParameter = { id: string; title: string; type: 'text' | 'number' | 'boolean'; optional: boolean }

// An entry of `intents`: runs route, or only opens the app at open.
export type IntentEntry = {
  id: string
  title: string
  route?: string
  method: string
  parameters: IntentParameter[]
  opensApp: boolean
  open?: string
}

// An entry of `share`: a target in the app's share sheet. Files go into the
// upload `upload`, then `route` runs (POST) with a ShareRequest.
export type ShareEntry = {
  id: string
  title: string
  route: string
  accepts: { urls: boolean; text: boolean; files: string[] }
  upload?: string
}

// Paths of the hob's origin that open the app as universal links, in the
// syntax of apple-app-site-association components.
export type AppLinks = { include?: string[]; exclude: string[] }

// `browser.sites`: the sites the hob opens with ctx.browser.
export type BrowserConfig = { sites: string[] }

export type ProjectConfig = {
  // Where the hob runs and builds: vm (Gondolin VM), container (rootless Podman) or wasm.
  runtime: RuntimeName
  // How the host talks to the entrypoint. Defaults from handler entries/entrypoint.
  mode: AppMode
  entrypoint?: Entrypoint
  port?: number
  health?: string
  scripts: ProjectScripts
  routes: Record<string, Entry>
  crons: Record<string, Entry & CronEntry>
  webhooks: Record<string, Entry>
  triggers: Record<string, Entry & TriggerEntry>
  egress: string[]
  browser: BrowserConfig
  csp: CspSources
  crossAppRequests: string[]
  // One line about the hob, shown under its name in hob lists.
  description?: string
  // Longest prefix first.
  static: StaticMount[]
  uploads: Record<string, UploadEntry>
  idleTimeoutMs: number
  resources: ResourceRequest
  // Host device nodes the container runtime passes to the app container.
  devices: HostDevice[]
  // The GET route of the hob's widget.
  widget?: string
  intents: IntentEntry[]
  share: ShareEntry[]
  appLinks: AppLinks
}

export const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60 * 1000
// setTimeout runs its callback immediately for delays above 2^31-1.
export const MAX_IDLE_TIMEOUT_MS = 2 ** 31 - 1

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export function parseDuration(text: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(text)
  if (!match) throw new ProjectError(`"${text}" is not a duration like 30s, 15m or 1h`)
  return Number(match[1]) * UNITS[match[2]!]!
}

// Paths on the app origin that are not the UI's.
const RESERVED_PREFIXES = new Set(['api', '_hobwork', 'theme'])

// The schema checks these too, but an entry that would serve anything else is
// dropped here as well, like CSP sources.
function staticMounts(entries: Record<string, { dir?: unknown; public?: unknown }> | undefined): StaticMount[] {
  return Object.entries(entries ?? {})
    .filter(([prefix, entry]) => {
      const path = prefix.slice(1)
      return prefix.startsWith('/') && !filePathProblem(path) && !RESERVED_PREFIXES.has(path.split('/')[0]!) && !filePathProblem(entry.dir)
    })
    .map(([prefix, entry]) => ({ prefix, dir: entry.dir as string, public: entry.public === true }))
    .sort((a, b) => b.prefix.length - a.prefix.length)
}

// Like static mounts, an entry that would write anywhere else is dropped.
function uploadEntries(entries: Record<string, { prefix?: unknown; maxBytes?: unknown; types?: unknown }> | undefined): Record<string, UploadEntry> {
  const out: Record<string, UploadEntry> = {}
  for (const [name, entry] of Object.entries(entries ?? {})) {
    const prefix = entry.prefix
    if (typeof prefix !== 'string' || !prefix.endsWith('/') || filePathProblem(prefix.slice(0, -1))) continue
    const max = typeof entry.maxBytes === 'number' && Number.isInteger(entry.maxBytes) && entry.maxBytes > 0 ? entry.maxBytes : DEFAULT_UPLOAD_BYTES
    const types = Array.isArray(entry.types) ? entry.types.filter((t): t is string => typeof t === 'string') : []
    out[name] = { prefix, maxBytes: Math.min(max, MAX_FILE_BYTES), types }
  }
  return out
}

function intentEntries(entries: unknown): IntentEntry[] {
  if (!Array.isArray(entries)) return []
  return entries.map((raw: Record<string, unknown>) => ({
    id: String(raw.id),
    title: String(raw.title),
    ...(typeof raw.route === 'string' ? { route: raw.route } : {}),
    method: typeof raw.method === 'string' ? raw.method : 'POST',
    parameters: (Array.isArray(raw.parameters) ? raw.parameters : []).map((p: Record<string, unknown>) => ({
      id: String(p.id),
      title: String(p.title),
      type: p.type === 'number' || p.type === 'boolean' ? p.type : 'text',
      optional: p.optional === true,
    })),
    opensApp: raw.opensApp === true,
    ...(typeof raw.open === 'string' ? { open: raw.open } : {}),
  }))
}

function shareEntries(entries: unknown): ShareEntry[] {
  if (!Array.isArray(entries)) return []
  return entries.map((raw: Record<string, unknown>) => {
    const accepts = (typeof raw.accepts === 'object' && raw.accepts !== null ? raw.accepts : {}) as Record<string, unknown>
    return {
      id: String(raw.id),
      title: String(raw.title),
      route: String(raw.route),
      accepts: {
        urls: accepts.urls === true,
        text: accepts.text === true,
        files: Array.isArray(accepts.files) ? accepts.files.filter((t): t is string => typeof t === 'string') : [],
      },
      ...(typeof raw.upload === 'string' ? { upload: raw.upload } : {}),
    }
  })
}

function browserConfig(value: unknown): BrowserConfig {
  const sites = (value as { sites?: unknown } | undefined)?.sites
  return { sites: Array.isArray(sites) ? sites.filter((site): site is string => typeof site === 'string') : [] }
}

function paths(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string' && p.startsWith('/')) : undefined
}

function appLinks(value: unknown): AppLinks {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const include = paths(raw.include)
  return { ...(include ? { include } : {}), exclude: paths(raw.exclude) ?? [] }
}

export function entrypointArgv(entrypoint: Entrypoint): string[] {
  return typeof entrypoint === 'string' ? [entrypoint] : entrypoint
}

// Relative path inside the build/repo, with no ".." segments or absolute root.
export function entrypointPathProblem(path: unknown): string | undefined {
  if (typeof path !== 'string' || path === '') return 'An entrypoint path must be a non-empty string'
  if (path.length > 1024) return 'An entrypoint path is at most 1024 characters'
  if (path.includes('\0') || path.includes('\\')) return `"${path}" is not a valid entrypoint path`
  if (path.startsWith('/')) return `"${path}" must be relative to the hob root`
  if (path.split('/').some((part) => part === '..')) return `"${path}" must not go up out of the hob root`
  return undefined
}

export function entrypointProblem(entrypoint: unknown): string | undefined {
  if (entrypoint === undefined) return undefined
  if (typeof entrypoint === 'string') return entrypointPathProblem(entrypoint)
  if (!Array.isArray(entrypoint) || entrypoint.length === 0) return 'An entrypoint must be a path or a non-empty argv array'
  if (entrypoint.length > 64) return 'An entrypoint argv has at most 64 arguments'
  for (const arg of entrypoint) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > 4096) return 'Each entrypoint argument must be a non-empty string of at most 4096 characters'
  }
  return undefined
}

function parseEntrypoint(value: unknown): Entrypoint | undefined {
  if (value === undefined || entrypointProblem(value) !== undefined) return undefined
  return typeof value === 'string' ? value : [...(value as string[])]
}

function parseScripts(value: unknown): ProjectScripts {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: ProjectScripts = {}
  for (const name of SCRIPT_NAMES) {
    const command = (value as Record<string, unknown>)[name]
    if (typeof command === 'string' && command.trim() !== '') out[name] = command
  }
  return out
}

function hasHandlerEntries(json: {
  routes?: Record<string, Entry>
  crons?: Record<string, Entry>
  webhooks?: Record<string, Entry>
  triggers?: Record<string, Entry>
}): boolean {
  return [json.routes, json.crons, json.webhooks, json.triggers].some((entries) => Object.keys(entries ?? {}).length > 0)
}

// The pipeline validated hobwork.json against the schema before it reached main.
export function parseProjectConfig(raw: string): ProjectConfig {
  const json = parseHobworkJson(raw) as Partial<Omit<ProjectConfig, 'idleTimeoutMs' | 'static' | 'uploads' | 'widget' | 'intents' | 'share' | 'appLinks'>> & {
    idleTimeout?: string
    share?: unknown
    appLinks?: unknown
    widget?: { route?: unknown }
    intents?: unknown
    static?: Record<string, { dir?: unknown; public?: unknown }>
    uploads?: Record<string, { prefix?: unknown; maxBytes?: unknown; types?: unknown }>
  }
  const runtime: RuntimeName = json.runtime !== undefined && RUNTIME_NAMES.includes(json.runtime) ? json.runtime : 'vm'
  const entrypoint = parseEntrypoint(json.entrypoint)
  const mode: AppMode =
    json.mode === 'app' || json.mode === 'handler'
      ? json.mode
      : hasHandlerEntries(json)
        ? 'handler'
        : entrypoint !== undefined
          ? 'app'
          : 'handler'
  return {
    runtime,
    mode,
    ...(entrypoint !== undefined ? { entrypoint } : {}),
    ...(typeof json.port === 'number' && Number.isInteger(json.port) && json.port >= 1 && json.port <= 65535 ? { port: json.port } : {}),
    ...(typeof json.health === 'string' && /^\/[^\s#]*$/.test(json.health) ? { health: json.health } : {}),
    scripts: parseScripts(json.scripts),
    routes: json.routes ?? {},
    crons: json.crons ?? {},
    webhooks: json.webhooks ?? {},
    triggers: json.triggers ?? {},
    egress: json.egress ?? [],
    browser: browserConfig(json.browser),
    csp: json.csp ?? {},
    resources: json.resources ?? {},
    devices: parseDevices(json.devices),
    crossAppRequests: json.crossAppRequests ?? [],
    ...(typeof json.description === 'string' && json.description.trim() ? { description: json.description.trim() } : {}),
    static: staticMounts(json.static),
    uploads: uploadEntries(json.uploads),
    idleTimeoutMs: json.idleTimeout ? Math.min(parseDuration(json.idleTimeout), MAX_IDLE_TIMEOUT_MS) : DEFAULT_IDLE_TIMEOUT_MS,
    ...(typeof json.widget?.route === 'string' ? { widget: json.widget.route } : {}),
    intents: intentEntries(json.intents),
    share: shareEntries(json.share),
    appLinks: appLinks(json.appLinks),
  }
}

// What the deployed version declares: the runtime keeps the config of what runs
// in memory, and without a runtime (tests) the newest version's is read from git.
export async function deployedConfig(
  host: Host,
  project: string,
  runtime?: { config(project: string): Promise<{ config: ProjectConfig }> },
): Promise<ProjectConfig | undefined> {
  if (runtime) return (await runtime.config(project)).config
  const [latest] = listVersions(host, project, 1)
  if (!latest) return undefined
  return readProjectConfig(host, project, latest.commit)
}

export async function readProjectConfig(host: Host, project: string, commit: string): Promise<ProjectConfig> {
  let raw: string
  try {
    raw = await git(['--git-dir', repoPath(host, project), 'show', `${commit}:hobwork.json`])
  } catch (err) {
    if (err instanceof GitError) throw new ProjectError(`hobwork.json is missing in ${project} at ${commit}`)
    throw err
  }
  try {
    return parseProjectConfig(raw)
  } catch (err) {
    throw new ProjectError(`hobwork.json in ${project} at ${commit} is invalid: ${(err as Error).message}`)
  }
}

export function entriesOf(config: ProjectConfig, kind: InvocationKind): Record<string, Entry> {
  const byKind: Record<InvocationKind, Record<string, Entry>> = {
    route: config.routes,
    cron: config.crons,
    webhook: config.webhooks,
    trigger: config.triggers,
  }
  return byKind[kind]
}

export function allHandlers(config: ProjectConfig): string[] {
  const kinds: InvocationKind[] = ['route', 'cron', 'webhook', 'trigger']
  return [...new Set(kinds.flatMap((kind) => Object.values(entriesOf(config, kind)).map((e) => e.handler)))]
}
