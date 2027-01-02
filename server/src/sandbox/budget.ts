import { cpus, totalmem } from 'node:os'
import { cpuQuota, cpuShareProblem, defaultGuestCpus, type CpuQuota } from './cpu-quota.ts'
import type { OomKiller } from './oom.ts'
import type { Sandbox, SandboxFactory } from './sandbox.ts'
import type { VmScheduler } from './scheduler.ts'

export type ResourceKind = 'runtime' | 'workspace' | 'pipeline'
export type Resources = { memoryMb: number; cpus: number }
// What hobwork.json may ask for. Either field can be left out.
export type ResourceRequest = Partial<Record<ResourceKind, Partial<Resources>>>

// Branch previews use the runtime's, builds the pipeline's.
//
// A handler serves one request at a time on one thread, so a runtime VM rarely
// needs a whole core. QEMU takes whole vCPUs, and only a host that can weight
// a VM's CPU time with cgroup v2 can give it a share of one (`cpu-quota.ts`),
// so other hosts get a whole vCPU there.
export function defaultResources(quota: CpuQuota = cpuQuota()): Record<ResourceKind, Resources> {
  return {
    runtime: { memoryMb: 384, cpus: quota.mode === 'cgroup' ? 0.5 : 1 },
    workspace: { memoryMb: 1536, cpus: 2 },
    pipeline: { memoryMb: 1536, cpus: 2 },
  }
}

// What hobwork.json may ask for. The defaults sit inside these limits, and the
// host VM budget still decides whether a request fits.
export const resourceLimits = {
  memoryMb: { min: 64, max: 8192 },
  cpus: { min: 0.1, max: 8 },
} as const

function clamp(value: number, limit: { min: number; max: number }): number {
  return Math.min(limit.max, Math.max(limit.min, value))
}

// A Wasm guest serves one request at a time in one persistent instance, so the
// shared sidecar holds it to its share of a core itself and never gives it more
// than one.
export function wasmCpuProblem(cpus: number): string | undefined {
  return cpus > 1 ? 'a Wasm guest can use at most 1 vCPU' : undefined
}

// A hob can ask for less or more than the defaults, within the limits. A
// fraction is only allowed where the host can share CPU with the guest: a VM
// needs cgroup v2 for that, while the shared Wasm sidecar limits its guests itself.
export function resolveResources(
  kind: ResourceKind,
  requested: ResourceRequest | undefined,
  defaults: Resources = defaultResources()[kind],
  options: { wasm?: boolean } = {},
): Resources {
  const ask = requested?.[kind]
  const resources = {
    memoryMb: clamp(ask?.memoryMb ?? defaults.memoryMb, resourceLimits.memoryMb),
    cpus: clamp(ask?.cpus ?? defaults.cpus, resourceLimits.cpus),
  }
  const problem = options.wasm ? wasmCpuProblem(resources.cpus) : cpuShareProblem(resources.cpus)
  if (problem) throw new Error(`resources.${kind}.cpus: ${problem}`)
  return resources
}

export function memoryMbOf(size: string): number {
  const match = /^(\d+)([MG])$/.exec(size)
  if (!match) throw new Error(`"${size}" is not a memory size like 512M or 2G`)
  return Number(match[1]) * (match[2] === 'G' ? 1024 : 1)
}

export function memorySize(memoryMb: number): string {
  return memoryMb % 1024 === 0 ? `${memoryMb / 1024}G` : `${memoryMb}M`
}

export type VmBudget = { memoryMb: number; cpus: number; waitMs: number; runtimeReserveMb: number }

const DEFAULT_WAIT_SECONDS = 60

// The most CPU all guests together may use, as the ceiling one cgroup holds
// them to. Inside it they share by weight, so one guest can use more than its
// share while the others are idle. 0 leaves out the ceiling, and guests still
// share by weight.
export function loadGuestCpus(env: NodeJS.ProcessEnv, cpuCount: number = cpus().length): number {
  return env.HOBWORK_GUEST_CPUS
    ? nonNegativeInteger('HOBWORK_GUEST_CPUS', env.HOBWORK_GUEST_CPUS)
    : defaultGuestCpus(cpuCount)
}

function nonNegativeInteger(name: string, value: string): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer, got "${value}"`)
  return number
}

function positiveInteger(name: string, value: string): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) throw new Error(`${name} must be a positive integer, got "${value}"`)
  return number
}

// By default the host keeps a quarter of its memory (at least 1 GiB) for itself
// and the OS. vCPUs are overcommitted twice, since most VMs idle. The budget is
// never smaller than the biggest VM, or that VM could not start at all.
export function loadVmBudget(
  env: NodeJS.ProcessEnv,
  machine: { totalMemoryMb: number; cpuCount: number } = {
    totalMemoryMb: Math.floor(totalmem() / 1024 / 1024),
    cpuCount: cpus().length,
  },
): VmBudget {
  const biggest = Object.values(defaultResources())
  const headroomMb = Math.max(1024, machine.totalMemoryMb / 4)
  const memoryMb = env.HOBWORK_VM_MEMORY_MB
    ? positiveInteger('HOBWORK_VM_MEMORY_MB', env.HOBWORK_VM_MEMORY_MB)
    : Math.max(Math.floor(machine.totalMemoryMb - headroomMb), ...biggest.map((r) => r.memoryMb))
  const vcpus = env.HOBWORK_VM_CPUS
    ? positiveInteger('HOBWORK_VM_CPUS', env.HOBWORK_VM_CPUS)
    : Math.max(machine.cpuCount * 2, ...biggest.map((r) => r.cpus))
  const waitSeconds = env.HOBWORK_VM_WAIT_SECONDS
    ? positiveInteger('HOBWORK_VM_WAIT_SECONDS', env.HOBWORK_VM_WAIT_SECONDS)
    : DEFAULT_WAIT_SECONDS
  // A quarter is kept for main runtimes, so builds and workspaces cannot fill the host.
  return { memoryMb, cpus: vcpus, waitMs: waitSeconds * 1000, runtimeReserveMb: Math.floor(memoryMb / 4) }
}

const DEFAULT_MEMORY_OVERCOMMIT = 2

// Guest RAM is faulted in only as the guest touches it, so a VM costs far less
// than the memory it asks for: a 384MB runtime VM measured about 50MB soon after
// boot, and a workspace VM about 400MB of its 1536MB after reading its
// toolchain. VMs reserve a share of what they ask for, and the budget then holds
// that many times the nominal memory. The rest is a bet: a hob that uses all of
// its memory really does, and what a VM costs outside its guest RAM (QEMU, and
// the VFS worker per VM with isolation) is not in the budget at all. 1 reserves
// everything.
export function loadMemoryOvercommit(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.HOBWORK_VM_MEMORY_OVERCOMMIT
  return value === undefined ? DEFAULT_MEMORY_OVERCOMMIT : positiveInteger('HOBWORK_VM_MEMORY_OVERCOMMIT', value)
}

// Containers and Wasm runtimes reserve the same share of their memory as VMs,
// since they use no more of what they ask for than a guest does. Reserving it in
// full filled the budget with idle runtimes, and hobs found no room to start.
export function overcommittedScheduler(
  scheduler: Pick<VmScheduler, 'acquire'>,
  memoryOvercommit: number,
): Pick<VmScheduler, 'acquire'> {
  return {
    acquire: (request) => scheduler.acquire({ ...request, memoryMb: Math.ceil(request.memoryMb / memoryOvercommit) }),
  }
}

// Reserves the VM's memory and vCPUs before it boots and gives them back when
// it stops, exits or fails to boot. A share of a core is reserved as that share,
// since the sandbox weights the VM at it, and a share of the memory by
// `memoryOvercommit`, since the guest only faults in what it uses. Every VM is
// handed to `oom`, which stops them when the host runs out of memory.
export function budgetedSandboxFactory(
  create: SandboxFactory,
  scheduler: VmScheduler,
  memoryOvercommit: number,
  oom?: Pick<OomKiller, 'watch'>,
): SandboxFactory {
  return async (options) => {
    const { kind = 'pipeline', project = '(host)', branch } = options.budget ?? {}
    const cpus = options.cpus ?? 2
    const lease = await scheduler.acquire({
      kind,
      project,
      branch,
      memoryMb: Math.ceil(memoryMbOf(options.memory ?? '1G') / memoryOvercommit),
      cpus,
    })
    let sandbox: Sandbox
    try {
      sandbox = await create(options)
    } catch (err) {
      lease.release()
      throw err
    }
    const stop = async () => {
      try {
        await sandbox.stop()
      } finally {
        lease.release()
      }
    }
    // A VM that dies on its own would otherwise keep its share until someone calls stop().
    void sandbox.exited.then(() => lease.release())
    const unwatch = oom?.watch({
      kind,
      project,
      ...(branch === undefined ? {} : { branch }),
      memoryMb: lease.memoryMb,
      cpus,
      stop,
    })
    void sandbox.exited.then(() => unwatch?.())
    // Delegates by hand: the Gondolin sandbox has private fields, so its
    // methods must run with the real instance as `this`.
    return {
      get id() {
        return sandbox.id
      },
      exited: sandbox.exited,
      exec: (command, execOptions) => sandbox.exec(command, execOptions),
      spawn: (command, spawnOptions) => sandbox.spawn(command, spawnOptions),
      ingress: (port) => sandbox.ingress(port),
      readFile: (path) => sandbox.readFile(path),
      writeFile: (path, data) => sandbox.writeFile(path, data),
      hostPid: () => sandbox.hostPid(),
      stop,
    }
  }
}
