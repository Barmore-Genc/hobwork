import type { Host } from '../host.ts'
import type { RuntimeName } from '../runtime/config.ts'
import type { LanguageName } from '../language.ts'
import type { ExecWorkspaceVm } from '../workspaces.ts'

// `iconsCommand` renders the project icon into dist/ after the build, given
// the project name as its last argument. VMs without it leave icons out.
export type PipelineVm = ExecWorkspaceVm & { iconsCommand?: string }

export type StartPipelineVmOptions = {
  dir: string
  // For the host's VM budget. Builds outside a pipeline run say so.
  project?: string
  kind?: 'pipeline' | 'build'
  // Runtime the hob declared. Container/Wasm backends use it to pick a builder.
  runtime?: RuntimeName
  // Detected language, so the VM backend can allow that ecosystem's package registries.
  language?: LanguageName
}

// Seam for the sandbox layer: start a fresh command sandbox with `dir` (a clean
// checkout of the candidate) mounted read-write. Exec `cwd` is relative to
// `dir`. The sandbox is stopped when the run ends and never reused.
export type StartPipelineVm = (options: StartPipelineVmOptions) => Promise<PipelineVm>

export const ARTIFACT_KINDS = ['dist', 'wasm-component', 'container-image'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export type SaveArtifactInput = {
  host: Host
  project: string
  gitDir: string
  commit: string
  // Candidate checkout directory on the host.
  dir: string
  kind: ArtifactKind
  runtime: RuntimeName
}

// Command execution and artifact storage backend for pipeline runs and deploy
// builds. VM hobs use vmPipelineBackend (Gondolin pipeline VM). Container and
// Wasm backends plug into the same seam: start() runs commands in a rootless
// Podman build container and saveArtifact() stores the wasm component or OCI
// image keyed by tree.
export type PipelineBackend = {
  // Runtime this backend builds for. Undefined serves any runtime (tests/host).
  runtime?: RuntimeName
  start(options: StartPipelineVmOptions & { runtime: RuntimeName }): Promise<PipelineVm>
  saveArtifact(input: SaveArtifactInput): Promise<string>
}

// Routes pipeline builds to the backend for the candidate's runtime. VM hobs
// keep using Gondolin pipeline VMs; container and Wasm hobs use rootless Podman.
export function combinePipelineBackends(
  backends: Partial<Record<RuntimeName, PipelineBackend>>,
  fallback?: PipelineBackend,
): PipelineBackend {
  const pick = (runtime: RuntimeName): PipelineBackend => {
    const backend = backends[runtime] ?? fallback
    if (!backend) throw new Error(`This Hobwork host has no pipeline build backend for runtime "${runtime}" hobs`)
    return backend
  }
  return {
    start(options) {
      return pick(options.runtime).start(options)
    },
    saveArtifact(input) {
      return pick(input.runtime).saveArtifact(input)
    },
  }
}
