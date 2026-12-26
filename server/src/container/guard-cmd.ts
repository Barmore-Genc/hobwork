import { resolve } from 'node:path'
import { envArgs, securityArgs, volumeArgs } from './podman.ts'

export const GUARD_HOST_DIR = resolve(import.meta.dirname, './guard')

export type GuardRunOptions = {
  podName: string
  guardName: string
  netDir: string
  guardHostDir?: string
  appPort: number
  image: string
  transparent: boolean
  memoryMb: number
  cpus: number
}

// The guard container has no network namespace of its own: it joins the pod's
// `--network=none` namespace, holds only the capabilities it needs inside the
// user namespace, and talks to the host policy proxy over the shared Unix
// socket directory.
export function guardRunArgs(options: GuardRunOptions): string[] {
  return [
    'run',
    '--pod',
    options.podName,
    '--name',
    options.guardName,
    '--detach',
    ...securityArgs({
      readOnlyRootfs: true,
      capDropAll: true,
      capAdd: ['NET_BIND_SERVICE', ...(options.transparent ? ['NET_ADMIN'] : [])],
      pidsLimit: 64,
      memoryMb: options.memoryMb,
      cpus: options.cpus,
      tmpfs: ['/tmp:rw,nosuid,nodev,size=32m,mode=1777'],
      stopTimeout: 2,
    }),
    ...volumeArgs(options.guardHostDir ?? GUARD_HOST_DIR, '/opt/hobwork/guard', true),
    ...volumeArgs(options.netDir, '/run/hobwork/net', false),
    ...envArgs({
      HOBWORK_NET_DIR: '/run/hobwork/net',
      HOBWORK_PROXY_PORT: '3128',
      HOBWORK_DNS_PORT: '53',
      HOBWORK_APP_PORT: String(options.appPort),
      HOBWORK_TRANSPARENT: options.transparent ? '1' : '0',
    }),
    options.image,
    'node',
    '--disable-warning=ExperimentalWarning',
    '/opt/hobwork/guard/main.ts',
  ]
}
