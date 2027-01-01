import { EventEmitter } from 'node:events'
import { publishChange } from '../changes.ts'
import type { Host } from '../host.ts'
import { truncateMiddle } from '../mcp/output.ts'
import { DEFAULT_BRANCH, requireProject } from '../projects.ts'
import {
  appendLogLines,
  lastLogLineId,
  linesReverse,
  logFileEntries,
  logFileInfo,
  writeStoredLines,
  type LogLineInput,
  type StoredLogLine,
} from './log-files.ts'

export type InvocationKind = 'route' | 'webhook' | 'cron' | 'trigger'
export type InvocationStatus = 'running' | 'ok' | 'error'
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogSource = 'handler' | 'runtime' | 'pipeline'
export type LifecycleEvent =
  | 'start'
  | 'stop'
  | 'crash'
  | 'deploy'
  | 'auto-revert'
  | 'egress-blocked'
  | 'trigger'
  | 'pipeline'
  | 'merge'
  | 'migration'
  | 'db'
  | 'secret'
  | 'project'
  | 'ai-limit'
  | 'home-assistant'

export const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error']

export type InvocationRecord = {
  id: number
  project: string
  version: number | null
  // Set for a branch preview; null for the deployed version on main.
  branch: string | null
  kind: InvocationKind
  name: string
  manual: boolean
  status: InvocationStatus
  httpStatus: number | null
  error: string | null
  stack: string | null
  startedAt: string
  durationMs: number | null
}

export type LogEntry = {
  id: number
  project: string
  branch: string | null
  invocationId: number | null
  source: LogSource
  level: LogLevel
  event: LifecycleEvent | null
  message: string
  time: string
}

export type NewLogEntry = {
  project: string
  // For lines from a branch preview.
  branch?: string
  invocationId?: number
  source: LogSource
  level: LogLevel
  event?: LifecycleEvent
  message: string
  time?: string
}

export const MAX_MESSAGE_CHARS = 8_000
const RETENTION_DAYS = 30
const PRUNE_BATCH_ROWS = 2_000
const LEGACY_EXPORT_BATCH = 10_000

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"

// Wakes tail_logs waiters. Keyed by project name.
const appended = new EventEmitter()
appended.setMaxListeners(0)

function projectId(host: Host, project: string): number {
  return requireProject(host, project).id
}

export function startInvocation(
  host: Host,
  invocation: {
    project: string
    version: number | null
    branch?: string
    kind: InvocationKind
    name: string
    manual: boolean
  },
): number {
  const row = host.db
    .prepare('INSERT INTO invocations (project_id, version, branch, kind, name, manual) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
    .get(
      projectId(host, invocation.project),
      invocation.version,
      invocation.branch ?? null,
      invocation.kind,
      invocation.name,
      invocation.manual ? 1 : 0,
    )
  if (!row) throw new Error('Invocation insert returned no row')
  const id = Number(row.id)
  publishChange(host.db, { kind: 'invocations', project: invocation.project, id })
  return id
}

export function finishInvocation(
  host: Host,
  id: number,
  result: { status: 'ok' | 'error'; durationMs: number; httpStatus?: number; error?: string; stack?: string },
): void {
  const row = host.db
    .prepare(
      `UPDATE invocations SET status = ?, duration_ms = ?, http_status = ?, error = ?, stack = ? WHERE id = ?
       RETURNING (SELECT name FROM projects WHERE id = project_id) AS project`,
    )
    .get(
      result.status,
      Math.round(result.durationMs),
      result.httpStatus ?? null,
      result.error === undefined ? null : truncateMiddle(result.error, MAX_MESSAGE_CHARS),
      result.stack === undefined ? null : truncateMiddle(result.stack, MAX_MESSAGE_CHARS),
      id,
    )
  if (row) publishChange(host.db, { kind: 'invocations', project: String(row.project), id })
}

// Invocations do not survive a host restart.
export function failInterruptedInvocations(host: Host, crash?: string): void {
  const error = crash ? `Interrupted by a host restart after a crash: ${crash}` : 'Interrupted by a host restart'
  host.db
    .prepare(
      `UPDATE invocations SET status = 'error', error = ?,
         duration_ms = CAST((julianday(${NOW}) - julianday(started_at)) * 86400000 AS INTEGER)
       WHERE status = 'running'`,
    )
    .run(error)
}

const SELECT_INVOCATION = `SELECT i.id, p.name AS project, i.version, i.branch, i.kind, i.name, i.manual, i.status, i.http_status,
    i.error, i.stack, i.started_at, i.duration_ms
  FROM invocations i JOIN projects p ON p.id = i.project_id`

function conditions(sql?: string, value?: string) {
  const where: string[] = []
  const params: (string | number | null)[] = []
  const add = (condition: string, ...values: (string | number | null)[]) => {
    where.push(condition)
    params.push(...values)
  }
  if (sql !== undefined && value !== undefined) add(sql, value)
  return { where, params, add }
}

function nullableNumber(value: unknown): number | null {
  return value === null ? null : Number(value)
}

function nullableString(value: unknown): string | null {
  return value === null ? null : String(value)
}

function toInvocation(row: Record<string, unknown>): InvocationRecord {
  return {
    id: Number(row.id),
    project: String(row.project),
    version: nullableNumber(row.version),
    branch: nullableString(row.branch),
    kind: String(row.kind) as InvocationKind,
    name: String(row.name),
    manual: row.manual === 1,
    status: String(row.status) as InvocationStatus,
    httpStatus: nullableNumber(row.http_status),
    error: nullableString(row.error),
    stack: nullableString(row.stack),
    startedAt: String(row.started_at),
    durationMs: nullableNumber(row.duration_ms),
  }
}

export function getInvocation(host: Host, id: number): InvocationRecord | undefined {
  const row = host.db.prepare(`${SELECT_INVOCATION} WHERE i.id = ?`).get(id)
  return row ? toInvocation(row) : undefined
}

export const ALL_BRANCHES = '*'

// Branch previews are kept out of logs and runs unless asked for: main when
// left out, every version for '*', or one branch's previews.
export function branchFilter(value: string | null | undefined): string | null | undefined {
  if (value === ALL_BRANCHES) return undefined
  return !value || value === DEFAULT_BRANCH ? null : value
}

export type InvocationFilter = {
  // All projects when left out.
  project?: string
  // A branch name, or null for main only. Undefined means all.
  branch?: string | null
  kind?: InvocationKind
  name?: string
  status?: InvocationStatus
  version?: number
  since?: string
  beforeId?: number
  // Started before this time.
  before?: string
  limit: number
}

// Newest first.
export function listInvocations(host: Host, filter: InvocationFilter): InvocationRecord[] {
  const { where, params, add } = conditions(filter.project === undefined ? undefined : 'p.name = ?', filter.project)
  if (filter.branch !== undefined) add('i.branch IS ?', filter.branch)
  if (filter.kind) add('i.kind = ?', filter.kind)
  if (filter.name) add('i.name = ?', filter.name)
  if (filter.status) add('i.status = ?', filter.status)
  if (filter.version !== undefined) add('i.version = ?', filter.version)
  if (filter.since) add('i.started_at >= ?', filter.since)
  if (filter.beforeId !== undefined) add('i.id < ?', filter.beforeId)
  if (filter.before) add('i.started_at < ?', filter.before)
  return host.db
    .prepare(`${SELECT_INVOCATION} WHERE ${where.join(' AND ') || '1'} ORDER BY i.id DESC LIMIT ?`)
    .all(...params, filter.limit)
    .map(toInvocation)
}

export function appendLogs(host: Host, entries: NewLogEntry[]): void {
  if (!entries.length) return
  const now = new Date().toISOString()
  const checked = new Set<string>()
  const byProject = new Map<string, LogLineInput[]>()
  for (const entry of entries) {
    if (!checked.has(entry.project)) {
      requireProject(host, entry.project)
      checked.add(entry.project)
    }
    const lines = byProject.get(entry.project) ?? []
    lines.push({
      time: entry.time ?? now,
      level: entry.level,
      source: entry.source,
      branch: entry.branch ?? null,
      invocationId: entry.invocationId ?? null,
      event: entry.event ?? null,
      message: truncateMiddle(entry.message, MAX_MESSAGE_CHARS),
    })
    byProject.set(entry.project, lines)
  }
  for (const [project, lines] of byProject) appendLogLines(host, project, lines)
  for (const project of byProject.keys()) {
    appended.emit(project)
    publishChange(host.db, { kind: 'logs', project })
  }
}

export function appendLog(host: Host, entry: NewLogEntry): void {
  appendLogs(host, [entry])
}

export type LogFilter = {
  project: string
  // A branch name, or null for main only. Undefined means all.
  branch?: string | null
  invocationId?: number
  // Log IDs are a cursor: lines after this one.
  afterId?: number
  since?: string
  until?: string
  source?: LogSource
  minLevel?: LogLevel
  // Only lifecycle lines (deploys, starts, crashes, blocked requests, ...).
  eventsOnly?: boolean
  limit: number
}

function matchesFilter(line: StoredLogLine, filter: LogFilter, levels: Set<LogLevel> | undefined): boolean {
  if (filter.invocationId !== undefined && line.invocationId !== filter.invocationId) return false
  if (filter.branch !== undefined && line.branch !== filter.branch) return false
  if (filter.afterId !== undefined && line.id <= filter.afterId) return false
  if (filter.since && line.time < filter.since) return false
  if (filter.until && line.time > filter.until) return false
  if (filter.source && line.source !== filter.source) return false
  if (filter.eventsOnly && line.event === null) return false
  if (levels && !levels.has(line.level)) return false
  return true
}

function toLogEntry(project: string, line: StoredLogLine): LogEntry {
  return {
    id: line.id,
    project,
    branch: line.branch,
    invocationId: line.invocationId,
    source: line.source,
    level: line.level,
    event: line.event,
    message: line.message,
    time: line.time,
  }
}

// Oldest first. Without afterId or since, returns the latest `limit` lines.
export function queryLogs(host: Host, filter: LogFilter): LogEntry[] {
  const files = logFileEntries(host, filter.project, 'logs')
  const levels =
    filter.minLevel && filter.minLevel !== 'debug'
      ? new Set(LOG_LEVELS.slice(LOG_LEVELS.indexOf(filter.minLevel)))
      : undefined
  const keep = (line: StoredLogLine) => matchesFilter(line, filter, levels)
  const fromStart = filter.afterId !== undefined || filter.since !== undefined || filter.invocationId !== undefined
  // Lines of an invocation are written while it runs, so a file that ends
  // before its start time holds none of them.
  let startTime: string | undefined
  if (filter.invocationId !== undefined) {
    const row = host.db.prepare('SELECT started_at FROM invocations WHERE id = ?').get(filter.invocationId)
    if (row) startTime = String(row.started_at)
  }
  const found: StoredLogLine[] = []
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i]!
    const info = logFileInfo(host, filter.project, file, 'logs')
    if (!fromStart) {
      if (filter.until && info && info.minTime > filter.until) continue
      for (const line of linesReverse(file.path)) {
        if (keep(line)) found.push(line)
        if (found.length >= filter.limit) return found.reverse().map((line) => toLogEntry(filter.project, line))
      }
      continue
    }
    if (filter.afterId !== undefined) {
      if (info === undefined) continue
      if (info.lastId <= filter.afterId) break
    }
    if (filter.since && (!info || info.maxTime < filter.since)) continue
    if (filter.until && info && info.minTime > filter.until) continue
    if (startTime && (!info || info.maxTime < startTime)) continue
    let reachedStart = false
    for (const line of linesReverse(file.path)) {
      if (filter.afterId !== undefined && line.id <= filter.afterId) {
        reachedStart = true
        break
      }
      if (!keep(line)) continue
      // Walking backwards, the oldest lines seen so far are the ones to keep.
      found.push(line)
      if (found.length > filter.limit) found.shift()
    }
    if (reachedStart) break
  }
  return found.reverse().map((line) => toLogEntry(filter.project, line))
}

export function lastLogId(host: Host, project: string): number {
  return lastLogLineId(host, project)
}

// Distinct runtime lines without an event, such as the Home Assistant calls a
// hob made.
export function runtimeMessages(host: Host, project: string, prefix: string): string[] {
  const messages = new Set<string>()
  for (const file of logFileEntries(host, project, 'logs')) {
    for (const line of linesReverse(file.path)) {
      if (line.source === 'runtime' && line.event === null && line.message.startsWith(prefix)) messages.add(line.message)
    }
  }
  return [...messages]
}

export type ProblemLogFilter = {
  project?: string
  branch?: string | null
  since?: string
  before?: string
  limit: number
}

export type ProblemLogEntry = LogEntry & { event: LifecycleEvent }

// Lifecycle events at warn or error across hobs, newest first.
export function queryProblemEvents(host: Host, filter: ProblemLogFilter): ProblemLogEntry[] {
  const projects =
    filter.project !== undefined
      ? [filter.project]
      : host.db
          .prepare('SELECT name FROM projects ORDER BY name')
          .all()
          .map((row) => String(row.name))
  const found: ProblemLogEntry[] = []
  for (const project of projects) {
    const files = logFileEntries(host, project, 'problems')
    let kept = 0
    for (let i = files.length - 1; i >= 0 && kept < filter.limit; i--) {
      const file = files[i]!
      const info = logFileInfo(host, project, file, 'problems')
      if (filter.since && (!info || info.maxTime < filter.since)) continue
      if (filter.before && info && info.minTime >= filter.before) continue
      for (const line of linesReverse(file.path)) {
        if (line.event === null) continue
        if (filter.since && line.time < filter.since) continue
        if (filter.before && line.time >= filter.before) continue
        if (filter.branch !== undefined && line.branch !== filter.branch) continue
        found.push({ ...toLogEntry(project, line), event: line.event })
        kept++
        if (kept >= filter.limit) break
      }
    }
  }
  found.sort((a, b) => (a.time === b.time ? b.id - a.id : a.time < b.time ? 1 : -1))
  return found.slice(0, filter.limit)
}

// Resolves when a line is appended for the project, or after timeoutMs.
export function waitForLogs(project: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      appended.off(project, done)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, timeoutMs)
    appended.on(project, done)
    signal?.addEventListener('abort', done, { once: true })
  })
}

// Log lines live in files that rotate by size (see log-files.ts); invocations
// stay in the host DB. Small batches between turns of the event loop keep the
// host answering requests while old rows are removed.
export async function pruneInvocations(host: Host): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const remove = host.db.prepare('DELETE FROM invocations WHERE id IN (SELECT id FROM invocations WHERE started_at < ? LIMIT ?)')
  for (;;) {
    const { changes } = remove.run(cutoff, PRUNE_BATCH_ROWS)
    if (Number(changes) < PRUNE_BATCH_ROWS) break
    await new Promise((resolve) => setImmediate(resolve))
  }
}

// Log lines were rows of the host DB before they moved to files. The first
// start of this version moves them to each hob's files with their IDs and
// removes them from the DB as it goes. Lines already in the files, from a
// start cut off halfway, are skipped, so the move can run again safely.
export function exportLegacyLogs(host: Host): void {
  const count = host.db.prepare('SELECT count(*) AS n FROM logs').get()
  if (!count || Number(count.n) === 0) return
  const select = host.db.prepare(
    `SELECT id, branch, invocation_id, source, level, event, message, time FROM logs
     WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?`,
  )
  const remove = host.db.prepare('DELETE FROM logs WHERE project_id = ? AND id <= ?')
  for (const project of host.db.prepare('SELECT id, name FROM projects ORDER BY id').all()) {
    const projectId = Number(project.id)
    const name = String(project.name)
    let after = 0
    for (;;) {
      const rows = select.all(projectId, after, LEGACY_EXPORT_BATCH)
      if (!rows.length) break
      const known = lastLogLineId(host, name)
      const lines: StoredLogLine[] = []
      for (const row of rows) {
        const id = Number(row.id)
        after = id
        if (id <= known) continue
        lines.push({
          id,
          time: String(row.time),
          level: String(row.level) as LogLevel,
          source: String(row.source) as LogSource,
          branch: row.branch === null ? null : String(row.branch),
          invocationId: row.invocation_id === null ? null : Number(row.invocation_id),
          event: row.event === null ? null : (String(row.event) as LifecycleEvent),
          message: String(row.message),
        })
      }
      writeStoredLines(host, name, lines)
      remove.run(projectId, after)
    }
  }
}

// The newest invocation on main of every entry point, keyed by `${kind} ${name}`.
export function latestInvocations(host: Host, project: string): Map<string, InvocationRecord> {
  const rows = host.db
    .prepare(
      `${SELECT_INVOCATION} WHERE i.id IN (
         SELECT max(i2.id) FROM invocations i2 JOIN projects p2 ON p2.id = i2.project_id
         WHERE p2.name = ? AND i2.branch IS NULL GROUP BY i2.kind, i2.name
       )`,
    )
    .all(project)
    .map(toInvocation)
  return new Map(rows.map((i) => [`${i.kind} ${i.name}`, i]))
}
