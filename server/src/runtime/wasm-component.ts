import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { Entrypoint } from './config.ts'

// Host-side validation of WASI Preview 2 components before an artifact is
// stored or a sidecar starts. The sidecar validates with Wasmtime again; this
// keeps a bad component from becoming a deploy that fails only at runtime.
export class WasmComponentError extends Error {}

export type ComponentInfo = { imports: string[]; exports: string[] }

export const ALLOWED_WASM_IMPORT_PREFIXES = [
  'wasi:io/poll@',
  'wasi:io/error@',
  'wasi:io/streams@',
  'wasi:clocks/monotonic-clock@',
  'wasi:clocks/wall-clock@',
  'wasi:random/random@',
  'wasi:random/insecure@',
  'wasi:random/insecure-seed@',
  'wasi:cli/stdin@',
  'wasi:cli/stdout@',
  'wasi:cli/stderr@',
  'wasi:cli/environment@',
  'wasi:cli/exit@',
  // Rust std and componentize-py's runtime imports. The sidecar links these
  // WASI interfaces but grants no preopens, sockets/network or terminals.
  'wasi:cli/terminal-input@',
  'wasi:cli/terminal-output@',
  'wasi:cli/terminal-stdin@',
  'wasi:cli/terminal-stdout@',
  'wasi:cli/terminal-stderr@',
  'wasi:filesystem/types@',
  'wasi:filesystem/preopens@',
  'wasi:sockets/network@',
  'wasi:sockets/instance-network@',
  'wasi:sockets/udp@',
  'wasi:sockets/udp-create-socket@',
  'wasi:sockets/tcp@',
  'wasi:sockets/tcp-create-socket@',
  'wasi:sockets/ip-name-lookup@',
  // Type-only interface emitted by componentize-py for its pre-initialized
  // runtime wrapper; the sidecar never calls its init function.
  'componentize-py:init/types',
  'wasi:http/types@',
  'wasi:http/outgoing-handler@',
] as const

export const REQUIRED_WASM_EXPORT_PREFIX = 'wasi:http/incoming-handler@'

const encoder = new TextDecoder('utf-8', { fatal: true })

function readU32(bytes: Uint8Array, offset: number): [number, number] {
  let result = 0
  let shift = 0
  for (let i = 0; i < 5; i++) {
    if (offset >= bytes.length) throw new WasmComponentError('truncated component section')
    const byte = bytes[offset++]!
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result >>> 0, offset]
    shift += 7
  }
  throw new WasmComponentError('invalid LEB128 integer in component')
}

function readString(bytes: Uint8Array, offset: number): [string, number] {
  const [length, afterLength] = readU32(bytes, offset)
  if (afterLength + length > bytes.length) throw new WasmComponentError('truncated string in component section')
  let text: string
  try {
    text = encoder.decode(bytes.subarray(afterLength, afterLength + length))
  } catch {
    throw new WasmComponentError('invalid UTF-8 string in component section')
  }
  return [text, afterLength + length]
}

// Component extern name: a discriminant byte (0x00/0x01, or 0x02 with options),
// then the length-prefixed name, then optional options. Tools emit 0x00, but
// older encoders used 0x01 and newer ones can attach version-suffix options.
function readExternName(bytes: Uint8Array, offset: number): [string, number] {
  if (offset >= bytes.length) throw new WasmComponentError('truncated import/export name')
  const discriminator = bytes[offset++]!
  if (discriminator !== 0x00 && discriminator !== 0x01 && discriminator !== 0x02) {
    throw new WasmComponentError(`invalid import/export name discriminator 0x${discriminator.toString(16)}`)
  }
  const [name, afterName] = readString(bytes, offset)
  if (discriminator !== 0x02) return [name, afterName]
  let next = afterName
  const [count, afterCount] = readU32(bytes, next)
  next = afterCount
  let suffix = ''
  for (let i = 0; i < count; i++) {
    if (next >= bytes.length) throw new WasmComponentError('truncated import/export name option')
    const option = bytes[next++]!
    const [value, afterValue] = readString(bytes, next)
    next = afterValue
    if (option === 0x01) suffix += value
  }
  return [name + suffix, next]
}

// Read one ComponentTypeRef. Returns the new offset and whether it imports a
// purely local type (which grants no host capability and is not validated as
// an interface).
function readTypeRef(bytes: Uint8Array, offset: number): { typeImport: boolean; next: number } {
  if (offset >= bytes.length) throw new WasmComponentError('truncated component type reference')
  const tag = bytes[offset++]!
  if (tag === 0x00) {
    if (bytes[offset++] !== 0x11) throw new WasmComponentError('invalid core module reference in component')
    return { typeImport: false, next: readU32(bytes, offset)[1] }
  }
  if (tag === 0x01 || tag === 0x04 || tag === 0x05) {
    return { typeImport: false, next: readU32(bytes, offset)[1] }
  }
  if (tag === 0x03) {
    if (offset >= bytes.length) throw new WasmComponentError('truncated type bound')
    const bound = bytes[offset++]!
    if (bound === 0x00) return { typeImport: true, next: readU32(bytes, offset)[1] }
    if (bound === 0x01) return { typeImport: true, next: offset }
    throw new WasmComponentError('invalid type bound in component')
  }
  if (tag === 0x02) {
    // ComponentValType: primitive types are one byte; positive indices use
    // signed LEB33, whose bytes parse the same as an unsigned index here.
    if (offset >= bytes.length) throw new WasmComponentError('truncated value type reference')
    const valueTag = bytes[offset]!
    if ((valueTag >= 0x73 && valueTag <= 0x7f) || valueTag === 0x64) {
      return { typeImport: false, next: offset + 1 }
    }
    return { typeImport: false, next: readU32(bytes, offset)[1] }
  }
  throw new WasmComponentError(`unsupported component type reference 0x${tag.toString(16)}`)
}

function parseImportSection(bytes: Uint8Array, start: number, end: number, out: string[]): void {
  let offset = start
  const [count, afterCount] = readU32(bytes, offset)
  offset = afterCount
  for (let i = 0; i < count; i++) {
    const [name, afterName] = readExternName(bytes, offset)
    const ref = readTypeRef(bytes, afterName)
    offset = ref.next
    if (offset > end) throw new WasmComponentError('component import section overruns its section')
    if (!ref.typeImport) out.push(name)
  }
}

function parseExportSection(bytes: Uint8Array, start: number, end: number, out: string[]): void {
  let offset = start
  const [count, afterCount] = readU32(bytes, offset)
  offset = afterCount
  for (let i = 0; i < count; i++) {
    const [name, afterName] = readExternName(bytes, offset)
    offset = afterName
    if (offset >= end) throw new WasmComponentError('truncated component export')
    const kind = bytes[offset++]!
    if (kind === 0x00) {
      if (bytes[offset++] !== 0x11) throw new WasmComponentError('invalid core module export kind')
    } else if (kind > 0x05) {
      throw new WasmComponentError(`invalid component export kind 0x${kind.toString(16)}`)
    }
    const [, afterIndex] = readU32(bytes, offset)
    offset = afterIndex
    if (offset >= end) throw new WasmComponentError('truncated component export type ascription')
    const hasType = bytes[offset++]!
    if (hasType === 0x01) offset = readTypeRef(bytes, offset).next
    else if (hasType !== 0x00) throw new WasmComponentError('invalid component export type option')
    if (offset > end) throw new WasmComponentError('component export section overruns its section')
    out.push(name)
  }
}

export function inspectWasmComponent(bytes: Uint8Array): ComponentInfo {
  if (bytes.length < 8) throw new WasmComponentError('file is too small to be a Wasm component')
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new WasmComponentError('not a WebAssembly file (missing \\0asm header)')
  }
  // Component model binary version 0x000d (little-endian bytes 0d 00 01 00).
  if (bytes[4] !== 0x0d || bytes[5] !== 0x00 || bytes[6] !== 0x01 || bytes[7] !== 0x00) {
    throw new WasmComponentError(
      'not a WebAssembly component (core modules and WASI Preview 1 binaries are not supported; build a WASI Preview 2 component targeting wasi:http/proxy)',
    )
  }
  const imports: string[] = []
  const exports: string[] = []
  let offset = 8
  while (offset < bytes.length) {
    const id = bytes[offset++]!
    const [size, afterSize] = readU32(bytes, offset)
    offset = afterSize
    const end = offset + size
    if (end > bytes.length) throw new WasmComponentError('component section extends past end of file')
    if (id === 10) parseImportSection(bytes, offset, end, imports)
    else if (id === 11) parseExportSection(bytes, offset, end, exports)
    offset = end
  }
  return { imports: [...new Set(imports)].sort(), exports: [...new Set(exports)].sort() }
}

export function validateWasmComponent(bytes: Uint8Array, source = 'component'): ComponentInfo {
  let info: ComponentInfo
  try {
    info = inspectWasmComponent(bytes)
  } catch (err) {
    if (err instanceof WasmComponentError) throw new WasmComponentError(`${source}: ${err.message}`)
    throw err
  }
  for (const name of info.imports) {
    const lower = name.toLowerCase()
    if (!ALLOWED_WASM_IMPORT_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      throw new WasmComponentError(
        `${source} imports unsupported interface "${name}". Wasm components may import WASI Clocks, Random, Stdio, io streams/poll, wasi:http/types, wasi:http/outgoing-handler and the capability-less Wasm toolchain runtime interfaces; other custom host interfaces are rejected`,
      )
    }
  }
  if (!info.exports.some((name) => name.startsWith(REQUIRED_WASM_EXPORT_PREFIX))) {
    const found = info.exports.length ? info.exports.join(', ') : 'no exports'
    throw new WasmComponentError(
      `${source} does not export the wasi:http/incoming-handler interface (expected an export named ${REQUIRED_WASM_EXPORT_PREFIX}0.2.x; found: ${found})`,
    )
  }
  return info
}

function resolveInside(root: string, path: string): string | undefined {
  const base = resolve(root)
  const full = resolve(base, path)
  return full === base || full.startsWith(`${base}${sep}`) ? full : undefined
}

export function wasmComponentsIn(dir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.toLowerCase().endsWith('.wasm'))
    .filter((entry) => {
      try {
        return lstatSync(join(dir, entry)).isFile()
      } catch {
        return false
      }
    })
    .sort()
}

// Selects the component file the runtime will run. The stored build directory
// is the contents of dist/, so a `dist/foo.wasm` entrypoint maps to `foo.wasm`.
export function resolveWasmComponent(buildDir: string, entrypoint?: Entrypoint): string {
  if (entrypoint !== undefined) {
    if (Array.isArray(entrypoint)) {
      if (entrypoint.length !== 1) {
        throw new WasmComponentError('A Wasm entrypoint must be a path to one .wasm component, not an argv command')
      }
      return resolveWasmComponent(buildDir, entrypoint[0])
    }
    const original = entrypoint
    const clean = entrypoint.replace(/^\.\//, '')
    const candidates = clean.startsWith('dist/') ? [clean, clean.slice('dist/'.length)] : [clean]
    for (const candidate of candidates) {
      const full = resolveInside(buildDir, candidate)
      if (!full) throw new WasmComponentError(`entrypoint "${original}" is outside the build`)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      if (!stat.isFile()) throw new WasmComponentError(`entrypoint "${original}" is not a regular file in the build`)
      if (!candidate.toLowerCase().endsWith('.wasm')) {
        throw new WasmComponentError(`entrypoint "${original}" is not a .wasm component`)
      }
      return full
    }
    throw new WasmComponentError(`entrypoint "${original}" was not found in the build. Check "entrypoint" in hobwork.json or the build output`)
  }
  const found = wasmComponentsIn(buildDir)
  if (found.length === 0) {
    throw new WasmComponentError(
      'The build has no .wasm component in dist/. A Wasm hob must build a WASI Preview 2 component (for example dist/handler.wasm)',
    )
  }
  if (found.length > 1) {
    throw new WasmComponentError(
      `The build has multiple .wasm components (${found.join(', ')}). Set "entrypoint" in hobwork.json to choose the one to run`,
    )
  }
  return join(buildDir, found[0]!)
}

export function validateWasmBuild(buildDir: string, entrypoint?: Entrypoint): { path: string; info: ComponentInfo } {
  const path = resolveWasmComponent(buildDir, entrypoint)
  const bytes = readFileSync(path)
  const relative = path.startsWith(resolve(buildDir) + sep) ? path.slice(resolve(buildDir).length + 1) : path
  const info = validateWasmComponent(bytes, relative)
  return { path, info }
}
