import type { CgroupIo } from './cpu-quota.ts'

export type FakeCgroupIo = CgroupIo & { readonly writes: [string, string][]; readonly dirs: string[] }

const notFound = (path: string) => new Error(`ENOENT: no such file or directory, open '${path}'`)

// TEST ONLY. In-memory cgroup v2 filesystem for unit tests.
export function fakeCgroupIo(options: {
  files?: Record<string, string>
  tree?: number[]
  failWrite?: (path: string, value: string) => string | undefined
} = {}): FakeCgroupIo {
  const files = new Map(Object.entries(options.files ?? {}))
  const procs = new Map<string, number[]>()
  const writes: [string, string][] = []
  const dirs: string[] = []
  return {
    writes,
    dirs,
    read(path) {
      if (path.endsWith('/cgroup.procs')) return (procs.get(path) ?? []).join('\n')
      const value = files.get(path)
      if (value === undefined) throw notFound(path)
      return value
    },
    write(path, value) {
      const failure = options.failWrite?.(path, value)
      if (failure) throw new Error(failure)
      writes.push([path, value])
      if (path.endsWith('/cgroup.procs')) procs.set(path, [...(procs.get(path) ?? []), Number(value)])
      else files.set(path, value)
    },
    mkdir(path) {
      dirs.push(path)
    },
    remove(path) {
      const index = dirs.lastIndexOf(path)
      if (index >= 0) dirs.splice(index, 1)
    },
    tree: () => options.tree ?? [4242],
  }
}
