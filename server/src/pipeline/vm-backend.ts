import { saveBuild } from '../runtime/builds.ts'
import type { PipelineBackend, StartPipelineVm } from './backend.ts'

// The VM command backend: fresh Gondolin pipeline VMs, artifact stored as dist/.
export function vmPipelineBackend(startVm: StartPipelineVm): PipelineBackend {
  return {
    runtime: 'vm',
    async start(options) {
      if (options.runtime !== 'vm') {
        throw new Error(`The VM build backend cannot build runtime "${options.runtime}" hobs`)
      }
      return startVm(options)
    },
    async saveArtifact(input) {
      if (input.kind !== 'dist') {
        throw new Error(`The VM build backend produces dist artifacts, not ${input.kind}`)
      }
      return saveBuild(input.host, input)
    },
  }
}
