import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import type { ExecResult, Sandbox, SandboxFactory, SandboxOptions } from '../sandbox/sandbox.ts'

// TEST ONLY. Stands in for a runtime VM: runs the real runner or a configured
// app/handler entrypoint as a host process against the mounted build, and
// serves the internal endpoint on a local port. No sandboxing at all.
export type FakeRuntimeSandboxes = {
  factory: SandboxFactory
  created: SandboxOptions[]
  running: Set<FakeSandbox>
  // Makes the next sandbox fail to boot.
  failNextCreate(): void
}

type FakeSandbox = Sandbox & { options: SandboxOptions; crash(): void }

// What the fake puts in a secret's env var instead of its value.
export const FAKE_PLACEHOLDER_PREFIX = 'FAKE_SECRET_'

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function freePort(): Promise<number> {
  const server = createNetServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

// The runner prints this once it listens. It binds port 0 and reports the
// port the system gave it: a port found free here and bound later by the
// runner could be taken by another test in between.
const READY_LINE = /^Runner ready on port (\d+)$/m

// Where nothing listens, so the runtime sees the runner exit instead.
const NOTHING_LISTENS = 'http://127.0.0.1:1'

const AGENT_WRAPPER = /^exec \/usr\/local\/bin\/hobwork-run \/bin\/sh -lc '(.*)'$/s

function unwrap(command: string): string | undefined {
  const match = AGENT_WRAPPER.exec(command)
  return match?.[1]?.replaceAll("'\\''", "'")
}

function mountPath(options: SandboxOptions, guestPath: string): string {
  const mount = options.mounts?.[guestPath]
  if (!mount) throw new Error(`fake sandbox: nothing mounted at ${guestPath}`)
  return mount.hostPath
}

export function fakeRuntimeSandboxes(): FakeRuntimeSandboxes {
  const created: SandboxOptions[] = []
  const running = new Set<FakeSandbox>()
  let failNext = false

  const factory: SandboxFactory = async (options) => {
    created.push(options)
    if (failNext) {
      failNext = false
      throw new Error('fake sandbox: boot failed')
    }
    const internal = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', async () => {
        const request = new Request(`http://hobwork.internal${req.url}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
        })
        const response = await options.internal!(request)
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.end(Buffer.from(await response.arrayBuffer()))
      })
    })
    const internalUrl = `http://127.0.0.1:${await listen(internal)}`
    // Guest port to the URL the entrypoint answers on.
    const ports = new Map<number, Promise<string>>()
    // Stands in for the guest's file system, for the files the host writes.
    const guestFs = mkdtempSync(join(tmpdir(), 'hobwork-fake-guest-'))
    const children = new Set<ChildProcess>()

    const sandbox: FakeSandbox = {
      id: randomUUID(),
      exited: new Promise(() => {}),
      options,
      spawn() {
        throw new Error('fake sandbox does not run interactive processes')
      },
      exec(command, execOptions = {}) {
        const userCommand = unwrap(command)
        // Anything else is the guest setup (users, /proc), which has no host equivalent.
        if (userCommand === undefined) {
          const done: ExecResult = { exitCode: 0, timedOut: false, killed: false, stdout: '', stderr: '' }
          return { result: Promise.resolve(done), async kill() {} }
        }
        const runner = /\bnode (\/\S+)\/main\.ts\b/.exec(userCommand)
        const appDir = mountPath(options, execOptions.env?.HOBWORK_APP_DIR ?? '/app')
        const secretsEnv = Object.fromEntries(
          Object.keys(options.secrets ?? {}).map((name) => [name, `${FAKE_PLACEHOLDER_PREFIX}${name}`]),
        )
        const tokenEnv = execOptions.env?.HOBWORK_RUNNER_TOKEN_FILE
          ? { HOBWORK_RUNNER_TOKEN_FILE: join(guestFs, execOptions.env.HOBWORK_RUNNER_TOKEN_FILE) }
          : {}
        const baseEnv = { ...options.env, ...secretsEnv, ...execOptions.env }
        let guestPort: number
        let portAllocation: Promise<number> | undefined
        let reportRunnerUrl: ((url: string) => void) | undefined
        if (runner) {
          guestPort = Number(execOptions.env?.HOBWORK_RUNNER_PORT)
          ports.set(guestPort, new Promise<string>((resolve) => (reportRunnerUrl = resolve)))
        } else {
          guestPort = Number(execOptions.env?.HOBWORK_PORT ?? 8080)
          portAllocation = freePort()
          ports.set(
            guestPort,
            portAllocation.then((port) => `http://127.0.0.1:${port}`),
          )
        }

        const result = (async (): Promise<ExecResult> => {
          let child: ChildProcess
          if (runner) {
            child = spawn(process.execPath, [join(mountPath(options, runner[1]!), 'main.ts')], {
              cwd: appDir,
              env: {
                ...process.env,
                ...baseEnv,
                HOBWORK_APP_DIR: appDir,
                HOBWORK_INTERNAL_URL: internalUrl,
                HOBWORK_RUNNER_PORT: '0',
                ...tokenEnv,
              },
            })
          } else {
            const port = await portAllocation!
            child = spawn('/bin/sh', ['-lc', userCommand], {
              cwd: appDir,
              env: {
                ...process.env,
                ...baseEnv,
                HOBWORK_APP_DIR: appDir,
                HOBWORK_INTERNAL_URL: internalUrl,
                HOBWORK_PORT: String(port),
                PORT: String(port),
                ...(execOptions.env?.HOBWORK_RUNNER_PORT !== undefined ? { HOBWORK_RUNNER_PORT: String(port) } : {}),
                ...tokenEnv,
              },
            })
          }
          children.add(child)
          // Kept only until the ready line shows up, which may span chunks.
          let stdout: string | undefined = ''
          child.stdout?.on('data', (chunk: Buffer) => {
            const text = chunk.toString()
            if (stdout !== undefined) {
              stdout += text
              const ready = READY_LINE.exec(stdout)
              if (ready) {
                reportRunnerUrl?.(`http://127.0.0.1:${ready[1]}`)
                stdout = undefined
              }
            }
            execOptions.onOutput?.({ stream: 'stdout', text })
          })
          child.stderr?.on('data', (chunk: Buffer) => execOptions.onOutput?.({ stream: 'stderr', text: chunk.toString() }))
          return new Promise((resolve) =>
            child.on('close', (code, signal) => {
              children.delete(child)
              reportRunnerUrl?.(NOTHING_LISTENS)
              resolve({
                exitCode: code ?? 128,
                signal: signal ? 9 : undefined,
                timedOut: false,
                killed: false,
                stdout: '',
                stderr: '',
              })
            }),
          )
        })()
        return {
          result,
          async kill() {
            for (const child of children) child.kill('SIGKILL')
          },
        }
      },
      async ingress(port) {
        const url = ports.get(port)
        if (!url) throw new Error(`fake sandbox: no entrypoint started on guest port ${port}`)
        return url
      },
      async readFile() {
        throw new Error('not supported')
      },
      async writeFile(path, data) {
        const target = join(guestFs, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, data)
      },
      hostPid: () => null,
      async stop() {
        running.delete(sandbox)
        for (const child of children) child.kill('SIGKILL')
        internal.closeAllConnections()
        await new Promise((resolve) => internal.close(resolve))
        rmSync(guestFs, { recursive: true, force: true })
      },
      crash() {
        for (const child of children) child.kill('SIGKILL')
      },
    }
    running.add(sandbox)
    return sandbox
  }

  return {
    factory,
    created,
    running,
    failNextCreate() {
      failNext = true
    },
  }
}
