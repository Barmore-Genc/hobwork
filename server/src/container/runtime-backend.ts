import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { allHandlers, entrypointArgv } from '../runtime/config.ts'
import { HOBWORK_RUNNER_PORT_ENV, RUNNER_PROTOCOL_VERSION } from '../../../packages/sdk/src/runner/protocol.ts'
import { RuntimeUnavailable, type RuntimeBackend, type RuntimeHandle, type RuntimeStartSpec } from '../runtime/backend.ts'
import { unixTransport } from '../runtime/transport.ts'
import { lstatExists, requireExecutable, rewriteBuildArg } from '../runtime/vm-backend.ts'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import type { PrivateEgressRule } from '../sandbox/egress.ts'
import type { VmScheduler } from '../sandbox/scheduler.ts'
import type { CpuCgroup } from '../sandbox/cpu-quota.ts'
import { caBundle } from './ca.ts'
import { DeviceUnavailable, resolveDevices } from './devices.ts'
import { containerImages, ensureContainerImage } from './images.ts'
import { Podman, PodmanUnavailable, deviceArgs, envArgs, podCreateArgs, securityArgs, volumeArgs, type PodmanRunner } from './podman.ts'
import { guardRunArgs, GUARD_HOST_DIR } from './guard-cmd.ts'
import { startContainerProxy } from './proxy.ts'

const HOST_RUNNER_DIR = resolve(import.meta.dirname, '../../../packages/sdk/src/runner')
const GUARD_MEMORY_MB = 128
const GUARD_CPUS = 0.25

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function safeName(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 24) || 'hob'
}

const APP_WORKDIR = '/app'

function stockCommand(spec: RuntimeStartSpec): string[] {
  const { config, buildDir } = spec
  if (spec.entrypoint !== undefined) {
    if (typeof spec.entrypoint === 'string') {
      return ['/bin/sh', '-lc', `exec ${shellQuote(requireExecutable(buildDir, spec.entrypoint, spec.entrypoint))}`]
    }
    const argv = entrypointArgv(spec.entrypoint)
    const [first, ...rest] = argv
    if (first === undefined) throw new Error('The entrypoint argv is empty')
    let command = first
    if (!first.startsWith('/') && (first.startsWith('./') || first.includes('/') || lstatExists(buildDir, first))) {
      command = requireExecutable(buildDir, first, first)
    }
    const resolved = [command, ...rest.map((arg) => rewriteBuildArg(buildDir, arg))]
    return ['/bin/sh', '-lc', `exec ${resolved.map(shellQuote).join(' ')}`]
  }
  if (config.mode === 'handler') return ['node', '/opt/hobwork/runner/main.ts']
  throw new Error('app mode needs an entrypoint: set "entrypoint" in hobwork.json or add a detectable language manifest')
}

function imageCommand(spec: RuntimeStartSpec): string[] | undefined {
  if (spec.entrypoint === undefined) {
    if (spec.config.mode === 'handler') return ['node', '/opt/hobwork/runner/main.ts']
    return undefined
  }
  if (Array.isArray(spec.entrypoint)) {
    if (!spec.entrypoint.length) throw new Error('The entrypoint argv is empty')
    return [...spec.entrypoint]
  }
  const path = spec.entrypoint.replace(/^\.\//, '')
  const command = path.startsWith('/') ? path : `./${path}`
  return ['/bin/sh', '-lc', `exec ${shellQuote(command)}`]
}

function containerEnv(spec: RuntimeStartSpec, policyEnv: Record<string, string>, tokenFile?: string): Record<string, string> {
  const handler = spec.config.mode === 'handler'
  const proxy = 'http://127.0.0.1:3128'
  const base: Record<string, string> = {
    HOBWORK_APP_DIR: APP_WORKDIR,
    HOBWORK_PORT: String(spec.port),
    PORT: String(spec.port),
    HOBWORK_SECRETS: JSON.stringify(Object.keys(spec.secrets)),
    HOBWORK_INTERNAL_URL: 'http://hobwork.internal',
    NODE_ENV: 'production',
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
    NODE_USE_ENV_PROXY: '1',
    SSL_CERT_FILE: '/run/hobwork/ca-bundle.crt',
    CURL_CA_BUNDLE: '/run/hobwork/ca-bundle.crt',
    REQUESTS_CA_BUNDLE: '/run/hobwork/ca-bundle.crt',
    NODE_EXTRA_CA_CERTS: '/run/hobwork/ca.crt',
    GIT_SSL_CAINFO: '/run/hobwork/ca-bundle.crt',
    npm_config_cafile: '/run/hobwork/ca-bundle.crt',
    DENO_CERT: '/run/hobwork/ca-bundle.crt',
    UV_SYSTEM_CERTS: 'true',
    ...(spec.dataDir ? { HOBWORK_DATA_DIR: '/data' } : {}),
    ...(handler
      ? {
          [HOBWORK_RUNNER_PORT_ENV]: String(spec.port),
          ...(tokenFile ? { HOBWORK_RUNNER_TOKEN_FILE: tokenFile } : {}),
          HOBWORK_HANDLERS: JSON.stringify(allHandlers(spec.config)),
          HOBWORK_PROTOCOL_VERSION: String(RUNNER_PROTOCOL_VERSION),
        }
      : {}),
  }
  // Secret placeholders last, as in Gondolin where hooks.env overlays the VM env.
  return { ...base, ...spec.env, ...policyEnv }
}

export type ContainerRuntimeBackendOptions = {
  podman?: Podman
  runner?: PodmanRunner
  images?: { builder?: string; runtime?: string; guard?: string }
  privateEgress?: PrivateEgressRule[]
  scheduler?: Pick<VmScheduler, 'acquire'>
  guardMemoryMb?: number
  guardCpus?: number
  // Runs iptables in the pod network namespace when available; HTTP_PROXY works either way.
  transparent?: boolean
  tmpBase?: string
  memory?: string
}

export type ContainerRuntimeBackend = RuntimeBackend & {
  removeImage(ref: string): Promise<void>
  stopAll(): Promise<void>
}

export function createContainerRuntimeBackend(options: ContainerRuntimeBackendOptions = {}): ContainerRuntimeBackend {
  const podman = options.podman ?? new Podman(options.runner)
  const images = { ...containerImages(), ...options.images }
  const guardMemoryMb = options.guardMemoryMb ?? GUARD_MEMORY_MB
  const guardCpus = options.guardCpus ?? GUARD_CPUS
  const active = new Map<string, () => Promise<void>>()

  async function start(spec: RuntimeStartSpec): Promise<RuntimeHandle> {
    try {
      return await startInstance(spec)
    } catch (err) {
      if (err instanceof PodmanUnavailable || err instanceof DeviceUnavailable) throw new RuntimeUnavailable(err.message)
      throw err
    }
  }

  async function startInstance(spec: RuntimeStartSpec): Promise<RuntimeHandle> {
    await podman.ensureAvailable()
    const devices = resolveDevices(spec.config.devices)
    await ensureContainerImage(podman, 'guard', images.guard)
    const imageRefPath = join(spec.buildDir, 'image-ref')
    let imageRef: string | undefined
    try {
      imageRef = readFileSync(imageRefPath, 'utf8').trim() || undefined
    } catch {
      imageRef = undefined
    }
    if (imageRef) {
      try {
        await ensureContainerImage(podman, 'runtime', imageRef, [])
      } catch (err) {
        if (err instanceof PodmanUnavailable) {
          throw new RuntimeUnavailable(
            `The container image for this version (${imageRef}) is missing from rootless Podman storage. Rebuild or redeploy the version: ${err.message}`,
          )
        }
        throw err
      }
    } else {
      await ensureContainerImage(podman, 'runtime', images.runtime)
    }
    const lease = options.scheduler
      ? await options.scheduler.acquire({
          kind: spec.branch === undefined ? 'runtime' : 'preview',
          project: spec.project,
          ...(spec.branch === undefined ? {} : { branch: spec.branch }),
          memoryMb: spec.resources.memoryMb + guardMemoryMb,
          cpus: spec.resources.cpus + guardCpus,
        })
      : undefined
    let leaseReleased = false
    const releaseLease = () => {
      if (leaseReleased) return
      leaseReleased = true
      lease?.release()
    }
    const base = options.tmpBase ?? join(tmpdir(), `hb-${process.getuid?.() ?? 'u'}`)
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const work = mkdtempSync(join(base, 'r-'))
    chmodSync(work, 0o700)
    const netDir = join(work, 'n')
    const caDir = join(work, 'c')
    const codeDir = join(work, 'k')
    mkdirSync(netDir, { mode: 0o700 })
    mkdirSync(caDir, { mode: 0o700 })
    mkdirSync(codeDir, { mode: 0o700 })
    // Copy host-owned code into the per-run directory so SELinux relabeling
    // never touches files in the Hobwork install.
    const guardDir = join(codeDir, 'g')
    cpSync(GUARD_HOST_DIR, guardDir, { recursive: true, dereference: true })
    const podName = `hobwork-${safeName(spec.project)}-${randomBytes(4).toString('hex')}`
    const appName = `${podName}-app`
    const guardName = `${podName}-guard`
    let proxy: Awaited<ReturnType<typeof startContainerProxy>> | undefined
    let podCgroup: CpuCgroup | undefined
    let logsProcess: { kill(): Promise<void> } | undefined
    let appWait: Promise<{ exitCode: number; signal?: number }> | undefined
    let guardWait: { result: Promise<{ exitCode: number }>; kill(): Promise<void> } | undefined
    let stopping = false
    let cleaned = false
    const { promise: exitedPromise, resolve: resolveExited } = Promise.withResolvers<{ exitCode: number; signal?: number }>()
    let exitedResolved = false
    const finishExited = (value: { exitCode: number; signal?: number }) => {
      if (exitedResolved) return
      exitedResolved = true
      resolveExited(value)
    }

    const cleanup = async (): Promise<void> => {
      if (cleaned) return
      cleaned = true
      active.delete(podName)
      await logsProcess?.kill().catch(() => undefined)
      await guardWait?.kill().catch(() => undefined)
      await podman.removePod(podName)
      await podCgroup?.release()
      await proxy?.close().catch((err: unknown) => console.error('Closing container proxy failed', err))
      rmSync(work, { recursive: true, force: true })
      releaseLease()
      finishExited({ exitCode: -1 })
    }
    const stop = async (): Promise<void> => {
      if (stopping) return
      stopping = true
      await cleanup()
    }
    active.set(podName, stop)

    try {
      const { caCert, bundle } = await caBundle()
      writeFileSync(join(caDir, 'ca.crt'), caCert, { mode: 0o644 })
      writeFileSync(join(caDir, 'ca-bundle.crt'), bundle, { mode: 0o644 })
      const resolvConf = join(work, 'resolv.conf')
      writeFileSync(resolvConf, 'nameserver 127.0.0.1\noptions ndots:1\n', { mode: 0o644 })
      const policy = createSandboxPolicy({
        egress: spec.egress,
        ...(options.privateEgress ? { privateEgress: options.privateEgress } : {}),
        secrets: spec.secrets,
        internal: spec.internal,
        ...(spec.streamInternal ? { streamInternal: spec.streamInternal } : {}),
        ...(spec.intercept ? { intercept: spec.intercept } : {}),
        ...(spec.onEgressBlocked ? { onEgressBlocked: spec.onEgressBlocked } : {}),
        ...(spec.onSecretRefused ? { onSecretRefused: spec.onSecretRefused } : {}),
      })
      proxy = await startContainerProxy(netDir, policy, spec.streamInternal ? { streamInternal: spec.streamInternal } : {})

      const podCpus = spec.resources.cpus + guardCpus
      podCgroup = await podman.openCgroup('container pod', podName, podCpus)
      const podResult = await podman.run(
        podCreateArgs(podName, podCpus, podCgroup ? { cgroupParent: podCgroup.parent } : {}),
      )
      if (podResult.exitCode !== 0) {
        throw new Error(`Could not create the container pod: ${(podResult.stderr || podResult.stdout).trim()}`)
      }

      const transparent = options.transparent ?? process.env.HOBWORK_CONTAINER_TRANSPARENT === '1'
      const guardArgs = guardRunArgs({
        podName,
        guardName,
        netDir,
        guardHostDir: guardDir,
        appPort: spec.port,
        image: images.guard,
        transparent,
        memoryMb: guardMemoryMb,
        cpus: guardCpus,
      })
      const guardResult = await podman.run(guardArgs)
      if (guardResult.exitCode !== 0) {
        throw new Error(`Could not start the container network guard: ${(guardResult.stderr || guardResult.stdout).trim()}`)
      }
      const readyPath = join(netDir, 'ready')
      const deadline = Date.now() + 15_000
      for (;;) {
        try {
          const ready = JSON.parse(readFileSync(readyPath, 'utf8')) as { proxyPort?: number }
          if (ready.proxyPort) break
        } catch {
          // Not written yet.
        }
        if (Date.now() > deadline) {
          const logs = await podman.containerLogs(guardName, 50)
          throw new Error(`The container network guard did not become ready: ${logs}`)
        }
        await new Promise((r) => setTimeout(r, 50))
      }

      const handler = spec.config.mode === 'handler'
      let runnerDir: string | undefined
      if (handler) {
        runnerDir = join(codeDir, 'r')
        cpSync(HOST_RUNNER_DIR, runnerDir, { recursive: true, dereference: true })
      }
      let tokenFile: string | undefined
      let tokenDir: string | undefined
      if (handler && spec.token) {
        tokenDir = join(work, 't')
        mkdirSync(tokenDir, { mode: 0o700 })
        tokenFile = `${tokenDir}/token`
        writeFileSync(tokenFile, spec.token, { mode: 0o600 })
      }
      const env = containerEnv(spec, policy.env, handler && spec.token ? '/run/hobwork/runner/token' : undefined)
      const command = imageRef ? imageCommand(spec) : stockCommand(spec)
      const mountArgs: string[] = []
      if (!imageRef) mountArgs.push(...volumeArgs(spec.buildDir, '/app', true))
      if (handler && runnerDir) mountArgs.push(...volumeArgs(runnerDir, '/opt/hobwork/runner', true))
      mountArgs.push(...volumeArgs(join(caDir, 'ca.crt'), '/run/hobwork/ca.crt', true))
      mountArgs.push(...volumeArgs(join(caDir, 'ca-bundle.crt'), '/run/hobwork/ca-bundle.crt', true))
      if (!imageRef) mountArgs.push(...volumeArgs(join(caDir, 'ca-bundle.crt'), '/etc/ssl/certs/ca-certificates.crt', true))
      mountArgs.push(...volumeArgs(resolvConf, '/etc/resolv.conf', true))
      if (spec.dataDir) {
        mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 })
        mountArgs.push(...volumeArgs(spec.dataDir, '/data', false))
      }
      if (tokenDir) mountArgs.push(...volumeArgs(tokenDir, '/run/hobwork/runner', false))
      const appArgs = [
        'run',
        '--pod',
        podName,
        '--name',
        appName,
        '--detach',
        ...(imageRef ? [] : ['--workdir', APP_WORKDIR]),
        ...securityArgs({
          readOnlyRootfs: true,
          capDropAll: true,
          pidsLimit: 256,
          memoryMb: spec.resources.memoryMb,
          cpus: spec.resources.cpus,
          tmpfs: ['/tmp:rw,nosuid,nodev,size=64m,mode=1777'],
          stopTimeout: 2,
        }),
        ...deviceArgs(devices),
        ...mountArgs,
        ...envArgs(env),
        imageRef ?? images.runtime,
        ...(command ?? []),
      ]
      const appResult = await podman.run(appArgs)
      if (appResult.exitCode !== 0) {
        const logs = await podman.containerLogs(guardName, 30)
        throw new Error(`Could not start the container app: ${(appResult.stderr || appResult.stdout).trim()}${logs ? `\n${logs}` : ''}`)
      }

      // Stream container output into the host's runtime log.
      const logProcess = podman.spawn(['logs', '-f', appName], { onOutput: spec.onOutput })
      logsProcess = logProcess
      void logProcess.result.catch(() => undefined)
      appWait = podman.run(['wait', appName]).then((result) => {
        const code = Number.parseInt(result.stdout.trim(), 10)
        return result.exitCode === 0 && Number.isFinite(code) ? { exitCode: code } : { exitCode: 1 }
      })
      guardWait = podman.spawn(['wait', guardName])
      void guardWait.result.then(async () => {
        if (stopping) return
        // The guard is the pod's only network/ingress path. If it dies, stop the app too.
        await podman.removeContainer(appName)
      })
      active.set(podName, stop)
      void appWait.then((value) => {
        if (stopping) return
        finishExited(value)
      })
      const currentAppWait = appWait
      return {
        transport: unixTransport(proxy.ingressSocketPath),
        ...(handler && spec.token ? { token: spec.token } : {}),
        exited: exitedPromise,
        stop: async () => {
          stopping = true
          await cleanup()
          // Let the app's wait finish settling; cleanup removes the pod with -f.
          await Promise.race([currentAppWait.catch(() => undefined), new Promise((r) => setTimeout(r, 1000))])
        },
      }
    } catch (err) {
      await cleanup()
      throw err
    }
  }

  return {
    name: 'container',
    start,
    async removeImage(ref: string) {
      if (!ref || !(await podman.ensureAvailable().then(() => true, () => false))) return
      await podman.removeImage(ref)
    },
    async stopAll() {
      await Promise.all([...active.values()].map((stop) => stop().catch(() => undefined)))
    },
  }
}
