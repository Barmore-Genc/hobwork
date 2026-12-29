import type { Host } from '../host.ts'
import { HttpError, json } from '../http.ts'
import { getProject } from '../projects.ts'
import {
  branchFilter,
  listInvocations,
  queryProblemEvents,
  type InvocationRecord,
  type LifecycleEvent,
  type LogLevel,
} from '../runtime/logs.ts'
import type { ApiRoute } from './router.ts'
import {
  INVOCATION_KINDS,
  INVOCATION_STATUSES,
  invocationView,
  pageSize,
  queryEnum,
  queryInt,
  queryTime,
} from './routes.ts'

const PAGE = 50
const MAX_PAGE = 200
const MAX_ATTENTION = 99

export type ProblemEvent = {
  id: number
  project: string
  branch: string | null
  invocationId: number | null
  level: LogLevel
  event: LifecycleEvent
  message: string
  time: string
}

export type Problem =
  | { type: 'run'; time: string; run: ReturnType<typeof invocationView> }
  | { type: 'event'; time: string; event: ProblemEvent }

type ProblemFilter = { project?: string; branch?: string | null; since?: string; before?: string; limit: number }

// Lifecycle events at warn or error: blocked requests, rollbacks, crashes,
// DB warnings, refused triggers, failed deploys.
function problemEvents(host: Host, filter: ProblemFilter): ProblemEvent[] {
  return queryProblemEvents(host, filter).map((line) => ({
    id: line.id,
    project: line.project,
    branch: line.branch,
    invocationId: line.invocationId,
    level: line.level,
    event: line.event,
    message: line.message,
    time: line.time,
  }))
}

function failedRuns(host: Host, filter: ProblemFilter): InvocationRecord[] {
  return listInvocations(host, { ...filter, status: 'error' })
}

function projectFilter(host: Host, query: URLSearchParams): string | undefined {
  const project = query.get('project') || undefined
  if (project && !getProject(host, project)) throw new HttpError(404, `There is no hob called "${project}"`)
  return project
}

// Runs and problems of every project, for signed-in people.
export function allActivityRoutes(host: Host): ApiRoute[] {
  return [
    {
      method: 'GET',
      pattern: /^\/api\/activity$/,
      handle: ({ res, query }) => {
        const limit = pageSize(query, PAGE, MAX_PAGE)
        const rows = listInvocations(host, {
          project: projectFilter(host, query),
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
      // Failed runs and problem events, newest first. `before` is the time of
      // the last item of the previous page.
      method: 'GET',
      pattern: /^\/api\/activity\/problems$/,
      handle: ({ res, query }) => {
        const limit = pageSize(query, PAGE, MAX_PAGE)
        const filter = {
          project: projectFilter(host, query),
          branch: branchFilter(query.get('branch')),
          since: queryTime(query, 'since'),
          before: queryTime(query, 'before'),
          limit: limit + 1,
        }
        const items: Problem[] = [
          ...failedRuns(host, filter).map((run) => ({ type: 'run' as const, time: run.startedAt, run: invocationView(run, false) })),
          ...problemEvents(host, filter).map((event) => ({ type: 'event' as const, time: event.time, event })),
        ].sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0))
        json(res, 200, { items: items.slice(0, limit), more: items.length > limit })
      },
    },
    {
      // How many problems of deployed versions happened since the person last
      // looked, for the nav.
      method: 'GET',
      pattern: /^\/api\/activity\/attention$/,
      handle: ({ res, query }) => {
        const since = queryTime(query, 'since')
        if (!since) throw new HttpError(400, 'since is required')
        const limit = MAX_ATTENTION + 1
        const filter = { branch: null, since, limit }
        const count = failedRuns(host, filter).length + problemEvents(host, filter).length
        json(res, 200, { count: Math.min(count, MAX_ATTENTION), more: count > MAX_ATTENTION })
      },
    },
  ]
}
