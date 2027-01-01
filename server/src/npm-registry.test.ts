import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, expect, test } from 'vitest'
import { createApp } from './app.ts'
import { createNpmRegistry, registryPackages, type RegistryPackage } from './npm-registry.ts'
import { createTestHost } from './test-host.ts'

const hosts: ReturnType<typeof createTestHost>[] = []
const dirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
  for (const host of hosts.splice(0)) host.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function testHost() {
  const host = createTestHost()
  hosts.push(host)
  return host
}

function fakePackage(name: string, files: Record<string, string>): RegistryPackage {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-npm-pkg-'))
  dirs.push(dir)
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return { name, dir, entries: Object.keys(files) }
}

async function serve(host: ReturnType<typeof createTestHost>, packageInfo: RegistryPackage): Promise<string> {
  const registry = createNpmRegistry(host, { publicUrl: 'https://hobwork.example', packages: [packageInfo] })
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (!registry.handle(req, res, pathname)) {
      res.writeHead(404)
      res.end()
    }
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no test address')
  return `http://127.0.0.1:${address.port}`
}

function parseTar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    if (!rawName) break
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const name = prefix ? `${prefix}/${rawName}` : rawName
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, ''), 8)
    offset += 512
    files.set(name, tar.subarray(offset, offset + size))
    offset += Math.ceil(size / 512) * 512
  }
  return files
}

test('serves package metadata and a tarball whose version comes from its contents', async () => {
  const host = testHost()
  const pkg = fakePackage('@hobwork/sdk', {
    'package.json': '{"name":"@hobwork/sdk","version":"0.0.0","type":"module","exports":{".":"./src/index.ts"},"dependencies":{"jsonc-parser":"3.3.1"}}\n',
    'src/index.ts': 'export const value = 1\n',
  })
  const base = await serve(host, pkg)
  const metadata = (await (await fetch(`${base}/npm/@hobwork%2Fsdk`)).json()) as {
    name: string
    'dist-tags': { latest: string }
    versions: Record<string, { name: string; version: string; dependencies: Record<string, string>; dist: { tarball: string; integrity: string; shasum: string } }>
  }
  expect(metadata.name).toBe('@hobwork/sdk')
  const version = metadata['dist-tags'].latest
  expect(version).toMatch(/^1\.\d+\.\d+$/)
  const info = metadata.versions[version]
  expect(info?.version).toBe(version)
  expect(info?.dependencies).toEqual({ 'jsonc-parser': '3.3.1' })
  expect(info?.dist.tarball).toBe(`https://hobwork.example/npm/@hobwork/sdk/-/sdk-${version}.tgz`)

  const tarballResponse = await fetch(`${base}/npm/@hobwork/sdk/-/sdk-${version}.tgz`)
  const tarball = Buffer.from(await tarballResponse.arrayBuffer())
  expect(tarballResponse.status).toBe(200)
  expect(`sha512-${createHash('sha512').update(tarball).digest('base64')}`).toBe(info?.dist.integrity)
  expect(createHash('sha1').update(tarball).digest('hex')).toBe(info?.dist.shasum)

  const files = parseTar(gunzipSync(tarball))
  expect([...files.keys()]).toEqual(['package/package.json', 'package/src/index.ts'])
  expect(JSON.parse(files.get('package/package.json')?.toString('utf8') ?? '{}')).toMatchObject({
    name: '@hobwork/sdk',
    version,
  })
  expect(files.get('package/src/index.ts')?.toString('utf8')).toBe('export const value = 1\n')
})

test('keeps serving an older cached version after its contents change', async () => {
  const host = testHost()
  const pkg = fakePackage('@hobwork/sdk', {
    'package.json': '{"name":"@hobwork/sdk","version":"0.0.0"}\n',
    'src/index.ts': 'export const value = 1\n',
  })
  const first = await serve(host, pkg)
  const firstMetadata = (await (await fetch(`${first}/npm/@hobwork/sdk`)).json()) as { 'dist-tags': { latest: string } }
  const firstVersion = firstMetadata['dist-tags'].latest
  expect((await fetch(`${first}/npm/@hobwork/sdk/-/sdk-${firstVersion}.tgz`)).status).toBe(200)

  writeFileSync(join(pkg.dir, 'src/index.ts'), 'export const value = 2\n')
  // A new host process computes a new version but keeps the old tarball cached.
  const second = await serve(host, pkg)
  const secondMetadata = (await (await fetch(`${second}/npm/@hobwork/sdk`)).json()) as {
    'dist-tags': { latest: string }
    versions: Record<string, unknown>
    time: Record<string, string>
  }
  const secondVersion = secondMetadata['dist-tags'].latest
  expect(secondVersion).not.toBe(firstVersion)
  expect(secondMetadata.versions[firstVersion]).toBeDefined()
  expect(secondMetadata.time[firstVersion]).toBeDefined()

  const oldResponse = await fetch(`${second}/npm/@hobwork/sdk/-/sdk-${firstVersion}.tgz`)
  expect(oldResponse.status).toBe(200)
  const oldFiles = parseTar(gunzipSync(Buffer.from(await oldResponse.arrayBuffer())))
  expect(oldFiles.get('package/src/index.ts')?.toString('utf8')).toBe('export const value = 1\n')

  const newResponse = await fetch(`${second}/npm/@hobwork/sdk/-/sdk-${secondVersion}.tgz`)
  const newFiles = parseTar(gunzipSync(Buffer.from(await newResponse.arrayBuffer())))
  expect(newFiles.get('package/src/index.ts')?.toString('utf8')).toBe('export const value = 2\n')
})

test('returns 404 for unknown packages, files and uncached versions', async () => {
  const host = testHost()
  const pkg = fakePackage('@hobwork/theme', {
    'package.json': '{"name":"@hobwork/theme","version":"0.0.0"}\n',
    'theme.css': ':root {}\n',
  })
  const base = await serve(host, pkg)
  expect((await fetch(`${base}/npm/@hobwork/sdk`)).status).toBe(404)
  expect((await fetch(`${base}/npm/@hobwork/theme/-/theme-1.0.0.tgz`)).status).toBe(404)
  expect((await fetch(`${base}/npm/@hobwork/theme/-/other-1.0.0.tgz`)).status).toBe(404)
  expect((await fetch(`${base}/npm/@hobwork/theme/-/..%2Fpackage-1.0.0.tgz`)).status).toBe(404)
})

test('the host registry serves the SDK and theme from the repository', () => {
  expect(registryPackages().map((pkg) => pkg.name)).toEqual(['@hobwork/sdk', '@hobwork/theme', '@hobwork/wasm-cli'])
})

test('serves the local Wasm CLI package with its executable bin', async () => {
  const host = testHost()
  const registry = createNpmRegistry(host, { publicUrl: 'https://hobwork.example' })
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (!registry.handle(req, res, pathname)) {
      res.writeHead(404)
      res.end()
    }
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no test address')
  const base = `http://127.0.0.1:${address.port}`
  const metadata = (await (await fetch(`${base}/npm/@hobwork%2Fwasm-cli`)).json()) as {
    'dist-tags': { latest: string }
    versions: Record<string, { bin: Record<string, string>; dependencies: Record<string, string>; dist: { tarball: string } }>
  }
  const version = metadata['dist-tags'].latest
  const info = metadata.versions[version]
  expect(info?.bin).toEqual({ 'hobwork-wasm': './bin/hobwork-wasm.js' })
  expect(info?.dependencies).toEqual({ '@bytecodealliance/jco': '1.44.0', 'jsonc-parser': '3.3.1' })
  const tarball = Buffer.from(await (await fetch(info!.dist.tarball.replace('https://hobwork.example', base))).arrayBuffer())
  const files = parseTar(gunzipSync(tarball))
  expect(files.has('package/bin/hobwork-wasm.js')).toBe(true)
  expect(files.has('package/src/main.js')).toBe(true)
})

test('the app serves the host registry anonymously over HTTP', async () => {
  const host = testHost()
  const server = createApp(host)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const metadataResponse = await fetch(`${base}/npm/@hobwork%2Fsdk`)
  expect(metadataResponse.status).toBe(200)
  const metadata = (await metadataResponse.json()) as { 'dist-tags': { latest: string } }
  const version = metadata['dist-tags'].latest
  expect(version).toMatch(/^1\.\d+\.\d+$/)
  const tarballUrl = `${base}/npm/@hobwork/sdk/-/sdk-${version}.tgz`
  const tarball = await fetch(tarballUrl)
  expect(tarball.status).toBe(200)
  expect((await tarball.arrayBuffer()).byteLength).toBeGreaterThan(0)
  const head = await fetch(tarballUrl, { method: 'HEAD' })
  expect(head.status).toBe(200)
  expect((await head.arrayBuffer()).byteLength).toBe(0)
  const post = await fetch(`${base}/npm/@hobwork%2Fsdk`, { method: 'POST' })
  expect(post.status).toBe(405)
})
