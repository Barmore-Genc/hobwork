import { expect, test } from 'vitest'
import {
  activeMergeOf,
  enqueueMerge,
  finishMerge,
  finishedMerges,
  pruneMergeQueue,
  queuedMerges,
  recoverInterruptedMerges,
  RESTART_MERGE_ATTEMPTS,
  setMergePhase,
  takeNextMerge,
} from './merge-queue.ts'
import { createProject } from './projects.ts'
import { createTestHost } from './test-host.ts'

const hob = 'filament'

async function host() {
  const testHost = createTestHost()
  await createProject(testHost, hob)
  return testHost
}

test('a branch is queued once, and other branches wait behind it', async () => {
  const testHost = await host()
  try {
    const first = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    expect(first.existing).toBe(false)
    const again = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools again' })
    expect(again.existing).toBe(true)
    expect(again.entry.id).toBe(first.entry.id)

    expect(enqueueMerge(testHost, { project: hob, branch: 'reels', summary: 'Reels' }).existing).toBe(false)
    expect(queuedMerges(testHost).map((entry) => entry.branch)).toEqual(['spools', 'reels'])

    expect(takeNextMerge(testHost)?.branch).toBe('spools')
    expect(activeMergeOf(testHost, hob)).toMatchObject({ branch: 'spools', status: 'running' })
    expect(queuedMerges(testHost).map((entry) => entry.branch)).toEqual(['reels'])
  } finally {
    testHost.dispose()
  }
})

test('a merge cut in the pipeline by a host restart goes back in line, and the ones waiting stay queued', async () => {
  const testHost = await host()
  try {
    const spools = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    enqueueMerge(testHost, { project: hob, branch: 'reels', summary: 'Reels' })
    takeNextMerge(testHost)
    setMergePhase(testHost, spools.entry.id, 'pipeline')

    recoverInterruptedMerges(testHost)

    const [again, reels] = testHost.db.prepare('SELECT branch, status, phase, attempts, message FROM merge_queue ORDER BY id').all()
    expect(again).toMatchObject({
      branch: 'spools',
      status: 'queued',
      phase: null,
      attempts: 1,
      message: expect.stringContaining('restarted'),
    })
    expect(reels).toMatchObject({ branch: 'reels', status: 'queued' })
    expect(takeNextMerge(testHost)?.branch).toBe('spools')
  } finally {
    testHost.dispose()
  }
})

test('a merge that had begun to land on main when the host stopped fails, and the ones waiting stay queued', async () => {
  const testHost = await host()
  try {
    const spools = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    enqueueMerge(testHost, { project: hob, branch: 'reels', summary: 'Reels' })
    takeNextMerge(testHost)
    setMergePhase(testHost, spools.entry.id, 'landing')

    recoverInterruptedMerges(testHost)

    const [failed, reels] = testHost.db.prepare('SELECT branch, status, phase, message FROM merge_queue ORDER BY id').all()
    expect(failed).toMatchObject({ branch: 'spools', status: 'failed', phase: null, message: expect.stringContaining('stopped') })
    expect(reels).toMatchObject({ branch: 'reels', status: 'queued' })
    expect(takeNextMerge(testHost)?.branch).toBe('reels')
  } finally {
    testHost.dispose()
  }
})

test('a merge cut by a host restart is given up once its tries are used up', async () => {
  const testHost = await host()
  try {
    const spools = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    takeNextMerge(testHost)
    setMergePhase(testHost, spools.entry.id, 'pipeline')
    testHost.db.prepare('UPDATE merge_queue SET attempts = ? WHERE id = ?').run(RESTART_MERGE_ATTEMPTS - 1, spools.entry.id)

    recoverInterruptedMerges(testHost)
    expect(testHost.db.prepare('SELECT status, attempts FROM merge_queue WHERE id = ?').get(spools.entry.id)).toEqual({
      status: 'queued',
      attempts: RESTART_MERGE_ATTEMPTS,
    })

    takeNextMerge(testHost)
    setMergePhase(testHost, spools.entry.id, 'pipeline')
    recoverInterruptedMerges(testHost)
    expect(testHost.db.prepare('SELECT status, phase, message FROM merge_queue WHERE id = ?').get(spools.entry.id)).toMatchObject({
      status: 'failed',
      phase: null,
      message: expect.stringContaining('stopped'),
    })
  } finally {
    testHost.dispose()
  }
})

test('merges that ended are kept for a month, and the queue is never pruned', async () => {
  const testHost = await host()
  const day = 24 * 60 * 60 * 1000
  try {
    const merged = enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    takeNextMerge(testHost)
    finishMerge(testHost, merged.entry.id, { status: 'merged', message: `Version 2 on main`, versionNumber: 2 })
    enqueueMerge(testHost, { project: hob, branch: 'reels', summary: 'Reels' })

    expect(pruneMergeQueue(testHost, Date.now() + 10 * day)).toBe(0)
    expect(finishedMerges(testHost).map((entry) => [entry.branch, entry.status])).toEqual([['spools', 'merged']])

    expect(pruneMergeQueue(testHost, Date.now() + 40 * day)).toBe(1)
    expect(finishedMerges(testHost)).toEqual([])
    expect(queuedMerges(testHost).map((entry) => entry.branch)).toEqual(['reels'])
  } finally {
    testHost.dispose()
  }
})
