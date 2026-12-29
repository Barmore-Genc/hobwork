import type { Dirent } from 'node:fs'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Host } from '../host.ts'
import type { LifecycleEvent, LogLevel, LogSource } from './logs.ts'

// Each hob has its own directory of plaintext log files, one JSON object per
// line. A stream keeps its current file and the one before it (hobwork.log and
// hobwork.log.1, problems.log and problems.log.1). The two streams share one
// 4 MiB budget per hob, so the problems stream cannot push the logs past it.
export type LogStream = 'logs' | 'problems'

type StreamLimits = { fileBytes: number; files: number }

// 2 x 1.75 MiB and 2 x 256 KiB: 4 MiB in all.
const STREAM_LIMITS: Record<LogStream, StreamLimits> = {
  logs: { fileBytes: 1792 * 1024, files: 2 },
  problems: { fileBytes: 256 * 1024, files: 2 },
}

export function logStreamLimits(stream: LogStream): StreamLimits {
  return STREAM_LIMITS[stream]
}

const STREAM_FILE: Record<LogStream, string> = { logs: 'hobwork.log', problems: 'problems.log' }
const READ_CHUNK_BYTES = 64 * 1024
const NEWLINE = 10

export type StoredLogLine = {
  id: number
  time: string
  level: LogLevel
  source: LogSource
  branch: string | null
  invocationId: number | null
  event: LifecycleEvent | null
  message: string
}

export type LogLineInput = Omit<StoredLogLine, 'id'>

export type FileInfo = { firstId: number; lastId: number; minTime: string; maxTime: string }

export type LogFile = { name: string; path: string; current: boolean }

// A crash during an append can leave the last line without its newline; the
// next append starts on a line of its own so the torn one stays the only loss.
type StreamState = { size: number; current: FileInfo | null; needsNewline: boolean }

type ProjectState = {
  streams: Record<LogStream, StreamState>
  // Rotated files are never written again, so what is in them is read once.
  rotated: Record<LogStream, Map<string, FileInfo>>
}

type Store = { nextId: number; projects: Map<string, ProjectState> }

const stores = new WeakMap<Host, Store>()

export function logsRoot(host: Host): string {
  return join(host.dataDir, 'logs')
}

export function projectLogsDir(host: Host, project: string): string {
  return join(logsRoot(host), project)
}

// Warn and error lifecycle lines are also kept in a stream of their own, so
// the problems views find them without reading every handler line.
function isProblemLine(line: StoredLogLine): boolean {
  return line.event !== null && (line.level === 'warn' || line.level === 'error')
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code
}

// Log IDs stay unique across hobs, as they were in the table, so a list that
// mixes lines of several hobs (the problems view) can key on them.
function store(host: Host): Store {
  let s = stores.get(host)
  if (s) return s
  s = { nextId: 1, projects: new Map() }
  stores.set(host, s)
  let entries: Dirent[] = []
  try {
    entries = readdirSync(logsRoot(host), { withFileTypes: true })
  } catch (err) {
    if (errno(err) !== 'ENOENT') throw err
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(logsRoot(host), entry.name)
    const newest = streamFileNames(dir, 'logs').at(-1)
    if (!newest) continue
    const last = linesReverse(join(dir, newest)).next().value as StoredLogLine | undefined
    if (last) s.nextId = Math.max(s.nextId, last.id + 1)
  }
  return s
}

function parseLine(text: string): StoredLogLine | undefined {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if (typeof value.id !== 'number' || typeof value.time !== 'string' || typeof value.message !== 'string') return undefined
    return {
      id: value.id,
      time: value.time,
      level: value.level as LogLevel,
      source: value.source as LogSource,
      branch: typeof value.branch === 'string' ? value.branch : null,
      invocationId: typeof value.invocationId === 'number' ? value.invocationId : null,
      event: typeof value.event === 'string' ? (value.event as LifecycleEvent) : null,
      message: value.message,
    }
  } catch {
    // A line cut short by a crash or a full disk is skipped.
    return undefined
  }
}

function serialize(line: StoredLogLine): string {
  const out: Record<string, unknown> = { id: line.id, time: line.time, level: line.level, source: line.source }
  if (line.branch !== null) out.branch = line.branch
  if (line.invocationId !== null) out.invocationId = line.invocationId
  if (line.event !== null) out.event = line.event
  out.message = line.message
  return JSON.stringify(out)
}

function streamFileNames(dir: string, stream: LogStream): string[] {
  const base = STREAM_FILE[stream]
  const { files } = STREAM_LIMITS[stream]
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    if (errno(err) === 'ENOENT') return []
    throw err
  }
  const rotated: { n: number; name: string }[] = []
  let current = false
  for (const name of names) {
    if (name === base) {
      current = true
      continue
    }
    if (!name.startsWith(`${base}.`)) continue
    const suffix = name.slice(base.length + 1)
    if (!/^\d+$/.test(suffix)) continue
    const n = Number(suffix)
    if (n >= 1 && n <= files - 1) rotated.push({ n, name })
  }
  rotated.sort((a, b) => b.n - a.n)
  return [...rotated.map((entry) => entry.name), ...(current ? [base] : [])]
}

function computeFileInfo(path: string): FileInfo | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if (errno(err) === 'ENOENT') return undefined
    throw err
  }
  let info: FileInfo | undefined
  for (const raw of text.split('\n')) {
    if (!raw) continue
    const line = parseLine(raw)
    if (!line) continue
    if (!info) {
      info = { firstId: line.id, lastId: line.id, minTime: line.time, maxTime: line.time }
      continue
    }
    if (line.id < info.firstId) info.firstId = line.id
    if (line.id > info.lastId) info.lastId = line.id
    if (line.time < info.minTime) info.minTime = line.time
    if (line.time > info.maxTime) info.maxTime = line.time
  }
  return info
}

function loadProjectState(host: Host, project: string): ProjectState {
  const s = store(host)
  const dir = projectLogsDir(host, project)
  const state: ProjectState = {
    streams: {
      logs: { size: 0, current: null, needsNewline: false },
      problems: { size: 0, current: null, needsNewline: false },
    },
    rotated: { logs: new Map(), problems: new Map() },
  }
  for (const stream of ['logs', 'problems'] as const) {
    const base = STREAM_FILE[stream]
    const path = join(dir, base)
    if (!existsSync(path)) continue
    const info = computeFileInfo(path)
    const size = statSync(path).size
    state.streams[stream] = { size, current: info ?? null, needsNewline: size > 0 && !endsWithNewline(path, size) }
    if (stream === 'logs' && info) s.nextId = Math.max(s.nextId, info.lastId + 1)
  }
  s.projects.set(project, state)
  return state
}

function projectState(host: Host, project: string): ProjectState {
  return store(host).projects.get(project) ?? loadProjectState(host, project)
}

function rotateFiles(dir: string, stream: LogStream, state: ProjectState): void {
  const base = STREAM_FILE[stream]
  const { files } = STREAM_LIMITS[stream]
  const rotated = state.rotated[stream]
  const oldest = `${base}.${files - 1}`
  rmSync(join(dir, oldest), { force: true })
  rotated.delete(oldest)
  for (let n = files - 2; n >= 1; n--) {
    const from = `${base}.${n}`
    if (existsSync(join(dir, from))) renameSync(join(dir, from), join(dir, `${base}.${n + 1}`))
    const info = rotated.get(from)
    if (info) {
      rotated.delete(from)
      rotated.set(`${base}.${n + 1}`, info)
    }
  }
  const streamState = state.streams[stream]
  const current = join(dir, STREAM_FILE[stream])
  if (existsSync(current)) renameSync(current, join(dir, `${STREAM_FILE[stream]}.1`))
  if (streamState.current) rotated.set(`${STREAM_FILE[stream]}.1`, streamState.current)
  streamState.size = 0
  streamState.current = null
  streamState.needsNewline = false
}

function endsWithNewline(path: string, size: number): boolean {
  const fd = openSync(path, 'r')
  try {
    const last = Buffer.allocUnsafe(1)
    readSync(fd, last, 0, 1, size - 1)
    return last[0] === NEWLINE
  } finally {
    closeSync(fd)
  }
}

function writeLines(dir: string, stream: LogStream, state: ProjectState, lines: StoredLogLine[]): void {
  const path = join(dir, STREAM_FILE[stream])
  const streamState = state.streams[stream]
  if (streamState.needsNewline) {
    appendFileSync(path, '\n')
    streamState.size += 1
    streamState.needsNewline = false
  }
  let pending = ''
  let pendingBytes = 0
  const flush = () => {
    if (!pending) return
    appendFileSync(path, pending)
    streamState.size += pendingBytes
    pending = ''
    pendingBytes = 0
  }
  const { fileBytes } = STREAM_LIMITS[stream]
  for (const line of lines) {
    const text = `${serialize(line)}\n`
    const bytes = Buffer.byteLength(text)
    if (streamState.size + pendingBytes > 0 && streamState.size + pendingBytes + bytes > fileBytes) {
      flush()
      rotateFiles(dir, stream, state)
    }
    pending += text
    pendingBytes += bytes
    const info = streamState.current
    if (!info) {
      streamState.current = { firstId: line.id, lastId: line.id, minTime: line.time, maxTime: line.time }
      continue
    }
    if (line.id < info.firstId) info.firstId = line.id
    if (line.id > info.lastId) info.lastId = line.id
    if (line.time < info.minTime) info.minTime = line.time
    if (line.time > info.maxTime) info.maxTime = line.time
  }
  flush()
}

function writeBoth(dir: string, state: ProjectState, lines: StoredLogLine[]): void {
  writeLines(dir, 'logs', state, lines)
  const problems = lines.filter(isProblemLine)
  if (problems.length) writeLines(dir, 'problems', state, problems)
}

export function appendLogLines(host: Host, project: string, lines: LogLineInput[]): void {
  if (!lines.length) return
  const s = store(host)
  const state = projectState(host, project)
  const dir = projectLogsDir(host, project)
  mkdirSync(dir, { recursive: true })
  const stored = lines.map((line) => ({ id: s.nextId++, ...line }))
  writeBoth(dir, state, stored)
}

// Lines moved out of the old logs table keep their IDs.
export function writeStoredLines(host: Host, project: string, lines: StoredLogLine[]): void {
  if (!lines.length) return
  const s = store(host)
  const state = projectState(host, project)
  const dir = projectLogsDir(host, project)
  mkdirSync(dir, { recursive: true })
  for (const line of lines) s.nextId = Math.max(s.nextId, line.id + 1)
  writeBoth(dir, state, lines)
}

export function lastLogLineId(host: Host, project: string): number {
  const current = projectState(host, project).streams.logs.current
  if (current) return current.lastId
  const newest = logFileEntries(host, project, 'logs').at(-1)
  return newest ? (logFileInfo(host, project, newest, 'logs')?.lastId ?? 0) : 0
}

export function logFileEntries(host: Host, project: string, stream: LogStream = 'logs'): LogFile[] {
  const dir = projectLogsDir(host, project)
  return streamFileNames(dir, stream).map((name) => ({
    name,
    path: join(dir, name),
    current: name === STREAM_FILE[stream],
  }))
}

export function logFileInfo(host: Host, project: string, file: LogFile, stream: LogStream = 'logs'): FileInfo | undefined {
  const state = projectState(host, project)
  if (file.current) return state.streams[stream].current ?? undefined
  const cached = state.rotated[stream].get(file.name)
  if (cached) return cached
  const info = computeFileInfo(file.path)
  if (info) state.rotated[stream].set(file.name, info)
  return info
}

// Lines of a file from the end to the start, reading only as much of the file
// as it takes to get there.
export function* linesReverse(path: string): Generator<StoredLogLine> {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (err) {
    if (errno(err) === 'ENOENT') return
    throw err
  }
  try {
    let end = fstatSync(fd).size
    let carry = Buffer.alloc(0)
    while (end > 0) {
      const start = Math.max(0, end - READ_CHUNK_BYTES)
      const chunk = Buffer.allocUnsafe(end - start)
      readSync(fd, chunk, 0, chunk.length, start)
      end = start
      const data = carry.length ? Buffer.concat([chunk, carry]) : chunk
      let lineEnd = data.length
      for (let i = data.length - 1; i >= 0; i--) {
        if (data[i] !== NEWLINE) continue
        const piece = data.subarray(i + 1, lineEnd)
        if (piece.length) {
          const line = parseLine(piece.toString('utf8'))
          if (line) yield line
        }
        lineEnd = i
      }
      // Bytes before the first newline belong to a line that starts in an earlier chunk.
      carry = data.subarray(0, lineEnd)
      if (end === 0 && carry.length) {
        const line = parseLine(carry.toString('utf8'))
        if (line) yield line
      }
    }
  } finally {
    closeSync(fd)
  }
}

export function forgetProjectLogs(host: Host, project: string): void {
  stores.get(host)?.projects.delete(project)
}

export function deleteProjectLogs(host: Host, project: string): void {
  rmSync(projectLogsDir(host, project), { recursive: true, force: true })
  forgetProjectLogs(host, project)
}
