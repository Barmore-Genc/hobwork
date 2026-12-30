import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { defaultIcon, ICONS_DIR, iconFile, LARGE_ICON_SIZE, LIST_ICON_SIZE, letterIconSvg } from '../../../packages/sdk/src/icons/icon.ts'
import { largeIconSize } from '../runtime/project-ui.ts'
import { AccessError, parseAccess, type Access } from '../access.ts'
import { createAgentToken, getAgent, listAgents, MAX_AGENT_NAME, revokeAgentToken } from '../agents.ts'
import type { AppTarget } from '../apps/origins.ts'
import type { BrowserService } from '../browser/service.ts'
import { branchRoutes } from './branches.ts'
import type { Auth } from '../auth/auth.ts'
import type { User } from '../auth/users.ts'
import type { Delivery } from '../delivery.ts'
import type { Host } from '../host.ts'
import { HttpError, json, readJson } from '../http.ts'
import { activeMergeOf, finishedMerges, queuedMerges, runningMerge, type MergeQueueEntry } from '../merge-queue.ts'
import { listConnections, revokeGrant } from '../oauth/grants.ts'
import { latestRun } from '../pipeline/runner.ts'
import { allTags, hobTags, isStarred, listHobs, moveHob, setStarred, setTags } from '../project-list.ts'
import { getProject, getProjectOrRenamed, ProjectError, renamedProject, type Project } from '../projects.ts'
import type { ProjectData } from '../data/project-data.ts'
import { deployedConfig as deployedConfigOf, type ProjectConfig } from '../runtime/config.ts'
import { nextRun, parseCron } from '../runtime/cron.ts'
import { PERSON_TIME_ZONE } from '../runtime/scheduler.ts'
import {
  branchFilter,
  getInvocation,
  lastLogId,
  latestInvocations,
  listInvocations,
  queryLogs,
  type InvocationKind,
  type InvocationRecord,
  type InvocationStatus,
  type LogFilter,
} from '../runtime/logs.ts'
import type { Runtime } from '../runtime/runtime.ts'
import { rotateUploadToken, uploadFilesUrl, uploadTokenCreatedAt } from '../runtime/uploads.ts'
import { rotateWebhookToken, webhookTokenCreatedAt, webhookUrl } from '../runtime/webhooks.ts'
import { describeEgress, type PrivateEgressRule } from '../sandbox/egress.ts'
import { fileStats, sendFile } from '../static.ts'
import {
  SecretConflictError,
  SecretError,
  SecretNotFoundError,
  type Actor,
  type SecretChange,
  type SecretStore,
} from '../secrets.ts'
import type { StorageUsage } from '../storage.ts'
import { addSshKey, listSshKeys, revokeSshKey, SshKeyError } from '../ssh/keys.ts'
import { getVersion, listVersions, type Version } from '../versions.ts'
import type { ExecWorkspaceVm, WorkspaceManager } from '../workspaces.ts'

// ready: deployed, and the runtime starts when something calls it.
// queued: a merge of this hob waits for the one running now.
export type ProjectStatus = 'ready' | 'running' | 'updating' | 'queued'

const VERSION_PAGE = 20
const MAX_VERSION_PAGE = 100
const INVOCATION_PAGE = 50
const MAX_INVOCATION_PAGE = 200
// An invocation keeps at most 1,000 lines plus the one saying the rest was dropped.
const INVOCATION_LOG_LINES = 1001
const LOG_PAGE = 200
const MAX_LOG_PAGE = 1000
const LIST_ERROR_CHARS = 300

export const INVOCATION_KINDS: InvocationKind[] = ['route', 'webhook', 'cron', 'trigger']
export const INVOCATION_STATUSES: InvocationStatus[] = ['running', 'ok', 'error']
const LOG_VIEWS = ['all', 'events', 'problems'] as const

export type ApiRoute = {
  method: string
  pattern: RegExp
  handle: (ctx: {
    req: IncomingMessage
    res: ServerResponse
    user: User
    params: string[]
    query: URLSearchParams
  }) => Promise<void> | void
}

const iconUrl = (project: string) => `/api/projects/${encodeURIComponent(project)}/icon`

function versionView(version: Version) {
  return {
    number: version.number,
    summary: version.summary,
    by: version.user ?? version.agent,
    restoredFrom: version.restoredFrom,
    installScripts: version.installScripts,
    createdAt: version.createdAt,
  }
}

function userActor(user: User): Actor {
  return { kind: 'user', id: user.id, name: user.name }
}

function mergeEntryView(entry: MergeQueueEntry) {
  return {
    id: entry.id,
    project: entry.project,
    branch: entry.branch,
    summary: entry.summary,
    agent: entry.agent,
    status: entry.status,
    message: entry.message,
    pipelineRunId: entry.pipelineRunId,
    versionNumber: entry.versionNumber,
    createdAt: entry.createdAt,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
  }
}

function requireProjectByName(host: Host, name: string): Project {
  const project = getProject(host, name)
  if (!project) {
    const renamed = renamedProject(host, name)
    throw new HttpError(404, renamed ? `${name} is now called ${renamed.name}` : `There is no hob called "${name}"`)
  }
  return project
}

function positiveInt(value: string | undefined): number {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'Not found')
  return n
}

export function queryInt(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, `${name} must be a whole number`)
  return n
}

export function pageSize(query: URLSearchParams, fallback: number, max: number): number {
  return Math.min(Math.max(queryInt(query, 'limit') ?? fallback, 1), max)
}

export function queryEnum<T extends string>(query: URLSearchParams, name: string, values: readonly T[]): T | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  if (!values.includes(raw as T)) throw new HttpError(400, `${name} must be one of ${values.join(', ')}`)
  return raw as T
}

export function queryTime(query: URLSearchParams, name: string): string | undefined {
  const raw = query.get(name)
  if (raw === null || raw === '') return undefined
  const time = Date.parse(raw)
  if (Number.isNaN(time)) throw new HttpError(400, `${name} must be a date and time`)
  return new Date(time).toISOString()
}

export function invocationView(invocation: InvocationRecord, full: boolean) {
  const { stack, error, ...rest } = invocation
  if (full) return { ...rest, error, stack }
  return { ...rest, error: error && error.length > LIST_ERROR_CHARS ? `${error.slice(0, LIST_ERROR_CHARS)}…` : error }
}

// A per-person cron has no single next run.
function nextCronRun(schedule: string, timeZone: string | undefined): string | null {
  if (timeZone === PERSON_TIME_ZONE) return null
  try {
    return nextRun(parseCron(schedule), new Date(), timeZone)?.toISOString() ?? null
  } catch {
    return null
  }
}

function accessOf(host: Host, value: unknown): Access {
  try {
    return parseAccess(host.db, value)
  } catch (err) {
    if (err instanceof AccessError) throw new HttpError(400, err.message)
    throw err
  }
}

// Opens the hob's own app in TestFlight, for the testers it was shared with.
export function testflightUrl(appId: string | undefined): string | null {
  return appId ? `https://beta.itunes.apple.com/v1/app/${appId}` : null
}

export function createApiRoutes(options: {
  host: Host
  auth: Auth
  delivery: Delivery
  workspaces: WorkspaceManager<ExecWorkspaceVm>
  publicUrl: string
  appOrigin?: (target: AppTarget) => string | undefined
  runtime?: Runtime
  data?: ProjectData
  secrets?: SecretStore
  storage?: StorageUsage
  privateEgress?: PrivateEgressRule[]
  browser?: BrowserService
  // Hob name to App Store Connect app ID (HOBWORK_HOB_APP_TESTFLIGHT).
  hobAppTestflight?: Record<string, string>
}) {
  const { host, auth, delivery, runtime } = options

  // What the deployed version declares. Without a runtime (tests), the newest version's.
  function deployedConfig(project: string): Promise<ProjectConfig | undefined> {
    return deployedConfigOf(host, project, runtime)
  }

  // The hob's own one line, for the lists that show it under the name. A hob
  // without a version, or with a hobwork.json that does not read, has none.
  async function descriptionOf(project: string): Promise<string | null> {
    try {
      return (await deployedConfig(project))?.description ?? null
    } catch {
      return null
    }
  }

  // True when the deployed version has a UI, or has not been built yet.
  async function hasApp(project: string): Promise<boolean> {
    if (!runtime) return false
    const build = await runtime.storedBuild(project)
    return build === undefined || existsSync(join(build, 'index.html'))
  }

  async function projectDetail(project: Project) {
    let config: ProjectConfig | undefined
    let configError: string | undefined
    try {
      config = await deployedConfig(project.name)
    } catch (err) {
      if (!(err instanceof ProjectError)) throw err
      configError = err.message
    }
    const latest = latestInvocations(host, project.name)
    const lastRun = (kind: InvocationKind, name: string) => {
      const invocation = latest.get(`${kind} ${name}`)
      return invocation ? { id: invocation.id, status: invocation.status, startedAt: invocation.startedAt } : null
    }
    const entryPoints = config && {
      routes: Object.keys(config.routes).map((key) => ({ key, lastRun: lastRun('route', key) })),
      crons: Object.entries(config.crons).map(([name, { schedule, timeZone }]) => ({
        name,
        schedule,
        timeZone: timeZone ?? null,
        nextRun: nextCronRun(schedule, timeZone),
        lastRun: lastRun('cron', name),
      })),
      webhooks: Object.keys(config.webhooks).map((name) => ({
        name,
        tokenCreatedAt: webhookTokenCreatedAt(host, project.name, name) ?? null,
        lastRun: lastRun('webhook', name),
      })),
      triggers: Object.entries(config.triggers).map(([name, entry]) => ({
        name,
        homeassistant: entry.homeassistant ?? null,
        device: entry.device ?? null,
        upload: entry.upload ?? null,
        lastRun: lastRun('trigger', name),
      })),
      uploads: Object.entries(config.uploads).map(([name, entry]) => ({
        name,
        ...entry,
        tokenCreatedAt: uploadTokenCreatedAt(host, project.name, name) ?? null,
      })),
    }
    const secretHosts = options.secrets?.hosts(project.name) ?? []
    return {
      entryPoints: entryPoints ?? null,
      description: config?.description ?? null,
      ...(configError ? { configError } : {}),
      egress: [...new Set([...(config?.egress ?? []), ...secretHosts])].sort().map((entry) => describeEgress(entry, options.privateEgress ?? [])),
      browser: {
        sites: config?.browser.sites ?? [],
        ...(options.browser ? options.browser.status() : { running: false, tabs: 0 }),
      },
      database: options.data?.status(project.name) ?? null,
      ...(options.storage ? { storage: options.storage.get(project) } : {}),
      app: config ? await hasApp(project.name) : false,
      appUrl: options.appOrigin?.({ project: project.name }) ?? null,
      testflightUrl: testflightUrl(options.hobAppTestflight?.[project.name]),
    }
  }

  function secretStore(): SecretStore {
    if (!options.secrets) throw new HttpError(503, 'This Hobwork server has no secret store')
    return options.secrets
  }

  function projectCall<T>(fn: () => T): T {
    try {
      return fn()
    } catch (err) {
      if (err instanceof ProjectError) throw new HttpError(400, err.message)
      throw err
    }
  }

  function secretCall<T>(fn: () => T): T {
    try {
      return fn()
    } catch (err) {
      if (err instanceof SecretNotFoundError) throw new HttpError(404, err.message)
      if (err instanceof SecretConflictError) throw new HttpError(409, err.message)
      if (err instanceof SecretError) throw new HttpError(400, err.message)
      throw err
    }
  }

  async function readObject(req: IncomingMessage): Promise<Record<string, unknown>> {
    const body = (await readJson(req)) as unknown
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object')
    return body as Record<string, unknown>
  }

  // Values go in and never come out: responses only name the secret and its hosts.
  function secretChange(body: Record<string, unknown>): SecretChange {
    for (const field of ['name', 'value'] as const) {
      if (body[field] !== undefined && typeof body[field] !== 'string') throw new HttpError(400, `${field} must be a string`)
    }
    if (body.hosts !== undefined && !(Array.isArray(body.hosts) && body.hosts.every((h) => typeof h === 'string'))) {
      throw new HttpError(400, 'hosts must be a list of host names')
    }
    if (body.headers !== undefined && !(Array.isArray(body.headers) && body.headers.every((h) => typeof h === 'string'))) {
      throw new HttpError(400, 'headers must be a list of header names')
    }
    if (body.testUrl !== undefined && body.testUrl !== null && typeof body.testUrl !== 'string') {
      throw new HttpError(400, 'testUrl must be a web address or null')
    }
    return {
      name: body.name as string | undefined,
      value: body.value as string | undefined,
      hosts: body.hosts as string[] | undefined,
      headers: body.headers as string[] | undefined,
      ...(body.testUrl !== undefined ? { testUrl: body.testUrl as string | null } : {}),
    }
  }

  // The deployed version can lag behind the newest one while a deploy runs or
  // after it failed. Without a runtime (tests), the newest version counts.
  function projectState(project: Project): { status: ProjectStatus; current: Version | undefined } {
    const runtimeStatus = runtime?.status(project.name)
    const deployed = runtimeStatus?.version
    const current =
      (deployed !== null && deployed !== undefined ? getVersion(host, project.name, deployed) : undefined) ??
      listVersions(host, project.name, 1)[0]
    const merge = activeMergeOf(host, project.name)
    const status: ProjectStatus =
      merge?.status === 'running' || latestRun(host, project.name)?.status === 'running'
        ? 'updating'
        : merge?.status === 'queued'
          ? 'queued'
          : runtimeStatus?.running
            ? 'running'
            : 'ready'
    return { status, current }
  }

  const routes: ApiRoute[] = [
    ...branchRoutes({ host, runtime, appOrigin: options.appOrigin, workspaces: options.workspaces, delivery, data: options.data }),
    // The tabs the host's browser has for this hob, and a picture of one, for
    // the person watching it work.
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/browser$/,
      handle: async ({ res, params }) => {
        const project = getProjectOrRenamed(host, params[0]!)
        if (!project) throw new HttpError(404, `There is no hob called "${params[0]}"`)
        json(res, 200, {
          running: options.browser?.status().running ?? false,
          tabs: (await options.browser?.tabsOf(project.name)) ?? [],
        })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/browser\/([a-f0-9]{16})\.jpg$/,
      handle: async ({ res, params }) => {
        const project = getProjectOrRenamed(host, params[0]!)
        if (!project) throw new HttpError(404, `There is no hob called "${params[0]}"`)
        const tabs = (await options.browser?.tabsOf(project.name)) ?? []
        if (!tabs.some((entry) => entry.id === params[1])) throw new HttpError(404, 'That tab is not open')
        const data = await options.browser?.screenshotOf(params[1]!)
        if (data === undefined) throw new HttpError(404, 'That tab is not open')
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }).end(Buffer.from(data, 'base64'))
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects$/,
      handle: async ({ res, query }) => {
        const projects = projectCall(() => listHobs(host, query.get('q') ?? ''))
        json(
          res,
          200,
          await Promise.all(
            projects.map(async (project) => {
              const { status, current } = projectState(project)
              return {
                name: project.name,
                defaultBranch: project.defaultBranch,
                description: await descriptionOf(project.name),
                starred: project.starred,
                tags: project.tags,
                status,
                currentVersion: current ? versionView(current) : null,
                iconUrl: iconUrl(project.name),
                ...(options.storage ? { storage: options.storage.get(project) } : {}),
              }
            }),
          ),
        )
      },
    },
    {
      method: 'PUT',
      pattern: /^\/api\/projects\/([^/]+)\/starred$/,
      handle: async ({ req, res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const { starred } = await readObject(req)
        if (typeof starred !== 'boolean') throw new HttpError(400, 'starred must be true or false')
        setStarred(host, project.name, starred)
        json(res, 200, { starred })
      },
    },
    {
      method: 'PUT',
      pattern: /^\/api\/projects\/([^/]+)\/tags$/,
      handle: async ({ req, res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const { tags } = await readObject(req)
        if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) {
          throw new HttpError(400, 'tags must be a list of tags')
        }
        json(res, 200, { tags: projectCall(() => setTags(host, project.name, tags)) })
      },
    },
    {
      // Puts the hob among the starred or other hobs, before or after another hob there.
      method: 'POST',
      pattern: /^\/api\/projects\/([^/]+)\/move$/,
      handle: async ({ req, res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const { starred, before, after } = await readObject(req)
        if (typeof starred !== 'boolean') throw new HttpError(400, 'starred must be true or false')
        for (const [field, value] of [['before', before], ['after', after]] as const) {
          if (value !== undefined && typeof value !== 'string') throw new HttpError(400, `${field} must be a hob name`)
        }
        projectCall(() =>
          moveHob(host, project.name, { starred, before: before as string | undefined, after: after as string | undefined }),
        )
        res.writeHead(204).end()
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/tags$/,
      handle: ({ res }) => json(res, 200, allTags(host)),
    },
    {
      method: 'GET',
      pattern: /^\/api\/merge-queue$/,
      handle: ({ res }) => {
        const running = runningMerge(host)
        json(res, 200, {
          running: running ? mergeEntryView(running) : null,
          waiting: queuedMerges(host).map(mergeEntryView),
          recent: finishedMerges(host).map(mergeEntryView),
        })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)$/,
      handle: async ({ res, params }) => {
        // The web UI moves links to a renamed project's old name to its new one.
        const project = getProjectOrRenamed(host, params[0]!) ?? requireProjectByName(host, params[0]!)
        const { status, current } = projectState(project)
        json(res, 200, {
          name: project.name,
          createdAt: project.createdAt,
          starred: isStarred(host, project.id),
          tags: hobTags(host, project.id),
          status,
          currentVersion: current?.number ?? null,
          iconUrl: iconUrl(project.name),
          ...(await projectDetail(project)),
        })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/icon$/,
      handle: async ({ req, res, params, query }) => {
        const project = requireProjectByName(host, params[0]!)
        const size = queryInt(query, 'size') ?? LIST_ICON_SIZE
        const iconSize = [32, 64, 180, 192, 512, 1024].includes(size) ? size : LIST_ICON_SIZE
        // Never builds: a list of projects must not start builds for each of them.
        const build = await runtime?.storedBuild(project.name).catch(() => undefined)
        const served = build && iconSize === LARGE_ICON_SIZE ? largeIconSize(build) : iconSize
        const path = build && join(build, ICONS_DIR, iconFile(served))
        const stats = path ? fileStats(path) : undefined
        if (path && stats) return sendFile(req, res, path, stats, 'no-cache', { 'x-content-type-options': 'nosniff' })
        const svg = Buffer.from(letterIconSvg(defaultIcon(project.name)))
        res.writeHead(200, {
          'content-type': 'image/svg+xml',
          'content-length': svg.length,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        })
        res.end(svg)
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/versions$/,
      handle: ({ res, params, query }) => {
        const project = requireProjectByName(host, params[0]!)
        const limit = pageSize(query, VERSION_PAGE, MAX_VERSION_PAGE)
        const rows = listVersions(host, project.name, limit + 1, queryInt(query, 'before'))
        json(res, 200, { versions: rows.slice(0, limit).map(versionView), more: rows.length > limit })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/invocations$/,
      handle: ({ res, params, query }) => {
        const project = requireProjectByName(host, params[0]!)
        const limit = pageSize(query, INVOCATION_PAGE, MAX_INVOCATION_PAGE)
        const rows = listInvocations(host, {
          project: project.name,
          branch: branchFilter(query.get('branch')),
          kind: queryEnum(query, 'kind', INVOCATION_KINDS),
          status: queryEnum(query, 'status', INVOCATION_STATUSES),
          since: queryTime(query, 'since'),
          beforeId: queryInt(query, 'before'),
          limit: limit + 1,
        })
        json(res, 200, { invocations: rows.slice(0, limit).map((i) => invocationView(i, false)), more: rows.length > limit })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/invocations\/(\d+)$/,
      handle: ({ res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const invocation = getInvocation(host, positiveInt(params[1]))
        if (!invocation || invocation.project !== project.name) throw new HttpError(404, 'This run no longer exists')
        const logs = queryLogs(host, { project: project.name, invocationId: invocation.id, limit: INVOCATION_LOG_LINES })
        json(res, 200, { ...invocationView(invocation, true), logs })
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/logs$/,
      handle: ({ res, params, query }) => {
        const project = requireProjectByName(host, params[0]!)
        const view = queryEnum(query, 'view', LOG_VIEWS) ?? 'all'
        const after = queryInt(query, 'after')
        const filter: LogFilter = {
          project: project.name,
          branch: branchFilter(query.get('branch')),
          afterId: after,
          eventsOnly: view === 'events',
          minLevel: view === 'problems' ? 'warn' : undefined,
          limit: pageSize(query, LOG_PAGE, MAX_LOG_PAGE),
        }
        // Read before querying, so a line appended in between is not skipped.
        const last = lastLogId(host, project.name)
        const lines = queryLogs(host, filter)
        const cursor = lines.length ? lines.at(-1)!.id : Math.max(after ?? 0, last)
        json(res, 200, { lines, cursor })
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/projects\/([^/]+)\/webhooks\/([^/]+)\/token$/,
      handle: async ({ res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const name = params[1]!
        const config = await deployedConfig(project.name)
        if (!config || !(name in config.webhooks)) throw new HttpError(404, `${project.name} has no webhook called "${name}"`)
        const origin = options.appOrigin?.({ project: project.name })
        if (!origin) throw new HttpError(409, `${project.name} has no app address, so it has no webhook URL`)
        const token = rotateWebhookToken(host, project.name, name)
        json(res, 200, { url: webhookUrl(origin, name, token) })
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/projects\/([^/]+)\/uploads\/([^/]+)\/token$/,
      handle: async ({ res, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const name = params[1]!
        const config = await deployedConfig(project.name)
        const entry = config?.uploads[name]
        if (!entry) throw new HttpError(404, `${project.name} has no upload called "${name}"`)
        const origin = options.appOrigin?.({ project: project.name })
        if (!origin) throw new HttpError(409, `${project.name} has no app address, so it takes no uploads`)
        const token = rotateUploadToken(host, project.name, name)
        json(res, 200, { token, url: uploadFilesUrl(origin, entry.prefix) })
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/projects\/([^/]+)\/versions\/(\d+)\/restore$/,
      handle: async ({ res, user, params }) => {
        const project = requireProjectByName(host, params[0]!)
        try {
          const result = await delivery.restore({ project: project.name, version: positiveInt(params[1]), user })
          json(res, 200, {
            version: versionView(result.version),
            ...(result.deployError ? { deployError: result.deployError } : {}),
          })
        } catch (err) {
          if (err instanceof ProjectError) throw new HttpError(409, err.message)
          throw err
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([^/]+)\/secrets$/,
      handle: ({ res, params }) => json(res, 200, secretStore().assigned(requireProjectByName(host, params[0]!).name)),
    },
    {
      // Assigns an existing secret under the env name in the path. Values and
      // hosts are only set through /api/secrets.
      method: 'PUT',
      pattern: /^\/api\/projects\/([^/]+)\/secrets\/([^/]+)$/,
      handle: async ({ req, res, user, params }) => {
        const project = requireProjectByName(host, params[0]!)
        const { secretId } = await readObject(req)
        if (typeof secretId !== 'number' || !Number.isSafeInteger(secretId)) {
          throw new HttpError(400, 'secretId must be the ID of a secret')
        }
        json(res, 201, secretCall(() => secretStore().assign(project.name, secretId, params[1]!, userActor(user))))
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/projects\/([^/]+)\/secrets\/([^/]+)$/,
      handle: ({ res, user, params }) => {
        const project = requireProjectByName(host, params[0]!)
        if (!secretStore().unassign(project.name, params[1]!, userActor(user))) {
          throw new HttpError(404, `${project.name} has no secret called ${params[1]}`)
        }
        res.writeHead(204).end()
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/secrets$/,
      handle: ({ res }) => json(res, 200, secretStore().list()),
    },
    {
      // With assign ({ project, envName }) the new secret is assigned in the same step.
      method: 'POST',
      pattern: /^\/api\/secrets$/,
      handle: async ({ req, res, user }) => {
        const body = await readObject(req)
        const { name, value, hosts, headers } = secretChange(body)
        const assign = body.assign as { project?: unknown; envName?: unknown } | undefined
        if (assign !== undefined && (typeof assign?.project !== 'string' || typeof assign.envName !== 'string')) {
          throw new HttpError(400, 'assign needs a project and an envName')
        }
        const target = assign && {
          project: requireProjectByName(host, assign.project as string).name,
          envName: assign.envName as string,
        }
        const created = secretCall(() =>
          secretStore().create({ name: name ?? '', value: value ?? '', hosts: hosts ?? [], headers: headers ?? [], assign: target }, userActor(user)),
        )
        json(res, 201, created)
      },
    },
    {
      method: 'PATCH',
      pattern: /^\/api\/secrets\/(\d+)$/,
      handle: async ({ req, res, user, params }) => {
        const change = secretChange(await readObject(req))
        json(res, 200, secretCall(() => secretStore().update(positiveInt(params[0]), change, userActor(user))))
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/secrets\/(\d+)\/test$/,
      handle: async ({ res, params }) => {
        const store = secretStore()
        const id = positiveInt(params[0])
        json(res, 200, await store.test(id).catch((err: unknown) => secretCall(() => { throw err })))
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/secrets\/(\d+)$/,
      handle: ({ res, user, params }) => {
        if (!secretStore().remove(positiveInt(params[0]), userActor(user))) throw new HttpError(404, 'This secret no longer exists')
        res.writeHead(204).end()
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/secrets\/host-requests\/(\d+)$/,
      handle: ({ res, params }) => {
        const request = secretStore().hostRequest(positiveInt(params[0]))
        if (!request) throw new HttpError(404, 'This request no longer exists')
        json(res, 200, request)
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/secrets\/host-requests\/(\d+)\/(approve|deny)$/,
      handle: ({ res, user, params }) => {
        const approve = params[1] === 'approve'
        json(res, 200, secretCall(() => secretStore().decideHostRequest(positiveInt(params[0]), approve, userActor(user))))
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/agents$/,
      handle: ({ res }) => {
        const keys = listSshKeys(host.db)
        const connections = listConnections(host.db)
        json(
          res,
          200,
          listAgents(host.db).map((agent) => ({
            ...agent,
            sshKeys: keys.filter((key) => key.agentId === agent.id),
            connections: connections.get(agent.id) ?? [],
          })),
        )
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/agents$/,
      handle: async ({ req, res }) => {
        const body = (await readJson(req)) as { name?: unknown; access?: unknown }
        const name = typeof body?.name === 'string' ? body.name.trim() : ''
        if (!name) throw new HttpError(400, 'Give the agent a name')
        if (name.length > MAX_AGENT_NAME) throw new HttpError(400, `Use at most ${MAX_AGENT_NAME} characters`)
        if (listAgents(host.db).some((agent) => agent.name === name)) {
          throw new HttpError(409, `An agent called "${name}" already exists`)
        }
        const { agent, token } = createAgentToken(host.db, name, accessOf(host, body?.access))
        json(res, 201, { agent, token })
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/agents\/(\d+)\/tokens$/,
      handle: async ({ req, res, params }) => {
        const agent = getAgent(host.db, positiveInt(params[0]))
        if (!agent) throw new HttpError(404, 'This agent no longer exists')
        const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined
        const body = hasBody ? ((await readJson(req)) as { access?: unknown } | null) : null
        const { token } = createAgentToken(host.db, agent.name, accessOf(host, body?.access))
        json(res, 201, { agent, token })
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/agents\/(\d+)\/ssh-keys$/,
      handle: async ({ req, res, user, params }) => {
        const agent = getAgent(host.db, positiveInt(params[0]))
        if (!agent) throw new HttpError(404, 'This agent no longer exists')
        const body = (await readJson(req)) as { name?: unknown; publicKey?: unknown }
        const text = (value: unknown) => (typeof value === 'string' ? value : '')
        try {
          json(res, 201, addSshKey(host.db, agent.id, text(body?.name), text(body?.publicKey), { via: 'web', userId: user.id }))
        } catch (err) {
          if (err instanceof SshKeyError) throw new HttpError(400, err.message)
          throw err
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/ssh-keys\/(\d+)\/revoke$/,
      handle: ({ res, params }) => {
        if (!revokeSshKey(host.db, positiveInt(params[0]))) {
          throw new HttpError(404, 'This SSH key does not exist or is already revoked')
        }
        res.writeHead(204).end()
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/tokens\/(\d+)\/revoke$/,
      handle: ({ res, params }) => {
        if (!revokeAgentToken(host.db, positiveInt(params[0]))) {
          throw new HttpError(404, 'This key does not exist or is already revoked')
        }
        res.writeHead(204).end()
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/connections\/(\d+)\/revoke$/,
      handle: ({ res, params }) => {
        if (!revokeGrant(host.db, positiveInt(params[0]))) {
          throw new HttpError(404, 'This connection does not exist or is already revoked')
        }
        res.writeHead(204).end()
      },
    },
  ]

  // Returns false for paths it does not own, so later handlers can take them.
  return async (req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams): Promise<boolean> => {
    let params: string[] | undefined
    const allowed: string[] = []
    let route: ApiRoute | undefined
    for (const candidate of routes) {
      const match = candidate.pattern.exec(pathname)
      if (!match) continue
      allowed.push(candidate.method)
      if (candidate.method === req.method) {
        route = candidate
        try {
          params = match.slice(1).map((p) => decodeURIComponent(p))
        } catch {
          json(res, 400, { error: 'Malformed path' })
          return true
        }
        break
      }
    }
    if (allowed.length === 0) return false
    if (!route || !params) {
      res.writeHead(405, { allow: allowed.join(', ') }).end()
      return true
    }
    const user = auth.requireUser(req, res)
    if (!user) return true
    try {
      await route.handle({ req, res, user, params, query })
    } catch (err) {
      if (err instanceof HttpError) json(res, err.status, { error: err.message })
      else {
        console.error(`${req.method} ${pathname} failed`, err)
        if (!res.headersSent) json(res, 500, { error: 'Something went wrong on the Hobwork server' })
      }
    }
    return true
  }
}
