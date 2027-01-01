import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Host } from './host.ts'

export const NPM_PREFIX = '/npm/'

// The host serves these packages itself, so a checkout outside Hobwork gets the
// same SDK and theme the running host provides to its VMs.
export type RegistryPackage = {
  name: string
  dir: string
  // Files and directories inside `dir` that belong to the package.
  entries: string[]
}

export function registryPackages(): RegistryPackage[] {
  const root = resolve(import.meta.dirname, '../..')
  return [
    {
      name: '@hobwork/sdk',
      dir: join(root, 'packages/sdk'),
      entries: ['package.json', 'hobwork.schema.json', 'src', 'wit'],
    },
    {
      name: '@hobwork/theme',
      dir: join(root, 'packages/theme'),
      entries: ['package.json', 'tailwind.css', 'theme.css'],
    },
    {
      name: '@hobwork/wasm-cli',
      dir: join(root, 'packages/wasm-cli'),
      entries: ['package.json', 'bin', 'src'],
    },
  ]
}

type PackageFile = { path: string; data: Buffer; mode: number }

function collectFiles(dir: string, entries: string[], prefix = ''): PackageFile[] {
  const files: PackageFile[] = []
  for (const entry of entries) {
    const full = join(dir, entry)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat) throw new Error(`Package file is missing: ${full}`)
    if (stat.isSymbolicLink()) throw new Error(`Package contains a symbolic link: ${full}`)
    const path = prefix ? `${prefix}/${entry}` : entry
    if (stat.isDirectory()) {
      const children = readdirSync(full).sort()
      files.push(...collectFiles(full, children, path))
    } else if (stat.isFile()) {
      files.push({ path, data: readFileSync(full), mode: stat.mode })
    }
  }
  return files
}

function sortFiles(files: PackageFile[]): PackageFile[] {
  return [...files].sort((a, b) => {
    if (a.path === 'package.json') return -1
    if (b.path === 'package.json') return 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}

function packageVersion(files: PackageFile[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.path)
    hash.update('\0')
    hash.update(file.mode & 0o777 ? 'x' : 'f')
    hash.update('\0')
    hash.update(String(file.data.length))
    hash.update('\0')
    hash.update(file.data)
  }
  const hex = hash.digest('hex')
  const minor = Number.parseInt(hex.slice(0, 8), 16) % 1_000_000_000
  const patch = Number.parseInt(hex.slice(8, 16), 16) % 1_000_000_000
  return `1.${minor}.${patch}`
}

export function registryPackageVersion(pkg: RegistryPackage): string {
  return packageVersion(collectFiles(pkg.dir, pkg.entries))
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function splitTarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: '' }
  const parts = path.split('/')
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join('/')
    const name = parts.slice(i).join('/')
    if (Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155) return { name, prefix }
  }
  throw new Error(`Package path is too long for a tar header: ${path}`)
}

function tarHeader(path: string, size: number, mode: number): Buffer {
  const header = Buffer.alloc(512)
  const { name, prefix } = splitTarPath(path)
  header.write(name, 0, 100, 'utf8')
  header.write(octal(mode, 8), 100, 8, 'ascii')
  header.write(octal(0, 8), 108, 8, 'ascii')
  header.write(octal(0, 8), 116, 8, 'ascii')
  header.write(octal(size, 12), 124, 12, 'ascii')
  header.write(octal(0, 12), 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function buildTarball(files: PackageFile[], version: string): Buffer {
  const chunks: Buffer[] = []
  for (const file of sortFiles(files)) {
    let data = file.data
    if (file.path === 'package.json') {
      const manifest = JSON.parse(file.data.toString('utf8')) as Record<string, unknown>
      data = Buffer.from(`${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
    }
    const mode = file.path === 'package.json' ? 0o644 : file.mode & 0o111 ? 0o755 : 0o644
    chunks.push(tarHeader(`package/${file.path}`, data.length, mode))
    chunks.push(data)
    const remainder = data.length % 512
    if (remainder) chunks.push(Buffer.alloc(512 - remainder))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks), { level: 9 })
}

type VersionRecord = {
  version: string
  fields: Record<string, unknown>
  integrity: string
  shasum: string
  time: string
}

type BuiltPackage = {
  version: string
  tarball: Buffer
  integrity: string
  shasum: string
  fields: Record<string, unknown>
  metadata: (versions: VersionRecord[], publicUrl: string) => Record<string, unknown>
}

const MANIFEST_FIELDS = [
  'type',
  'main',
  'exports',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bin',
  'engines',
  'os',
  'cpu',
] as const

const PACKAGE_RELEASE_TIME = '2020-01-01T00:00:00.000Z'

function buildPackage(pkg: RegistryPackage): BuiltPackage {
  const files = collectFiles(pkg.dir, pkg.entries)
  const version = packageVersion(files)
  const tarball = buildTarball(files, version)
  const manifest = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8')) as Record<string, unknown>
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  const shasum = createHash('sha1').update(tarball).digest('hex')
  const shortName = pkg.name.split('/').at(-1) ?? pkg.name
  const fields: Record<string, unknown> = {}
  for (const field of MANIFEST_FIELDS) {
    if (manifest[field] !== undefined) fields[field] = manifest[field]
  }
  return {
    version,
    tarball,
    integrity,
    shasum,
    fields,
    metadata: (versions, publicUrl) => {
      const versionEntries: Record<string, unknown> = {}
      const time: Record<string, string> = { created: PACKAGE_RELEASE_TIME, modified: PACKAGE_RELEASE_TIME }
      for (const record of versions) {
        versionEntries[record.version] = {
          ...record.fields,
          name: pkg.name,
          version: record.version,
          dist: {
            tarball: `${publicUrl}/npm/${pkg.name}/-/${shortName}-${record.version}.tgz`,
            shasum: record.shasum,
            integrity: record.integrity,
          },
        }
        time[record.version] = record.time
      }
      return {
        name: pkg.name,
        'dist-tags': { latest: version },
        versions: versionEntries,
        time,
      }
    },
  }
}

function cacheDir(host: Host, pkg: RegistryPackage): string {
  return join(host.dataDir, 'npm-cache', pkg.name.replace(/[^a-z0-9]+/gi, '-'))
}

function cacheFile(host: Host, pkg: RegistryPackage, version: string): string {
  return join(cacheDir(host, pkg), `${version}.tgz`)
}

function cacheRecordFile(host: Host, pkg: RegistryPackage, version: string): string {
  return join(cacheDir(host, pkg), `${version}.json`)
}

function writeAtomic(dir: string, file: string, data: string | Buffer): void {
  if (existsSync(file)) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, data, { mode: 0o600 })
  renameSync(temporary, file)
}

function ensureCached(host: Host, pkg: RegistryPackage, built: BuiltPackage): void {
  const file = cacheFile(host, pkg, built.version)
  const record: VersionRecord = {
    version: built.version,
    fields: built.fields,
    integrity: built.integrity,
    shasum: built.shasum,
    time: PACKAGE_RELEASE_TIME,
  }
  const dir = cacheDir(host, pkg)
  writeAtomic(dir, file, built.tarball)
  writeAtomic(dir, cacheRecordFile(host, pkg, built.version), `${JSON.stringify(record)}\n`)
}

function cachedVersions(host: Host, pkg: RegistryPackage, current: BuiltPackage): VersionRecord[] {
  const records = new Map<string, VersionRecord>()
  records.set(current.version, {
    version: current.version,
    fields: current.fields,
    integrity: current.integrity,
    shasum: current.shasum,
    time: PACKAGE_RELEASE_TIME,
  })
  let entries: string[] = []
  try {
    entries = readdirSync(cacheDir(host, pkg))
  } catch {
    entries = []
  }
  for (const entry of entries) {
    const match = /^(\d{1,10}\.\d{1,10}\.\d{1,10})\.json$/.exec(entry)
    if (!match) continue
    const version = match[1]!
    if (records.has(version)) continue
    try {
      const record = JSON.parse(readFileSync(join(cacheDir(host, pkg), entry), 'utf8')) as VersionRecord
      if (record.version === version && typeof record.integrity === 'string' && typeof record.shasum === 'string') {
        records.set(version, { ...record, fields: record.fields ?? {}, time: record.time ?? PACKAGE_RELEASE_TIME })
      }
    } catch {
      // An unreadable cache record simply is not offered in the metadata.
    }
  }
  return [...records.values()].sort((a, b) => {
    const parse = (version: string) => version.split('.').map(Number)
    const [aMajor = 0, aMinor = 0, aPatch = 0] = parse(a.version)
    const [bMajor = 0, bMinor = 0, bPatch = 0] = parse(b.version)
    return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch
  })
}

export type NpmRegistry = {
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean
}

const VERSION = /^\d{1,10}\.\d{1,10}\.\d{1,10}$/

export function createNpmRegistry(
  host: Host,
  options: { publicUrl: string; packages?: RegistryPackage[] },
): NpmRegistry {
  const publicUrl = options.publicUrl.replace(/\/+$/, '')
  const packages = new Map((options.packages ?? registryPackages()).map((pkg) => [pkg.name, pkg]))
  const built = new Map<string, BuiltPackage>()

  function current(pkg: RegistryPackage): BuiltPackage {
    let value = built.get(pkg.name)
    if (!value) {
      value = buildPackage(pkg)
      built.set(pkg.name, value)
      ensureCached(host, pkg, value)
    }
    return value
  }

  function send(res: ServerResponse, status: number, headers: Record<string, string>, body?: Buffer): void {
    res.writeHead(status, headers)
    res.end(body)
  }

  function notFound(res: ServerResponse, message: string): void {
    const body = Buffer.from(`${JSON.stringify({ error: message })}\n`)
    send(res, 404, { 'content-type': 'application/json', 'content-length': String(body.length), 'cache-control': 'no-store' }, body)
  }

  return {
    handle(req, res, pathname) {
      if (!pathname.startsWith(NPM_PREFIX)) return false
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, { allow: 'GET, HEAD', 'content-length': '0' })
        return true
      }
      let requested: string
      try {
        requested = decodeURIComponent(pathname.slice(NPM_PREFIX.length))
      } catch {
        notFound(res, 'invalid package path')
        return true
      }
      const separator = requested.indexOf('/-/')
      if (separator === -1) {
        const pkg = packages.get(requested)
        if (!pkg) {
          notFound(res, `package ${requested} is not served by this host`)
          return true
        }
        const latest = current(pkg)
        const body = Buffer.from(`${JSON.stringify(latest.metadata(cachedVersions(host, pkg, latest), publicUrl))}\n`)
        send(
          res,
          200,
          { 'content-type': 'application/json', 'content-length': String(body.length), 'cache-control': 'no-store' },
          req.method === 'HEAD' ? undefined : body,
        )
        return true
      }
      const name = requested.slice(0, separator)
      const file = requested.slice(separator + 3)
      const pkg = packages.get(name)
      if (!pkg) {
        notFound(res, `package ${name} is not served by this host`)
        return true
      }
      const shortName = name.split('/').at(-1) ?? name
      const prefix = `${shortName}-`
      if (!file.startsWith(prefix) || !file.endsWith('.tgz')) {
        notFound(res, `no such file in ${name}: ${file}`)
        return true
      }
      const version = file.slice(prefix.length, -'.tgz'.length)
      if (!VERSION.test(version)) {
        notFound(res, `invalid version ${version}`)
        return true
      }
      const latest = current(pkg)
      let body: Buffer
      if (version === latest.version) {
        body = latest.tarball
      } else {
        const filePath = cacheFile(host, pkg, version)
        if (!existsSync(filePath)) {
          notFound(res, `${name}@${version} is not in this host's cache`)
          return true
        }
        body = readFileSync(filePath)
      }
      send(
        res,
        200,
        { 'content-type': 'application/octet-stream', 'content-length': String(body.length), 'cache-control': 'no-store' },
        req.method === 'HEAD' ? undefined : body,
      )
      return true
    },
  }
}
