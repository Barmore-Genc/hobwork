import { publishChange } from './changes.ts'
import type { Host } from './host.ts'
import { requireProject } from './projects.ts'

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"

export type MergeQueueStatus = 'queued' | 'running' | 'merged' | 'conflict' | 'failed'

// A running merge is in its pipeline until it passes, then landing on main.
export type MergePhase = 'pipeline' | 'landing'

export type MergeQueueEntry = {
  id: number
  project: string
  branch: string
  summary: string
  agentId: number | null
  // The agent that asked for the merge, for the merge queue page.
  agent: string | null
  status: MergeQueueStatus
  phase: MergePhase | null
  message: string
  attempts: number
  pipelineRunId: number | null
  versionNumber: number | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

const SELECT_ENTRY = `SELECT q.id, p.name AS project, q.branch, q.summary, q.agent_id, a.name AS agent, q.status,
    q.phase, q.message, q.attempts, q.pipeline_run_id, q.version_number, q.created_at, q.started_at, q.finished_at
  FROM merge_queue q JOIN projects p ON p.id = q.project_id LEFT JOIN agents a ON a.id = q.agent_id`

const ACTIVE = "q.status IN ('queued', 'running')"

function toEntry(row: Record<string, unknown>): MergeQueueEntry {
  return {
    id: Number(row.id),
    project: String(row.project),
    branch: String(row.branch),
    summary: String(row.summary),
    agentId: row.agent_id === null ? null : Number(row.agent_id),
    agent: row.agent === null ? null : String(row.agent),
    status: String(row.status) as MergeQueueStatus,
    phase: row.phase === null ? null : (String(row.phase) as MergePhase),
    message: String(row.message),
    attempts: Number(row.attempts),
    pipelineRunId: row.pipeline_run_id === null ? null : Number(row.pipeline_run_id),
    versionNumber: row.version_number === null ? null : Number(row.version_number),
    createdAt: String(row.created_at),
    startedAt: row.started_at === null ? null : String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
  }
}

// The project's status changed and so did the queue.
function changed(host: Host, project?: string): void {
  publishChange(host.db, ...(project ? [{ kind: 'project', project } as const] : []), { kind: 'merges' })
}

export function getMergeEntry(host: Host, id: number): MergeQueueEntry | undefined {
  const row = host.db.prepare(`${SELECT_ENTRY} WHERE q.id = ?`).get(id)
  return row ? toEntry(row) : undefined
}

// The merge of this hob that runs or waits, if any.
export function activeMergeOf(host: Host, project: string): MergeQueueEntry | undefined {
  const row = host.db.prepare(`${SELECT_ENTRY} WHERE p.name = ? AND ${ACTIVE} ORDER BY q.id LIMIT 1`).get(project)
  return row ? toEntry(row) : undefined
}

// The newest merge of this hob, or of one of its branches.
export function latestMergeOf(host: Host, project: string, branch?: string): MergeQueueEntry | undefined {
  const row = host.db
    .prepare(`${SELECT_ENTRY} WHERE p.name = ? AND (? IS NULL OR q.branch = ?) ORDER BY q.id DESC LIMIT 1`)
    .get(project, branch ?? null, branch ?? null)
  return row ? toEntry(row) : undefined
}

// The merge running now, if any.
export function runningMerge(host: Host): MergeQueueEntry | undefined {
  const row = host.db.prepare(`${SELECT_ENTRY} WHERE q.status = 'running' ORDER BY q.id LIMIT 1`).get()
  return row ? toEntry(row) : undefined
}

// The merges waiting, in the order they run.
export function queuedMerges(host: Host): MergeQueueEntry[] {
  return host.db
    .prepare(`${SELECT_ENTRY} WHERE q.status = 'queued' ORDER BY q.id`)
    .all()
    .map(toEntry)
}

// The merges that ended, newest first.
export function finishedMerges(host: Host, limit = 20): MergeQueueEntry[] {
  return host.db
    .prepare(`${SELECT_ENTRY} WHERE q.status NOT IN ('queued', 'running') ORDER BY q.id DESC LIMIT ?`)
    .all(limit)
    .map(toEntry)
}

// Finished merges are kept this long for the merge queue page.
export const MERGE_QUEUE_KEEP_DAYS = 30

export function pruneMergeQueue(host: Host, now = Date.now(), keepDays = MERGE_QUEUE_KEEP_DAYS): number {
  const cutoff = new Date(now - keepDays * 24 * 60 * 60 * 1000).toISOString()
  const removed = Number(
    host.db
      .prepare("DELETE FROM merge_queue WHERE status NOT IN ('queued', 'running') AND finished_at < ?")
      .run(cutoff).changes,
  )
  if (removed) changed(host)
  return removed
}

// The merges that run before `entry`, counting the one running now.
export function mergesAhead(host: Host, entry: MergeQueueEntry): number {
  const row = host.db.prepare(`SELECT count(*) AS ahead FROM merge_queue q WHERE ${ACTIVE} AND q.id < ?`).get(entry.id)
  return row ? Number(row.ahead) : 0
}

export function enqueueMerge(
  host: Host,
  request: { project: string; branch: string; summary: string; agentId?: number },
): { entry: MergeQueueEntry; existing: boolean } {
  const { id: projectId } = requireProject(host, request.project)
  const active = host.db.prepare(`${SELECT_ENTRY} WHERE q.project_id = ? AND q.branch = ? AND ${ACTIVE}`).get(projectId, request.branch)
  if (active) return { entry: toEntry(active), existing: true }
  const row = host.db
    .prepare('INSERT INTO merge_queue (project_id, branch, summary, agent_id) VALUES (?, ?, ?, ?) RETURNING id')
    .get(projectId, request.branch, request.summary, request.agentId ?? null)
  if (!row) throw new Error('Merge queue insert returned no row')
  changed(host, request.project)
  const entry = getMergeEntry(host, Number(row.id))
  if (!entry) throw new Error('Merge queue entry disappeared after it was queued')
  return { entry, existing: false }
}

// Hands the oldest waiting merge to the worker. Only the one merge worker calls it.
export function takeNextMerge(host: Host): MergeQueueEntry | undefined {
  const row = host.db.prepare("SELECT id FROM merge_queue WHERE status = 'queued' ORDER BY id LIMIT 1").get()
  if (!row) return undefined
  const id = Number(row.id)
  host.db.prepare(`UPDATE merge_queue SET status = 'running', started_at = ${NOW} WHERE id = ?`).run(id)
  const entry = getMergeEntry(host, id)
  if (entry) changed(host, entry.project)
  return entry
}

// Puts a merge back in line, ahead of the ones queued after it, because the host
// had no room for a VM this time.
export function requeueMerge(host: Host, id: number, message: string): MergeQueueEntry | undefined {
  host.db
    .prepare(
      `UPDATE merge_queue SET status = 'queued', phase = NULL, started_at = NULL, message = ?, attempts = attempts + 1 WHERE id = ?`,
    )
    .run(message, id)
  const entry = getMergeEntry(host, id)
  if (entry) changed(host, entry.project)
  return entry
}

// Records how far a running merge has got.
export function setMergePhase(host: Host, id: number, phase: MergePhase): void {
  host.db.prepare('UPDATE merge_queue SET phase = ? WHERE id = ?').run(phase, id)
}

export function finishMerge(
  host: Host,
  id: number,
  outcome: {
    status: 'merged' | 'conflict' | 'failed'
    message: string
    pipelineRunId?: number
    versionNumber?: number
  },
): MergeQueueEntry | undefined {
  host.db
    .prepare(
      `UPDATE merge_queue SET status = ?, phase = NULL, message = ?, finished_at = ${NOW},
         pipeline_run_id = coalesce(?, pipeline_run_id), version_number = coalesce(?, version_number)
       WHERE id = ?`,
    )
    .run(outcome.status, outcome.message, outcome.pipelineRunId ?? null, outcome.versionNumber ?? null, id)
  const entry = getMergeEntry(host, id)
  if (entry) changed(host, entry.project)
  return entry
}

// How often a merge cut by a host restart goes back in line before it is given
// up, the same count as the waits for room on the host.
export const RESTART_MERGE_ATTEMPTS = 10

// A merge left running when the host stopped is dead. One that stopped in its
// pipeline never pushed to main, so it goes back in line and the next start runs
// it again. One that had begun to land on main may have moved it, so it fails
// and the agent is told to check the versions list. The ones queued behind stay
// queued either way.
export function recoverInterruptedMerges(host: Host, maxAttempts = RESTART_MERGE_ATTEMPTS): void {
  const interrupted = host.db
    .prepare("SELECT id, project_id, phase, attempts FROM merge_queue WHERE status = 'running'")
    .all()
    .map((row) => ({
      id: Number(row.id),
      projectId: Number(row.project_id),
      phase: row.phase === null ? null : String(row.phase),
      attempts: Number(row.attempts),
    }))
  if (!interrupted.length) return
  const fail = host.db.prepare(
    `UPDATE merge_queue SET status = 'failed', phase = NULL, finished_at = ${NOW},
       message = 'Hobwork stopped while this merge ran. Check the versions list before merging again'
     WHERE id = ?`,
  )
  const again = host.db.prepare(
    `UPDATE merge_queue SET status = 'queued', phase = NULL, started_at = NULL, attempts = attempts + 1,
       message = 'Hobwork restarted while this merge ran. It is queued again and starts by itself.'
     WHERE id = ?`,
  )
  for (const row of interrupted) {
    if (row.phase === 'pipeline' && row.attempts < maxAttempts) again.run(row.id)
    else fail.run(row.id)
  }
  const name = host.db.prepare('SELECT name FROM projects WHERE id = ?')
  for (const row of interrupted) {
    const project = name.get(row.projectId)
    if (project) changed(host, String(project.name))
  }
  changed(host)
}

