import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { PodmanUnavailable, type Podman } from './podman.ts'

export type ContainerImageKind = 'builder' | 'runtime' | 'guard'

export type ContainerImages = {
  builder: string
  runtime: string
  guard: string
}

function normalizeArch(arch: string): string {
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64'
  if (arch === 'x64' || arch === 'x86_64' || arch === 'amd64') return 'amd64'
  return arch
}

export function containerImages(env: NodeJS.ProcessEnv = process.env): ContainerImages {
  return {
    builder: env.HOBWORK_BUILDER_IMAGE ?? 'hobwork-builder:latest',
    runtime: env.HOBWORK_RUNTIME_IMAGE ?? 'hobwork-runtime:latest',
    guard: env.HOBWORK_GUARD_IMAGE ?? 'hobwork-guard:latest',
  }
}

// Pinned images built by images/container/build.sh can be saved as OCI archives
// next to the guest image so a host without network can load them into rootless
// Podman storage on first use.
export function imageArchives(kind: ContainerImageKind, arch: string = process.arch): string[] {
  const root = resolve(import.meta.dirname, '../../../images/build/container')
  const normalized = normalizeArch(arch)
  return [
    resolve(root, normalized, `${kind}.oci`),
    resolve(root, `${kind}.oci`),
    resolve(root, normalized, `${kind}.tar`),
  ]
}

export async function ensureContainerImage(
  podman: Podman,
  kind: ContainerImageKind,
  ref: string,
  archives: string[] = imageArchives(kind),
): Promise<void> {
  if (await podman.imageExists(ref)) return
  for (const archive of archives) {
    if (!existsSync(archive)) continue
    try {
      await podman.loadImage(archive)
    } catch {
      continue
    }
    if (await podman.imageExists(ref)) return
  }
  const env = `HOBWORK_${kind.toUpperCase()}_IMAGE`
  throw new PodmanUnavailable(
    `The ${kind} image "${ref}" is not in rootless Podman storage. Build the pinned images with images/container/build.sh (or load one with podman load) and set ${env} if you use another tag`,
  )
}
