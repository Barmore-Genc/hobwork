import { expect, test } from 'vitest'
import { activeMergeOf, enqueueMerge, failInterruptedMerges, queuedMerges, takeNextMerge } from './merge-queue.ts'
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

test('a merge that ran while the host stopped fails, and the ones waiting stay queued', async () => {
  const testHost = await host()
  try {
    enqueueMerge(testHost, { project: hob, branch: 'spools', summary: 'Spools' })
    enqueueMerge(testHost, { project: hob, branch: 'reels', summary: 'Reels' })
    takeNextMerge(testHost)

    failInterruptedMerges(testHost)

    const [spools, reels] = testHost.db.prepare('SELECT branch, status, message FROM merge_queue ORDER BY id').all()
    expect(spools).toMatchObject({ branch: 'spools', status: 'failed', message: expect.stringContaining('stopped') })
    expect(reels).toMatchObject({ branch: 'reels', status: 'queued' })
    expect(takeNextMerge(testHost)?.branch).toBe('reels')
  } finally {
    testHost.dispose()
  }
})
