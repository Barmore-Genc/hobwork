import { lstatSync, mkdirSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { allHandlers, entrypointArgv } from './config.ts'
import {
  HOBWORK_PORT_ENV,
  HOBWORK_RUNNER_PORT_ENV,
  RUNNER_PROTOCOL_VERSION,
  RUNNER_TOKEN_FILE,
} from '../../../packages/sdk/src/runner/protocol.ts'
import { asAgent, prepareGuest } from '../guest-vm.ts'
import { memorySize } from '../sandbox/budget.ts'
import { GUEST_GID, GUEST_UID, type SandboxFactory } from '../sandbox/sandbox.ts'
import { tcpTransport } from './transport.ts'
import { RuntimeUnavailable, type RuntimeBackend, type RuntimeHandle, type RuntimeStartSpec } from './backend.ts'

// Guest paths. The build and, in handler mode, the runner adapter are mounted
// read-only. The runner comes from the host rather than the image because it
// speaks the host's protocol.
const APP_DIR = '/app'
const DATA_DIR = '/data'
const RUNNER_DIR_GUEST = '/opt/hobwork/runner'
const HOST_RUNNER_DIR = resolve(import.meta.dirname, '../../../packages/sdk/src/runner')

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function resolveInside(buildDir: string, path: string): string | undefined {
  const root = resolve(buildDir)
  const full = resolve(buildDir, path)
  return full === root || full.startsWith(`${root}${sep}`) ? full : undefined
}

// Candidate paths inside the build. Repo-relative paths under dist/ map to the
// build root because the stored build is the contents of dist/.
export function buildCandidates(buildDir: string, path: string): string[] {
  const clean = path.replace(/^\.\//, '')
  const candidates = clean.startsWith('dist/') ? [clean, clean.slice('dist/'.length)] : [clean]
  return candidates.filter((candidate) => resolveInside(buildDir, candidate) !== undefined)
}

// Path relative to the build that must exist and be executable in the guest.
export function requireExecutable(buildDir: string, path: string, original: string): string {
  if (resolveInside(buildDir, path.replace(/^\.\//, '')) === undefined) {
    throw new Error(`entrypoint "${original}" is outside the build`)
  }
  const candidates = buildCandidates(buildDir, path)
  let found: string | undefined
  let stat
  for (const candidate of candidates) {
    try {
      stat = lstatSync(resolve(buildDir, candidate))
      found = candidate
      break
    } catch {
      // Try the next mapping.
    }
  }
  if (found === undefined || stat === undefined) {
    throw new Error(`entrypoint "${original}" was not found in the build. Check "entrypoint" in hobwork.json or the build output`)
  }
  if (!stat.isFile()) throw new Error(`entrypoint "${original}" is not a regular file in the build`)
  if ((stat.mode & 0o111) === 0) {
    throw new Error(
      `entrypoint "${original}" is not executable. Mark it executable in the build (committed execute bits, or create it with an execute mode; builds do not keep a later chmod) or use an argv entrypoint such as ["node", "${found}"]`,
    )
  }
  return `./${found}`
}

export function rewriteBuildArg(buildDir: string, arg: string): string {
  if (!arg.startsWith('dist/')) return arg
  const stripped = arg.slice('dist/'.length)
  if (resolveInside(buildDir, stripped) === undefined) return arg
  if (lstatExists(buildDir, stripped) && !lstatExists(buildDir, arg)) return stripped
  return arg
}

function startCommand(spec: RuntimeStartSpec): string {
  const { config, buildDir } = spec
  if (spec.entrypoint !== undefined) {
    if (typeof spec.entrypoint === 'string') {
      return shellQuote(requireExecutable(buildDir, spec.entrypoint, spec.entrypoint))
    }
    const argv = entrypointArgv(spec.entrypoint)
    const [first, ...rest] = argv
    if (first === undefined) throw new Error('The entrypoint argv is empty')
    let command = first
    if (!first.startsWith('/') && (first.startsWith('./') || first.includes('/') || lstatExists(buildDir, first))) {
      // Relative path in the build. A bare command name is looked up on PATH.
      command = requireExecutable(buildDir, first, first)
    }
    return [command, ...rest.map((arg) => rewriteBuildArg(buildDir, arg))].map(shellQuote).join(' ')
  }
  if (config.mode === 'handler') return `node ${RUNNER_DIR_GUEST}/main.ts`
  throw new Error('app mode needs an entrypoint: set "entrypoint" in hobwork.json or add a detectable language manifest')
}

export function lstatExists(buildDir: string, path: string): boolean {
  const full = resolveInside(buildDir, path)
  if (full === undefined) return false
  try {
    return lstatSync(full).isFile()
  } catch {
    return false
  }
}

export type VmRuntimeBackendOptions = {
  createSandbox?: SandboxFactory
  image?: string
}

export function createVmRuntimeBackend(options: VmRuntimeBackendOptions): RuntimeBackend {
  return {
    name: 'vm',
    async start(spec: RuntimeStartSpec): Promise<RuntimeHandle> {
      const { createSandbox, image } = options
      if (!createSandbox || !image) {
        throw new RuntimeUnavailable('This Hobwork host cannot run handlers: no runtime VM backend is configured')
      }
      const { config } = spec
      const handler = config.mode === 'handler'
      const port = spec.port
      const command = startCommand(spec)
      const mounts: NonNullable<Parameters<SandboxFactory>[0]['mounts']> = {
        [APP_DIR]: { hostPath: spec.buildDir, readonly: true },
      }
      if (handler) mounts[RUNNER_DIR_GUEST] = { hostPath: HOST_RUNNER_DIR, readonly: true }
      if (spec.dataDir) {
        mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 })
        mounts[DATA_DIR] = { hostPath: spec.dataDir, readonly: false }
      }
      const sandbox = await createSandbox({
        image,
        budget: { kind: spec.branch === undefined ? 'runtime' : 'preview', project: spec.project },
        memory: memorySize(spec.resources.memoryMb),
        cpus: spec.resources.cpus,
        mounts,
        env: { NODE_ENV: 'production', ...spec.env },
        egress: spec.egress,
        secrets: spec.secrets,
        internal: spec.internal,
        ...(spec.streamInternal ? { streamInternal: spec.streamInternal } : {}),
        ...(spec.intercept ? { intercept: spec.intercept } : {}),
        ...(spec.onEgressBlocked ? { onEgressBlocked: spec.onEgressBlocked } : {}),
        ...(spec.onSecretRefused ? { onSecretRefused: spec.onSecretRefused } : {}),
        label: spec.label,
      })
      try {
        const token = spec.token
        // Written before prepareGuest so the agent user can read and delete it.
        if (handler && token) await sandbox.writeFile(RUNNER_TOKEN_FILE, token)
        await prepareGuest(
          sandbox,
          spec.label,
          {},
          handler && token ? `chown ${GUEST_UID}:${GUEST_GID} ${RUNNER_TOKEN_FILE}\nchmod 600 ${RUNNER_TOKEN_FILE}\n` : '',
        )
        const env: Record<string, string> = {
          HOBWORK_APP_DIR: APP_DIR,
          ...(spec.dataDir ? { HOBWORK_DATA_DIR: DATA_DIR } : {}),
          [HOBWORK_PORT_ENV]: String(port),
          HOBWORK_SECRETS: JSON.stringify(Object.keys(spec.secrets)),
          ...(handler
            ? {
                [HOBWORK_RUNNER_PORT_ENV]: String(port),
                HOBWORK_RUNNER_TOKEN_FILE: RUNNER_TOKEN_FILE,
                HOBWORK_HANDLERS: JSON.stringify(allHandlers(config)),
                HOBWORK_PROTOCOL_VERSION: String(RUNNER_PROTOCOL_VERSION),
              }
            : { PORT: String(port) }),
          ...spec.env,
        }
        const proc = sandbox.exec(asAgent(command), {
          cwd: APP_DIR,
          env,
          onOutput: spec.onOutput,
        })
        proc.result.catch(() => {})
        const url = await sandbox.ingress(port)
        return {
          transport: tcpTransport(url),
          ...(handler && token ? { token } : {}),
          exited: proc.result,
          stop: async () => {
            await sandbox.stop()
          },
        }
      } catch (err) {
        await sandbox.stop().catch(() => {})
        throw err
      }
    },
  }
}
