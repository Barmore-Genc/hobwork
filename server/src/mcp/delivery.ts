import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import type { Agent } from '../agents.ts'
import type { Delivery, MergeResult } from '../delivery.ts'
import type { Host } from '../host.ts'
import { getMergeEntry, latestMergeOf, mergesAhead, type MergeQueueEntry } from '../merge-queue.ts'
import { getRun, latestRun, type PipelineRun } from '../pipeline/runner.ts'
import { DEFAULT_BRANCH, ProjectError, requireProject } from '../projects.ts'
import { listVersions } from '../versions.ts'
import { truncateMiddle } from './output.ts'

const PASSED_STEP_OUTPUT_CHARS = 2_000

const hob = z.string().describe('Hob name, e.g. "filament-tracker"')

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) }
}

// Failed step output is shown in full (up to the stored limit); the rest is cut
// short so a status stays readable.
function formatRun(run: PipelineRun): string {
  const lines = [
    `Pipeline run ${run.id} for ${run.project}${run.branch ? ` (${run.branch})` : ''}: ${run.status}`,
    `commit ${run.commit}, started ${run.startedAt}${run.finishedAt ? `, finished ${run.finishedAt}` : ''}`,
  ]
  for (const step of run.steps) {
    const duration = step.durationMs === null ? '' : ` (${(step.durationMs / 1000).toFixed(1)}s)`
    lines.push('', `## ${step.name}: ${step.status}${duration}`)
    if (step.output) {
      lines.push(step.status === 'failed' ? step.output : truncateMiddle(step.output, PASSED_STEP_OUTPUT_CHARS))
    }
  }
  return lines.join('\n')
}

export function formatMerge(branch: string, result: MergeResult): CallToolResult {
  if (result.status === 'conflict') {
    return text(
      [
        `${branch} does not apply on top of the current ${DEFAULT_BRANCH}. Conflicting files:`,
        ...result.files.map((file) => `- ${file}`),
        '',
        `${DEFAULT_BRANCH} changed these files since the branch started. Create a new branch from ${DEFAULT_BRANCH}, redo the change there on top of the current code, and merge that branch.`,
        '',
        truncateMiddle(result.output),
      ].join('\n'),
      true,
    )
  }
  if (result.status === 'failed') {
    const step = result.run.steps.find((s) => s.name === result.run.failedStep)
    return text(
      [
        `Merge refused: the ${result.run.failedStep} step failed in pipeline run ${result.run.id}. ${DEFAULT_BRANCH} is unchanged. Fix the problem on ${branch}, commit and merge again.`,
        '',
        step?.output ?? '',
      ].join('\n'),
      true,
    )
  }
  const lines = [
    `Merged ${branch} into ${DEFAULT_BRANCH} as version ${result.version.number} (commit ${result.version.commit}). Pipeline run ${result.run.id} passed.`,
    result.branchReset
      ? `${branch} now points at the new ${DEFAULT_BRANCH}. Keep working on it for further changes.`
      : `${branch} changed while the merge ran and was left as it was. Start a new branch from ${DEFAULT_BRANCH} for further changes.`,
  ]
  lines.push(`For more work, start a new branch from the latest ${DEFAULT_BRANCH} (in a local clone: git fetch origin && git switch -c <branch> origin/${DEFAULT_BRANCH}).`)
  if (result.deployError) lines.push(`Deploying version ${result.version.number} failed: ${result.deployError}`)
  return text(lines.join('\n'), result.deployError !== undefined)
}

// Where a merge stands, from its queue entry.
export function formatMergeState(host: Host, entry: MergeQueueEntry): CallToolResult {
  const name = `Merge ${entry.id} of ${entry.project}/${entry.branch}`
  const ask = `merge_status with hob "${entry.project}" and merge_id ${entry.id}`
  const noRepeat = `It runs by itself, so do not call merge again. Check it in a few minutes with ${ask}.`
  if (entry.status === 'queued') {
    const ahead = mergesAhead(host, entry)
    const place = ahead === 0 ? 'next in line' : `${ahead} ${ahead === 1 ? 'merge' : 'merges'} ahead of it`
    return text([`${name} is not finished: it is waiting in the merge queue, ${place}.`, entry.message, noRepeat].filter(Boolean).join('\n'))
  }
  if (entry.status === 'running') {
    const doing = entry.phase === 'landing' ? `passed its pipeline and is landing on ${DEFAULT_BRANCH}` : 'is running now'
    return text(`${name} is not finished: it ${doing}.\n${noRepeat}`)
  }
  if (entry.status === 'merged') {
    return text(`${name} merged. ${entry.message}.\nFor more work, start a new branch from the latest ${DEFAULT_BRANCH}.`)
  }
  const details = entry.pipelineRunId === null ? '' : `\nThe step output is in pipeline_status with run_id ${entry.pipelineRunId}.`
  return text(`${name} did not merge: ${DEFAULT_BRANCH} was not changed by it unless the message says otherwise.\n${entry.message}${details}`, true)
}

export function registerDeliveryTools(server: McpServer, { host, delivery, agent }: { host: Host; delivery: Delivery; agent: Agent }) {
  server.registerTool(
    'merge',
    {
      description: `Merge a branch into ${DEFAULT_BRANCH} and deploy it. The branch is normally one you pushed from a local clone (pushing a new branch creates it). Only committed changes are merged, so commit and push first. The branch's changes are squashed and rebased onto the current ${DEFAULT_BRANCH}, then the pipeline runs in the version's build sandbox (a fresh Gondolin VM for runtime "vm", or a rootless Podman builder container for "container"/"wasm"): validate hobwork.json, install dependencies, typecheck, lint, test, build, migration dry run. If every step passes, the change lands on ${DEFAULT_BRANCH} as one commit with the summary as its message, becomes a new version and is deployed. Otherwise ${DEFAULT_BRANCH} is unchanged and the failing step's output is returned. After a successful merge the branch and its workspace are reset to the new ${DEFAULT_BRANCH}, so you can keep working on the same branch. One merge runs at a time on the host, so the others wait in a queue, and a merge that finds no room for a build sandbox waits for room instead of failing. If the merge has not finished within about 45 seconds, the call answers with its merge number and how many are ahead of it; the merge carries on by itself, so do not call merge again, and check it with merge_status. If Hobwork restarts during the merge, the call answers that the host is restarting and the merge runs again by itself once Hobwork is back; check merge_status later to see whether it landed. A merge can take several minutes. Current host docs are at /opt/hobwork/docs in the workspace (skill: /opt/hobwork/docs/SKILL.md; hobwork docs).`,
      inputSchema: {
        hob,
        branch: z.string().describe(`Branch to merge. Must not be ${DEFAULT_BRANCH}`),
        summary: z
          .string()
          .describe('What the change does and why, for the version list: a short summary line, optionally followed by a blank line and details'),
      },
    },
    async ({ hob: p, branch, summary }) => {
      let mergeId: number | undefined
      const merging = delivery.merge({ project: p, branch, summary, agent, onQueued: (entry) => (mergeId = entry.id) })
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), delivery.mergeAnswerMs)
      })
      try {
        const result = await Promise.race([merging, late])
        if (result) return formatMerge(branch, result)
        const entry = mergeId === undefined ? undefined : getMergeEntry(host, mergeId)
        // No place in the queue yet means merge() is about to refuse it.
        return entry ? formatMergeState(host, entry) : formatMerge(branch, await merging)
      } finally {
        clearTimeout(timer)
      }
    },
  )

  server.registerTool(
    'merge_status',
    {
      description:
        'Show where a merge stands: waiting in the merge queue (and how many are ahead), running, merged, or failed and why. Without merge_id, shows the latest merge of the hob, or of a branch if given.',
      inputSchema: {
        hob,
        merge_id: z.number().int().optional().describe('Merge number, as returned by merge'),
        branch: z.string().optional().describe('Show the latest merge of this branch'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, merge_id, branch }) => {
      requireProject(host, p)
      const entry = merge_id === undefined ? latestMergeOf(host, p, branch) : getMergeEntry(host, merge_id)
      if (!entry || entry.project !== p) {
        throw new ProjectError(merge_id === undefined ? `No merges in ${p}${branch ? ` for ${branch}` : ''}` : `Merge ${merge_id} does not exist in ${p}`)
      }
      return formatMergeState(host, entry)
    },
  )

  server.registerTool(
    'pipeline_status',
    {
      description:
        'Show a pipeline run with the status, duration and output of each step. Without run_id, shows the latest run of the hob, or of a branch if given.',
      inputSchema: {
        hob,
        run_id: z.number().int().optional().describe('Pipeline run ID, as returned by merge'),
        branch: z.string().optional().describe('Show the latest run for this branch'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, run_id, branch }) => {
      requireProject(host, p)
      const run = run_id === undefined ? latestRun(host, p, branch) : getRun(host, run_id)
      if (!run || run.project !== p) {
        throw new ProjectError(run_id === undefined ? `No pipeline runs in ${p}${branch ? ` for ${branch}` : ''}` : `Pipeline run ${run_id} does not exist in ${p}`)
      }
      return text(formatRun(run))
    },
  )

  server.registerTool(
    'list_versions',
    {
      description: `List the versions of a hob, newest first. Every merge and every restore creates a version; the newest is what runs on ${DEFAULT_BRANCH}.`,
      inputSchema: { hob, limit: z.number().int().min(1).max(200).default(20) },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, limit }) => {
      requireProject(host, p)
      return text(JSON.stringify(listVersions(host, p, limit), null, 2))
    },
  )

  server.registerTool(
    'restore_version',
    {
      description: `Restore the code of an earlier version: commits that version's files as a new commit on ${DEFAULT_BRANCH}, records it as a new version and deploys it. History is kept, so a restore can itself be undone by restoring again. Data is not rolled back. The pipeline does not run.`,
      inputSchema: { hob, version: z.number().int().min(1).describe('Version number from list_versions') },
      annotations: { destructiveHint: true },
    },
    async ({ hob: p, version }) => {
      const result = await delivery.restore({ project: p, version, agent })
      const lines = [
        `Restored version ${version} as version ${result.version.number} (commit ${result.version.commit}).`,
      ]
      if (result.deployError) lines.push(`Deploying version ${result.version.number} failed: ${result.deployError}`)
      return text(lines.join('\n'), result.deployError !== undefined)
    },
  )
}
