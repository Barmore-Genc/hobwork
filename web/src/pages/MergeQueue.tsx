import { api, type MergeQueueEntry, type MergeQueueStatus } from '../api.ts'
import { exactTime, timeAgo } from '../format.ts'
import { mergesChanged } from '../live.ts'
import { Link } from '../router.tsx'
import { Notice, PageHeading } from '../ui.tsx'
import { useLoad } from '../useLoad.ts'
import { projectPath } from './project/names.ts'

const STATUS: Record<MergeQueueStatus, { label: string; dot: string }> = {
  queued: { label: 'Waiting', dot: 'bg-accent/55' },
  running: { label: 'Merging', dot: 'bg-accent animate-glow' },
  merged: { label: 'Merged', dot: 'bg-success' },
  conflict: { label: 'Conflicts', dot: 'bg-danger' },
  failed: { label: 'Failed', dot: 'bg-danger' },
}

function Status({ status }: { status: MergeQueueStatus }) {
  const { label, dot } = STATUS[status]
  return (
    <span className="inline-flex items-center gap-2 text-sm text-muted">
      <span className={`size-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
      {label}
    </span>
  )
}

function When({ entry }: { entry: MergeQueueEntry }) {
  const at = entry.finishedAt ?? entry.startedAt ?? entry.createdAt
  const verb = entry.finishedAt ? 'Finished' : entry.startedAt ? 'Started' : 'Asked'
  return (
    <span title={exactTime(at)}>
      {verb} {timeAgo(at)}
      {entry.agent && ` by ${entry.agent}`}
    </span>
  )
}

function MergeRow({ entry, place }: { entry: MergeQueueEntry; place?: number }) {
  return (
    <li className="grid gap-x-6 gap-y-2 px-1 py-5 sm:grid-cols-[1fr_auto] sm:items-start">
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          {place !== undefined && <span className="text-sm text-muted tabular">{place}.</span>}
          <Link to={projectPath(entry.project)} className="font-semibold hover:underline">
            {entry.project}
          </Link>
          <span className="text-muted">/</span>
          <span className="break-all text-muted">{entry.branch}</span>
        </div>
        <p className="mt-1 text-sm break-words text-muted">{entry.summary}</p>
        <p className="mt-1 text-sm text-muted">
          <When entry={entry} />
        </p>
        {entry.message && <p className="mt-1 text-sm text-muted">{entry.message}</p>}
      </div>
      <div className="flex items-center gap-3 sm:justify-self-end">
        <Status status={entry.status} />
        {entry.pipelineRunId !== null && (
          <Link
            to={`${projectPath(entry.project, '/activity')}/${entry.pipelineRunId}`}
            className="text-sm text-muted underline decoration-border underline-offset-4 hover:text-fg hover:decoration-muted"
          >
            Check
          </Link>
        )}
        {entry.versionNumber !== null && (
          <Link
            to={`${projectPath(entry.project)}#versions`}
            className="text-sm text-muted underline decoration-border underline-offset-4 hover:text-fg hover:decoration-muted"
          >
            Version {entry.versionNumber}
          </Link>
        )}
      </div>
    </li>
  )
}

export function MergeQueuePage() {
  const { data, error } = useLoad(api.mergeQueue, '', mergesChanged)
  const running = data?.running ?? null
  const waiting = data?.waiting ?? []
  const recent = data?.recent ?? []
  const nothing = data !== undefined && running === null && waiting.length === 0 && recent.length === 0

  return (
    <div>
      <PageHeading>Merge queue</PageHeading>
      <p className="mt-3 max-w-prose text-muted">
        One change is merged at a time, so each one is checked and put live before the next one starts. Changes waiting
        for their turn show up here.
      </p>

      <div className="mt-10 space-y-10">
        {error && <Notice tone="error">{error}</Notice>}

        {nothing && (
          <div className="rounded-lg border border-dashed border-border px-6 py-10">
            <h2 className="text-xl font-semibold">Nothing merging</h2>
            <p className="mt-2 max-w-prose text-muted">
              Changes an agent merges show up here while they are checked, and stay for a while after.
            </p>
          </div>
        )}

        {running && (
          <section>
            <h2 className="text-xl font-semibold">Now</h2>
            <ul className="mt-3 divide-y divide-border border-y border-border">
              <MergeRow entry={running} />
            </ul>
          </section>
        )}

        {waiting.length > 0 && (
          <section>
            <h2 className="text-xl font-semibold">Next</h2>
            <ul className="mt-3 divide-y divide-border border-y border-border">
              {waiting.map((entry, index) => (
                <MergeRow key={entry.id} entry={entry} place={index + 1} />
              ))}
            </ul>
          </section>
        )}

        {recent.length > 0 && (
          <section>
            <h2 className="text-xl font-semibold">Done</h2>
            <ul className="mt-3 divide-y divide-border border-y border-border">
              {recent.map((entry) => (
                <MergeRow key={entry.id} entry={entry} />
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}
