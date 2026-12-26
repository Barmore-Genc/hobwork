import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { PodmanInfo, PodmanProcess, PodmanResult, PodmanRunOptions, PodmanRunner } from './podman.ts'

// TEST ONLY. In-memory Podman CLI for unit tests: records every command, keeps
// image/container state and lets tests script build/exec/info failures.
export type FakeContainer = {
  name: string
  args: string[]
  exit: PromiseWithResolvers<PodmanResult>
  killed: boolean
  output: PodmanResult[]
}

export type FakePodmanOptions = {
  info?: PodmanInfo | { fail: string }
  versionFail?: string
  images?: string[]
  onExec?: (args: string[], options: PodmanRunOptions, process: PodmanProcess) => Promise<PodmanResult> | undefined
  onBuild?: (args: string[], options: PodmanRunOptions) => Promise<PodmanResult> | undefined
  onRun?: (args: string[], options: PodmanRunOptions) => Promise<PodmanResult> | undefined
  onGuardReady?: (netDir: string) => void
}

// Global flags come before the command and are not part of it.
function commandArgs(args: string[]): string[] {
  return args[0]?.startsWith('--cgroup-manager=') ? args.slice(1) : args
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

function volumeHost(args: string[], target: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--volume') continue
    const value = args[i + 1]
    if (!value) continue
    const [host, guest] = value.split(':')
    if (guest === target) return host
  }
  return undefined
}

export function fakePodmanRunner(options: FakePodmanOptions = {}) {
  const calls: { args: string[]; options?: PodmanRunOptions }[] = []
  const images = new Set(options.images ?? [])
  const containers = new Map<string, FakeContainer>()
  const pending = new Set<FakeContainer>()
  const ready: string[] = []

  function resolveContainer(container: FakeContainer, result: PodmanResult): void {
    if (container.exit.resolve) {
      // PromiseWithResolvers only has resolve; guard against double resolution.
      const resolve = container.exit.resolve
      container.exit.resolve = undefined as unknown as typeof container.exit.resolve
      resolve(result)
    }
  }

  function stopNamed(name: string | undefined): void {
    if (!name) return
    for (const container of containers.values()) {
      if (container.name === name || container.name.startsWith(`${name}-`) || container.name === `${name}-app` || container.name === `${name}-guard` || container.name === `${name}-builder`) {
        container.killed = true
        resolveContainer(container, { exitCode: 137, signal: 9, timedOut: false, killed: true, stdout: '', stderr: '' })
        containers.delete(container.name)
      }
    }
  }

  const runner: PodmanRunner = (args, runOptions = {}) => {
    calls.push({ args: [...args], ...(runOptions ? { options: runOptions } : {}) })
    const makeResult = (result: Partial<PodmanResult>): PodmanResult => ({
      exitCode: 0,
      timedOut: false,
      killed: false,
      stdout: '',
      stderr: '',
      ...result,
    })
    const immediate = (result: PodmanResult): PodmanProcess => ({
      result: Promise.resolve(result),
      kill: async () => {},
    })
    const cmdArgs = commandArgs(args)
    const [cmd, sub] = cmdArgs
    if (cmd === '--version') {
      if (options.versionFail) return immediate(makeResult({ exitCode: 127, stderr: options.versionFail }))
      return immediate(makeResult({ stdout: 'podman version 5.0.0\n' }))
    }
    if (cmd === 'info') {
      const info = options.info
      if (info && 'fail' in info) return immediate(makeResult({ exitCode: 125, stderr: info.fail }))
      const value = info ?? { rootless: true, cgroupsVersion: 'v2', controllers: ['cpu', 'memory'] }
      return immediate(
        makeResult({
          stdout: JSON.stringify({
            host: {
              security: { rootless: value.rootless },
              ...(value.cgroupsVersion ? { cgroupsVersion: value.cgroupsVersion } : {}),
              ...(value.controllers ? { cgroupControllers: value.controllers } : {}),
            },
            version: { Version: value.version ?? '5.0.0' },
          }),
        }),
      )
    }
    if (cmd === 'image' && sub === 'exists') {
      const ref = cmdArgs[2] ?? ''
      return immediate(makeResult({ exitCode: images.has(ref) ? 0 : 1 }))
    }
    if (cmd === 'load') {
      const path = argValue(cmdArgs, '-i')
      if (path) images.add(path)
      return immediate(makeResult({}))
    }
    if (cmd === 'rmi') {
      images.delete(cmdArgs.at(-1) ?? '')
      return immediate(makeResult({}))
    }
    if (cmd === 'pod' && sub === 'create') {
      return immediate(makeResult({}))
    }
    if (cmd === 'pod' && sub === 'rm') {
      const name = cmdArgs.at(-1)
      stopNamed(name)
      return immediate(makeResult({}))
    }
    if (cmd === 'rm') {
      const name = cmdArgs[cmdArgs.length - 1]?.replace(/^-f$/, '') ?? cmdArgs.at(-1)
      // args are ['rm', '-f', name] or ['rm','-f',a,b]
      for (const value of cmdArgs.slice(2)) stopNamed(value)
      stopNamed(name)
      return immediate(makeResult({}))
    }
    if (cmd === 'run') {
      if (options.onRun) {
        const custom = options.onRun(cmdArgs, runOptions)
        if (custom) {
          return {
            result: custom,
            kill: async () => {},
          }
        }
      }
      const name = argValue(cmdArgs, '--name') ?? ''
      const container: FakeContainer = {
        name,
        args: [...args],
        exit: Promise.withResolvers<PodmanResult>(),
        killed: false,
        output: [],
      }
      containers.set(name, container)
      pending.add(container)
      const isGuard = cmdArgs.includes('/opt/hobwork/guard/main.ts')
      if (isGuard) {
        const netDir = volumeHost(cmdArgs, '/run/hobwork/net')
        if (netDir) {
          mkdirSync(netDir, { recursive: true })
          writeFileSync(`${netDir}/ready`, JSON.stringify({ proxyPort: 3128, pid: 1 }))
          ready.push(netDir)
          options.onGuardReady?.(netDir)
        }
      }
      return {
        result: Promise.resolve(makeResult({ stdout: `${name}\n` })),
        kill: async () => {},
      }
    }
    if (cmd === 'logs') {
      const name = cmdArgs.at(-1) ?? ''
      const container = containers.get(name)
      const follow = cmdArgs.includes('-f') || cmdArgs.includes('--follow')
      return {
        result: follow && container
          ? container.exit.promise.then(() => makeResult({}))
          : Promise.resolve(makeResult({ stdout: container?.output.map((entry) => entry.stdout).join('') ?? '' })),
        kill: async () => {},
      }
    }
    if (cmd === 'wait') {
      const name = cmdArgs.at(-1) ?? ''
      const container = containers.get(name)
      return {
        result: container
          ? container.exit.promise.then((result) =>
              makeResult({
                exitCode: 0,
                stdout: String(result.signal ? 137 : result.exitCode),
              }),
            )
          : Promise.resolve(makeResult({ exitCode: 1, stdout: '1' })),
        kill: async () => {},
      }
    }
    if (cmd === 'exec') {
      const container = [...containers.values()].find((c) => cmdArgs.includes(c.name))
      if (options.onExec) {
        const killed = Promise.withResolvers<PodmanResult>()
        const abort = () => {
          const result = makeResult({ exitCode: 137, killed: true })
          if (container) resolveContainer(container, result)
          killed.resolve(result)
        }
        runOptions.signal?.addEventListener('abort', abort, { once: true })
        const custom = options.onExec(cmdArgs, runOptions, {
          result: killed.promise,
          kill: async () => abort(),
        })
        if (custom) {
          return {
            result: Promise.race([custom, killed.promise]),
            kill: async () => abort(),
          }
        }
      }
      return immediate(makeResult({}))
    }
    if (cmd === 'build') {
      const tag = argValue(cmdArgs, '--tag')
      if (options.onBuild) {
        const custom = options.onBuild(cmdArgs, runOptions)
        if (custom) {
          return {
            result: custom.then((result) => {
              if (result.exitCode === 0 && tag) images.add(tag)
              return result
            }),
            kill: async () => {},
          }
        }
      }
      if (tag) images.add(tag)
      return immediate(makeResult({}))
    }
    return immediate(makeResult({}))
  }

  function crashApp(exitCode = 1): void {
    for (const container of containers.values()) {
      if (container.name.endsWith('-app')) {
        resolveContainer(container, { exitCode, timedOut: false, killed: false, stdout: '', stderr: '' })
      }
    }
  }

  return {
    runner,
    calls,
    images,
    containers,
    ready,
    crashApp,
    commandLines: () => calls.map((call) => call.args.join(' ')),
    findRun: (match: (args: string[]) => boolean) => calls.find((call) => commandArgs(call.args)[0] === 'run' && match(commandArgs(call.args))),
    exists: existsSync,
    mkdir: (path: string) => mkdirSync(dirname(path), { recursive: true }),
  }
}

export type FakePodman = ReturnType<typeof fakePodmanRunner>
export type { PodmanResult }
