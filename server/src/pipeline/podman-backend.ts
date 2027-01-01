import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { HeadTailOutput, truncateMiddle } from '../mcp/output.ts'
import { BuildError, buildDir, saveBuild, treeOf } from '../runtime/builds.ts'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import { defaultResources } from '../sandbox/budget.ts'
import type { VmScheduler } from '../sandbox/scheduler.ts'
import type { CpuCgroup } from '../sandbox/cpu-quota.ts'
import { Podman, PodmanUnavailable, envArgs, podCreateArgs, securityArgs, volumeArgs, type PodmanChunk, type PodmanRunner } from '../container/podman.ts'
import { containerImages, ensureContainerImage } from '../container/images.ts'
import { startContainerProxy } from '../container/proxy.ts'
import { guardRunArgs, GUARD_HOST_DIR } from '../container/guard-cmd.ts'
import { MIN_RELEASE_AGE_MINUTES } from './pnpm-settings.ts'
import { buildEgress, CONTAINERFILE_EGRESS, type LanguageName } from '../language.ts'
import { readBlob } from './files.ts'
import type { PipelineBackend, PipelineVm, SaveArtifactInput, StartPipelineVmOptions } from './backend.ts'
import type { RuntimeName } from '../runtime/config.ts'

const ICONS_DIR = '/opt/hobwork/icons'
const HOST_ICONS_DIR = resolve(import.meta.dirname, '../../../packages/sdk/src/icons')
const CLI_DIR = '/opt/hobwork/cli'
const HOST_CLI_DIR = resolve(import.meta.dirname, '../../../packages/sdk/src/cli')
const BUILDER_PATH =
  '/opt/hobwork/cli/bin:/opt/cargo/bin:/usr/local/go/bin:/opt/tinygo/bin:/opt/hobwork/platform/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const GUARD_MEMORY_MB = 128
const GUARD_CPUS = 0.25

function safeName(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 24) || 'hob'
}

function builderEnv(): Record<string, string> {
  const proxy = 'http://127.0.0.1:3128'
  return {
    PATH: BUILDER_PATH,
    CI: 'true',
    HOME: '/tmp/home',
    TMPDIR: '/tmp',
    XDG_CACHE_HOME: '/tmp/.cache',
    XDG_CONFIG_HOME: '/tmp/.config',
    XDG_DATA_HOME: '/tmp/.local/share',
    pnpm_config_minimum_release_age: String(MIN_RELEASE_AGE_MINUTES),
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    NODE_USE_ENV_PROXY: '1',
    HOBWORK_BUILDER: '1',
  }
}

export type PodmanBuildBackendOptions = {
  podman?: Podman
  runner?: PodmanRunner
  images?: { builder?: string; runtime?: string; guard?: string }
  tmpBase?: string
  // Extra hosts allowed for Containerfile RUN steps.
  containerfileEgress?: string[]
  stepTimeoutMs?: number
  // Reserves builder container memory/vCPUs from the host VM budget, like VM builds.
  scheduler?: Pick<VmScheduler, 'acquire'>
}

export type WorkspaceBuildRequest = {
  dir: string
  project: string
  branch?: string
  runtime: RuntimeName
  language?: LanguageName
  commands: string[]
  timeoutMs?: number
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

export type WorkspaceBuildResult = { ok: boolean; exitCode: number; output: string }

export type PodmanBuildBackend = PipelineBackend & {
  runWorkspaceCommand(request: WorkspaceBuildRequest): Promise<WorkspaceBuildResult>
  stopAll(): Promise<void>
  removeImage(ref: string): Promise<void>
}

export function createPodmanBuildBackend(options: PodmanBuildBackendOptions = {}): PodmanBuildBackend {
  const podman = options.podman ?? new Podman(options.runner)
  const images = { ...containerImages(), ...options.images }
  const base = options.tmpBase ?? join(tmpdir(), `hb-b-${process.getuid?.() ?? 'u'}`)
  const active = new Map<string, () => Promise<void>>()

  async function installGuard(
    podName: string,
    guardName: string,
    netDir: string,
    guardHostDir: string,
    egress: string[],
    appPort: number,
    podCpus: number,
  ): Promise<{ close(): Promise<void> }> {
    const policy = createSandboxPolicy({ egress })
    const proxy = await startContainerProxy(netDir, policy, { mitm: false })
    let podCgroup: CpuCgroup | undefined
    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      await podman.removePod(podName)
      await podCgroup?.release()
      await proxy.close().catch(() => undefined)
    }
    try {
      podCgroup = await podman.openCgroup('container pod', podName, podCpus)
      const pod = await podman.run(podCreateArgs(podName, podCpus, podCgroup ? { cgroupParent: podCgroup.parent } : {}))
      if (pod.exitCode !== 0) {
        throw new BuildError(`Could not create the build pod: ${(pod.stderr || pod.stdout).trim()}`)
      }
      const transparent = process.env.HOBWORK_CONTAINER_TRANSPARENT === '1'
      const guard = await podman.run(
        guardRunArgs({
          podName,
          guardName,
          netDir,
          guardHostDir,
          appPort,
          image: images.guard,
          transparent,
          memoryMb: GUARD_MEMORY_MB,
          cpus: GUARD_CPUS,
        }),
      )
      if (guard.exitCode !== 0) {
        throw new BuildError(`Could not start the build network guard: ${(guard.stderr || guard.stdout).trim()}`)
      }
      const ready = join(netDir, 'ready')
      const deadline = Date.now() + 15_000
      for (;;) {
        if (existsSync(ready)) break
        if (Date.now() > deadline) {
          const logs = await podman.containerLogs(guardName, 50)
          throw new BuildError(`The build network guard did not become ready: ${logs}`)
        }
        await new Promise((r) => setTimeout(r, 50))
      }
      return { close }
    } catch (err) {
      await close()
      throw err
    }
  }

  async function startBuilder(startOptions: StartPipelineVmOptions & { runtime: RuntimeName }): Promise<PipelineVm> {
    if (startOptions.runtime === 'vm') {
      throw new BuildError('The Podman build backend cannot build runtime "vm" hobs; VM hobs build in Gondolin pipeline VMs')
    }
    try {
      await podman.ensureAvailable()
      await ensureContainerImage(podman, 'builder', images.builder)
      await ensureContainerImage(podman, 'guard', images.guard)
    } catch (err) {
      if (err instanceof PodmanUnavailable) throw new BuildError(err.message)
      if (err instanceof Error && err.message.startsWith('The ')) throw new BuildError(err.message)
      throw err
    }
    const defaults = defaultResources().pipeline
    const kind = startOptions.kind ?? 'pipeline'
    const lease = options.scheduler
      ? await options.scheduler.acquire({
          kind,
          project: startOptions.project ?? '(host)',
          memoryMb: defaults.memoryMb + GUARD_MEMORY_MB,
          cpus: defaults.cpus + GUARD_CPUS,
        })
      : undefined
    let leaseReleased = false
    const releaseLease = (): void => {
      if (leaseReleased) return
      leaseReleased = true
      lease?.release()
    }
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const work = mkdtempSync(join(base, 'b-'))
    chmodSync(work, 0o700)
    const netDir = join(work, 'n')
    const codeDir = join(work, 'k')
    mkdirSync(netDir, { mode: 0o700 })
    mkdirSync(codeDir, { mode: 0o700 })
    const resolvConf = join(work, 'resolv.conf')
    writeFileSync(resolvConf, 'nameserver 127.0.0.1\noptions ndots:1\n', { mode: 0o644 })
    const guardDir = join(codeDir, 'g')
    const iconsDir = join(codeDir, 'i')
    cpSync(GUARD_HOST_DIR, guardDir, { recursive: true, dereference: true })
    cpSync(HOST_ICONS_DIR, iconsDir, { recursive: true, dereference: true })
    const project = startOptions.project ?? '(host)'
    const podName = `hobwork-build-${safeName(project)}-${randomBytes(4).toString('hex')}`
    const guardName = `${podName}-guard`
    const builderName = `${podName}-builder`
    let network: { close(): Promise<void> } | undefined
    let stopped = false
    const cleanup = async (): Promise<void> => {
      await network?.close().catch(() => undefined)
      await podman.removeContainer(builderName).catch(() => undefined)
      rmSync(work, { recursive: true, force: true })
      active.delete(podName)
      releaseLease()
    }
    const stop = async (): Promise<void> => {
      if (stopped) return
      stopped = true
      await cleanup()
    }
    active.set(podName, stop)
    try {
      network = await installGuard(podName, guardName, netDir, guardDir, buildEgress(startOptions.language), 8080, defaults.cpus + GUARD_CPUS)
      const builderArgs = [
        'run',
        '--pod',
        podName,
        '--name',
        builderName,
        '--detach',
        '--workdir',
        '/workspace',
        ...securityArgs({
          readOnlyRootfs: true,
          capDropAll: true,
          pidsLimit: 512,
          memoryMb: defaults.memoryMb,
          cpus: defaults.cpus,
          tmpfs: ['/tmp:rw,nosuid,nodev,size=1g,mode=1777'],
          stopTimeout: 2,
        }),
        ...volumeArgs(startOptions.dir, '/workspace', false),
        ...volumeArgs(iconsDir, ICONS_DIR, true),
        ...volumeArgs(HOST_CLI_DIR, CLI_DIR, true),
        ...volumeArgs(resolvConf, '/etc/resolv.conf', true),
        ...envArgs(builderEnv()),
        images.builder,
        '/bin/sh',
        '-c',
        'while :; do sleep 3600; done',
      ]
      const result = await podman.run(builderArgs)
      if (result.exitCode !== 0) {
        const logs = await podman.containerLogs(guardName, 50)
        throw new BuildError(`Could not start the builder container: ${(result.stderr || result.stdout).trim()}${logs ? `\n${logs}` : ''}`)
      }
      return {
        iconsCommand: `node ${ICONS_DIR}/main.ts`,
        stop,
        async exec(command, execOptions) {
          if (stopped) return { exitCode: 255, stdout: '', stderr: 'The builder container was stopped' }
          const cwd = execOptions.cwd === '.' ? '/workspace' : `/workspace/${execOptions.cwd.replace(/^\.\//, '')}`
          if (cwd !== '/workspace' && !cwd.startsWith('/workspace/')) {
            return { exitCode: 2, stdout: '', stderr: `cwd "${execOptions.cwd}" is outside the checkout` }
          }
          const timeoutMs = execOptions.timeoutMs ?? options.stepTimeoutMs
          let timedOut = false
          const chunksOut = new HeadTailOutput()
          const chunksErr = new HeadTailOutput()
          let bufferedOut = ''
          let bufferedErr = ''
          const emit = (chunk: PodmanChunk): void => {
            if (execOptions.onOutput) {
              execOptions.onOutput(chunk.stream, chunk.text)
              if (chunk.stream === 'stdout') chunksOut.push(chunk.text)
              else chunksErr.push(chunk.text)
            } else if (chunk.stream === 'stdout') bufferedOut += chunk.text
            else bufferedErr += chunk.text
          }
          const proc = podman.spawn(
            ['exec', '-w', cwd, builderName, '/bin/sh', '-c', command],
            {
              ...(execOptions.signal ? { signal: execOptions.signal } : {}),
              onOutput: emit,
            },
          )
          let timer: NodeJS.Timeout | undefined
          if (timeoutMs !== undefined) {
            timer = setTimeout(() => {
              timedOut = true
              // podman exec kills only the client; removing the container ends the
              // whole process tree and makes the timed-out step fail closed.
              void podman.removeContainer(builderName)
              void proc.kill()
            }, timeoutMs)
            timer.unref()
          }
          const result = await proc.result
          if (timer) clearTimeout(timer)
          if (timedOut) {
            const message = `Timed out after ${(timeoutMs ?? 0) / 1000}s`
            execOptions.onOutput?.('stderr', `${message}\n`)
            return { exitCode: 124, stdout: '', stderr: message }
          }
          if (execOptions.onOutput) {
            return { exitCode: result.exitCode, stdout: '', stderr: '' }
          }
          return { exitCode: result.exitCode, stdout: bufferedOut + result.stdout, stderr: bufferedErr + result.stderr }
        },
      }
    } catch (err) {
      await cleanup()
      throw err
    }
  }

  async function buildContainerImage(input: SaveArtifactInput, containerfile: string, containerfileName: string): Promise<string> {
    await podman.ensureAvailable()
    await ensureContainerImage(podman, 'guard', images.guard)
    const tree = await treeOf(input.gitDir, input.commit)
    const target = buildDir(input.host, input.project, tree)
    if (existsSync(target)) {
      try {
        const ref = readFileSync(join(target, 'image-ref'), 'utf8').trim()
        if (ref && (await podman.imageExists(ref))) return target
      } catch {
        // The stored build is not a container image; replace it after building.
      }
    }
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const work = mkdtempSync(join(base, 'i-'))
    chmodSync(work, 0o700)
    const netDir = join(work, 'n')
    const guardDir = join(work, 'g')
    mkdirSync(netDir, { mode: 0o700 })
    cpSync(GUARD_HOST_DIR, guardDir, { recursive: true, dereference: true })
    const containerfilePath = join(work, containerfileName)
    writeFileSync(containerfilePath, containerfile, { mode: 0o644 })
    const tag = `localhost/hobwork-${safeName(input.project)}-${tree}:latest`
    const podName = `hobwork-cimage-${safeName(input.project)}-${randomBytes(4).toString('hex')}`
    const guardName = `${podName}-guard`
    let network: { close(): Promise<void> } | undefined
    let buildCgroup: CpuCgroup | undefined
    try {
      const egress = [...new Set([...(options.containerfileEgress ?? CONTAINERFILE_EGRESS), ...buildEgress()])]
      network = await installGuard(podName, guardName, netDir, guardDir, egress, 8080, GUARD_CPUS)
      buildCgroup = await podman.openCgroup('container build', `${podName}-build`, defaultResources().pipeline.cpus)
      const proxy = 'http://127.0.0.1:3128'
      const proxyEnv = {
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        ALL_PROXY: proxy,
        http_proxy: proxy,
        https_proxy: proxy,
        all_proxy: proxy,
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
      }
      const buildArgs = [
        'build',
        ...(buildCgroup ? [`--cgroup-parent=${buildCgroup.parent}/step`] : []),
        '--network',
        `container:${guardName}`,
        '--file',
        containerfilePath,
        '--tag',
        tag,
        ...Object.entries(proxyEnv).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]),
        input.dir,
      ]
      const timeoutMs = options.stepTimeoutMs ?? 10 * 60 * 1000
      const result = await podman.run(buildArgs, {
        env: proxyEnv,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (result.timedOut || result.killed) {
        throw new BuildError(`podman build timed out after ${timeoutMs / 1000}s or was stopped`)
      }
      if (result.exitCode !== 0) {
        throw new BuildError(`podman build failed with exit code ${result.exitCode}:\n${truncateMiddle(`${result.stdout}${result.stderr}`, 4000)}`)
      }
      const parent = join(target, '..')
      mkdirSync(parent, { recursive: true })
      const staging = mkdtempSync(join(parent, '.staging-'))
      try {
        const out = join(staging, 'out')
        mkdirSync(out)
        writeFileSync(join(out, 'image-ref'), `${tag}\n`)
        writeFileSync(join(out, 'image-containerfile'), `${containerfileName}\n`)
        // A rebuild of a tree whose image disappeared from Podman storage
        // replaces the metadata directory atomically enough for this host.
        if (existsSync(target)) rmSync(target, { recursive: true, force: true })
        if (!existsSync(target)) renameSync(out, target)
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
      return target
    } catch (err) {
      if (err instanceof PodmanUnavailable) throw new BuildError(err.message)
      throw err
    } finally {
      await network?.close().catch(() => undefined)
      await buildCgroup?.release()
      rmSync(work, { recursive: true, force: true })
    }
  }

  const backend: PodmanBuildBackend = {
    async start(options) {
      return startBuilder(options)
    },
    async saveArtifact(input) {
      if (input.runtime === 'vm') throw new BuildError('The Podman build backend cannot save VM artifacts')
      if (input.kind === 'container-image') {
        // Prefer the committed Containerfile, not whatever build code may have
        // left in the checkout during the build step.
        for (const name of ['Containerfile', 'Dockerfile']) {
          const content = await readBlob(input.gitDir, input.commit, name)
          if (content !== undefined) return buildContainerImage(input, content, name)
        }
        return saveBuild(input.host, input)
      }
      if (input.kind === 'dist' || input.kind === 'wasm-component') return saveBuild(input.host, input)
      throw new BuildError(`The Podman build backend cannot save artifact kind "${String(input.kind)}"`)
    },
    async runWorkspaceCommand(request) {
      const timeoutMs = request.timeoutMs ?? options.stepTimeoutMs ?? 10 * 60 * 1000
      const output = new HeadTailOutput()
      const note = (stream: 'stdout' | 'stderr', text: string): void => {
        output.push(text)
        request.onOutput?.(stream, text)
      }
      let vm: PipelineVm | undefined
      let exitCode = 0
      try {
        vm = await startBuilder({
          dir: request.dir,
          project: request.project,
          kind: 'build',
          runtime: request.runtime,
          ...(request.language ? { language: request.language } : {}),
        })
        for (const command of request.commands) {
          note('stdout', `$ ${command}\n`)
          const result = await vm.exec(command, {
            cwd: '.',
            timeoutMs,
            onOutput: note,
          })
          exitCode = result.exitCode
          if (result.exitCode !== 0) {
            note('stderr', `exit code: ${result.exitCode}\n`)
            break
          }
        }
      } catch (err) {
        note('stderr', `${(err as Error).message}\n`)
        exitCode = 1
      } finally {
        await vm?.stop().catch(() => undefined)
      }
      return { ok: exitCode === 0, exitCode, output: output.toString() }
    },
    async stopAll() {
      await Promise.all([...active.values()].map((stop) => stop().catch(() => undefined)))
    },
    async removeImage(ref) {
      if (!ref || !(await podman.ensureAvailable().then(() => true, () => false))) return
      await podman.removeImage(ref)
    },
  }
  return backend
}

// Exported for tests and the workspace build route.
export function workspaceBuildCommands(
  plan: { steps: Record<'install' | 'test' | 'build' | 'typecheck' | 'lint', { kind: string; command?: string; output?: string }> },
  script: 'build' | 'test',
): { commands: string[] } | { fail: string } {
  const commands: string[] = []
  const install = plan.steps.install
  if (install.kind === 'fail') return { fail: install.output ?? 'install cannot run' }
  if (install.kind === 'run' && install.command) commands.push(install.command)
  const step = plan.steps[script]
  if (step.kind === 'fail') return { fail: step.output ?? `${script} cannot run` }
  if (step.kind === 'run' && step.command) commands.push(step.command)
  return { commands }
}

