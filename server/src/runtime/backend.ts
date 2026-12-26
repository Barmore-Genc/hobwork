import type { OutputChunk, EgressBlocked, Interceptor, InternalHandler, Secret, SecretRefused } from '../sandbox/sandbox.ts'
import type { Entrypoint, ProjectConfig, RuntimeName } from './config.ts'
import type { RuntimeTransport } from './transport.ts'

// Raised when a runtime cannot run on this host or backend. Invocations report
// this as RuntimeUnavailable, which does not count against a version's health.
export class RuntimeUnavailable extends Error {}

export type RuntimeStartSpec = {
  project: string
  branch?: string
  version: number | null
  config: ProjectConfig
  commit: string
  // The build's dist/ directory on the host (read-only /app in the VM).
  buildDir: string
  // Persistent per-hob app data directory, mounted writable at /data in app mode.
  dataDir?: string
  // Resolved entrypoint. Undefined in handler mode means the built-in runner
  // adapter; app mode always resolves one before calling a backend.
  entrypoint?: Entrypoint
  port: number
  // Handler mode bearer token. App mode has no Hobwork token.
  token?: string
  label: string
  egress: string[]
  secrets: Record<string, Secret>
  resources: { memoryMb: number; cpus: number }
  env: Record<string, string>
  internal: InternalHandler
  streamInternal?: (request: Request) => boolean
  intercept?: Interceptor
  onOutput: (chunk: OutputChunk) => void
  onEgressBlocked?: (event: EgressBlocked) => void
  onSecretRefused?: (event: SecretRefused) => void
}

export type RuntimeHandle = {
  transport: RuntimeTransport
  token?: string
  // Resolves when the entrypoint process ends (a crash or stop()).
  exited: Promise<unknown>
  stop(): Promise<void>
}

// Seam for runtime backends: the VM backend starts Gondolin VMs, container
// uses rootless Podman pods, and Wasm runs the native sidecar. The host runtime
// owns readiness, logs, invocations, proxying, drain/swap, previews and
// auto-revert on top.
export type RuntimeBackend = {
  readonly name: RuntimeName
  start(spec: RuntimeStartSpec): Promise<RuntimeHandle>
}
