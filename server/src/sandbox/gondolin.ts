import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { MemoryProvider, VM } from '@earendil-works/gondolin'
import type { VirtualProvider } from '@earendil-works/gondolin'
import {
  GUEST_GID,
  GUEST_UID,
  type ExecOptions,
  type ExecResult,
  type InteractiveProcess,
  type Mount,
  type OutputChunk,
  type Sandbox,
  type SandboxOptions,
  type SandboxProcess,
  type SpawnOptions,
} from './sandbox.ts'
import { checkIsolation, createVmDir, isolationMode, prepareQemu, startVfsWorker, type VfsWorker, type VmDir } from './isolation.ts'
import { assertCpuShare, cpuQuota, guestCpu, shareGuestCpu } from './cpu-quota.ts'
import { relativePaths, toProviders } from './mounts.ts'
import { createSandboxPolicy, refusalReporter, secretFiller, secretGuard } from './policy.ts'
import { qemuPath } from './qemu.ts'
import { systemEnv } from './system-env.ts'

export { refusalReporter, secretFiller, secretGuard }

const KILL_GRACE_MS = 2000
const EXEC_ID_VAR = 'HOBWORK_EXEC_ID'

// Gondolin has no way to signal a guest process (aborting an exec only stops
// waiting for it). Every exec gets a unique env var, which its children
// inherit, so a kill finds the whole process tree through /proc even if
// something in it started a new session.
const KILL_SCRIPT = `
for f in /proc/[0-9]*/environ; do
  if tr '\\0' '\\n' < "$f" 2>/dev/null | grep -qx "${EXEC_ID_VAR}=$1"; then
    p=\${f#/proc/}
    kill -"$2" "\${p%/environ}" 2>/dev/null
  fi
done
true
`

export async function createGondolinSandbox(options: SandboxOptions): Promise<Sandbox> {
  const policy = createSandboxPolicy({
    ...(options.egress ? { egress: options.egress } : {}),
    ...(options.privateEgress ? { privateEgress: options.privateEgress } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.internal ? { internal: options.internal } : {}),
    ...(options.streamInternal ? { streamInternal: options.streamInternal } : {}),
    ...(options.intercept ? { intercept: options.intercept } : {}),
    ...(options.onEgressBlocked ? { onEgressBlocked: options.onEgressBlocked } : {}),
    ...(options.onSecretRefused ? { onSecretRefused: options.onSecretRefused } : {}),
  })
  const hooks = { env: policy.env, httpHooks: policy.httpHooks }

  checkIsolation()
  const mounts = options.mounts ?? {}
  const cpus = options.cpus ?? 2
  // Before boot, so a share this host cannot weight the VM at never starts one.
  assertCpuShare(cpus, 'cpus')
  const isolated = isolationMode() === 'namespaces' ? await startIsolated(mounts) : undefined
  let vm: VM
  try {
    vm = await VM.create({
      sandbox: {
        imagePath: options.image,
        append: KERNEL_APPEND,
        qemuPath: qemuPath(),
        ...(isolated && prepareQemu(isolated.dir, options.image)),
      },
      memory: options.memory ?? '1G',
      cpus: Math.max(1, Math.ceil(cpus)),
      rootfs: { mode: 'cow', size: options.diskSize },
      env: { ...systemEnv(), ...options.env, ...hooks.env },
      httpHooks: hooks.httpHooks,
      vfs: { mounts: isolated ? placeholders(mounts) : toProviders(mounts) },
      sessionLabel: options.label,
    })
  } catch (err) {
    isolated?.close()
    throw err
  }
  try {
    await isolated?.worker.ready
  } catch (err) {
    await vm.close()
    isolated?.close()
    throw err
  }
  // VM.create boots lazily on first use. Booting here surfaces boot errors to the caller.
  try {
    await vm.start()
    await bindVmDiskDirs(vm, mounts)
    await applyCpuShare(vm, cpus)
  } catch (err) {
    await vm.close()
    isolated?.close()
    throw err
  }
  return new GondolinSandbox(vm, isolated)
}

// QEMU takes only whole vCPUs, so a VM asking for a share of a core boots with
// one, and the host puts the QEMU process under the shared guest ceiling with a
// weight for the share. The guest cannot do this: the guest owns the VM, so
// anything running in it can undo a limit set from inside.
async function applyCpuShare(vm: VM, cpus: number): Promise<void> {
  if (cpuQuota().mode !== 'cgroup') return
  const pid = vm.getHostPid()
  if (pid === null) throw new Error(`the VM for ${cpus} vCPUs is not running`)
  const share = await shareGuestCpu(guestCpu(), 'vm', pid, cpus)
  void vm.exited.then(() => share.release())
}

type Isolated = { dir: VmDir, worker: VfsWorker, close(): void }

async function startIsolated(mounts: Record<string, Mount>): Promise<Isolated> {
  const dir = createVmDir()
  try {
    const { mitmCaCertificate } = await import('./gondolin-internals.ts')
    const worker = startVfsWorker(dir, mounts, await mitmCaCertificate())
    return {
      dir,
      worker,
      close: () => {
        worker.stop()
        dir.remove()
      },
    }
  } catch (err) {
    dir.remove()
    throw err
  }
}

// The VFS worker serves the mounts. Gondolin still needs a provider per guest
// path to pass the mount list to the guest.
function placeholders(mounts: Record<string, Mount>): Record<string, VirtualProvider> {
  return Object.fromEntries(Object.keys(mounts).map((guestPath) => [guestPath, new MemoryProvider()]))
}

// QEMU's microvm machine has no CMOS RTC or i8042, and the kernel spends about 1.3s probing them.
// Every byte written to the emulated UART is a VM exit, so boot output goes to tty0 unless
// HOBWORK_VM_CONSOLE=1 is set for debugging.
const KERNEL_APPEND = process.platform === 'linux' && process.arch === 'x64'
  ? [
      process.env.HOBWORK_VM_CONSOLE === '1' ? 'console=ttyS0' : 'console=tty0 quiet',
      'initramfs_async=1 initcall_blacklist=cmos_init i8042.noaux i8042.nomux i8042.nopnp',
    ].join(' ')
  : undefined

async function bindVmDiskDirs(vm: VM, mounts: Record<string, Mount>): Promise<void> {
  const targets = Object.entries(mounts).flatMap(([guestPath, mount]) =>
    relativePaths(mount.vmDisk).map((p) => `${guestPath.replace(/\/+$/, '')}/${p}`))
  if (targets.length === 0) return
  // /var/lib is on the root disk (unlike /tmp and /var/tmp, which are tmpfs).
  const script = `
set -e
i=0
for target in "$@"; do
  i=$((i + 1))
  mkdir -p "/var/lib/hobwork/vm-disk/$i" "$target"
  chown ${GUEST_UID}:${GUEST_GID} "/var/lib/hobwork/vm-disk/$i"
  mount --bind "/var/lib/hobwork/vm-disk/$i" "$target"
done
`
  const result = await vm.exec(['/bin/sh', '-c', script, 'bind', ...targets])
  if (result.exitCode !== 0) throw new Error(`could not set up VM disk directories: ${result.stderr}`)
}

type GuestFiles = {
  readGuestFile(path: string): Promise<Buffer>
  writeGuestFile(path: string, data: Buffer | Uint8Array | string): Promise<void>
}

export class GondolinSandbox implements Sandbox {
  readonly id: string
  readonly exited: Promise<void>
  #vm: VM
  #server: GuestFiles | undefined
  #isolated: Isolated | undefined
  #stopping = false
  #ingressUrl: Promise<string> | undefined

  constructor(vm: VM, isolated: Isolated | undefined) {
    this.#vm = vm
    this.#isolated = isolated
    this.id = vm.id
    this.#server = (vm as unknown as { server?: GuestFiles }).server
    this.exited = vm.exited
    if (isolated) {
      void this.exited.then(() => {
        this.#stopping = true
        isolated.close()
      })
      // The guest's mounts fail without it, so the VM is of no use.
      void isolated.worker.exited.then(() => {
        if (this.#stopping) return
        console.warn(`The VFS worker of VM ${this.id} exited. Stopping the VM.`)
        void this.stop()
      })
    }
  }

  exec(command: string, options: ExecOptions = {}): SandboxProcess {
    const execId = randomUUID()
    const onOutput = options.onOutput
    let timedOut = false
    let killed = false
    let killing: Promise<void> | undefined

    const proc = this.#vm.exec(command, {
      cwd: options.cwd,
      env: { ...options.env, [EXEC_ID_VAR]: execId },
      stdin: options.input,
      stdout: onOutput ? decodingWriter('stdout', onOutput) : 'buffer',
      stderr: onOutput ? decodingWriter('stderr', onOutput) : 'buffer',
    })

    const kill = (): Promise<void> => {
      killed = true
      killing ??= this.#kill(execId, proc)
      // The kill script fails when the VM stops under it. Timeouts and aborts
      // do not wait for it, so it needs a handler here. Callers that await
      // still get the error.
      killing.catch(() => {})
      return killing
    }

    const timer = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          void kill()
        }, options.timeoutMs)
    const onAbort = () => void kill()
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    const result = (async (): Promise<ExecResult> => {
      try {
        const r = await proc
        return {
          exitCode: r.exitCode,
          signal: r.signal,
          timedOut,
          killed,
          stdout: onOutput ? '' : r.stdout,
          stderr: onOutput ? '' : r.stderr,
        }
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
    })()

    return { result, kill }
  }

  spawn(command: string, options: SpawnOptions): InteractiveProcess {
    const execId = randomUUID()
    const proc = this.#vm.exec(command, {
      cwd: options.cwd,
      env: { ...options.env, [EXEC_ID_VAR]: execId },
      stdin: true,
      pty: options.pty !== undefined,
      stdout: bytesWriter((data) => options.onData('stdout', data)),
      stderr: bytesWriter((data) => options.onData('stderr', data)),
    })
    if (options.pty) proc.resize(options.pty.rows, options.pty.cols)
    let killing: Promise<void> | undefined
    return {
      result: proc.then((r) => ({ exitCode: r.exitCode, signal: r.signal })),
      write: (data) => proc.write(Buffer.from(data)),
      end: () => proc.end(),
      resize: (rows, cols) => proc.resize(rows, cols),
      kill: () => {
        killing ??= this.#kill(execId, proc)
        killing.catch(() => {})
        return killing
      },
    }
  }

  async #kill(execId: string, proc: PromiseLike<unknown>): Promise<void> {
    await this.#signal(execId, 'TERM')
    const exited = await Promise.race([
      Promise.resolve(proc).then(() => true, () => true),
      new Promise<false>((resolve) => setTimeout(resolve, KILL_GRACE_MS, false)),
    ])
    if (!exited) await this.#signal(execId, 'KILL')
  }

  async #signal(execId: string, signal: 'TERM' | 'KILL'): Promise<void> {
    await this.#vm.exec(['/bin/sh', '-c', KILL_SCRIPT, 'kill', execId, signal])
  }

  ingress(port: number): Promise<string> {
    // Gondolin answers 502 when the guest takes over 2s to send headers. The
    // runner only answers once the handler finishes, and callers set their own
    // timeouts, so Gondolin's are off.
    this.#ingressUrl ??= this.#vm
      .enableIngress({ listenPort: 0, upstreamHeaderTimeoutMs: 0, upstreamResponseTimeoutMs: 0 })
      .then((access) => access.url)
    return this.#ingressUrl.then((url) => {
      this.#vm.setIngressRoutes([{ prefix: '/', port, stripPrefix: true }])
      return url
    })
  }

  // With isolation the host's VFS only has placeholders, and Gondolin would
  // read and write mounted paths there instead of asking the guest.
  async readFile(path: string): Promise<Buffer> {
    if (this.#isolated && this.#server) return this.#server.readGuestFile(path)
    return this.#vm.fs.readFile(path)
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    if (this.#isolated && this.#server) return this.#server.writeGuestFile(path, data)
    await this.#vm.fs.writeFile(path, data)
  }

  hostPid(): number | null {
    return this.#vm.getHostPid()
  }

  async stop(): Promise<void> {
    this.#stopping = true
    await this.#vm.close()
    this.#isolated?.close()
  }
}

function bytesWriter(onData: (data: Buffer) => void): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      onData(chunk)
      callback()
    },
  })
}

function decodingWriter(stream: OutputChunk['stream'], onOutput: (chunk: OutputChunk) => void): Writable {
  const decoder = new StringDecoder('utf8')
  const emit = (text: string) => {
    if (text) onOutput({ stream, text })
  }
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      emit(decoder.write(chunk))
      callback()
    },
    final(callback) {
      emit(decoder.end())
      callback()
    },
  })
}
