import { expect, test, vi } from 'vitest'
import { budgetedSandboxFactory, defaultResources, loadGuestCpus, loadMemoryOvercommit, loadVmBudget, memoryMbOf, overcommittedScheduler, resolveResources } from './budget.ts'
import { cpuQuota } from './cpu-quota.ts'
import type { OomVictim } from './oom.ts'
import type { Sandbox } from './sandbox.ts'
import { createVmScheduler } from './scheduler.ts'

test('a hob can ask for less or more than the defaults, up to the resource limits', () => {
  expect(resolveResources('workspace', undefined)).toEqual(defaultResources().workspace)
  expect(resolveResources('workspace', { workspace: { memoryMb: 1024 } })).toEqual({ memoryMb: 1024, cpus: 2 })
  expect(resolveResources('runtime', { runtime: { memoryMb: 1024, cpus: 1 } })).toEqual({ memoryMb: 1024, cpus: 1 })
  expect(resolveResources('runtime', { runtime: { memoryMb: 16384, cpus: 16 } })).toEqual({ memoryMb: 8192, cpus: 8 })
  expect(resolveResources('runtime', { runtime: { memoryMb: 16, cpus: 16 } })).toEqual({ memoryMb: 64, cpus: 8 })
  expect(resolveResources('runtime', { workspace: { cpus: 1 } })).toEqual(defaultResources().runtime)
})

test('the runtime gets half a core where the host can cap one and a whole one where it cannot', () => {
  const quota = cpuQuota()
  expect(defaultResources()).toEqual({
    runtime: { memoryMb: 384, cpus: quota.mode === 'cgroup' ? 0.5 : 1 },
    workspace: { memoryMb: 1536, cpus: 2 },
    pipeline: { memoryMb: 1536, cpus: 2 },
  })
})

test('a fraction is only allowed where the host can share CPU with a VM', () => {
  const quota = cpuQuota()
  if (quota.mode === 'cgroup') {
    expect(resolveResources('runtime', { runtime: { cpus: 0.25 } })).toEqual({ memoryMb: 384, cpus: 0.25 })
  } else {
    expect(() => resolveResources('runtime', { runtime: { cpus: 0.25 } })).toThrow(
      'resources.runtime.cpus: this host cannot limit a VM to 0.25 vCPUs',
    )
  }
})

test('guests share the host minus a core unless HOBWORK_GUEST_CPUS says otherwise', () => {
  expect(loadGuestCpus({}, 16)).toBe(15)
  expect(loadGuestCpus({}, 1)).toBe(1)
  expect(loadGuestCpus({ HOBWORK_GUEST_CPUS: '12' }, 16)).toBe(12)
  expect(loadGuestCpus({ HOBWORK_GUEST_CPUS: '0' }, 16)).toBe(0)
  expect(() => loadGuestCpus({ HOBWORK_GUEST_CPUS: '-1' }, 16)).toThrow('HOBWORK_GUEST_CPUS must be a non-negative integer, got "-1"')
  expect(() => loadGuestCpus({ HOBWORK_GUEST_CPUS: 'half' }, 16)).toThrow('HOBWORK_GUEST_CPUS')
})

test('a Wasm guest can use a share of a core on any host, but never more than one', () => {
  expect(resolveResources('runtime', { runtime: { cpus: 0.25 } }, undefined, { wasm: true })).toEqual({
    memoryMb: 384,
    cpus: 0.25,
  })
  expect(resolveResources('runtime', { runtime: { cpus: 1 } }, undefined, { wasm: true })).toEqual({
    memoryMb: 384,
    cpus: 1,
  })
  expect(() => resolveResources('runtime', { runtime: { cpus: 2 } }, undefined, { wasm: true })).toThrow(
    'resources.runtime.cpus: a Wasm guest can use at most 1 vCPU',
  )
})

test('parses memory sizes', () => {
  expect(memoryMbOf('512M')).toBe(512)
  expect(memoryMbOf('2G')).toBe(2048)
  expect(() => memoryMbOf('lots')).toThrow('memory size')
})

test('derives the budget from the machine and takes env overrides', () => {
  const machine = { totalMemoryMb: 16_384, cpuCount: 8 }
  expect(loadVmBudget({}, machine)).toEqual({ memoryMb: 12_288, cpus: 16, waitMs: 60_000, runtimeReserveMb: 3_072 })
  expect(
    loadVmBudget({ HOBWORK_VM_MEMORY_MB: '4096', HOBWORK_VM_CPUS: '6', HOBWORK_VM_WAIT_SECONDS: '5' }, machine),
  ).toEqual({ memoryMb: 4096, cpus: 6, waitMs: 5000, runtimeReserveMb: 1024 })
  expect(() => loadVmBudget({ HOBWORK_VM_CPUS: '0' }, machine)).toThrow('HOBWORK_VM_CPUS')
})

test('the default budget always fits the biggest VM', () => {
  expect(loadVmBudget({}, { totalMemoryMb: 2048, cpuCount: 1 })).toMatchObject({ memoryMb: 1536, cpus: 2 })
})

function fakeSandbox(exited: Promise<void> = new Promise(() => {})): Sandbox {
  return { id: 'vm', exited, stop: async () => {} } as unknown as Sandbox
}

test('reserves on create and releases on stop or a failed boot', async () => {
  const scheduler = createVmScheduler({ memoryMb: 4096, cpus: 8, waitMs: 1000 })
  const create = budgetedSandboxFactory(async (options) => {
    if (options.env?.FAIL) throw new Error('boot failed')
    return fakeSandbox()
  }, scheduler, 1)
  const sandbox = await create({ image: 'x', memory: '2G', cpus: 4, budget: { kind: 'workspace', project: 'a' } })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 2048, cpus: 4 })
  await expect(create({ image: 'x', memory: '1G', env: { FAIL: '1' } })).rejects.toThrow('boot failed')
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 2048, cpus: 4 })
  await sandbox.stop()
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 0, cpus: 0 })
})

test('reserves a share of a core as that share', async () => {
  const scheduler = createVmScheduler({ memoryMb: 2048, cpus: 1, waitMs: 100 })
  const create = budgetedSandboxFactory(async () => fakeSandbox(), scheduler, 1)
  const one = await create({ image: 'x', memory: '256M', cpus: 0.5, budget: { kind: 'runtime', project: 'a' } })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 256, cpus: 0.5 })
  const two = await create({ image: 'x', memory: '256M', cpus: 0.5, budget: { kind: 'runtime', project: 'b' } })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 512, cpus: 1 })
  await expect(create({ image: 'x', memory: '256M', cpus: 0.5, budget: { kind: 'runtime', project: 'c' } })).rejects.toThrow('busy')
  await one.stop()
  await two.stop()
})

test('reserves a share of the memory a VM asks for', async () => {
  const scheduler = createVmScheduler({ memoryMb: 1024, cpus: 4, waitMs: 100 })
  const create = budgetedSandboxFactory(async () => fakeSandbox(), scheduler, 2)
  const one = await create({ image: 'x', memory: '1G', cpus: 1, budget: { kind: 'workspace', project: 'a' } })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 512, cpus: 1 })
  const two = await create({ image: 'x', memory: '1G', cpus: 1, budget: { kind: 'workspace', project: 'b' } })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 1024, cpus: 2 })
  await one.stop()
  await two.stop()
})

test('overcommits memory twice unless the host says otherwise', () => {
  expect(loadMemoryOvercommit({})).toBe(2)
  expect(loadMemoryOvercommit({ HOBWORK_VM_MEMORY_OVERCOMMIT: '1' })).toBe(1)
  expect(loadMemoryOvercommit({ HOBWORK_VM_MEMORY_OVERCOMMIT: '4' })).toBe(4)
  expect(() => loadMemoryOvercommit({ HOBWORK_VM_MEMORY_OVERCOMMIT: '0' })).toThrow('HOBWORK_VM_MEMORY_OVERCOMMIT')
  expect(() => loadMemoryOvercommit({ HOBWORK_VM_MEMORY_OVERCOMMIT: 'half' })).toThrow('HOBWORK_VM_MEMORY_OVERCOMMIT')
})

test('releases the reservation when the VM exits on its own', async () => {
  const scheduler = createVmScheduler({ memoryMb: 4096, cpus: 8, waitMs: 1000 })
  let exit: () => void = () => {}
  const exited = new Promise<void>((resolve) => (exit = resolve))
  const create = budgetedSandboxFactory(async (options) => fakeSandbox(options.env?.LIVE ? undefined : exited), scheduler, 1)
  const sandbox = await create({ image: 'x', memory: '2G', cpus: 4 })
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 2048, cpus: 4 })
  exit()
  await vi.waitFor(() => expect(scheduler.snapshot().used).toEqual({ memoryMb: 0, cpus: 0 }))
  const other = await create({ image: 'x', memory: '1G', cpus: 1, env: { LIVE: '1' } })
  await sandbox.stop()
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 1024, cpus: 1 })
  await other.stop()
})

test('hands every VM to the killer, which can stop it, until it exits', async () => {
  const scheduler = createVmScheduler({ memoryMb: 4096, cpus: 4, waitMs: 100 })
  const victims: OomVictim[] = []
  const oom = {
    watch(victim: OomVictim) {
      victims.push(victim)
      return () => victims.splice(victims.indexOf(victim), 1)
    },
  }
  let exit: () => void = () => {}
  let stopped = false
  const exited = new Promise<void>((resolve) => (exit = resolve))
  const sandbox = { id: 'vm', exited, stop: async () => void (stopped = true) } as unknown as Sandbox
  const create = budgetedSandboxFactory(async () => sandbox, scheduler, 2, oom)
  await create({ image: 'x', memory: '1536M', cpus: 2, budget: { kind: 'workspace', project: 'filament', branch: 'main' } })
  expect(victims).toHaveLength(1)
  expect(victims[0]).toMatchObject({ kind: 'workspace', project: 'filament', branch: 'main', memoryMb: 768, cpus: 2 })
  await victims[0]!.stop()
  expect(stopped).toBe(true)
  expect(scheduler.snapshot().used).toEqual({ memoryMb: 0, cpus: 0 })
  exit()
  await vi.waitFor(() => expect(victims).toHaveLength(0))
})

test('containers reserve their overcommitted share', async () => {
  const scheduler = createVmScheduler({ memoryMb: 1024, cpus: 8, waitMs: 10 })
  const containers = overcommittedScheduler(scheduler, 2)
  // Four 512MB runtimes: only two would fit if they reserved all of it.
  for (const project of ['a', 'b', 'c', 'd']) await containers.acquire({ kind: 'runtime', project, memoryMb: 512, cpus: 1 })
  expect(scheduler.snapshot().used.memoryMb).toBe(1024)
})
