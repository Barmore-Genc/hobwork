import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createProject, requireProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { forgetProjectLogs, logStreamLimits } from './log-files.ts'
import {
  appendLog,
  appendLogs,
  exportLegacyLogs,
  failInterruptedInvocations,
  finishInvocation,
  getInvocation,
  lastLogId,
  listInvocations,
  MAX_MESSAGE_CHARS,
  pruneInvocations,
  queryLogs,
  queryProblemEvents,
  startInvocation,
  waitForLogs,
} from './logs.ts'

let host: ReturnType<typeof createTestHost>

beforeEach(async () => {
  host = createTestHost()
  await createProject(host, 'filament')
  await createProject(host, 'alarms')
})

afterEach(() => host.dispose())

function invocation(name = 'tick') {
  return startInvocation(host, { project: 'filament', version: 2, kind: 'cron', name, manual: false })
}

test('records invocations and lists them newest first with filters', () => {
  const a = invocation('a')
  const b = invocation('b')
  finishInvocation(host, a, { status: 'ok', durationMs: 12.4 })
  finishInvocation(host, b, { status: 'error', durationMs: 3, error: 'Error: x', stack: 'Error: x\n    at y' })
  expect(getInvocation(host, a)).toMatchObject({ project: 'filament', version: 2, status: 'ok', durationMs: 12 })
  expect(listInvocations(host, { project: 'filament', limit: 10 }).map((i) => i.id)).toEqual([b, a])
  expect(listInvocations(host, { project: 'filament', status: 'error', limit: 10 })).toEqual([
    expect.objectContaining({ id: b, error: 'Error: x', stack: 'Error: x\n    at y' }),
  ])
  expect(listInvocations(host, { project: 'filament', beforeId: b, limit: 10 }).map((i) => i.id)).toEqual([a])
  expect(listInvocations(host, { project: 'alarms', limit: 10 })).toEqual([])
})

test('queries logs by invocation, cursor, level and source', () => {
  const id = invocation()
  appendLogs(host, [
    { project: 'filament', invocationId: id, source: 'handler', level: 'debug', message: 'one' },
    { project: 'filament', invocationId: id, source: 'handler', level: 'error', message: 'two' },
    { project: 'filament', source: 'runtime', level: 'info', event: 'start', message: 'started' },
    { project: 'alarms', source: 'runtime', level: 'info', message: 'other project' },
  ])
  const all = queryLogs(host, { project: 'filament', limit: 10 })
  expect(all.map((l) => l.message)).toEqual(['one', 'two', 'started'])
  expect(queryLogs(host, { project: 'filament', invocationId: id, limit: 10 }).map((l) => l.message)).toEqual(['one', 'two'])
  expect(queryLogs(host, { project: 'filament', afterId: all[0]!.id, limit: 1 }).map((l) => l.message)).toEqual(['two'])
  expect(queryLogs(host, { project: 'filament', minLevel: 'info', limit: 10 }).map((l) => l.message)).toEqual(['two', 'started'])
  expect(queryLogs(host, { project: 'filament', source: 'runtime', limit: 10 })[0]).toMatchObject({ event: 'start' })
  // Without a starting point: the latest lines, still oldest first.
  expect(queryLogs(host, { project: 'filament', limit: 2 }).map((l) => l.message)).toEqual(['two', 'started'])
  expect(lastLogId(host, 'filament')).toBe(all[2]!.id)
})

test('cuts long messages', () => {
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'x'.repeat(MAX_MESSAGE_CHARS * 2) })
  const [line] = queryLogs(host, { project: 'filament', limit: 1 })
  expect(line!.message.length).toBeLessThan(MAX_MESSAGE_CHARS + 100)
  expect(line!.message).toContain('characters omitted')
})

test('wakes waiters when lines arrive', async () => {
  const waiting = waitForLogs('filament', 5000)
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'hi' })
  await waiting
  const started = Date.now()
  await waitForLogs('filament', 50)
  expect(Date.now() - started).toBeGreaterThanOrEqual(40)
})

test('names the crash that interrupted an invocation', () => {
  const id = invocation()
  failInterruptedInvocations(host, 'Error: boom')
  expect(getInvocation(host, id)).toMatchObject({ error: 'Interrupted by a host restart after a crash: Error: boom' })
})

test('fails invocations interrupted by a restart and prunes old invocations', async () => {
  const id = invocation()
  failInterruptedInvocations(host)
  expect(getInvocation(host, id)).toMatchObject({ status: 'error', error: 'Interrupted by a host restart' })
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'old', time: '2020-01-01T00:00:00.000Z' })
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'new' })
  host.db.prepare("UPDATE invocations SET started_at = '2020-01-01T00:00:00.000Z'").run()
  await pruneInvocations(host)
  expect(queryLogs(host, { project: 'filament', limit: 10 }).map((l) => l.message)).toEqual(['old', 'new'])
  expect(getInvocation(host, id)).toBeUndefined()
})

test('removes old invocations in batches', async () => {
  const id = invocation('recent')
  const insert = host.db.prepare(
    "INSERT INTO invocations (project_id, version, kind, name, manual, status, started_at) VALUES (?, 1, 'cron', ?, 0, 'ok', ?)",
  )
  for (let i = 0; i < 2_500; i++) insert.run(requireProject(host, 'filament').id, `old ${i}`, '2020-01-01T00:00:00.000Z')
  expect(Number(host.db.prepare('SELECT count(*) AS n FROM invocations').get()!.n)).toBe(2_501)
  await pruneInvocations(host)
  expect(listInvocations(host, { project: 'filament', limit: 10 }).map((i) => i.id)).toEqual([id])
})

test('starts a line of its own after a line a crash left without a newline', () => {
  const path = join(host.dataDir, 'logs', 'filament', 'hobwork.log')
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'before' })
  writeFileSync(path, `${readFileSync(path, 'utf8')}{"id":2,"time":"2026-12-01T00:00:00.000Z","level":"info","source":"handler","mes`)
  forgetProjectLogs(host, 'filament')
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'after' })
  expect(queryLogs(host, { project: 'filament', limit: 10 }).map((l) => l.message)).toEqual(['before', 'after'])
})

test('writes log lines as plaintext JSON lines in the hob log directory', () => {
  const id = invocation()
  appendLog(host, { project: 'filament', invocationId: id, branch: 'spools', source: 'handler', level: 'warn', message: 'spool low' })
  const text = readFileSync(join(host.dataDir, 'logs', 'filament', 'hobwork.log'), 'utf8')
  const lines = text.trimEnd().split('\n')
  expect(lines).toHaveLength(1)
  expect(JSON.parse(lines[0]!)).toEqual({
    id: 1,
    time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
    level: 'warn',
    source: 'handler',
    branch: 'spools',
    invocationId: id,
    message: 'spool low',
  })
  expect(Number(host.db.prepare('SELECT count(*) AS n FROM logs').get()!.n)).toBe(0)
})

test('rotates the log file by size and reads across the two files', () => {
  const { fileBytes, files } = logStreamLimits('logs')
  expect(files).toBe(2)
  const big = 'x'.repeat(4_000)
  const count = Math.floor(fileBytes / 4_100) + 40
  appendLogs(
    host,
    Array.from({ length: count }, (_, i) => ({ project: 'filament', source: 'handler' as const, level: 'info' as const, message: `${i} ${big}` })),
  )
  const dir = join(host.dataDir, 'logs', 'filament')
  expect(readdirSync(dir).sort()).toEqual(['hobwork.log', 'hobwork.log.1'])
  expect(lastLogId(host, 'filament')).toBe(count)
  expect(queryLogs(host, { project: 'filament', limit: 1 }).map((l) => l.message.split(' ')[0])).toEqual([String(count - 1)])
  expect(queryLogs(host, { project: 'filament', limit: 3 }).map((l) => Number(l.message.split(' ')[0]))).toEqual([count - 3, count - 2, count - 1])
  const first = JSON.parse(readFileSync(join(dir, 'hobwork.log'), 'utf8').split('\n')[0]!) as { id: number; message: string }
  const firstIndex = Number(first.message.split(' ')[0])
  expect(firstIndex).toBeGreaterThan(0)
  // A cursor just before the newer file continues into it.
  const next = queryLogs(host, { project: 'filament', afterId: first.id - 1, limit: 2 })
  expect(next.map((l) => Number(l.message.split(' ')[0]))).toEqual([firstIndex, firstIndex + 1])
  expect(next[0]!.id).toBe(first.id)
})

test('keeps two files of the main log and drops the older one on rotation', () => {
  const dir = join(host.dataDir, 'logs', 'filament')
  const { fileBytes } = logStreamLimits('logs')
  mkdirSync(dir, { recursive: true })
  const line = (id: number, message: string, time: string) => `${JSON.stringify({ id, time, level: 'info', source: 'handler', message })}\n`
  writeFileSync(join(dir, 'hobwork.log.1'), line(100, 'oldest', '2026-01-01T00:00:00.000Z'))
  writeFileSync(join(dir, 'hobwork.log'), line(200, 'y'.repeat(fileBytes - 100), '2026-01-02T00:00:00.000Z'))
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'after rotation' })
  expect(readdirSync(dir).sort()).toEqual(['hobwork.log', 'hobwork.log.1'])
  const firstMessage = (name: string) => (JSON.parse(readFileSync(join(dir, name), 'utf8').split('\n')[0]!) as { message: string }).message
  expect(firstMessage('hobwork.log')).toBe('after rotation')
  expect(firstMessage('hobwork.log.1')).toMatch(/^y+$/)
  expect(readFileSync(join(dir, 'hobwork.log.1'), 'utf8')).not.toContain('oldest')
  expect(queryLogs(host, { project: 'filament', limit: 1 }).map((l) => l.message)).toEqual(['after rotation'])
})

test('keeps a hob within 4 MiB of log files, main log and problems together', () => {
  const main = logStreamLimits('logs')
  const problems = logStreamLimits('problems')
  expect(main.files * main.fileBytes + problems.files * problems.fileBytes).toBe(4 * 1024 * 1024)
  const { fileBytes } = main
  const big = 'y'.repeat(fileBytes - 300)
  for (let round = 0; round < 4; round++) {
    appendLogs(
      host,
      Array.from({ length: Math.ceil((fileBytes * 1.2) / (fileBytes - 300)) + 1 }, (_, i) => ({
        project: 'filament',
        source: 'handler' as const,
        level: 'info' as const,
        message: `${round}:${i} ${big}`,
      })),
    )
    appendLog(host, { project: 'filament', source: 'runtime', level: 'error', event: 'crash', message: `${round}: boom` })
  }
  const dir = join(host.dataDir, 'logs', 'filament')
  const total = readdirSync(dir).reduce((sum, name) => sum + readFileSync(join(dir, name)).length, 0)
  expect(total).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(readdirSync(dir).every((name) => /^(?:hobwork|problems)\.log(?:\.1)?$/.test(name))).toBe(true)
})

test('keeps warn and error lifecycle events in a problems stream of their own', () => {
  appendLog(host, { project: 'filament', source: 'runtime', level: 'warn', event: 'egress-blocked', message: 'Blocked a', time: '2026-12-01T10:00:00.000Z' })
  appendLog(host, { project: 'filament', source: 'runtime', level: 'info', event: 'start', message: 'started', time: '2026-12-01T10:00:01.000Z' })
  appendLog(host, { project: 'filament', source: 'handler', level: 'error', message: 'plain error', time: '2026-12-01T10:00:02.000Z' })
  appendLog(host, { project: 'filament', source: 'runtime', level: 'error', event: 'crash', message: 'crashed', time: '2026-12-01T10:00:03.000Z' })
  const problems = readFileSync(join(host.dataDir, 'logs', 'filament', 'problems.log'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((raw) => (JSON.parse(raw) as { message: string }).message)
  expect(problems).toEqual(['Blocked a', 'crashed'])
  expect(queryProblemEvents(host, { limit: 10 }).map((l) => l.message)).toEqual(['crashed', 'Blocked a'])
  expect(queryProblemEvents(host, { since: '2026-12-01T10:00:01.000Z', limit: 10 }).map((l) => l.message)).toEqual(['crashed'])
  expect(queryProblemEvents(host, { before: '2026-12-01T10:00:01.000Z', limit: 10 }).map((l) => l.message)).toEqual(['Blocked a'])
})

test('moves log rows from the old table into files once, keeping their ids', () => {
  const filament = requireProject(host, 'filament').id
  const alarms = requireProject(host, 'alarms').id
  const insert = host.db.prepare(
    'INSERT INTO logs (id, project_id, branch, invocation_id, source, level, event, message, time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  insert.run(7, filament, null, null, 'runtime', 'info', 'start', 'runtime started', '2026-12-01T10:00:00.000Z')
  insert.run(9, filament, 'spools', null, 'handler', 'error', null, 'spool jam', '2026-12-01T10:00:01.000Z')
  insert.run(10, alarms, null, null, 'runtime', 'warn', 'egress-blocked', 'Blocked x', '2026-12-01T10:00:02.000Z')
  insert.run(12, filament, null, null, 'runtime', 'warn', 'db', 'Slow query', '2026-12-01T10:00:03.000Z')
  exportLegacyLogs(host)
  expect(Number(host.db.prepare('SELECT count(*) AS n FROM logs').get()!.n)).toBe(0)
  expect(queryLogs(host, { project: 'filament', limit: 10 }).map((l) => [l.id, l.message])).toEqual([
    [7, 'runtime started'],
    [9, 'spool jam'],
    [12, 'Slow query'],
  ])
  expect(queryLogs(host, { project: 'filament', limit: 10 })[1]).toMatchObject({
    branch: 'spools',
    level: 'error',
    source: 'handler',
    time: '2026-12-01T10:00:01.000Z',
  })
  expect(queryLogs(host, { project: 'alarms', limit: 10 }).map((l) => l.id)).toEqual([10])
  expect(queryProblemEvents(host, { project: 'filament', limit: 10 }).map((l) => l.message)).toEqual(['Slow query'])
  // A start cut off halfway leaves rows behind; running the move again adds only what is missing.
  insert.run(7, filament, null, null, 'runtime', 'info', 'start', 'runtime started', '2026-12-01T10:00:00.000Z')
  insert.run(13, filament, null, null, 'handler', 'info', null, 'after', '2026-12-01T10:00:04.000Z')
  exportLegacyLogs(host)
  expect(queryLogs(host, { project: 'filament', limit: 10 }).map((l) => [l.id, l.message])).toEqual([
    [7, 'runtime started'],
    [9, 'spool jam'],
    [12, 'Slow query'],
    [13, 'after'],
  ])
  appendLog(host, { project: 'filament', source: 'handler', level: 'info', message: 'fresh' })
  expect(lastLogId(host, 'filament')).toBe(14)
})
