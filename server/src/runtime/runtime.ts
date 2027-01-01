import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Caller, Person, PersonCronPayload } from '../../../packages/sdk/src/people.ts'
import type {
  InvokeRequest,
  InvokeResult,
  LogBatch,
  SerializedRequest,
  SerializedResponse,
} from '../../../packages/sdk/src/runner/protocol.ts'
import {
  DEFAULT_APP_PORT,
  FILES_PATH,
  MAX_INVOKE_RESULT_BYTES,
  MAX_RESPONSE_BODY_BYTES,
  RUNNER_PORT,
  RUNNER_PROTOCOL_VERSION,
} from '../../../packages/sdk/src/runner/protocol.ts'
import type { Migration } from '../../../packages/sdk/src/db/migrations.ts'
import { onChange, publishChange } from '../changes.ts'
import { reclaimFreePages } from '../db.ts'
import { getBranchBrowserApproval } from '../browser/approvals.ts'
import { browserResponse, type BrowserAccess } from '../browser/internal.ts'
import type { BrowserService } from '../browser/service.ts'
import { dbResponse } from '../data/internal.ts'
import { readMigrationsFromGit } from '../data/migrations.ts'
import type { ProjectData } from '../data/project-data.ts'
import type { Deployment } from '../delivery.ts'
import type { Devices } from '../devices/devices.ts'
import { devicesResponse } from '../devices/internal.ts'
import type { HomeAssistant } from '../homeassistant/client.ts'
import { getBranchHaApproval } from '../homeassistant/approvals.ts'
import { haResponse, type HaAccess } from '../homeassistant/internal.ts'
import type { ImapConnect } from '../mail/imap.ts'
import { mailResponse } from '../mail/internal.ts'
import { getHaServices } from '../homeassistant/services.ts'
import type { TriggerRegistry } from '../homeassistant/triggers.ts'
import { repoPath, type Host } from '../host.ts'
import { planProjectAtCommit } from '../language.ts'
import type { StartPipelineVm } from '../pipeline/runner.ts'
import type { PipelineBackend } from '../pipeline/backend.ts'
import { DEFAULT_BRANCH, getProject, listProjects, ProjectError } from '../projects.ts'
import { branchHead } from '../repo.ts'
import { blockedEgressMessage } from '../sandbox/egress.ts'
import type { SandboxFactory } from '../sandbox/sandbox.ts'
import type { SecretStore } from '../secrets.ts'
import type { AiGateway } from '../ai/gateway.ts'
import { listVersions } from '../versions.ts'
import { createDeployHealth, DEFAULT_AUTO_REVERT_POLICY, type AutoRevertPolicy, type DeployHealth } from './auto-revert.ts'
import { cleanupBuilds, type BuildCleanupOptions } from './build-cleanup.ts'
import { buildDir, createBuilder, treeOf } from './builds.ts'
import type { CspSources } from './csp.ts'
import { entriesOf, readProjectConfig, type AppMode, type Entrypoint, type ProjectConfig, type RuntimeName } from './config.ts'
import { filesResponse, projectFilesDir, streamsFileBody, type StaticMount } from './files.ts'
import {
  appendLog,
  appendLogs,
  failInterruptedInvocations,
  finishInvocation,
  pruneInvocations,
  startInvocation,
  type InvocationKind,
  type LifecycleEvent,
  type LogLevel,
  type NewLogEntry,
} from './logs.ts'
import { takeCrash } from './crash.ts'
import { defaultResources, memoryMbOf, resolveResources } from '../sandbox/budget.ts'
import { HostBusyError } from '../sandbox/scheduler.ts'
import { createLineSplitter } from './line-splitter.ts'
import { createLogLimiter, type LogLimiter } from './log-limiter.ts'
import { parseRoutes, type Route } from './routes.ts'
import { createScheduler, type ScheduledCron } from './scheduler.ts'
import { RuntimeUnavailable, type RuntimeBackend, type RuntimeHandle } from './backend.ts'
import { incomingHeaders, requestTransport, transportFetch, type RuntimeTransport } from './transport.ts'
import { createVmRuntimeBackend } from './vm-backend.ts'

const DEFAULT_INVOCATION_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_READY_TIMEOUT_MS = 60 * 1000
// Triggers subscribed while the host is still connecting to Home Assistant,
// right after it starts, go live within seconds. Only a longer wait is worth a warning.
const DEFAULT_PENDING_TRIGGER_GRACE_MS = 60 * 1000
// Code that gets into a VM through one invocation must not see invocations
// hours later, so a VM is replaced this long after it started however busy it
// is. One in use is replaced before it stops, since a cold start on a busy host
// takes longer than the few seconds other hobs wait for an answer. The old VM
// serves calls until the new one is ready.
const DEFAULT_MAX_LIFETIME_MS = 60 * 60 * 1000
// A VM that served nothing for this long just stops at the end of its lifetime.
const RENEW_IF_USED_WITHIN_MS = 10 * 60 * 1000
const MAX_LINES_PER_INVOCATION = 1000
const MAX_INTERNAL_BODY_BYTES = 5 * 1024 * 1024
const PRUNE_INTERVAL_MS = 60 * 60 * 1000
const OUTPUT_TAIL_LINES = 30
const INTERNAL_ROUTES = new Set(['POST /v1/logs', 'POST /v1/db', 'POST /v1/ha', 'POST /v1/devices', 'POST /v1/browser', 'POST /v1/mail'])
// Previews are for trying a branch out, so their VMs go away sooner.
const PREVIEW_IDLE_TIMEOUT_MS = 15 * 60 * 1000

export type RuntimeOptions = {
  // Without it, invocations fail with an explanation; logs, crons and deploy
  // bookkeeping still work.
  createSandbox?: SandboxFactory
  image?: string
  // Builds versions that have no stored build.
  startBuildVm?: StartPipelineVm
  buildBackend?: PipelineBackend
  // Runtime backend per runtime name. The VM backend is built from createSandbox/image.
  runtimeBackends?: Partial<Record<RuntimeName, RuntimeBackend>>
  // Restores a version (delivery.restore), used by auto-revert.
  revert?: (request: { project: string; version: number; summary: string }) => Promise<unknown>
  triggers?: TriggerRegistry
  // Answers ctx.ha calls from handlers.
  homeAssistant?: HomeAssistant
  // Answers ctx.device and ctx.devices calls from handlers.
  devices?: Devices
  // Answers ctx.browser calls from handlers.
  browser?: BrowserService
  // How ctx.mail reaches IMAP servers. Tests pass a fake server; by default TLS to a public address.
  mailConnect?: ImapConnect
  // People for crons that run in each person's time zone.
  people?: () => Person[]
  // Project DBs for handlers (ctx.db) and migrations on deploy.
  data?: ProjectData
  // Secrets handed to runtime VMs as placeholders. Their hosts join the egress allowlist.
  secrets?: SecretStore
  // Checks and records the VMs' OpenRouter requests.
  ai?: AiGateway
  autoRevert?: AutoRevertPolicy
  // Which builds to keep when old ones are removed after a deploy.
  buildRetention?: Pick<BuildCleanupOptions, 'keepVersions' | 'minAgeMs'>
  // Removes a container image artifact when its stored build is cleaned up.
  removeImage?: (ref: string) => Promise<void>
  invocationTimeoutMs?: number
  readyTimeoutMs?: number
  pendingTriggerGraceMs?: number
  maxLifetimeMs?: number
  // How long a version that found no room on the host waits before trying again.
  deployRetryMs?: number
  memory?: string
}

export type InvokeInput = {
  kind: InvocationKind
  name: string
  manual: boolean
  // Runs the branch's latest commit as a preview instead of the deployed version.
  branch?: string
  request?: SerializedRequest
  params?: Record<string, string>
  payload?: unknown
  caller?: Caller
}

export type InvokeOutcome = {
  invocationId: number
  version: number | null
  durationMs: number
} & ({ ok: true; response: SerializedResponse } | { ok: false; error: { name: string; message: string; stack?: string } })

// What runs for a project: the deployed version on main, or a branch preview
// (version null, the branch's latest commit).
type Deployed = {
  version: number | null
  commit: string
  branch?: string
  config: ProjectConfig
  routes: Route[]
  reason: Deployment['reason'] | 'current' | 'preview'
  health?: DeployHealth
  reverting?: boolean
  migrations?: Promise<Migration[]>
}

type Instance = {
  deployed: Deployed
  // Secrets are fixed when a VM starts, so a change starts a new one.
  secretsFingerprint: string
  transport: RuntimeTransport
  // Handler-mode bearer token; absent in app mode.
  token?: string
  handle: RuntimeHandle
  inflight: Set<number>
  // App-mode HTTP requests being reverse-proxied.
  appInflight: Set<number>
  // Invocations the VM took. A VM that served only the cron that started it has
  // nothing to stay up for.
  served: number
  // When it last got a call. 0 until the first one.
  lastUsedAt: number
  lines: Map<number, number>
  idleLog: LogLimiter
  stopping: boolean
  idleTimer?: NodeJS.Timeout
  lifetimeTimer?: NodeJS.Timeout
  onIdle: (() => void)[]
}

type ProjectState = {
  project: string
  branch?: string
  deployed?: Deployed
  loading?: Promise<Deployed>
  instance?: Instance
  // The newest deploy, and the timer for one that still waits for room.
  next?: Deployed
  retry?: NodeJS.Timeout
  starting?: { deployed: Deployed; secretsFingerprint: string; promise: Promise<Instance> }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function describe(deployed: Deployed): string {
  return deployed.branch === undefined
    ? `version ${deployed.version}`
    : `preview of ${deployed.branch} at ${deployed.commit.slice(0, 7)}`
}

function isPreview(branch: string | undefined): branch is string {
  return branch !== undefined && branch !== DEFAULT_BRANCH
}

export function createRuntime(host: Host, options: RuntimeOptions = {}) {
  const invocationTimeoutMs = options.invocationTimeoutMs ?? DEFAULT_INVOCATION_TIMEOUT_MS
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const pendingTriggerGraceMs = options.pendingTriggerGraceMs ?? DEFAULT_PENDING_TRIGGER_GRACE_MS
  const pendingTriggerTimers = new Set<NodeJS.Timeout>()
  const maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS
  const deployRetryMs = options.deployRetryMs ?? 10_000
  const policy = options.autoRevert ?? DEFAULT_AUTO_REVERT_POLICY
  const builder = createBuilder(host, options.buildBackend ?? options.startBuildVm)
  const vmBackend = createVmRuntimeBackend({ ...(options.createSandbox ? { createSandbox: options.createSandbox } : {}), ...(options.image ? { image: options.image } : {}) })
  function runtimeBackend(runtimeName: RuntimeName): RuntimeBackend | undefined {
    return options.runtimeBackends?.[runtimeName] ?? (runtimeName === 'vm' ? vmBackend : undefined)
  }
  // The VM backend is always built, but it can only boot when the host has a
  // sandbox factory and an image. Without one, deploys keep the old bookkeeping
  // behavior (invocations fail with an explanation).
  function backendConfigured(runtimeName: RuntimeName): boolean {
    const backend = runtimeBackend(runtimeName)
    if (!backend) return false
    if (backend === vmBackend) return Boolean(options.createSandbox && options.image)
    return true
  }
  const projects = new Map<string, ProjectState>()
  let proxySeq = 0
  // Projects being deleted. Nothing may start for them.
  const removing = new Set<string>()
  const people = options.people ?? (() => [])
  const scheduler = createScheduler(
    (project, name, personId) => {
      const person = personId === undefined ? undefined : people().find((p) => p.id === personId)
      // Taken off the allowlist since the cron was scheduled.
      if (personId !== undefined && !person) return
      const payload: PersonCronPayload | undefined = person && { person }
      void invoke(project, { kind: 'cron', name, manual: false, ...(payload ? { payload } : {}) }).catch((err: unknown) =>
        event(project, 'error', 'crash', `Cron "${name}" could not run: ${errorMessage(err)}`),
      )
    },
    { people },
  )
  const stopPeopleUpdates = onChange(host.db, (change) => {
    if (change.kind === 'people') scheduler.refreshPeople()
  })
  let pruneTimer: NodeJS.Timeout | undefined
  let pruning = false
  async function prune(): Promise<void> {
    if (pruning) return
    pruning = true
    try {
      await pruneInvocations(host)
      await reclaimFreePages(host.db)
    } catch (err) {
      console.error('Pruning old invocations failed', err)
    } finally {
      pruning = false
    }
  }

  // Main's state is keyed by the project name, previews by project and branch.
  function state(project: string, branch?: string): ProjectState {
    const key = branch === undefined ? project : `${project}\0${branch}`
    let s = projects.get(key)
    if (!s) projects.set(key, (s = { project, branch }))
    return s
  }

  // The deployed version's state and those of the project's previews.
  function statesOf(project: string): [string, ProjectState][] {
    return [...projects].filter(([, s]) => s.project === project)
  }

  // Whether a VM runs and which version is deployed show on the project's pages.
  function changed(project: string, branch: string | undefined) {
    publishChange(host.db, branch === undefined ? { kind: 'project', project } : { kind: 'branches', project })
  }

  function event(project: string, level: LogLevel, kind: LifecycleEvent, message: string, branch?: string) {
    try {
      appendLog(host, { project, branch, source: 'runtime', level, event: kind, message })
    } catch (err) {
      console.error(`Could not record a runtime event for ${project}: ${message}`, err)
    }
  }

  // What runs is the newest version on main. Only a deploy changes it, but after
  // a host restart it is read back from the versions table.
  async function deployment(project: string): Promise<Deployed> {
    if (removing.has(project)) throw new ProjectError(`${project} is being deleted`)
    const s = state(project)
    if (s.deployed) return s.deployed
    s.loading ??= (async () => {
      const [latest] = listVersions(host, project, 1)
      if (!latest) throw new ProjectError(`${project} has no deployed version`)
      const config = await readProjectConfig(host, project, latest.commit)
      const deployed: Deployed = {
        version: latest.number,
        commit: latest.commit,
        config,
        routes: parseRoutes(config.routes),
        reason: 'current',
      }
      s.deployed ??= deployed
      return s.deployed
    })().finally(() => {
      s.loading = undefined
    })
    return s.loading
  }

  // A preview runs the branch's latest commit. A new commit replaces the
  // preview's VM on the next invocation, like a deploy.
  async function branchDeployment(project: string, branch: string): Promise<Deployed> {
    if (removing.has(project)) throw new ProjectError(`${project} is being deleted`)
    const commit = await branchHead(host, project, branch)
    if (!commit) throw new ProjectError(`Branch "${branch}" does not exist in ${project}`)
    const s = state(project, branch)
    if (s.deployed?.commit === commit) return s.deployed
    if (!s.loading) {
      s.loading = (async () => {
        const config = await readProjectConfig(host, project, commit)
        const deployed: Deployed = { version: null, commit, branch, config, routes: parseRoutes(config.routes), reason: 'preview' }
        s.deployed = deployed
        return deployed
      })().finally(() => {
        s.loading = undefined
      })
    }
    const deployed = await s.loading
    return deployed.commit === commit ? deployed : branchDeployment(project, branch)
  }

  function deployedFor(project: string, branch: string | undefined): Promise<Deployed> {
    return isPreview(branch) ? branchDeployment(project, branch) : deployment(project)
  }

  async function applyEntryPoints(project: string, deployed: Deployed) {
    for (const problem of scheduler.set(project, deployed.config.crons)) {
      event(project, 'error', 'deploy', `Not scheduled: ${problem}`)
    }
    if (!options.triggers) return
    const results = await options.triggers.syncProjectTriggers(project, deployed.config.triggers)
    const pending: string[] = []
    for (const result of results) {
      if (result.status === 'failed') {
        event(project, 'error', 'trigger', `Trigger "${result.name}" could not be subscribed: ${result.error}`)
      } else if (result.status === 'pending') {
        pending.push(result.name)
        event(project, 'info', 'trigger', `Trigger "${result.name}" is subscribed once Home Assistant is connected`)
      }
    }
    if (pending.length > 0) warnIfStillPending(project, pending)
  }

  function warnIfStillPending(project: string, names: string[]) {
    const timer = setTimeout(() => {
      pendingTriggerTimers.delete(timer)
      if (options.homeAssistant?.status === 'connected') return
      const active = new Set(options.triggers?.active(project))
      for (const name of names.filter((n) => active.has(n))) {
        event(
          project,
          'warn',
          'trigger',
          `Trigger "${name}" is not active: Home Assistant has not connected for ${Math.round(pendingTriggerGraceMs / 1000)}s. It fires once Home Assistant connects`,
        )
      }
    }, pendingTriggerGraceMs)
    timer.unref()
    pendingTriggerTimers.add(timer)
  }

  function outputLogger(project: string, branch: string | undefined, tail: string[]) {
    let entries: NewLogEntry[] = []
    const splitters = (['stdout', 'stderr'] as const).map((stream) =>
      createLineSplitter((message) => {
        if (!message.trim()) return
        entries.push({ project, branch, source: 'runtime', level: stream === 'stderr' ? 'error' : 'info', message })
        tail.push(message)
        if (tail.length > OUTPUT_TAIL_LINES) tail.shift()
      }),
    )
    return (chunk: { stream: 'stdout' | 'stderr'; text: string }) => {
      splitters[chunk.stream === 'stderr' ? 1 : 0]!(chunk.text)
      const batch = entries
      entries = []
      try {
        appendLogs(host, batch)
      } catch (err) {
        console.error(`Could not record runtime output for ${project}`, err)
      }
    }
  }

  // Lines for an invocation of another project go to the project log without
  // one. Each invocation keeps at most MAX_LINES_PER_INVOCATION lines.
  function invocationLines(project: string, branch: string | undefined, inst: Instance | undefined) {
    // A preview's runner must not attach lines to main's invocations or another branch's.
    const owned = host.db.prepare(
      'SELECT 1 FROM invocations i JOIN projects p ON p.id = i.project_id WHERE i.id = ? AND p.name = ? AND i.branch IS ?',
    )
    const known = new Map<number, boolean>()
    const entries: NewLogEntry[] = []
    return {
      entries,
      add(entry: NewLogEntry) {
        let invocationId = entry.invocationId
        if (invocationId !== undefined) {
          if (!known.has(invocationId)) known.set(invocationId, owned.get(invocationId, project, branch ?? null) !== undefined)
          if (!known.get(invocationId)) invocationId = undefined
        }
        if (invocationId !== undefined && inst) {
          const count = (inst.lines.get(invocationId) ?? 0) + 1
          inst.lines.set(invocationId, count)
          if (count > MAX_LINES_PER_INVOCATION + 1) return
          if (count === MAX_LINES_PER_INVOCATION + 1) {
            entries.push({
              project,
              invocationId,
              source: 'runtime',
              level: 'warn',
              message: `More than ${MAX_LINES_PER_INVOCATION} log lines; the rest of this invocation's lines were dropped`,
            })
            return
          }
        }
        if (invocationId === undefined && inst) {
          const { keep, dropped } = inst.idleLog.take()
          if (!keep) return
          if (dropped) {
            entries.push({ project, source: 'runtime', level: 'warn', message: `${dropped} log lines dropped` })
          }
        }
        entries.push({ ...entry, invocationId })
      },
    }
  }

  async function handleInternal(
    project: string,
    deployed: Deployed,
    instance: () => Instance | undefined,
    request: Request,
  ): Promise<Response> {
    const { branch } = deployed
    const url = new URL(request.url)
    const route = `${request.method} ${url.pathname}`
    // Previews share the deployed version's files: unlike the DB there is no
    // copy per branch.
    if (url.pathname === FILES_PATH || url.pathname.startsWith(`${FILES_PATH}/`)) {
      return filesResponse(request, projectFilesDir(host, project))
    }
    if (!INTERNAL_ROUTES.has(route)) {
      return Response.json({ error: `${route} does not exist` }, { status: 404 })
    }
    const body = await request.text()
    if (body.length > MAX_INTERNAL_BODY_BYTES) return Response.json({ error: 'Request body too large' }, { status: 413 })
    if (route === 'POST /v1/db') {
      const data = options.data
      if (!data) return Response.json({ error: 'This Hobwork host has no hob DBs' }, { status: 503 })
      if (branch === undefined) return dbResponse(body, (request) => data.execute({ project }, request))
      deployed.migrations ??= readMigrationsFromGit(repoPath(host, project), deployed.commit)
      const migrations = deployed.migrations
      return dbResponse(body, (request) => data.executeOnBranch(project, branch, () => migrations, request))
    }
    if (route === 'POST /v1/ha') {
      const access: HaAccess =
        branch === undefined ? 'full' : { branch, allowed: () => getBranchHaApproval(host, project, branch) !== undefined }
      return haResponse(body, {
        ha: options.homeAssistant,
        access,
        services: () => getHaServices(host.db, getProject(host, project)?.id ?? -1),
        log: ({ invocation, level, message }) => {
          const lines = invocationLines(project, branch, instance())
          lines.add({ project, branch, invocationId: invocation, source: 'runtime', level, message })
          appendLogs(host, lines.entries)
        },
      })
    }
    if (route === 'POST /v1/browser') {
      const access: BrowserAccess =
        branch === undefined ? 'full' : { branch, allowed: () => getBranchBrowserApproval(host, project, branch) !== undefined }
      return browserResponse(body, {
        project,
        browser: options.browser,
        access,
        sites: () => deployed.config.browser.sites,
        secrets: () => {
          const assigned = options.secrets?.forSandbox(project) ?? {}
          return Object.fromEntries(Object.entries(assigned).map(([name, secret]) => [name, { value: secret.value, hosts: secret.hosts }]))
        },
        log: ({ invocation, level, message }) => {
          const lines = invocationLines(project, branch, instance())
          lines.add({ project, branch, invocationId: invocation, source: 'runtime', level, message })
          appendLogs(host, lines.entries)
        },
      })
    }
    if (route === 'POST /v1/mail') {
      // Reading never changes the mailbox, so previews read like the deployed
      // version. Workspaces have no route for it.
      return mailResponse(body, {
        connect: options.mailConnect,
        secrets: () => {
          const assigned = options.secrets?.forSandbox(project) ?? {}
          return Object.fromEntries(Object.entries(assigned).map(([name, secret]) => [name, { value: secret.value, hosts: secret.hosts }]))
        },
        log: ({ invocation, level, message }) => {
          const lines = invocationLines(project, branch, instance())
          lines.add({ project, branch, invocationId: invocation, source: 'runtime', level, message })
          appendLogs(host, lines.entries)
        },
      })
    }
    if (route === 'POST /v1/devices') {
      return devicesResponse(body, {
        devices: options.devices,
        project,
        access: branch === undefined ? 'full' : 'read',
        log: ({ invocation, level, message }) => {
          const lines = invocationLines(project, branch, instance())
          lines.add({ project, branch, invocationId: invocation, source: 'runtime', level, message })
          appendLogs(host, lines.entries)
        },
      })
    }
    let batch: LogBatch
    try {
      batch = JSON.parse(body) as LogBatch
    } catch {
      return Response.json({ error: 'Body must be JSON' }, { status: 400 })
    }
    const lines = invocationLines(project, branch, instance())
    for (const line of batch.lines ?? []) {
      lines.add({
        project,
        branch,
        invocationId: typeof line.invocation === 'number' ? line.invocation : undefined,
        source: 'handler',
        level: ['debug', 'info', 'warn', 'error'].includes(line.level) ? line.level : 'info',
        message: String(line.message),
        time: typeof line.time === 'string' && !Number.isNaN(Date.parse(line.time)) ? new Date(line.time).toISOString() : undefined,
      })
    }
    appendLogs(host, lines.entries)
    return new Response(null, { status: 204 })
  }

  async function waitReady(
    transport: RuntimeTransport,
    token: string | undefined,
    exited: Promise<unknown>,
    tail: string[],
    mode: AppMode,
    health: string | undefined,
  ): Promise<void> {
    let done = false
    const exit = exited.then(() => {
      done = true
    })
    const what = mode === 'handler' ? 'Runner' : 'App'
    const deadline = Date.now() + readyTimeoutMs
    while (true) {
      if (done) break
      if (Date.now() > deadline) {
        const hint = health ? ` (health check ${health})` : ''
        throw new Error(`${what} was not ready after ${readyTimeoutMs / 1000}s${hint}`)
      }
      let res: Response | undefined
      try {
        const raced = await Promise.race([
          transportFetch(transport, mode === 'handler' ? '/ready' : (health ?? '/'), {
            ...(mode === 'handler' && token ? { headers: { authorization: `Bearer ${token}` } } : {}),
            signal: AbortSignal.timeout(2000),
          }),
          exit,
        ])
        if (raced instanceof Response) res = raced
      } catch {
        // Not listening yet.
      }
      if (res) {
        if (mode === 'handler') {
          if (res.ok) {
            const version = await protocolVersionOf(res)
            if (version !== undefined && version > RUNNER_PROTOCOL_VERSION) {
              throw new Error(`Runner speaks protocol version ${version}; this host supports up to ${RUNNER_PROTOCOL_VERSION}`)
            }
            return
          }
          await res.body?.cancel().catch(() => {})
        } else if (health === undefined) {
          // Any HTTP answer means the server is listening.
          await res.body?.cancel().catch(() => {})
          return
        } else if (res.ok) {
          await res.body?.cancel().catch(() => {})
          return
        } else {
          await res.body?.cancel().catch(() => {})
        }
      }
      if (done) break
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`${what} exited during start${tail.length ? `:\n${tail.join('\n')}` : ''}`)
  }

  async function protocolVersionOf(res: Response): Promise<number | undefined> {
    try {
      const body = (await res.json()) as { protocolVersion?: unknown }
      return typeof body.protocolVersion === 'number' ? body.protocolVersion : undefined
    } catch {
      return undefined
    }
  }

  function secretsFingerprint(project: string): string {
    return options.secrets?.fingerprint(project) ?? ''
  }

  async function startInstance(project: string, deployed: Deployed, fingerprint: string): Promise<Instance> {
    const runtimeName = deployed.config.runtime
    const backend = runtimeBackend(runtimeName)
    if (!backend) {
      throw new RuntimeUnavailable(
        `This Hobwork host cannot run runtime "${runtimeName}": no "${runtimeName}" runtime backend is configured`,
      )
    }
    const build = await builder.ensure(project, deployed.commit)
    const secrets = options.secrets?.forSandbox(project) ?? {}
    const egress = [...new Set([...deployed.config.egress, ...(options.secrets?.hosts(project) ?? [])])]
    let inst: Instance | undefined
    const defaults = defaultResources().runtime
    const resources = resolveResources(
      'runtime',
      deployed.config.resources,
      {
        ...defaults,
        memoryMb: options.memory ? memoryMbOf(options.memory) : defaults.memoryMb,
      },
      { wasm: runtimeName === 'wasm' },
    )
    const label = deployed.branch === undefined ? `runtime ${project} v${deployed.version}` : `preview ${project}/${deployed.branch}`
    let entrypoint: Entrypoint | undefined = deployed.config.entrypoint
    if (entrypoint === undefined && deployed.config.mode === 'app') {
      const plan = await planProjectAtCommit(
        repoPath(host, project),
        deployed.commit,
        deployed.config.scripts,
        deployed.config.mode,
        runtimeName,
      )
      entrypoint = plan.entrypoint
    }
    // A Wasm component is the entrypoint itself; a single dist/*.wasm is
    // selected automatically by the Wasm backend when none is configured.
    if (deployed.config.mode === 'app' && entrypoint === undefined && runtimeName !== 'wasm') {
      throw new Error(
        'app mode needs an entrypoint: set "entrypoint" in hobwork.json or add a manifest (package.json main/bin/start, Cargo.toml, go.mod or pyproject.toml) the host can detect',
      )
    }
    const tail: string[] = []
    const token = deployed.config.mode === 'handler' ? randomBytes(32).toString('hex') : undefined
    let handle: RuntimeHandle | undefined
    try {
      handle = await backend.start({
        project,
        ...(deployed.branch === undefined ? {} : { branch: deployed.branch }),
        version: deployed.version,
        config: deployed.config,
        commit: deployed.commit,
        buildDir: build,
        ...(deployed.config.mode === 'app'
          ? {
              dataDir:
                deployed.branch === undefined
                  ? join(host.dataDir, 'projects', project, 'app-data')
                  : join(
                      host.dataDir,
                      'projects',
                      project,
                      'app-data',
                      'previews',
                      encodeURIComponent(deployed.branch),
                    ),
            }
          : {}),
        ...(entrypoint !== undefined ? { entrypoint } : {}),
        port: deployed.config.port ?? (deployed.config.mode === 'handler' ? RUNNER_PORT : DEFAULT_APP_PORT),
        ...(token === undefined ? {} : { token }),
        label,
        egress,
        secrets,
        resources,
        env: {},
        internal: (request) => handleInternal(project, deployed, () => inst, request),
        streamInternal: streamsFileBody,
        ...(options.ai
          ? {
              intercept: options.ai.interceptor(
                project,
                deployed.branch === undefined ? { source: 'runtime' } : { source: 'preview', branch: deployed.branch },
              ),
            }
          : {}),
        onOutput: outputLogger(project, deployed.branch, tail),
        onEgressBlocked: (blocked) => event(project, 'warn', 'egress-blocked', blockedEgressMessage(blocked), deployed.branch),
        onSecretRefused: ({ hostname, message }) =>
          event(project, 'warn', 'secret', `Refused an outgoing request to ${hostname}: ${message}`, deployed.branch),
      })
      await waitReady(handle.transport, handle.token, handle.exited, tail, deployed.config.mode, deployed.config.health)
      inst = {
        deployed,
        secretsFingerprint: fingerprint,
        transport: handle.transport,
        ...(handle.token === undefined ? {} : { token: handle.token }),
        handle,
        inflight: new Set(),
        appInflight: new Set(),
        served: 0,
        lastUsedAt: 0,
        lines: new Map(),
        idleLog: createLogLimiter(),
        stopping: false,
        onIdle: [],
      }
      const started = inst
      started.lifetimeTimer = setTimeout(() => {
        void renew(project, started, `reached its maximum lifetime of ${Math.round(maxLifetimeMs / 1000)}s`)
      }, maxLifetimeMs)
      started.lifetimeTimer.unref()
      void handle.exited.then(
        (value) => {
          if (started.stopping) return
          const result = (value ?? {}) as { exitCode?: number; signal?: number }
          const reason = result.signal ? `signal ${result.signal}` : `exit code ${result.exitCode ?? 'unknown'}`
          const process = deployed.config.mode === 'handler' ? 'runner' : 'app'
          event(project, 'error', 'crash', `Runtime of ${describe(deployed)} crashed: ${process} ended with ${reason}`, deployed.branch)
          void retire(project, started, 'crashed')
        },
        () => {},
      )
      return inst
    } catch (err) {
      await handle?.stop().catch(() => {})
      throw err
    }
  }

  function ensureInstance(project: string, deployed: Deployed): Promise<Instance> {
    const s = state(project, deployed.branch)
    const fingerprint = secretsFingerprint(project)
    const current = s.instance
    if (current && current.deployed === deployed && current.secretsFingerprint === fingerprint && !current.stopping) {
      return Promise.resolve(current)
    }
    if (s.starting?.deployed === deployed && s.starting.secretsFingerprint === fingerprint) return s.starting.promise
    return launch(project, deployed, fingerprint)
  }

  // Starts a VM and, once it is ready, puts it in the place of the current one.
  function launch(project: string, deployed: Deployed, fingerprint: string, renewing?: string): Promise<Instance> {
    const s = state(project, deployed.branch)
    const promise = (async () => {
      const started = performance.now()
      const inst = await startInstance(project, deployed, fingerprint)
      if (s.deployed !== deployed) {
        await retire(project, inst, 'a newer version was deployed while it started')
        throw new Error('A newer version was deployed while the runtime started. Try again')
      }
      const old = s.instance
      s.instance = inst
      changed(project, deployed.branch)
      event(
        project,
        'info',
        'start',
        `Runtime of ${describe(deployed)} started in ${Math.round(performance.now() - started)}ms`,
        deployed.branch,
      )
      if (old) {
        const reason = old.deployed !== deployed ? `replaced by ${describe(deployed)}` : (renewing ?? 'secrets changed')
        void retire(project, old, reason)
      }
      armIdle(project, inst)
      return inst
    })()
    s.starting = { deployed, secretsFingerprint: fingerprint, promise }
    void promise
      .finally(() => {
        if (s.starting?.promise === promise) s.starting = undefined
      })
      .catch(() => {})
    return promise
  }

  // Ends a VM's lifetime. A deployed version still in use gets its next VM first.
  async function renew(project: string, inst: Instance, reason: string) {
    const { deployed } = inst
    const s = state(project, deployed.branch)
    const inUse = inst.inflight.size > 0 || inst.appInflight.size > 0 || Date.now() - inst.lastUsedAt < RENEW_IF_USED_WITHIN_MS
    if (deployed.branch === undefined && inUse && s.instance === inst && s.deployed === deployed && !s.starting) {
      await launch(project, deployed, secretsFingerprint(project), reason).catch((err: unknown) =>
        event(project, 'warn', 'start', `The next runtime of ${describe(deployed)} did not start: ${errorMessage(err)}`),
      )
    }
    await retire(project, inst, reason)
  }

  // Waits for running invocations (up to the invocation timeout), then stops the VM.
  async function retire(project: string, inst: Instance, reason: string) {
    if (inst.stopping) return
    inst.stopping = true
    clearTimeout(inst.idleTimer)
    clearTimeout(inst.lifetimeTimer)
    const s = state(project, inst.deployed.branch)
    if (s.instance === inst) {
      s.instance = undefined
      changed(project, inst.deployed.branch)
    }
    if (inst.inflight.size || inst.appInflight.size) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, invocationTimeoutMs)
        inst.onIdle.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    await inst.handle.stop().catch((err: unknown) => console.error(`Stopping the runtime VM of ${project} failed`, err))
    event(project, 'info', 'stop', `Runtime of ${describe(inst.deployed)} stopped: ${reason}`, inst.deployed.branch)
    // Preview builds are never among the kept versions, so they go once no VM uses them.
    if (inst.deployed.branch !== undefined && !removing.has(project)) await removeOldBuilds(project)
  }

  // Stops the project's runtime VMs that serve nothing, so the VM budget can use
  // their room. One that is running an invocation stays and gives its share back
  // when it stops. The hob pays a cold start the next time it is invoked.
  async function retireIfIdle(project: string): Promise<boolean> {
    const idle = statesOf(project)
      .map(([, s]) => s.instance)
      .filter((inst): inst is Instance => inst !== undefined && !inst.stopping && !inst.inflight.size && !inst.appInflight.size)
    await Promise.all(idle.map((inst) => retire(project, inst, 'the VM budget needed the room')))
    return idle.length > 0
  }

  function armIdle(project: string, inst: Instance) {
    clearTimeout(inst.idleTimer)
    if (inst.stopping || inst.inflight.size || inst.appInflight.size) return
    const { config, branch } = inst.deployed
    const timeout = branch === undefined ? config.idleTimeoutMs : Math.min(config.idleTimeoutMs, PREVIEW_IDLE_TIMEOUT_MS)
    inst.idleTimer = setTimeout(() => {
      if (!inst.inflight.size && !inst.appInflight.size) void retire(project, inst, `idle for ${Math.round(timeout / 1000)}s`)
    }, timeout)
    inst.idleTimer.unref()
  }

  function scheduleAutoRevert(project: string, deployed: Deployed, reason: string): number | undefined {
    // Restores are never reverted, so a broken restore cannot start a loop.
    if (deployed.reason !== 'merge' || deployed.reverting || !options.revert || deployed.version === null) return undefined
    const target = deployed.version - 1
    if (target < 1) return undefined
    deployed.reverting = true
    event(project, 'error', 'auto-revert', `Version ${deployed.version} is broken: ${reason}. Restoring version ${target} automatically`)
    const revert = options.revert
    // Deploy runs inside delivery's per-project queue, which the restore joins,
    // so it must not be awaited here.
    setImmediate(() => {
      if (state(project).deployed !== deployed) return
      revert({
        project,
        version: target,
        summary: `Auto-revert to version ${target}: version ${deployed.version} ${reason}`,
      }).catch((err: unknown) =>
        event(project, 'error', 'auto-revert', `Restoring version ${target} failed: ${errorMessage(err)}`),
      )
    })
    return target
  }

  async function callRunner(inst: Instance, message: InvokeRequest): Promise<InvokeResult> {
    let res: Response
    try {
      res = await transportFetch(inst.transport, '/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(inst.token ? { authorization: `Bearer ${inst.token}` } : {}) },
        body: JSON.stringify({ protocolVersion: RUNNER_PROTOCOL_VERSION, ...message }),
        signal: AbortSignal.timeout(invocationTimeoutMs),
      })
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') {
        return {
          ok: false,
          error: { name: 'TimeoutError', message: `Timed out after ${invocationTimeoutMs / 1000}s. The handler may still be running` },
        }
      }
      throw err
    }
    if (!res.ok) throw new Error(`the runner answered HTTP ${res.status}: ${(await res.text()).trim()}`)
    return JSON.parse(await readLimited(res)) as InvokeResult
  }

  // Reverse-proxies an app-mode request to the app server inside the runtime.
  // `path` is the path+query the app sees. The app origin's session/cross-app
  // rules are enforced by the caller before this runs.
  async function proxyApp(
    project: string,
    branch: string | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    options: { path: string; sandboxed?: boolean; responseHeaders?: Record<string, string> },
  ): Promise<void> {
    const deployed = await deployedFor(project, branch)
    let inst: Instance
    try {
      inst = await ensureInstance(project, deployed)
    } catch (err) {
      if (res.headersSent) return void res.destroy()
      const unavailable = err instanceof RuntimeUnavailable || err instanceof HostBusyError
      res.writeHead(unavailable ? 503 : 500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(
        JSON.stringify({
          error: unavailable ? errorMessage(err) : `The app failed to start: ${errorMessage(err)}`,
        }),
      )
      return
    }
    const requestId = ++proxySeq
    inst.appInflight.add(requestId)
    inst.lastUsedAt = Date.now()
    clearTimeout(inst.idleTimer)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      inst.appInflight.delete(requestId)
      if (!inst.inflight.size && !inst.appInflight.size) inst.onIdle.splice(0).forEach((resolve) => resolve())
      armIdle(project, inst)
    }

    const privateHeaders = new Set(['authorization', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade'])
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(incomingHeaders(req.headers))) {
      const lower = name.toLowerCase()
      if (privateHeaders.has(lower)) continue
      if (lower === 'cookie') {
        const kept = value
          .split(';')
          .map((part) => part.trim())
          .filter((part) => {
            const cookieName = part.split('=')[0]?.trim() ?? ''
            return ![
              'hobwork_session',
              '__host-hobwork_session',
              'hobwork_app',
              '__host-hobwork_app',
              'hobwork_share',
              '__host-hobwork_share',
            ].includes(cookieName.toLowerCase())
          })
        if (kept.length) headers.cookie = kept.join('; ')
        continue
      }
      headers[lower] = value
    }
    if (req.headers.host) headers.host = req.headers.host
    const proto = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'
    if (req.headers.host && headers['x-forwarded-host'] === undefined) headers['x-forwarded-host'] = req.headers.host
    if (headers['x-forwarded-proto'] === undefined) headers['x-forwarded-proto'] = proto

    const signal = AbortSignal.timeout(invocationTimeoutMs)
    const upstream = requestTransport(inst.transport, {
      path: options.path,
      method: req.method ?? 'GET',
      headers,
      signal,
    })
    let timedOut = false
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      const wasTimeout = (err as Error).name === 'TimeoutError' || signal.aborted
      if (wasTimeout) timedOut = true
      cleanup()
      if (res.headersSent) return void res.destroy(err)
      res.writeHead(wasTimeout ? 504 : 502, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(
        JSON.stringify({
          error: wasTimeout
            ? `The app did not answer within ${invocationTimeoutMs / 1000}s`
            : `The app could not be reached: ${err.message}`,
        }),
      )
      if (wasTimeout) void retire(project, inst, 'an app request timed out')
    })
    upstream.on('response', (upRes) => {
      const outHeaders: Record<string, string | string[]> = {}
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        const name = upRes.rawHeaders[i]!.toLowerCase()
        const value = upRes.rawHeaders[i + 1]!
        if (privateHeaders.has(name) || name === 'content-length') continue
        if (options.sandboxed && (name === 'set-cookie' || name === 'content-security-policy' || name === 'x-content-type-options')) continue
        const existing = outHeaders[name]
        outHeaders[name] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value]
      }
      if (options.sandboxed) {
        outHeaders['content-security-policy'] = "sandbox; default-src 'none'"
        outHeaders['x-content-type-options'] = 'nosniff'
      }
      for (const [name, value] of Object.entries(options.responseHeaders ?? {})) {
        const existing = outHeaders[name]
        if (name === 'content-security-policy' && existing !== undefined) {
          outHeaders[name] = [...(Array.isArray(existing) ? existing : [existing]), value]
        } else {
          outHeaders[name] = value
        }
      }
      if (!res.headersSent) res.writeHead(upRes.statusCode ?? 502, outHeaders)
      upRes.pipe(res)
      upRes.on('error', (err: unknown) => {
        cleanup()
        res.destroy(err instanceof Error ? err : undefined)
      })
    })
    res.on('finish', cleanup)
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy()
      cleanup()
    })
    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
    void timedOut
  }

  async function readLimited(res: Response): Promise<string> {
    const tooLarge = () => new Error(`the handler's response is larger than ${MAX_RESPONSE_BODY_BYTES / 1024 / 1024}MB`)
    if (Number(res.headers.get('content-length')) > MAX_INVOKE_RESULT_BYTES) {
      await res.body?.cancel()
      throw tooLarge()
    }
    const chunks: Uint8Array[] = []
    let size = 0
    if (res.body) {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length
        if (size > MAX_INVOKE_RESULT_BYTES) throw tooLarge()
        chunks.push(chunk)
      }
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  async function run(project: string, deployed: Deployed, input: InvokeInput, handler: string): Promise<InvokeOutcome> {
    const invocationId = startInvocation(host, {
      project,
      version: deployed.version,
      branch: deployed.branch,
      kind: input.kind,
      name: input.name,
      manual: input.manual,
    })
    const started = performance.now()
    const running = state(project, deployed.branch).instance
    // Nothing was serving the hob when this call arrived, so a cron starts the
    // VM for itself alone.
    const startedByThis = running === undefined || running.stopping
    let inst: Instance | undefined
    let result: InvokeResult
    let timedOut = false
    try {
      inst = await ensureInstance(project, deployed)
      inst.served++
      inst.lastUsedAt = Date.now()
      inst.inflight.add(invocationId)
      clearTimeout(inst.idleTimer)
      result = await callRunner(inst, {
        invocation: { id: invocationId, kind: input.kind, name: input.name, manual: input.manual },
        handler,
        request: input.request,
        params: input.params,
        payload: input.payload,
        caller: input.caller,
      })
      timedOut = !result.ok && result.error.name === 'TimeoutError'
    } catch (err) {
      // A busy host says nothing about the version, like a host without a runtime backend.
      const unavailable = err instanceof RuntimeUnavailable || err instanceof HostBusyError
      result = {
        ok: false,
        error: {
          name: unavailable ? 'RuntimeUnavailable' : 'RuntimeError',
          message: unavailable ? errorMessage(err) : `The runtime failed: ${errorMessage(err)}`,
        },
      }
    } finally {
      if (inst) {
        inst.inflight.delete(invocationId)
        inst.lines.delete(invocationId)
        if (!inst.inflight.size) inst.onIdle.splice(0).forEach((resolve) => resolve())
        if (timedOut) {
          // The handler may still be running, and code that outlives its
          // invocation must not serve later ones.
          void retire(project, inst, 'an invocation timed out')
        } else if (input.kind === 'cron' && startedByThis && inst.served === 1) {
          // A tick that had to boot a VM leaves nothing behind it: the next one
          // boots one just as well, and the host needs the room meanwhile.
          void retire(project, inst, 'a cron started it and nothing else used it')
        } else {
          armIdle(project, inst)
        }
      }
    }
    const durationMs = performance.now() - started
    const httpStatus = result.ok && (input.kind === 'route' || input.kind === 'webhook') ? result.response.status : undefined
    finishInvocation(host, invocationId, {
      status: result.ok ? 'ok' : 'error',
      durationMs,
      httpStatus,
      ...(result.ok ? {} : { error: `${result.error.name}: ${result.error.message}`, stack: result.error.stack }),
    })
    if (!result.ok) {
      appendLog(host, {
        project,
        branch: deployed.branch,
        invocationId,
        source: 'runtime',
        level: 'error',
        message: `${input.kind} "${input.name}" failed: ${result.error.stack ?? `${result.error.name}: ${result.error.message}`}`,
      })
    }
    // A host without a runtime backend says nothing about the version.
    const counts = result.ok || result.error.name !== 'RuntimeUnavailable'
    const revertReason = counts ? deployed.health?.record(result.ok, Date.now()) : undefined
    if (revertReason) scheduleAutoRevert(project, deployed, revertReason)
    return { invocationId, version: deployed.version, durationMs: Math.round(durationMs), ...result }
  }

  async function invoke(project: string, input: InvokeInput): Promise<InvokeOutcome> {
    const deployed = await deployedFor(project, input.branch)
    if (deployed.config.mode === 'app') {
      throw new ProjectError(`${project} runs in app mode: its HTTP routes are served by its app, not handler entries`)
    }
    const entry = entriesOf(deployed.config, input.kind)[input.name]
    if (!entry) {
      const names = Object.keys(entriesOf(deployed.config, input.kind))
      throw new ProjectError(
        `${project} ${describe(deployed)} has no ${input.kind} "${input.name}". ${
          names.length ? `Its ${input.kind}s: ${names.join(', ')}` : `It has no ${input.kind}s`
        }`,
      )
    }
    return run(project, deployed, input, entry.handler)
  }

  // The version before `version`, which keeps serving while a newer one waits
  // for room on the host.
  async function versionBefore(project: string, version: number): Promise<Deployed | undefined> {
    const earlier = listVersions(host, project, 2).find((v) => v.number < version)
    if (!earlier) return undefined
    const config = await readProjectConfig(host, project, earlier.commit)
    return {
      version: earlier.number,
      commit: earlier.commit,
      config,
      routes: parseRoutes(config.routes),
      reason: 'current',
    }
  }

  async function deploy(deployment: Deployment): Promise<void> {
    const { project, version, commit, reason } = deployment
    event(project, 'info', 'deploy', `Deploying version ${version} (${reason})`)
    const config = await readProjectConfig(host, project, commit)
    try {
      await builder.ensure(project, commit)
    } catch (err) {
      event(project, 'error', 'deploy', `Version ${version} has no build: ${errorMessage(err)}`)
      throw err
    }
    const deployed: Deployed = {
      version,
      commit,
      config,
      routes: parseRoutes(config.routes),
      reason,
      health: createDeployHealth(policy, Date.now()),
    }
    const s = state(project)
    clearTimeout(s.retry)
    s.next = deployed
    try {
      await options.data?.migrate(project, commit)
    } catch (err) {
      // The dry run passed, so the production data changed since. The version
      // cannot run without its schema.
      s.deployed = deployed
      changed(project, undefined)
      const message = `Version ${version} did not start: ${errorMessage(err)}`
      event(project, 'error', 'migration', message)
      const target = scheduleAutoRevert(project, deployed, 'could not migrate the hob DB')
      throw new Error(target ? `${message}\nRestoring version ${target} automatically.` : message)
    }
    if (!backendConfigured(deployed.config.runtime)) return switchTo(project, deployed)
    s.deployed ??= await versionBefore(project, version)
    await bringUp(project, deployed)
  }

  async function switchTo(project: string, deployed: Deployed): Promise<void> {
    state(project).deployed = deployed
    changed(project, undefined)
    await applyEntryPoints(project, deployed)
  }

  // Starts the VM of a new version and only then switches to it, so that a full
  // host leaves the old version serving. It tries again until there is room or
  // a newer version arrives.
  async function bringUp(project: string, deployed: Deployed): Promise<void> {
    const s = state(project)
    const { version } = deployed
    const previous = s.deployed
    const fingerprint = secretsFingerprint(project)
    let inst: Instance
    try {
      inst = await startInstance(project, deployed, fingerprint)
    } catch (err) {
      if (s.next !== deployed || removing.has(project)) return
      if (err instanceof HostBusyError && previous) {
        event(
          project,
          'warn',
          'deploy',
          `Version ${version} waits for room on the host, version ${previous.version} keeps serving: ${errorMessage(err)}`,
        )
        s.retry = setTimeout(() => {
          void bringUp(project, deployed).catch((retryErr: unknown) =>
            console.error(`Deploying version ${version} of ${project} failed`, retryErr),
          )
        }, deployRetryMs)
        s.retry.unref()
        return
      }
      await switchTo(project, deployed)
      const message = `Version ${version} did not start: ${errorMessage(err)}`
      event(project, 'error', 'crash', message)
      const target = scheduleAutoRevert(project, deployed, `did not start`)
      throw new Error(target ? `${message}\nRestoring version ${target} automatically.` : message)
    }
    if (s.next !== deployed || removing.has(project)) {
      await retire(project, inst, 'a newer version was deployed while it started')
      return
    }
    // The minutes the health check watches start when the version starts to serve.
    deployed.health = createDeployHealth(policy, Date.now())
    const old = s.instance
    s.instance = inst
    await switchTo(project, deployed)
    event(project, 'info', 'start', `Runtime of ${describe(deployed)} started`)
    if (old) void retire(project, old, `replaced by ${describe(deployed)}`)
    armIdle(project, inst)
    event(project, 'info', 'deploy', `Version ${version} is live`)
    await removeOldBuilds(project)
  }

  // Commits whose builds a VM runs or is starting with, previews included.
  function inUseCommits(project: string): string[] {
    return statesOf(project).flatMap(([, s]) =>
      // A preview without a VM starts from its branch again, building it if needed.
      [s.branch === undefined ? s.deployed?.commit : undefined, s.next?.commit, s.instance?.deployed.commit, s.starting?.deployed.commit].filter(
        (commit): commit is string => commit !== undefined,
      ),
    )
  }

  async function removeOldBuilds(project: string): Promise<void> {
    try {
      await cleanupBuilds(host, project, {
        ...options.buildRetention,
        inUse: inUseCommits(project),
        ...(options.removeImage ? { removeImage: options.removeImage } : {}),
      })
    } catch (err) {
      console.error(`Removing old builds of ${project} failed`, err)
    }
  }

  // Stops everything the project runs right away, without waiting for running
  // invocations, and keeps anything new from starting until forget().
  async function remove(project: string): Promise<void> {
    removing.add(project)
    scheduler.remove(project)
    await options.triggers?.removeProject(project)
    const states = statesOf(project)
    for (const [key, s] of states) {
      clearTimeout(s.retry)
      projects.delete(key)
    }
    const instances = (
      await Promise.all(states.map(async ([, s]) => [s.instance, await s.starting?.promise.catch(() => undefined)]))
    )
      .flat()
      .filter((inst): inst is Instance => inst !== undefined)
    await Promise.all([...new Set(instances)].map((inst) => stopNow(project, inst)))
    for (const [, s] of states) if (s.branch !== undefined) await options.data?.closeBranch(project, s.branch)
  }

  async function stopNow(project: string, inst: Instance): Promise<void> {
    if (inst.stopping) return
    inst.stopping = true
    clearTimeout(inst.idleTimer)
    clearTimeout(inst.lifetimeTimer)
    await inst.handle.stop().catch((err: unknown) => console.error(`Stopping the runtime VM of ${project} failed`, err))
  }

  // Stops a branch's preview right away, without waiting for running invocations.
  async function removePreview(project: string, branch: string): Promise<void> {
    const key = `${project}\0${branch}`
    const s = projects.get(key)
    if (!s) return
    projects.delete(key)
    const starting = await s.starting?.promise.catch(() => undefined)
    for (const inst of new Set([s.instance, starting])) if (inst) await stopNow(project, inst)
    changed(project, branch)
    await removeOldBuilds(project)
  }

  // Registers the crons and triggers of the project's current version.
  async function load(project: string): Promise<void> {
    await applyEntryPoints(project, await deployment(project))
  }

  return {
    deploy,
    invoke,
    proxyApp,
    // "app" proxies the app origin to the entrypoint; "handler" invokes handler entries.
    async mode(project: string, branch?: string): Promise<AppMode> {
      return (await deployedFor(project, branch)).config.mode
    },
    load,
    remove,
    removePreview,
    retireIfIdle,
    // Called once the project is gone, so its name can be used again.
    forget(project: string): void {
      for (const [key] of statesOf(project)) projects.delete(key)
      removing.delete(project)
    },
    removeOldBuilds,
    async route(project: string, branch?: string): Promise<{ routes: Route[]; version: number | null }> {
      const deployed = await deployedFor(project, branch)
      return { routes: deployed.routes, version: deployed.version }
    },
    // The extra Content-Security-Policy sources the deployed version (or the branch) declares.
    async csp(project: string, branch?: string): Promise<CspSources> {
      return (await deployedFor(project, branch)).config.csp
    },
    // The directories of hob files the deployed version (or the branch) serves.
    async staticMounts(project: string, branch?: string): Promise<StaticMount[]> {
      return (await deployedFor(project, branch)).config.static
    },
    // The uploads the deployed version (or the branch) declares, and the triggers that run for each.
    async uploads(project: string, branch?: string): Promise<{ uploads: ProjectConfig['uploads']; triggers: ProjectConfig['triggers'] }> {
      const { config } = await deployedFor(project, branch)
      return { uploads: config.uploads, triggers: config.triggers }
    },
    // Which paths of the app open the Hobwork app, from the deployed version (or the branch).
    async appLinks(project: string, branch?: string): Promise<{ appLinks: ProjectConfig['appLinks']; static: StaticMount[] }> {
      const { config } = await deployedFor(project, branch)
      return { appLinks: config.appLinks, static: config.static }
    },
    // The hobs whose apps may send requests to this one, as its deployed version (or the branch) declares.
    async crossAppRequests(project: string, branch?: string): Promise<string[]> {
      return (await deployedFor(project, branch)).config.crossAppRequests
    },
    // What the deployed version declares in hobwork.json, or a branch's latest commit.
    async config(project: string, branch?: string): Promise<{ config: ProjectConfig; version: number | null }> {
      const deployed = await deployedFor(project, branch)
      return { config: deployed.config, version: deployed.version }
    },
    // The deployed version's build, or the branch's for a preview, built
    // first when it has none yet.
    async build(project: string, branch?: string): Promise<string> {
      return builder.ensure(project, (await deployedFor(project, branch)).commit)
    },
    // The deployed version's build (or the branch's) if it is stored, without building it.
    async storedBuild(project: string, branch?: string): Promise<string | undefined> {
      const { commit } = await deployedFor(project, branch)
      const dir = buildDir(host, project, await treeOf(repoPath(host, project), commit))
      return existsSync(dir) ? dir : undefined
    },
    async webhookExists(project: string, name: string, branch?: string): Promise<boolean> {
      return name in (await deployedFor(project, branch)).config.webhooks
    },
    crons(project: string): ScheduledCron[] {
      return scheduler.list(project)
    },
    status(project: string): { version: number | null; running: boolean } {
      const s = projects.get(project)
      return { version: s?.deployed?.version ?? null, running: Boolean(s?.instance && !s.instance.stopping) }
    },
    // Whether a branch preview's VM runs, and which commit it runs.
    previewStatus(project: string, branch: string): { commit: string | null; running: boolean } {
      const s = projects.get(`${project}\0${branch}`)
      return { commit: s?.deployed?.commit ?? null, running: Boolean(s?.instance && !s.instance.stopping) }
    },
    get canRun(): boolean {
      return Object.keys(options.runtimeBackends ?? {}).length > 0 || Boolean(options.createSandbox && options.image)
    },
    async removeImage(ref: string): Promise<void> {
      await options.removeImage?.(ref)
    },
    async start(): Promise<void> {
      failInterruptedInvocations(host, takeCrash(host.dataDir))
      await prune()
      pruneTimer = setInterval(() => void prune(), PRUNE_INTERVAL_MS)
      pruneTimer.unref()
      for (const { name } of listProjects(host)) {
        await load(name).catch((err: unknown) => console.error(`Loading the entry points of ${name} failed`, err))
      }
    },
    async stop(): Promise<void> {
      clearInterval(pruneTimer)
      for (const timer of pendingTriggerTimers) clearTimeout(timer)
      pendingTriggerTimers.clear()
      stopPeopleUpdates()
      scheduler.stop()
      for (const s of projects.values()) clearTimeout(s.retry)
      await Promise.all(
        [...projects.values()].flatMap((s) => (s.instance ? [retire(s.project, s.instance, 'host shutting down')] : [])),
      )
    },
  }
}

export type Runtime = ReturnType<typeof createRuntime>
