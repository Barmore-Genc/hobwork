import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { constants as osConstants, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { allHandlers } from './config.ts'
import { RUNNER_PROTOCOL_VERSION } from '../../../packages/sdk/src/runner/protocol.ts'
import { createSandboxPolicy } from '../sandbox/policy.ts'
import { capProcess, processQuota, type ProcessCap, type CpuQuota } from '../sandbox/cpu-quota.ts'
import type { PrivateEgressRule } from '../sandbox/egress.ts'
import type { OutputChunk } from '../sandbox/sandbox.ts'
import type { VmScheduler } from '../sandbox/scheduler.ts'
import { RuntimeUnavailable, type RuntimeBackend, type RuntimeHandle, type RuntimeStartSpec } from './backend.ts'
import { createLineSplitter } from './line-splitter.ts'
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
const CONTROL_TOKEN_HEADER = 'x-hobwork-control-token'
const CONTROL_START_TIMEOUT_MS = 10_000
const CONTROL_REQUEST_TIMEOUT_MS = 5_000
const ADD_INSTANCE_TIMEOUT_MS = 60_000
const SIDECAR_OUTPUT_LINE_CHARS = 1024 * 1024

// A shared sidecar keeps the Wasmtime engine, compiled components and glibc's
// retained compilation scratch for every guest it runs. The first TS component
// peaks around 350-500 MB untrimmed and each extra compiled component keeps
// roughly 60 MB. This overhead sits above each guest's StoreLimits cap.
const SHARED_BASE_MEMORY_MB = 512
const SHARED_INSTANCE_OVERHEAD_MB = 64

type ExitResult = { exitCode: number; signal?: number }
type SharedMember = { memoryMb: number; cpus: number }
type OutputHandler = (chunk: OutputChunk) => void

type SharedSidecar = {
  child: ChildProcess
  workDir: string
  controlSocket: string
  controlToken: string
  exited: Promise<ExitResult>
  finished: Promise<void>
  dead: boolean
  refs: number
  cap?: ProcessCap
  memoryCapMb?: number
  stopping?: Promise<void>
  tail: string[]
  outputs: Map<string, OutputHandler>
  members: Map<string, SharedMember>
  exits: Map<string, (result: ExitResult) => void>
}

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms))
}

function describeExit(result: ExitResult): string {
  return result.signal !== undefined ? `signal ${result.signal}` : `exit code ${result.exitCode}`
}

function withTail(message: string, tail: string[]): string {
  return tail.length ? `${message}:\n${tail.join('\n')}` : message
}

function errorMessageOfBody(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: unknown }
    return typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined
  } catch {
    const trimmed = body.trim()
    return trimmed || undefined
  }
}

function isOutputEvent(
  value: unknown,
): value is { type: 'output'; instance: string; stream: string; data: string } {
  if (!value || typeof value !== 'object') return false
  const event = value as Record<string, unknown>
  return (
    event.type === 'output' &&
    typeof event.instance === 'string' &&
    typeof event.stream === 'string' &&
    typeof event.data === 'string'
  )
}

type ControlResponse = { status: number; body: string }

function controlRequest(
  shared: SharedSidecar,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<ControlResponse> {
  return new Promise((resolveRequest, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const headers: Record<string, string> = {
      [CONTROL_TOKEN_HEADER]: shared.controlToken,
      connection: 'close',
    }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(payload.length)
    }
    const req = httpRequest(
      { socketPath: shared.controlSocket, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 1024 * 1024) {
            req.destroy(new Error('control response is too large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () => {
          resolveRequest({ status: res.statusCode ?? 502, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`control request timed out after ${timeoutMs}ms`))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function applySharedLimits(shared: SharedSidecar): void {
  if (!shared.cap) return
  let memoryMb = SHARED_BASE_MEMORY_MB
  let cpus = 0
  for (const member of shared.members.values()) {
    memoryMb += SHARED_INSTANCE_OVERHEAD_MB + member.memoryMb
    cpus += member.cpus
  }
  // glibc keeps freed compilation memory in the process, so lowering the cap
  // below what the sidecar already holds could OOM it on the next allocation.
  memoryMb = Math.max(memoryMb, shared.memoryCapMb ?? 0)
  shared.cap.update({ memoryMb, cpus: Math.max(0.1, cpus) })
  shared.memoryCapMb = memoryMb
}

export function createWasmRuntimeBackend(options: WasmRuntimeBackendOptions = {}): WasmRuntimeBackend {
  const active = new Map<string, () => Promise<void>>()
  let shared: SharedSidecar | undefined
  let spawning: Promise<SharedSidecar> | undefined

  function sidecarLog(sharedSidecar: SharedSidecar, line: string): void {
    if (!line.trim()) return
    sharedSidecar.tail.push(line)
    if (sharedSidecar.tail.length > 30) sharedSidecar.tail.shift()
    console.error(`Wasm sidecar: ${line}`)
  }

  async function spawnShared(binary: string): Promise<SharedSidecar> {
    const quota: CpuQuota = options.quota ?? processQuota()
    const base = options.tmpBase ?? join(tmpdir(), `hb-wasm-${process.getuid?.() ?? 'u'}`)
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const workDir = mkdtempSync(join(base, 's-'))
    chmodSync(workDir, 0o700)
    const controlSocket = join(workDir, 'control.sock')
    const controlToken = randomBytes(32).toString('hex')
    const args = ['--control-socket', controlSocket, '--control-token', controlToken]

    let child: ChildProcess
    try {
      child = spawn(binary, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', TMPDIR: workDir },
      })
    } catch (err) {
      rmSync(workDir, { recursive: true, force: true })
      throw new RuntimeUnavailable(
        `The Wasm runtime sidecar at ${binary} could not be started: ${(err as Error).message}`,
      )
    }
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
      rmSync(workDir, { recursive: true, force: true })
      throw new RuntimeUnavailable(
        `The Wasm runtime sidecar at ${binary} could not be started: ${(err as Error).message}`,
      )
    }

    const exited = new Promise<ExitResult>((resolveExit) => {
      child.once('exit', (code, signal) => {
        const number = signalNumber(signal)
        resolveExit({
          exitCode: code ?? (number === undefined ? 1 : 128 + number),
          ...(number !== undefined ? { signal: number } : {}),
        })
      })
    })
    const created: SharedSidecar = {
      child,
      workDir,
      controlSocket,
      controlToken,
      exited,
      finished: Promise.resolve(),
      dead: false,
      refs: 0,
      tail: [],
      outputs: new Map(),
      members: new Map(),
      exits: new Map(),
    }
    const stdoutSplitter = createLineSplitter((line) => {
      if (!line) return
      let event: unknown
      try {
        event = JSON.parse(line)
      } catch {
        sidecarLog(created, line)
        return
      }
      if (!isOutputEvent(event)) {
        sidecarLog(created, line)
        return
      }
      const output = created.outputs.get(event.instance)
      if (!output) return
      output({
        stream: event.stream === 'stderr' ? 'stderr' : 'stdout',
        text: Buffer.from(event.data, 'base64').toString('utf8'),
      })
    }, SIDECAR_OUTPUT_LINE_CHARS)
    const stderrSplitter = createLineSplitter((line) => sidecarLog(created, line))
    child.stdout?.on('data', (chunk: Buffer) => stdoutSplitter(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => stderrSplitter(chunk.toString('utf8')))
    child.on('error', (err) => sidecarLog(created, `Wasm runtime sidecar error: ${err.message}\n`))

    created.finished = exited
      .then(async (result) => {
        stdoutSplitter.flush()
        stderrSplitter.flush()
        created.dead = true
        if (shared === created) shared = undefined
        if (created.cap) {
          await created.cap.release().catch((err: unknown) => {
            console.error(`Releasing the Wasm sidecar's cgroup failed: ${(err as Error).message}`)
          })
        }
        rmSync(created.workDir, { recursive: true, force: true })
        const exits = [...created.exits.values()]
        created.exits.clear()
        for (const notify of exits) notify(result)
      })
      .catch(() => undefined)

    if (quota.mode === 'cgroup' && child.pid !== undefined) {
      try {
        created.cap = await capProcess(quota, child.pid, { memoryMb: SHARED_BASE_MEMORY_MB, cpus: 1 })
      } catch (err) {
        child.kill('SIGKILL')
        await exited.catch(() => undefined)
        await created.finished
        throw new RuntimeUnavailable(
          `Could not apply the Wasm sidecar's memory and CPU limits: ${(err as Error).message}`,
        )
      }
    }

    const deadline = Date.now() + CONTROL_START_TIMEOUT_MS
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null || created.dead) {
        const result = await exited.catch(() => ({ exitCode: 1 }))
        await created.finished
        throw new RuntimeUnavailable(
          withTail(`The Wasm runtime sidecar exited during startup (${describeExit(result)})`, created.tail),
        )
      }
      if (Date.now() > deadline) {
        child.kill('SIGKILL')
        await exited.catch(() => undefined)
        await created.finished
        throw new RuntimeUnavailable(
          withTail(
            `The Wasm runtime sidecar did not start within ${CONTROL_START_TIMEOUT_MS / 1000}s`,
            created.tail,
          ),
        )
      }
      try {
        const res = await controlRequest(created, 'GET', '/health', undefined, 1000)
        if (res.status === 200) {
          shared = created
          return created
        }
      } catch {
        // Control socket is not listening yet.
      }
      await sleep(25)
    }
  }

  async function acquireShared(binary: string): Promise<SharedSidecar> {
    for (;;) {
      if (spawning) {
        await spawning
        continue
      }
      if (shared && !shared.dead && !shared.stopping) {
        shared.refs += 1
        return shared
      }
      const promise = spawnShared(binary)
      spawning = promise
      try {
        await promise
      } finally {
        if (spawning === promise) spawning = undefined
      }
    }
  }

  async function shutdownShared(sidecar: SharedSidecar): Promise<void> {
    if (sidecar.stopping) return sidecar.stopping
    sidecar.stopping = (async () => {
      if (shared === sidecar) shared = undefined
      if (sidecar.child.exitCode === null && sidecar.child.signalCode === null && !sidecar.dead) {
        sidecar.child.kill('SIGTERM')
        const exitedInGrace = await Promise.race([
          sidecar.exited.then(() => true),
          new Promise<false>((resolveWait) => {
            const timer = setTimeout(() => resolveWait(false), 2000)
            timer.unref()
          }),
        ])
        if (!exitedInGrace && sidecar.child.exitCode === null && sidecar.child.signalCode === null) {
          sidecar.child.kill('SIGKILL')
          await sidecar.exited.catch(() => undefined)
        }
      }
      await sidecar.finished
    })()
    return sidecar.stopping
  }

  async function releaseShared(sidecar: SharedSidecar): Promise<void> {
    sidecar.refs -= 1
    if (sidecar.refs <= 0) {
      await shutdownShared(sidecar)
      return
    }
    if (sidecar.dead) await sidecar.finished
  }

  async function addInstance(sidecar: SharedSidecar, body: { id: string } & Record<string, unknown>): Promise<void> {
    let res: ControlResponse
    try {
      res = await controlRequest(sidecar, 'POST', '/instances', body, ADD_INSTANCE_TIMEOUT_MS)
    } catch (err) {
      const message = (err as Error).message
      if ((err as Error).name === 'TimeoutError' || message.includes('timed out')) {
        void controlRequest(sidecar, 'DELETE', `/instances/${body.id}`, undefined, 1000).catch(() => undefined)
        throw new Error(`The Wasm component did not start within ${ADD_INSTANCE_TIMEOUT_MS / 1000}s`)
      }
      throw new Error(`The Wasm runtime sidecar failed while starting the component: ${message}`)
    }
    if (res.status >= 200 && res.status < 300) return
    throw new Error(errorMessageOfBody(res.body) ?? `the Wasm runtime sidecar answered HTTP ${res.status}`)
  }

  function sidecarGone(sidecar: SharedSidecar): boolean {
    return sidecar.dead || sidecar.child.exitCode !== null || sidecar.child.signalCode !== null
  }

  async function removeInstance(sidecar: SharedSidecar, id: string): Promise<void> {
    if (sidecarGone(sidecar)) return
    try {
      const res = await controlRequest(
        sidecar,
        'DELETE',
        `/instances/${encodeURIComponent(id)}`,
        undefined,
        CONTROL_REQUEST_TIMEOUT_MS,
      )
      if (res.status === 404 || (res.status >= 200 && res.status < 300)) return
      if (!sidecarGone(sidecar)) {
        const message = errorMessageOfBody(res.body) ?? `HTTP ${res.status}`
        console.error(`Removing the Wasm instance failed: ${message}`)
      }
    } catch (err) {
      if (!sidecarGone(sidecar)) console.error(`Removing the Wasm instance failed: ${(err as Error).message}`)
    }
  }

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
    const bridgeToken = randomBytes(32).toString('hex')
    const id = randomBytes(16).toString('hex')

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

    let bridge: Awaited<ReturnType<typeof startWasmBridge>> | undefined
    let sharedSidecar: SharedSidecar | undefined
    let memberAdded = false
    let outputAdded = false
    let exitAdded = false
    let refHeld = false
    let cleanupPromise: Promise<void> | undefined
    const cleanup = () => {
      cleanupPromise ??= (async () => {
        active.delete(id)
        if (sharedSidecar) {
          if (outputAdded) {
            sharedSidecar.outputs.delete(id)
            outputAdded = false
          }
          if (exitAdded) {
            sharedSidecar.exits.delete(id)
            exitAdded = false
          }
          if (memberAdded) {
            sharedSidecar.members.delete(id)
            memberAdded = false
            if (!sharedSidecar.dead) {
              try {
                applySharedLimits(sharedSidecar)
              } catch (err) {
                console.error(`Updating the Wasm sidecar's limits failed: ${(err as Error).message}`)
              }
            }
          }
        }
        await bridge?.close().catch((err: unknown) => console.error('Closing the Wasm policy bridge failed', err))
        rmSync(work, { recursive: true, force: true })
        lease?.release()
        if (sharedSidecar && refHeld) {
          refHeld = false
          await releaseShared(sharedSidecar)
        }
      })()
      return cleanupPromise
    }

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

    try {
      sharedSidecar = await acquireShared(binary)
      refHeld = true
    } catch (err) {
      await cleanup()
      throw err
    }
    const sidecar = sharedSidecar

    let exitDone = false
    let resolveInstanceExit!: (result: ExitResult) => void
    const instanceExited = new Promise<ExitResult>((resolveExit) => {
      resolveInstanceExit = resolveExit
    })
    const finishExit = (result: ExitResult) => {
      if (exitDone) return
      exitDone = true
      resolveInstanceExit(result)
    }
    sidecar.outputs.set(id, spec.onOutput)
    outputAdded = true
    sidecar.exits.set(id, finishExit)
    exitAdded = true
    sidecar.members.set(id, { memoryMb: spec.resources.memoryMb, cpus: spec.resources.cpus })
    memberAdded = true

    try {
      applySharedLimits(sidecar)
    } catch (err) {
      await cleanup()
      throw new RuntimeUnavailable(
        `Could not apply the Wasm sidecar's memory and CPU limits: ${(err as Error).message}`,
      )
    }
    try {
      await addInstance(sidecar, {
        id,
        socket: sidecarSocket,
        component: component.path,
        bridge: bridgeSocket,
        bridgeToken,
        token: handler && spec.token ? spec.token : null,
        mode: spec.config.mode,
        memoryMb: spec.resources.memoryMb,
        cpus: spec.resources.cpus,
        cpuMs: options.cpuMs ?? 30_000,
        ...(options.fuel !== undefined ? { fuel: options.fuel } : {}),
        invokeTimeoutMs: options.invokeTimeoutMs ?? 5 * 60 * 1000,
        ...(options.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {}),
        env,
      })
    } catch (err) {
      await cleanup()
      throw err
    }

    let stopPromise: Promise<void> | undefined
    const stop = (): Promise<void> => {
      stopPromise ??= (async () => {
        active.delete(id)
        await removeInstance(sidecar, id)
        finishExit({ exitCode: 0 })
        await cleanup()
      })()
      return stopPromise
    }
    active.set(id, stop)

    return {
      transport: unixTransport(sidecarSocket),
      ...(handler && spec.token ? { token: spec.token } : {}),
      exited: instanceExited,
      stop,
    }
  }

  return {
    name: 'wasm',
    start,
    async stopAll() {
      await Promise.all([...active.values()].map((stop) => stop().catch(() => undefined)))
      if (spawning) await spawning.catch(() => undefined)
      if (shared) await shutdownShared(shared)
    },
  }
}
