import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { memorySize } from '../sandbox/budget.ts'
import { cpuWeight, openGuestCgroup, type CgroupIo, type CpuCgroup, type GuestCpu } from '../sandbox/cpu-quota.ts'

// Raised when rootless Podman cannot run on this host. Runtime callers turn
// this into RuntimeUnavailable so it does not count against a hob's health.
export class PodmanUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PodmanUnavailable'
  }
}

export type PodmanChunk = { stream: 'stdout' | 'stderr'; text: string }

export type PodmanRunOptions = {
  cwd?: string
  env?: Record<string, string>
  input?: string
  signal?: AbortSignal
  onOutput?: (chunk: PodmanChunk) => void
}

export type PodmanResult = {
  exitCode: number
  signal?: number
  timedOut: boolean
  killed: boolean
  stdout: string
  stderr: string
}

export type PodmanProcess = {
  result: Promise<PodmanResult>
  kill(): Promise<void>
}

// The seam tests replace with a fake. Production shells out to rootless
// `podman`; the host itself never runs hob build or handler commands.
export type PodmanRunner = (args: string[], options?: PodmanRunOptions) => PodmanProcess

export function spawnPodman(args: string[], options: PodmanRunOptions = {}): PodmanProcess {
  const child = spawn('podman', args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const outDecode = new StringDecoder('utf8')
  const errDecode = new StringDecoder('utf8')
  let stdout = ''
  let stderr = ''
  let killed = false
  let timedOut = false
  const kill = (): Promise<void> => {
    killed = true
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    child.kill('SIGTERM')
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }, 2000)
    timer.unref()
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  const onAbort = () => void kill()
  if (options.signal?.aborted) onAbort()
  else options.signal?.addEventListener('abort', onAbort, { once: true })
  const result = new Promise<PodmanResult>((resolve) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (options.onOutput) options.onOutput({ stream: 'stdout', text: outDecode.write(chunk) })
      else stdout += outDecode.write(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (options.onOutput) options.onOutput({ stream: 'stderr', text: errDecode.write(chunk) })
      else stderr += errDecode.write(chunk)
    })
    child.on('error', (err: NodeJS.ErrnoException) => {
      // Keep the errno code in the message so callers can explain a missing binary.
      stderr += `${err.code ?? 'ERROR'}: ${err.message}`
      resolve({ exitCode: 127, timedOut, killed, stdout, stderr })
    })
    child.on('close', (code, signal) => {
      options.signal?.removeEventListener('abort', onAbort)
      stdout += outDecode.end()
      stderr += errDecode.end()
      resolve({
        exitCode: code ?? 128,
        ...(signal ? { signal: signal === 'SIGKILL' ? 9 : signal === 'SIGTERM' ? 15 : 1 } : {}),
        timedOut,
        killed,
        stdout,
        stderr,
      })
    })
    if (options.input !== undefined) child.stdin.end(options.input)
    else child.stdin.end()
  })
  return { result, kill }
}

export type PodmanInfo = {
  rootless: boolean
  cgroupsVersion?: string
  controllers?: string[]
  version?: string
}

// Subset of `podman info --format json` we need. Fields vary across Podman
// versions, so all of them are read defensively.
type RawPodmanInfo = {
  host?: {
    cgroupsVersion?: string
    cgroupVersion?: string
    cgroupControllers?: string[]
    security?: { rootless?: boolean }
  }
  version?: { Version?: string; version?: string }
}

export function parsePodmanInfo(raw: string): PodmanInfo {
  const json = JSON.parse(raw) as RawPodmanInfo
  const host = json.host ?? {}
  return {
    rootless: host.security?.rootless === true,
    ...(host.cgroupsVersion ?? host.cgroupVersion ? { cgroupsVersion: host.cgroupsVersion ?? host.cgroupVersion } : {}),
    ...(Array.isArray(host.cgroupControllers) ? { controllers: host.cgroupControllers } : {}),
    ...(json.version?.Version ?? json.version?.version ? { version: json.version?.Version ?? json.version?.version } : {}),
  }
}

export function assertRootlessPodman(info: PodmanInfo): void {
  if (!info.rootless) {
    throw new PodmanUnavailable(
      'Hobwork runs containers only with rootless Podman, but this Podman connection is rootful. Configure rootless Podman (as a normal user, not root) and do not point HOBWORK at a rootful Podman socket',
    )
  }
  if (info.cgroupsVersion !== undefined && info.cgroupsVersion !== 'v2') {
    throw new PodmanUnavailable(
      `Container runtimes need cgroup v2 for memory and CPU limits, but Podman reports ${info.cgroupsVersion}. Enable cgroup v2 on this host`,
    )
  }
  if (info.controllers !== undefined) {
    const missing = ['cpu', 'memory'].filter((c) => !info.controllers!.includes(c))
    if (missing.length) {
      throw new PodmanUnavailable(
        `Container runtimes need cgroup v2 ${missing.join(' and ')} controllers for limits, but rootless Podman does not have them (delegated controllers: ${info.controllers.join(', ') || 'none'}). Enable cgroup v2 delegation for this user`,
      )
    }
  }
}

function podmanError(result: PodmanResult): string {
  return `${result.stderr}${result.stdout}`.trim()
}

function machineHint(stderr: string): string | undefined {
  if (process.platform !== 'darwin') return undefined
  if (/cannot connect|connection refused|no such file or directory|machine.*not running|podman machine/i.test(stderr)) {
    return 'Start the Podman machine first with `podman machine start` (rootless Podman on macOS runs inside a Podman machine)'
  }
  return undefined
}

export type PodmanOptions = {
  // Lets Podman put pods and build steps under the shared guest slice, so their
  // containers share its CPU ceiling and weights instead of living outside it.
  cgroup?: { guest: GuestCpu; io?: CgroupIo }
}

export class Podman {
  readonly runner: PodmanRunner
  #available: Promise<PodmanInfo> | undefined
  #cgroup: PodmanOptions['cgroup']
  #cgroupfs: boolean

  constructor(runner: PodmanRunner = spawnPodman, options: PodmanOptions = {}) {
    this.runner = runner
    this.#cgroup = options.cgroup
    this.#cgroupfs = options.cgroup?.guest.quota.mode === 'cgroup'
  }

  #args(args: string[]): string[] {
    // Podman's systemd manager only accepts slice names as --cgroup-parent;
    // the cgroupfs manager takes the cgroup path we create under guests.
    return this.#cgroupfs ? ['--cgroup-manager=cgroupfs', ...args] : args
  }

  run(args: string[], options?: PodmanRunOptions): Promise<PodmanResult> {
    return this.runner(this.#args(args), options).result
  }

  spawn(args: string[], options?: PodmanRunOptions): PodmanProcess {
    return this.runner(this.#args(args), options)
  }

  openCgroup(kind: string, name: string, cpus: number): Promise<CpuCgroup | undefined> {
    if (!this.#cgroup) return Promise.resolve(undefined)
    return openGuestCgroup(this.#cgroup.guest, kind, name, cpus, this.#cgroup.io)
  }

  async #version(): Promise<void> {
    const result = await this.run(['--version'])
    if (result.exitCode === 0) return
    const text = podmanError(result)
    if (/ENOENT|not found|no such file/i.test(text)) {
      throw new PodmanUnavailable(
        'Podman is not installed. Container runtimes and container/Wasm builds need rootless Podman (Linux) or Podman machine (macOS)',
      )
    }
    throw new PodmanUnavailable(`Podman could not be started: ${text}`)
  }

  // Probes rootless Podman, user namespaces and cgroup v2 limits once per
  // process/runner. Refuses rootful connections and explains a missing binary
  // or stopped macOS Podman machine.
  async ensureAvailable(): Promise<PodmanInfo> {
    this.#available ??= (async () => {
      await this.#version()
      const result = await this.run(['info', '--format', 'json'])
      if (result.exitCode !== 0) {
        const text = podmanError(result)
        const hint = machineHint(text)
        throw new PodmanUnavailable(
          `Rootless Podman is not available: ${text || 'podman info failed'}${hint ? `. ${hint}` : ''}`,
        )
      }
      let info: PodmanInfo
      try {
        info = parsePodmanInfo(result.stdout)
      } catch {
        throw new PodmanUnavailable(`Could not read podman info output: ${result.stdout.slice(0, 200)}`)
      }
      assertRootlessPodman(info)
      return info
    })()
    const probe = this.#available
    try {
      return await probe
    } catch (err) {
      // A Podman machine can be started after the host; probe again next time.
      if (this.#available === probe) this.#available = undefined
      throw err
    }
  }

  resetProbe(): void {
    this.#available = undefined
  }

  async imageExists(ref: string): Promise<boolean> {
    const result = await this.run(['image', 'exists', ref])
    return result.exitCode === 0
  }

  async loadImage(path: string): Promise<void> {
    const result = await this.run(['load', '-i', path])
    if (result.exitCode !== 0) throw new Error(`Could not load Podman image from ${path}: ${podmanError(result)}`)
  }

  async ensureImage(ref: string, kind: string, archives: string[] = []): Promise<void> {
    if (await this.imageExists(ref)) return
    for (const archive of archives) {
      if (archive && !archive.startsWith('http') && existsSync(archive)) {
        await this.loadImage(archive)
        if (await this.imageExists(ref)) return
      }
    }
    throw new PodmanUnavailable(
      `The ${kind} image "${ref}" is not in rootless Podman storage. Build the pinned container images with images/container/build.sh, or point HOBWORK_${kind.toUpperCase()}_IMAGE at an image present in Podman storage`,
    )
  }

  async removeImage(ref: string): Promise<void> {
    await this.run(['rmi', '-f', ref]).catch(() => undefined)
  }

  async removePod(name: string): Promise<void> {
    await this.run(['pod', 'rm', '-f', name]).catch(() => undefined)
    await this.run(['rm', '-f', `${name}-app`, `${name}-guard`, `${name}-builder`]).catch(() => undefined)
  }

  async removeContainer(name: string): Promise<void> {
    await this.run(['rm', '-f', name]).catch(() => undefined)
  }

  async containerLogs(name: string, tail = 200): Promise<string> {
    const result = await this.run(['logs', '--tail', String(tail), name])
    return podmanError(result)
  }
}

export function podCreateArgs(name: string, cpus?: number, options: { cgroupParent?: string } = {}): string[] {
  // `--network=none` leaves only loopback inside the pod network namespace;
  // the guard container is the pod's sole path to the host policy proxy.
  return [
    'pod',
    'create',
    '--name',
    name,
    '--network',
    'none',
    '--share',
    'net',
    '--label',
    'hobwork=true',
    ...(cpus === undefined ? [] : [`--cpu-shares=${cpuShares(cpus)}`]),
    ...(options.cgroupParent === undefined ? [] : [`--cgroup-parent=${options.cgroupParent}`]),
  ]
}

// Podman's CPU shares are converted to cgroup v2 weights by crun: weight = 1 +
// floor((shares - 2) * 9999 / 262142). Inverting that gives a container the
// same weight as a VM asking for the same vCPUs.
export function cpuShares(cpus: number): number {
  const weight = cpuWeight(cpus)
  if (weight <= 1) return 2
  return Math.min(262_144, 2 + Math.ceil(((weight - 1) * 262_142) / 9_999))
}

export type ContainerSecurityOptions = {
  readOnlyRootfs?: boolean
  capDropAll?: boolean
  capAdd?: string[]
  noNewPrivileges?: boolean
  pidsLimit?: number
  memoryMb?: number
  // The container's CPU weight, not a ceiling: it may use idle cores and gets a
  // share of contended ones.
  cpus?: number
  tmpfs?: string[]
  stopTimeout?: number
  user?: string
}

// Rootless Podman bind-mounts host device nodes and opens them as the host
// user. Without keep-groups the container drops the user's supplementary
// groups, so a node owned by group render or video (all /dev/dri nodes) fails
// with EACCES even though the host user can use it.
export function deviceArgs(devices: readonly { host: string; container: string }[]): string[] {
  if (!devices.length) return []
  return [...devices.flatMap((device) => ['--device', `${device.host}:${device.container}`]), '--group-add=keep-groups']
}

export function securityArgs(options: ContainerSecurityOptions = {}): string[] {
  const args: string[] = []
  if (options.capDropAll !== false) args.push('--cap-drop=ALL')
  for (const cap of options.capAdd ?? []) args.push(`--cap-add=${cap}`)
  if (options.noNewPrivileges !== false) args.push('--security-opt=no-new-privileges')
  // Default seccomp is Podman's; neither runtime nor build containers disable it.
  if (options.readOnlyRootfs) args.push('--read-only')
  if (options.pidsLimit !== undefined) args.push(`--pids-limit=${options.pidsLimit}`)
  if (options.memoryMb !== undefined) args.push(`--memory=${memorySize(options.memoryMb)}`)
  if (options.cpus !== undefined) args.push(`--cpu-shares=${cpuShares(options.cpus)}`)
  for (const tmpfs of options.tmpfs ?? []) args.push(`--tmpfs=${tmpfs}`)
  if (options.stopTimeout !== undefined) args.push(`--stop-timeout=${options.stopTimeout}`)
  if (options.user) args.push(`--user=${options.user}`)
  return args
}

let selinux = false
let selinuxChecked = false

// :Z relabels the source for SELinux and is rejected or useless outside Linux.
// Only add it where SELinux is enforcing, so macOS Podman machines and
// non-SELinux Linux hosts are not asked to relabel every mount.
function needsRelabel(): boolean {
  if (selinuxChecked) return selinux
  selinuxChecked = true
  if (process.platform !== 'linux') return false
  try {
    readFileSync('/sys/fs/selinux/enforce')
    selinux = true
  } catch {
    selinux = false
  }
  return selinux
}

export function volumeArgs(path: string, target: string, readonly = false, options: { relabel?: boolean } = {}): string[] {
  const flags = readonly ? 'ro' : 'rw'
  const relabel = options.relabel ?? needsRelabel()
  return ['--volume', `${path}:${target}:${flags}${relabel ? ',Z' : ''}`]
}

export function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`])
}

// Containers that survive a host crash would leak into the next start. A
// runtime/preview pod is named by the host so `podman pod rm -f` can always end
// it, including on timeout.
export const PODMAN_LABEL = 'hobwork=true'
