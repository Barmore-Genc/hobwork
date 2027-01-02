import type { VmKind } from './sandbox.ts'

export class HostBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostBusyError'
  }
}

// Lower runs first: the main runtime, then builds, previews and pipeline runs,
// then workspaces.
export function priorityOf(kind: VmKind): number {
  if (kind === 'runtime') return 0
  return kind === 'workspace' ? 2 : 1
}

export type VmRequest = {
  kind: VmKind
  project: string
  // Set for workspaces, to tell which one to stop.
  branch?: string
  memoryMb: number
  cpus: number
}

export type Lease = Readonly<VmRequest> & {
  // Gives the resources back. Calling it again does nothing.
  release(): void
}

export type Clock = {
  now(): number
  setTimeout(callback: () => void, ms: number): () => void
}

export type SchedulerOptions = {
  memoryMb: number
  cpus: number
  // Memory only main runtimes may use. Builds, pipeline runs, previews and
  // workspaces together stay within the rest, since a busy one cannot be stopped
  // and enough of them would leave no room to start a hob.
  runtimeReserveMb?: number
  // How long a request waits before it fails with HostBusyError.
  waitMs: number
  // How often a blocked request looks again for idle VMs.
  retryMs?: number
  // Stops the VM of the lease if nothing is running in it, a workspace when no
  // command does and a runtime when no invocation does. Resolves to whether it
  // did; a stopped VM gives its lease back by itself.
  reclaim?: (lease: Readonly<VmRequest>) => Promise<boolean>
  // When a workspace VM was last used, to stop the longest idle one first.
  lastUsedAt?: (lease: Readonly<VmRequest>) => number
  clock?: Clock
}

// Kinds whose VM can go away and come back when someone uses it again.
const RECLAIMABLE = new Set<VmKind>(['workspace', 'runtime', 'preview'])

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(callback, ms) {
    const timer = setTimeout(callback, ms)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

type Held = { request: VmRequest; lease: Lease; reclaiming: boolean; reclaimFailedAt: number }
type Waiter = {
  request: VmRequest
  priority: number
  seq: number
  grant: (lease: Lease) => void
  cancelTimer: () => void
}

// Reserves memory and vCPUs for VMs from a fixed budget.
//
// A request that fits is granted at once, whoever else is waiting for other
// hobs: idle capacity can be borrowed. When the budget is full, requests wait in
// one queue per hob. The next one to run is the one with the best priority, and
// among equals the hob using the least memory, so every active hob gets an equal
// share over time. For the request that is next, idle VMs are stopped to make
// room, a workspace when no command runs in it and a runtime when no invocation
// does, workspaces first and the longest idle of them before the others: any of them for a runtime, build or preview, and only those of other
// hobs that are over their equal share for a workspace. A hob that loses one
// pays a cold start the next time it is used.
export function createVmScheduler(options: SchedulerOptions) {
  const clock = options.clock ?? systemClock
  const retryMs = options.retryMs ?? 5_000
  const held = new Set<Held>()
  const queues = new Map<string, Waiter[]>()
  let seq = 0
  let cancelRetry: (() => void) | undefined

  function sum(entries: Iterable<Held>) {
    const total = { memoryMb: 0, cpus: 0, otherMemoryMb: 0 }
    for (const { request } of entries) {
      total.memoryMb += request.memoryMb
      total.cpus += request.cpus
      if (request.kind !== 'runtime') total.otherMemoryMb += request.memoryMb
    }
    return total
  }

  function used() {
    const { memoryMb, cpus } = sum(held)
    return { memoryMb, cpus }
  }

  function usageOf(project: string): number {
    let memoryMb = 0
    for (const { request } of held) if (request.project === project) memoryMb += request.memoryMb
    return memoryMb
  }

  function activeProjects(): Set<string> {
    const projects = new Set(queues.keys())
    for (const { request } of held) projects.add(request.project)
    return projects
  }

  function fitsHost(request: VmRequest, extraFree = { memoryMb: 0, cpus: 0 }): boolean {
    const now = used()
    return (
      now.memoryMb + request.memoryMb <= options.memoryMb + extraFree.memoryMb &&
      now.cpus + request.cpus <= options.cpus + extraFree.cpus
    )
  }

  // One VM bigger than what is left beside the reserve still runs, on its own.
  function fitsBesideReserve(request: VmRequest, extraFreeMb = 0): boolean {
    if (request.kind === 'runtime') return true
    const limit = Math.max(options.memoryMb - (options.runtimeReserveMb ?? 0), request.memoryMb)
    return sum(held).otherMemoryMb + request.memoryMb <= limit + extraFreeMb
  }

  function fits(request: VmRequest): boolean {
    return fitsHost(request) && fitsBesideReserve(request)
  }

  function grant(waiter: Waiter) {
    const queue = queues.get(waiter.request.project) ?? []
    queue.splice(queue.indexOf(waiter), 1)
    if (!queue.length) queues.delete(waiter.request.project)
    waiter.cancelTimer()
    const entry: Held = {
      request: waiter.request,
      reclaiming: false,
      reclaimFailedAt: -Infinity,
      lease: undefined as unknown as Lease,
    }
    entry.lease = {
      ...waiter.request,
      release() {
        if (!held.delete(entry)) return
        pump()
      },
    }
    held.add(entry)
    waiter.grant(entry.lease)
  }

  // The first waiter of each hob's queue, ranked.
  function heads(): Waiter[] {
    const result: Waiter[] = []
    for (const queue of queues.values()) {
      const head = queue.reduce((best, w) => (w.priority < best.priority || (w.priority === best.priority && w.seq < best.seq) ? w : best))
      result.push(head)
    }
    return result.sort(
      (a, b) =>
        a.priority - b.priority ||
        usageOf(a.request.project) - usageOf(b.request.project) ||
        a.seq - b.seq,
    )
  }

  function reclaimCandidates(waiter: Waiter): Held[] {
    const share = options.memoryMb / Math.max(1, activeProjects().size)
    const now = clock.now()
    return [...held]
      .filter((entry) => {
        const { request } = entry
        if (!RECLAIMABLE.has(request.kind) || entry.reclaiming || now - entry.reclaimFailedAt < retryMs) return false
        if (waiter.priority < 2) return true
        return request.project !== waiter.request.project && usageOf(request.project) > share
      })
      .sort(
        (a, b) =>
          Number(b.request.kind === 'workspace') - Number(a.request.kind === 'workspace') ||
          lastUsed(a.request) - lastUsed(b.request) ||
          usageOf(b.request.project) - usageOf(a.request.project) ||
          a.request.memoryMb - b.request.memoryMb,
      )
  }

  // Only workspaces are ranked by idle time; others keep the order by usage.
  function lastUsed(request: VmRequest): number {
    return request.kind === 'workspace' ? (options.lastUsedAt?.(request) ?? 0) : 0
  }

  function reclaimFor(waiter: Waiter) {
    const { reclaim } = options
    if (!reclaim) return
    const pending = sum([...held].filter((entry) => entry.reclaiming))
    for (const entry of reclaimCandidates(waiter)) {
      const hostHasRoom = fitsHost(waiter.request, pending)
      if (hostHasRoom && fitsBesideReserve(waiter.request, pending.otherMemoryMb)) return
      // Stopping a main runtime does not make room beside the reserve.
      if (hostHasRoom && entry.request.kind === 'runtime') continue
      entry.reclaiming = true
      pending.memoryMb += entry.request.memoryMb
      pending.cpus += entry.request.cpus
      if (entry.request.kind !== 'runtime') pending.otherMemoryMb += entry.request.memoryMb
      void reclaim(entry.request)
        .catch(() => false)
        .then((stopped) => {
          entry.reclaiming = false
          if (stopped) return
          entry.reclaimFailedAt = clock.now()
          pump()
        })
    }
  }

  function pump() {
    for (;;) {
      const next = heads()[0]
      if (!next) break
      if (!fits(next.request)) {
        reclaimFor(next)
        break
      }
      grant(next)
    }
    cancelRetry?.()
    cancelRetry = undefined
    if (queues.size) cancelRetry = clock.setTimeout(pump, retryMs)
  }

  function acquire(request: VmRequest): Promise<Lease> {
    if (request.memoryMb > options.memoryMb || request.cpus > options.cpus) {
      return Promise.reject(
        new HostBusyError(
          `A ${request.kind} VM needs ${request.memoryMb} MB and ${request.cpus} vCPUs, more than the whole VM budget of this host (${options.memoryMb} MB, ${options.cpus} vCPUs)`,
        ),
      )
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        request,
        priority: priorityOf(request.kind),
        seq: seq++,
        grant: resolve,
        cancelTimer: () => {},
      }
      waiter.cancelTimer = clock.setTimeout(() => {
        const queue = queues.get(request.project) ?? []
        queue.splice(queue.indexOf(waiter), 1)
        if (!queue.length) queues.delete(request.project)
        reject(
          new HostBusyError(
            `Hobwork is busy: there was no room to start a ${request.kind} VM for ${request.project}. Try again in a minute.`,
          ),
        )
        pump()
      }, options.waitMs)
      const queue = queues.get(request.project) ?? []
      queue.push(waiter)
      queues.set(request.project, queue)
      pump()
    })
  }

  return {
    acquire,
    snapshot() {
      return {
        capacity: { memoryMb: options.memoryMb, cpus: options.cpus },
        used: used(),
        waiting: [...queues.values()].reduce((sum, queue) => sum + queue.length, 0),
      }
    },
  }
}

export type VmScheduler = ReturnType<typeof createVmScheduler>
