import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { allHandlers } from './config.ts'
import { RUNNER_PROTOCOL_VERSION } from '../../../packages/sdk/src/runner/protocol.ts'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import { capProcess, processQuota, type CpuCap, type CpuQuota } from '../sandbox/cpu-quota.ts'
import type { PrivateEgressRule } from '../sandbox/egress.ts'
import type { VmScheduler } from '../sandbox/scheduler.ts'
import { RuntimeUnavailable, type RuntimeBackend, type RuntimeHandle, type RuntimeStartSpec } from './backend.ts'
import { unixTransport } from './transport.ts'
import { startWasmBridge } from './wasm-bridge.ts'
import { validateWasmBuild } from './wasm-component.ts'

export type WasmRuntimeBackendOptions = {
  // Path to the Hobwork Wasmtime sidecar. Defaults to HOBWORK_WASM_RUNTIME,
  // then the sidecar next to the host binary, then wasm-runtime/target in a
  // repository checkout.
  binary?: string
  tmpBase?: string
  privateEgress?: PrivateEgressRule[]
  // Test seams for the host policy bridge.
  resolve?: (hostname: string) => Promise<string[]>
  checkAddress?: (hostname: string, ip: string, port: number) => boolean
  extraCa?: string
  cpuMs?: number
  fuel?: number
  maxResponseBytes?: number
  maxBridgeBodyBytes?: number
  invokeTimeoutMs?: number
  // Test seams for the host cgroup quota and the shared VM budget.
  quota?: CpuQuota
  scheduler?: Pick<VmScheduler, 'acquire'>
}

export type WasmRuntimeBackend = RuntimeBackend & {
  stopAll(): Promise<void>
}

const SIDECAR_NAME = 'hobwork-wasm-runtime'

function executable(path: string): boolean {
  try {
    if (!existsSync(path)) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function locateWasmRuntimeBinary(explicit?: string): string {
  const candidates = explicit
    ? [explicit]
    : process.env.HOBWORK_WASM_RUNTIME
      ? [process.env.HOBWORK_WASM_RUNTIME]
      : [
          join(dirname(process.execPath), SIDECAR_NAME),
          resolve(import.meta.dirname, '../../../wasm-runtime/target/release', SIDECAR_NAME),
          resolve(import.meta.dirname, '../../../wasm-runtime/target/debug', SIDECAR_NAME),
        ]
  for (const candidate of candidates) {
    if (executable(candidate)) return candidate
  }
  const where = explicit ?? process.env.HOBWORK_WASM_RUNTIME
  if (where) {
    throw new RuntimeUnavailable(
      `The Wasm runtime sidecar at ${where} is missing or not executable. Build it with "cargo build --release" in wasm-runtime or point HOBWORK_WASM_RUNTIME at the binary`,
    )
  }
  throw new RuntimeUnavailable(
    'This Hobwork host cannot run runtime "wasm": the Wasm runtime sidecar is not installed. Build it with "cargo build --release" in wasm-runtime (release packages ship it at wasm-runtime/target/release/hobwork-wasm-runtime) or set HOBWORK_WASM_RUNTIME',
  )
}

function signalNumber(signal: NodeJS.Signals | null): number | undefined {
  if (!signal) return undefined
  return (osConstants.signals as Record<string, number | undefined>)[signal]
}

export function createWasmRuntimeBackend(options: WasmRuntimeBackendOptions = {}): WasmRuntimeBackend {
  const active = new Map<string, () => Promise<void>>()

  async function start(spec: RuntimeStartSpec): Promise<RuntimeHandle> {
    const binary = locateWasmRuntimeBinary(options.binary)
    // Validate the stored artifact before spawning anything. A bad component
    // is a failed version, not an unavailable runtime backend.
    const component = validateWasmBuild(spec.buildDir, spec.entrypoint)
    const handler = spec.config.mode === 'handler'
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

    const quota = options.quota ?? processQuota()
    const lease = options.scheduler
      ? await options.scheduler.acquire({
          kind: spec.branch === undefined ? 'runtime' : 'preview',
          project: spec.project,
          ...(spec.branch === undefined ? {} : { branch: spec.branch }),
          memoryMb: spec.resources.memoryMb,
          cpus: spec.resources.cpus,
        })
      : undefined

    const base = options.tmpBase ?? join(tmpdir(), `hb-wasm-${process.getuid?.() ?? 'u'}`)
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const work = mkdtempSync(join(base, 'r-'))
    chmodSync(work, 0o700)
    const sidecarSocket = join(work, 'sidecar.sock')
    const bridgeSocket = join(work, 'bridge.sock')
    const envFile = join(work, 'env.json')
    const bridgeToken = randomBytes(32).toString('hex')

    const env: Record<string, string> = {
      HOBWORK_APP_DIR: '/app',
      HOBWORK_PORT: String(spec.port),
      PORT: String(spec.port),
      HOBWORK_SECRETS: JSON.stringify(Object.keys(spec.secrets)),
      HOBWORK_INTERNAL_URL: 'http://hobwork.internal',
      NODE_ENV: 'production',
      ...(handler
        ? {
            HOBWORK_HANDLERS: JSON.stringify(allHandlers(spec.config)),
            HOBWORK_PROTOCOL_VERSION: String(RUNNER_PROTOCOL_VERSION),
          }
        : {}),
      ...spec.env,
      // Secret placeholders last, matching the VM/container env contract.
      ...policy.env,
    }
    writeFileSync(envFile, JSON.stringify(env), { mode: 0o600 })

    let bridge: Awaited<ReturnType<typeof startWasmBridge>> | undefined
    const cleanup = (() => {
      let promise: Promise<void> | undefined
      return () => {
        promise ??= (async () => {
          active.delete(work)
          await bridge?.close().catch((err: unknown) => console.error('Closing the Wasm policy bridge failed', err))
          rmSync(work, { recursive: true, force: true })
          lease?.release()
        })()
        return promise
      }
    })()

    try {
      bridge = await startWasmBridge({
        policy,
        socketPath: bridgeSocket,
        token: bridgeToken,
        ...(options.resolve ? { resolve: options.resolve } : {}),
        ...(options.checkAddress ? { checkAddress: options.checkAddress } : {}),
        ...(options.extraCa ? { extraCa: options.extraCa } : {}),
        ...(options.maxBridgeBodyBytes !== undefined ? { maxBodyBytes: options.maxBridgeBodyBytes } : {}),
      })
    } catch (err) {
      await cleanup()
      throw err
    }

    const args = [
      '--socket',
      sidecarSocket,
      '--component',
      component.path,
      '--bridge',
      bridgeSocket,
      '--bridge-token',
      bridgeToken,
      '--mode',
      spec.config.mode,
      '--memory-mb',
      String(spec.resources.memoryMb),
      '--cpu-ms',
      String(options.cpuMs ?? 30_000),
      ...(options.fuel !== undefined ? ['--fuel', String(options.fuel)] : []),
      '--invoke-timeout-ms',
      String(options.invokeTimeoutMs ?? 5 * 60 * 1000),
      ...(options.maxResponseBytes !== undefined ? ['--max-response-bytes', String(options.maxResponseBytes)] : []),
      '--env-file',
      envFile,
      ...(handler && spec.token ? ['--token', spec.token] : []),
    ]

    let child: ChildProcess
    try {
      child = spawn(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', TMPDIR: work },
      })
    } catch (err) {
      await cleanup()
      throw new RuntimeUnavailable(
        `The Wasm runtime sidecar at ${binary} could not be started: ${(err as Error).message}`,
      )
    }
    child.stdout?.on('data', (chunk: Buffer) => spec.onOutput({ stream: 'stdout', text: chunk.toString('utf8') }))
    child.stderr?.on('data', (chunk: Buffer) => spec.onOutput({ stream: 'stderr', text: chunk.toString('utf8') }))

    const exitPromise = new Promise<{ exitCode: number; signal?: number }>((resolveExit) => {
      child.once('exit', (code, signal) => {
        const number = signalNumber(signal)
        resolveExit({ exitCode: code ?? (number === undefined ? 1 : 128 + number), ...(number !== undefined ? { signal: number } : {}) })
      })
    })
    let cap: CpuCap | undefined
    const releaseCap = (() => {
      let promise: Promise<void> | undefined
      return () => {
        promise ??= (async () => {
          if (cap) {
            await cap.release().catch((err: unknown) => {
              console.error(`Releasing the Wasm sidecar's cgroup failed: ${(err as Error).message}`)
            })
          }
        })()
        return promise
      }
    })()
    const exited = exitPromise.then(async (result) => {
      await releaseCap()
      await cleanup()
      return result
    })

    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const onSpawn = () => {
          child.off('error', onError)
          resolveSpawn()
        }
        const onError = (err: Error) => {
          child.off('spawn', onSpawn)
          rejectSpawn(err)
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
    } catch (err) {
      await cleanup()
      throw new RuntimeUnavailable(
        `The Wasm runtime sidecar at ${binary} could not be started: ${(err as Error).message}`,
      )
    }
    child.on('error', (err) => {
      spec.onOutput({ stream: 'stderr', text: `Wasm runtime sidecar error: ${err.message}\n` })
    })

    if (quota.mode === 'cgroup' && child.pid !== undefined) {
      try {
        cap = await capProcess(quota, child.pid, { memoryMb: spec.resources.memoryMb, cpus: spec.resources.cpus })
      } catch (err) {
        child.kill('SIGKILL')
        await exitPromise.catch(() => undefined)
        await cleanup()
        throw new RuntimeUnavailable(`Could not apply the Wasm sidecar's memory and CPU limits: ${(err as Error).message}`)
      }
    }

    let stopping = false
    const stop = async (): Promise<void> => {
      if (stopping) {
        await exitPromise.catch(() => undefined)
        await cleanup()
        return
      }
      stopping = true
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const exitedInGrace = await Promise.race([
          exitPromise.then(() => true),
          new Promise<false>((resolveWait) => {
            const timer = setTimeout(() => resolveWait(false), 2000)
            timer.unref()
          }),
        ])
        if (!exitedInGrace && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
          await exitPromise.catch(() => undefined)
        }
      }
      await releaseCap()
      await cleanup()
    }
    active.set(work, stop)

    return {
      transport: unixTransport(sidecarSocket),
      ...(handler && spec.token ? { token: spec.token } : {}),
      exited,
      stop,
    }
  }

  return {
    name: 'wasm',
    start,
    async stopAll() {
      await Promise.all([...active.values()].map((stop) => stop().catch(() => undefined)))
    },
  }
}
