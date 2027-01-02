import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgent, type Agent } from './agents.ts'
import type { User } from './auth/users.ts'
import { recordBranchMerge } from './branch-merges.ts'
import { git, GitError, HOBWORK_IDENTITY } from './git.ts'
import { repoPath, type Host } from './host.ts'
import {
  activeMergeOf,
  enqueueMerge,
  finishMerge,
  getMergeEntry,
  mergesAhead,
  queuedMerges,
  requeueMerge,
  setMergePhase,
  takeNextMerge,
  type MergeQueueEntry,
} from './merge-queue.ts'
import { allowedBuildsChange } from './pipeline/pnpm-settings.ts'
import { applyPlatformSetup } from './platform-setup.ts'
import { readBlob, runPipeline, type PipelineOptions, type PipelineRun } from './pipeline/runner.ts'
import { ALLOW_MAIN_ENV, DEFAULT_BRANCH, ProjectError, requireProject } from './projects.ts'
import { assertNotDefaultBranch, branchExists, validateBranchName } from './repo.ts'
import { appendLog } from './runtime/logs.ts'
import { HostBusyError } from './sandbox/scheduler.ts'
import { getVersion, recordVersion, type Version } from './versions.ts'
import type { ExecWorkspaceVm, WorkspaceManager } from './workspaces.ts'

export type Deployment = {
  project: string
  version: number
  commit: string
  reason: 'merge' | 'restore'
}

// Called after main moved to a new version. The runtime implements it.
export type Deploy = (deployment: Deployment) => Promise<void>

export type MergeResult =
  | {
      status: 'merged'
      version: Version
      run: PipelineRun
      // False when the branch or its workspace changed while the merge ran, so
      // it was left as it was instead of being reset onto the new main.
      branchReset: boolean
      deployError?: string
    }
  | { status: 'conflict'; files: string[]; output: string }
  | { status: 'failed'; run: PipelineRun }

export type RestoreResult = { version: Version; deployError?: string }

export type Delivery = ReturnType<typeof createDelivery>

export type DeliveryOptions = {
  workspaces: WorkspaceManager<ExecWorkspaceVm>
  // Without a pipeline VM backend, merge refuses. Restore does not run the pipeline.
  pipeline?: PipelineOptions
  deploy?: Deploy
  // How long a merge that found no room for a VM waits before it asks again.
  mergeRetryMs?: number
  // How often it may find no room before it gives up.
  mergeAttempts?: number
  // How long the MCP merge tool waits before it answers that the merge is still
  // going. The merge runs on either way.
  mergeAnswerMs?: number
}

export type MergeRequest = {
  project: string
  branch: string
  summary: string
  agent: Agent
  // Called once the merge has its place in the queue, before it is waited for.
  onQueued?: (entry: MergeQueueEntry) => void
}

const DEFAULT_MERGE_RETRY_MS = 30_000
const DEFAULT_MERGE_ATTEMPTS = 10
// Well under the minute an MCP client waits for an answer by default.
const DEFAULT_MERGE_ANSWER_MS = 45_000

type Waiter = { resolve: (result: MergeResult) => void; reject: (err: unknown) => void }

// What an agent waiting on a merge is told when the host stops under it. The
// merge is left for the next start: put back in line when it had not landed yet.
export function restartingMessage(entry: Pick<MergeQueueEntry, 'project' | 'branch' | 'status' | 'phase'>): string {
  const name = `${entry.project}/${entry.branch}`
  if (entry.status !== 'running') {
    return `Hobwork is restarting. The merge of ${name} is still queued and will run by itself when Hobwork is back; check the versions list later to see whether it landed.`
  }
  if (entry.phase === 'landing') {
    return `Hobwork is restarting while the merge of ${name} was landing on ${DEFAULT_BRANCH}. Check the versions list before merging again.`
  }
  return `Hobwork is restarting, which cut the merge of ${name} off before it finished. Nothing was merged yet. It will run again by itself when Hobwork is back; check the versions list later to see whether it landed.`
}

function queuedMessage(entry: MergeQueueEntry): string {
  const state = entry.status === 'running' ? 'is merging now' : 'is waiting in the merge queue'
  return `${entry.project}/${entry.branch} ${state} (merge ${entry.id}). Wait for it to finish instead of merging it twice: merge_status says how it went.`
}

function authorEnv(agent: Agent): Record<string, string> {
  return {
    ...HOBWORK_IDENTITY,
    GIT_AUTHOR_NAME: agent.name,
    GIT_AUTHOR_EMAIL: `agent-${agent.id}@hobwork.local`,
  }
}

function userEnv(user: User): Record<string, string> {
  return {
    ...HOBWORK_IDENTITY,
    GIT_AUTHOR_NAME: user.name,
    GIT_AUTHOR_EMAIL: user.email ?? `user-${user.id}@hobwork.local`,
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function installScriptChange(gitDir: string, before: string, after: string) {
  const [was, now] = await Promise.all([
    readBlob(gitDir, before, 'pnpm-workspace.yaml'),
    readBlob(gitDir, after, 'pnpm-workspace.yaml'),
  ])
  return allowedBuildsChange(was, now)
}

export function createDelivery(host: Host, options: DeliveryOptions) {
  const deploy = options.deploy ?? (async () => {})
  const queues = new Map<string, Promise<unknown>>()
  const retryDelayMs = options.mergeRetryMs ?? DEFAULT_MERGE_RETRY_MS
  const maxAttempts = options.mergeAttempts ?? DEFAULT_MERGE_ATTEMPTS
  // Callers waiting for a queued merge, by queue entry.
  const waiting = new Map<number, Waiter>()
  let working = false
  let asked = false
  let stopping = false
  let retryTimer: NodeJS.Timeout | undefined

  // Everything that moves main runs one at a time per project, so each merge is
  // tested against the main it lands on.
  function serialized<T>(project: string, fn: () => Promise<T>): Promise<T> {
    const run = (queues.get(project) ?? Promise.resolve()).catch(() => {}).then(fn)
    queues.set(project, run)
    void run
      .catch(() => {})
      .finally(() => {
        if (queues.get(project) === run) queues.delete(project)
      })
    return run
  }

  function mergeLog(entry: { project: string; branch: string }, level: 'info' | 'warn' | 'error', message: string) {
    appendLog(host, { project: entry.project, branch: entry.branch, source: 'pipeline', level, event: 'merge', message })
  }

  async function deployVersion(deployment: Deployment): Promise<string | undefined> {
    try {
      await deploy(deployment)
      return undefined
    } catch (err) {
      console.error(`Deploying ${deployment.project} version ${deployment.version} failed`, err)
      return errorMessage(err)
    }
  }

  // Squashes the branch into one commit and rebases it onto main in a temporary
  // clone. Squashing first means only the branch's end result has to apply, not
  // every intermediate commit.
  async function buildCandidate(
    work: string,
    branch: string,
    summary: string,
    agent: Agent | undefined,
  ): Promise<{ commit: string; branchHead: string } | { conflict: string[]; output: string }> {
    const inWork = (args: string[], env?: Record<string, string>, input?: string) =>
      git(args, { cwd: work, env, input })
    const main = (await inWork(['rev-parse', `origin/${DEFAULT_BRANCH}`])).trim()
    const branchHead = (await inWork(['rev-parse', 'HEAD'])).trim()
    const base = (await inWork(['merge-base', main, branchHead])).trim()
    const env = agent ? authorEnv(agent) : HOBWORK_IDENTITY
    await inWork(['reset', '--quiet', '--soft', base])
    await inWork(['commit', '--quiet', '--allow-empty', '--no-verify', '--file', '-'], env, summary)
    try {
      await inWork(['rebase', '--quiet', main], env)
    } catch (err) {
      if (!(err instanceof GitError)) throw err
      const files = (await inWork(['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)
      const output = await inWork(['diff'])
      await inWork(['rebase', '--abort']).catch(() => {})
      return { conflict: files, output: output || err.stderr }
    }
    const commit = (await inWork(['rev-parse', 'HEAD'])).trim()
    if (commit === main || (await inWork(['diff', '--quiet', main, commit]).then(() => true, () => false))) {
      throw new ProjectError(`${branch} has no changes compared to ${DEFAULT_BRANCH}. Commit changes before merging`)
    }
    return { commit, branchHead }
  }

  // Queues the merge and waits for its turn. A merge is the biggest thing the
  // host runs, so only one goes at a time: another hob's merge, or a second
  // branch of the same hob, waits in `merge_queue` until this one finished.
  async function merge(request: MergeRequest): Promise<MergeResult> {
    const { project, branch, agent } = request
    const summary = request.summary.trim()
    validateBranchName(branch)
    assertNotDefaultBranch(branch)
    requireProject(host, project)
    if (stopping) throw new ProjectError('Hobwork is restarting. Try again in a moment.')
    if (!options.pipeline) throw new ProjectError('This Hobwork host cannot merge: no pipeline VM backend is configured')
    if (!summary) throw new ProjectError('Merge summary must not be empty')
    const active = activeMergeOf(host, project)
    if (active?.branch === branch) throw new ProjectError(queuedMessage(active))

    // Nothing may be awaited before this: merges of one hob keep the order they
    // were asked in.
    const queued = enqueueMerge(host, { project, branch, summary, agentId: agent.id })
    if (queued.existing) throw new ProjectError(queuedMessage(queued.entry))
    const entry = queued.entry
    const ahead = mergesAhead(host, entry)
    mergeLog(
      entry,
      'info',
      ahead === 0 ? `Merge of ${branch} queued` : `Merge of ${branch} queued behind ${ahead === 1 ? 'another merge' : `${ahead} other merges`}`,
    )
    const deferred = Promise.withResolvers<MergeResult>()
    waiting.set(entry.id, { resolve: deferred.resolve, reject: deferred.reject })
    request.onQueued?.(entry)
    pump()
    return deferred.promise
  }

  async function runMerge(entry: MergeQueueEntry): Promise<MergeResult> {
    const { project, branch } = entry
    const summary = entry.summary
    const agent = entry.agentId === null ? undefined : getAgent(host.db, entry.agentId)
    const { id: projectId } = requireProject(host, project)
    const pipeline = options.pipeline
    if (!pipeline) throw new ProjectError('This Hobwork host cannot merge: no pipeline VM backend is configured')

    return serialized(project, async () => {
      // The branch and its workspace may have changed while the merge waited.
      if (!(await branchExists(host, project, branch))) {
        throw new ProjectError(`Branch "${branch}" does not exist in ${project}`)
      }
      if (options.workspaces.get(project, branch) && (await options.workspaces.changes(project, branch)).length > 0) {
        throw new ProjectError(
          `${branch} has uncommitted changes. Merge only takes committed changes: commit them or undo them first`,
        )
      }

      const repo = repoPath(host, project)
      const tmp = mkdtempSync(join(tmpdir(), 'hobwork-merge-'))
      try {
        const work = join(tmp, 'work')
        await git(['clone', '--quiet', '--branch', branch, repo, work])
        const candidate = await buildCandidate(work, branch, summary, agent)
        if ('conflict' in candidate) return { status: 'conflict', files: candidate.conflict, output: candidate.output }

        setMergePhase(host, entry.id, 'pipeline')
        const run = await runPipeline(host, pipeline, {
          project,
          gitDir: join(work, '.git'),
          commit: candidate.commit,
          branch,
          agentId: agent?.id,
        })
        if (run.status !== 'passed') return { status: 'failed', run }

        // From here on main can move, so a restart no longer puts this merge
        // back in line.
        setMergePhase(host, entry.id, 'landing')
        await git(['push', '--quiet', 'origin', `${candidate.commit}:refs/heads/${DEFAULT_BRANCH}`], {
          cwd: work,
          env: ALLOW_MAIN_ENV,
        })
        const version = recordVersion(host, {
          projectId,
          commit: candidate.commit,
          summary,
          agentId: agent?.id,
          pipelineRunId: run.id,
          installScripts: await installScriptChange(join(work, '.git'), `${candidate.commit}^`, candidate.commit),
        })
        const branchReset = await options.workspaces.moveBranch(
          project,
          branch,
          candidate.branchHead,
          candidate.commit,
        )
        if (branchReset) recordBranchMerge(host, projectId, branch, candidate.commit)
        const deployError = await deployVersion({
          project,
          version: version.number,
          commit: candidate.commit,
          reason: 'merge',
        })
        return { status: 'merged', version, run, branchReset, ...(deployError ? { deployError } : {}) }
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    })
  }

  function outcomeOf(result: MergeResult): {
    status: 'merged' | 'conflict' | 'failed'
    message: string
    pipelineRunId?: number
    versionNumber?: number
  } {
    if (result.status === 'merged') {
      const deploy = result.deployError ? `. Deploying it failed: ${result.deployError}` : ''
      return {
        status: 'merged',
        message: `Version ${result.version.number} on ${DEFAULT_BRANCH}${deploy}`,
        pipelineRunId: result.run.id,
        versionNumber: result.version.number,
      }
    }
    if (result.status === 'conflict') {
      return {
        status: 'conflict',
        message: `Does not apply on top of ${DEFAULT_BRANCH}. Conflicting files: ${result.files.join(', ')}`,
      }
    }
    return {
      status: 'failed',
      message: `The ${result.run.failedStep ?? 'pipeline'} step failed in pipeline run ${result.run.id}`,
      pipelineRunId: result.run.id,
    }
  }

  function pump(): void {
    if (stopping) return
    if (working) {
      // The worker is finishing; it looks again when it is done.
      asked = true
      return
    }
    working = true
    asked = false
    void runQueue()
      .catch((err: unknown) => console.error('The merge queue stopped', err))
      .finally(() => {
        working = false
        if (asked) pump()
      })
  }

  async function runQueue(): Promise<void> {
    for (;;) {
      const entry = takeNextMerge(host)
      if (!entry) return
      const waiter = waiting.get(entry.id)
      mergeLog(entry, 'info', `Merge of ${entry.branch} started`)
      let result: MergeResult
      try {
        result = await runMerge(entry)
      } catch (err) {
        // The host is stopping: leave the row for the next start, which puts the
        // merge back in line or fails it.
        if (stopping) return
        if (err instanceof HostBusyError && entry.attempts < maxAttempts) {
          requeueMerge(host, entry.id, `Waiting for room on the host: ${err.message}`)
          mergeLog(entry, 'warn', `Merge of ${entry.branch} waits for room on the host: ${err.message}`)
          retryLater()
          return
        }
        const failure =
          err instanceof HostBusyError
            ? new ProjectError(
                `Hobwork had no room for a merge of ${entry.branch} in ${maxAttempts} tries: ${err.message}`,
              )
            : err
        const message = errorMessage(failure)
        finishMerge(host, entry.id, { status: 'failed', message })
        mergeLog(entry, 'error', `Merge of ${entry.branch} failed: ${message}`)
        waiting.delete(entry.id)
        waiter?.reject(failure)
        continue
      }
      if (stopping) return
      const outcome = outcomeOf(result)
      finishMerge(host, entry.id, outcome)
      mergeLog(entry, outcome.status === 'merged' ? 'info' : 'warn', `Merge of ${entry.branch} ${outcome.status}: ${outcome.message}`)
      waiting.delete(entry.id)
      waiter?.resolve(result)
    }
  }

  // The host is going: answer every agent still waiting for a merge, instead of
  // cutting its call off. The rows stay as they are for the next start.
  function interrupt(): void {
    if (stopping) return
    stopping = true
    for (const [id, waiter] of waiting) {
      const entry = getMergeEntry(host, id)
      waiter.reject(
        new ProjectError(
          entry
            ? restartingMessage(entry)
            : `Hobwork is restarting before merge ${id} ran. It will run by itself when Hobwork is back.`,
        ),
      )
    }
    waiting.clear()
  }

  function retryLater(): void {
    if (retryTimer) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      pump()
    }, retryDelayMs)
    retryTimer.unref()
  }

  // Commits the version's tree as a new commit on main. History is never rewritten.
  // Started by an agent over MCP, by a user in the web UI, or by auto-revert
  // with neither, in which case Hobwork is the author.
  async function restore(request: {
    project: string
    version: number
    agent?: Agent
    user?: User
    summary?: string
  }): Promise<RestoreResult> {
    const { project, agent, user } = request
    const { id: projectId } = requireProject(host, project)
    return serialized(project, async () => {
      const target = getVersion(host, project, request.version)
      if (!target) throw new ProjectError(`Version ${request.version} does not exist in ${project}`)
      const repo = repoPath(host, project)
      const inRepo = (args: string[], env?: Record<string, string>, input?: string) =>
        git(['--git-dir', repo, ...args], { env, input })
      const main = (await inRepo(['rev-parse', `refs/heads/${DEFAULT_BRANCH}`])).trim()
      const tree = (await inRepo(['rev-parse', `${target.commit}^{tree}`])).trim()
      if (tree === (await inRepo(['rev-parse', `${main}^{tree}`])).trim()) {
        throw new ProjectError(`${DEFAULT_BRANCH} already has the code of version ${target.number}`)
      }
      const summary = request.summary ?? `Restore version ${target.number}`
      const env = agent ? authorEnv(agent) : user ? userEnv(user) : HOBWORK_IDENTITY
      const commit = (await inRepo(['commit-tree', tree, '-p', main, '-F', '-'], env, summary)).trim()
      await inRepo(['update-ref', `refs/heads/${DEFAULT_BRANCH}`, commit, main])
      const version = recordVersion(host, {
        projectId,
        commit,
        summary,
        agentId: agent?.id,
        userId: user?.id,
        restoredFrom: target.number,
        installScripts: await installScriptChange(repo, main, commit),
      })
      const deployError = await deployVersion({ project, version: version.number, commit, reason: 'restore' })
      await applyPlatformSetup(host, project)
      return { version, ...(deployError ? { deployError } : {}) }
    })
  }

  return {
    merge,
    restore,
    mergeAnswerMs: options.mergeAnswerMs ?? DEFAULT_MERGE_ANSWER_MS,
    interrupt,
    // Runs fn while no merge or restore of the project runs, e.g. to delete it.
    exclusive: <T>(project: string, fn: () => Promise<T>): Promise<T> => serialized(project, fn),
    // Picks up merges that were queued before a restart.
    resume: (): void => {
      if (!stopping && queuedMerges(host).length) pump()
    },
  }
}
