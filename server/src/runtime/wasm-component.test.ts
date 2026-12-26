import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  inspectWasmComponent,
  resolveWasmComponent,
  validateWasmBuild,
  validateWasmComponent,
  WasmComponentError,
} from './wasm-component.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function u32(value: number): number[] {
  const out: number[] = []
  let rest = value
  do {
    const byte = rest & 0x7f
    rest >>>= 7
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return out
}

function text(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)]
  return [...u32(bytes.length), ...bytes]
}

function section(id: number, payload: number[]): number[] {
  return [id, ...u32(payload.length), ...payload]
}

function externName(value: string): number[] {
  return [0x00, ...text(value)]
}

function component(options: { imports?: string[]; typeImports?: string[]; exports?: string[]; version?: number[] } = {}): Uint8Array {
  const imports = options.imports ?? []
  const typeImports = options.typeImports ?? []
  const exports = options.exports ?? ['wasi:http/incoming-handler@0.2.12']
  const bytes = [0, 0x61, 0x73, 0x6d, ...(options.version ?? [0x0d, 0x00, 0x01, 0x00])]
  if (imports.length || typeImports.length) {
    const payload = [...u32(imports.length + typeImports.length)]
    for (const name of imports) payload.push(...externName(name), 0x01, 0x00)
    // Type import with an equality bound (e.g. componentize-py's local `symbols`).
    for (const name of typeImports) payload.push(...externName(name), 0x03, 0x00, 0x00)
    bytes.push(...section(10, payload))
  }
  const exportPayload = [...u32(exports.length)]
  for (const name of exports) exportPayload.push(...externName(name), 0x04, 0x00, 0x00)
  bytes.push(...section(11, exportPayload))
  return new Uint8Array(bytes)
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-wasm-component-'))
  dirs.push(dir)
  return dir
}

test('validates a component that only imports allowed WASI interfaces and exports the incoming handler', () => {
  const info = validateWasmComponent(
    component({
      imports: [
        'wasi:io/streams@0.2.12',
        'wasi:clocks/wall-clock@0.2.12',
        'wasi:random/random@0.2.12',
        'wasi:cli/stdout@0.2.12',
        'wasi:http/types@0.2.12',
        'wasi:http/outgoing-handler@0.2.12',
      ],
    }),
  )
  expect(info).toEqual({
    imports: [
      'wasi:cli/stdout@0.2.12',
      'wasi:clocks/wall-clock@0.2.12',
      'wasi:http/outgoing-handler@0.2.12',
      'wasi:http/types@0.2.12',
      'wasi:io/streams@0.2.12',
      'wasi:random/random@0.2.12',
    ],
    exports: ['wasi:http/incoming-handler@0.2.12'],
  })
})

test('accepts Wasm toolchain runtime imports without granting capabilities', () => {
  const imports = [
    'wasi:cli/environment@0.2.12',
    'wasi:cli/terminal-input@0.2.12',
    'wasi:cli/terminal-output@0.2.12',
    'wasi:cli/terminal-stdin@0.2.12',
    'wasi:cli/terminal-stdout@0.2.12',
    'wasi:cli/terminal-stderr@0.2.12',
    'wasi:filesystem/types@0.2.12',
    'wasi:filesystem/preopens@0.2.12',
    'wasi:sockets/network@0.2.12',
    'wasi:sockets/instance-network@0.2.12',
    'wasi:sockets/udp@0.2.12',
    'wasi:sockets/udp-create-socket@0.2.12',
    'wasi:sockets/tcp@0.2.12',
    'wasi:sockets/tcp-create-socket@0.2.12',
    'wasi:sockets/ip-name-lookup@0.2.12',
    'componentize-py:init/types',
  ]
  // Local type imports such as componentize-py's `symbols` grant no
  // capabilities and are not host interfaces.
  expect(validateWasmComponent(component({ imports, typeImports: ['symbols'] })).imports).toEqual([
    ...imports,
  ].sort())
})

test('rejects custom host and threading imports', () => {
  for (const name of [
    'local:custom/host@1.0.0',
    'wasi:threads/thread@0.2.12',
  ]) {
    expect(() => validateWasmComponent(component({ imports: [name] }))).toThrow(WasmComponentError)
    expect(() => validateWasmComponent(component({ imports: [name] }))).toThrow(/unsupported interface/)
  }
  // Environment is importable for reading, but the sidecar gives it only the
  // scoped runner config and secret placeholders, never the host environment.
  expect(validateWasmComponent(component({ imports: ['wasi:cli/environment@0.2.12'] })).imports).toEqual([
    'wasi:cli/environment@0.2.12',
  ])
})

test('requires an incoming-handler export and a component binary header', () => {
  expect(() => validateWasmComponent(component({ exports: [] }))).toThrow(/does not export the wasi:http\/incoming-handler/)
  expect(() => validateWasmComponent(component({ exports: ['wasi:http/types@0.2.12'] }))).toThrow(/does not export/)
  expect(() => validateWasmComponent(new Uint8Array(4))).toThrow(/too small/)
  expect(() => validateWasmComponent(component({ version: [0x01, 0x00, 0x00, 0x00] }))).toThrow(/not a WebAssembly component/)
  expect(() => inspectWasmComponent(new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 10, 5, 1])))
    .toThrow(/extends past end/)
})

test('resolves a single component, honours entrypoint paths, and rejects ambiguity', () => {
  const dir = tempDir()
  const bytes = component()
  writeFileSync(join(dir, 'handler.wasm'), bytes)
  writeFileSync(join(dir, 'handler.js'), 'export default 1')
  expect(resolveWasmComponent(dir)).toBe(join(dir, 'handler.wasm'))
  expect(resolveWasmComponent(dir, 'handler.wasm')).toBe(join(dir, 'handler.wasm'))
  expect(resolveWasmComponent(dir, 'dist/handler.wasm')).toBe(join(dir, 'handler.wasm'))
  expect(resolveWasmComponent(dir, ['./handler.wasm'])).toBe(join(dir, 'handler.wasm'))

  expect(() => resolveWasmComponent(dir, '../handler.wasm')).toThrow(/outside the build/)
  expect(() => resolveWasmComponent(dir, 'missing.wasm')).toThrow(/was not found in the build/)
  expect(() => resolveWasmComponent(dir, 'handler.js')).toThrow(/not a \.wasm component/)
  expect(() => resolveWasmComponent(dir, ['handler.wasm', 'extra.wasm'])).toThrow(/not an argv command/)

  writeFileSync(join(dir, 'second.wasm'), bytes)
  expect(() => resolveWasmComponent(dir)).toThrow(/multiple \.wasm components/)
  expect(resolveWasmComponent(dir, 'second.wasm')).toBe(join(dir, 'second.wasm'))
})

test('validateWasmBuild rejects a dist without components or with a core module', () => {
  const dir = tempDir()
  mkdirSync(join(dir, 'dist'))
  expect(() => validateWasmBuild(join(dir, 'dist'))).toThrow(/no \.wasm component in dist/)
  writeFileSync(join(dir, 'dist', 'handler.wasm'), component())
  const valid = validateWasmBuild(join(dir, 'dist'))
  expect(valid.path).toBe(join(dir, 'dist', 'handler.wasm'))
  expect(valid.info.exports).toContain('wasi:http/incoming-handler@0.2.12')

  writeFileSync(join(dir, 'dist', 'handler.wasm'), new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]))
  expect(() => validateWasmBuild(join(dir, 'dist'))).toThrow(/not a WebAssembly component/)
})
