import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { testComponent } from '../test-wasm.ts'
import { RuntimeUnavailable } from './backend.ts'
import { createWasmRuntimeBackend, locateWasmRuntimeBinary } from './wasm-backend.ts'
import { WasmComponentError } from './wasm-component.ts'

const dirs: string[] = []
const originalRuntime = process.env.HOBWORK_WASM_RUNTIME

afterEach(() => {
  if (originalRuntime === undefined) delete process.env.HOBWORK_WASM_RUNTIME
  else process.env.HOBWORK_WASM_RUNTIME = originalRuntime
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hobwork-wasm-backend-'))
  dirs.push(dir)
  return dir
}

test('locates the sidecar from an explicit path or HOBWORK_WASM_RUNTIME and explains when it is missing', () => {
  const dir = tempDir()
  const binary = join(dir, 'hobwork-wasm-runtime')
  writeFileSync(binary, '#!/bin/sh\n')
  chmodSync(binary, 0o755)
  expect(locateWasmRuntimeBinary(binary)).toBe(binary)

  const missing = join(dir, 'missing-sidecar')
  expect(() => locateWasmRuntimeBinary(missing)).toThrow(RuntimeUnavailable)
  expect(() => locateWasmRuntimeBinary(missing)).toThrow(/HOBWORK_WASM_RUNTIME/)

  process.env.HOBWORK_WASM_RUNTIME = binary
  expect(locateWasmRuntimeBinary()).toBe(binary)
  process.env.HOBWORK_WASM_RUNTIME = missing
  expect(() => locateWasmRuntimeBinary()).toThrow(new RegExp(missing.replaceAll('/', '\\/')))

  const notExecutable = join(dir, 'plain-file')
  writeFileSync(notExecutable, 'x')
  expect(() => locateWasmRuntimeBinary(notExecutable)).toThrow(/not executable/)
})

function spec(buildDir: string) {
  return {
    project: 'filament',
    version: 1,
    config: {
      runtime: 'wasm' as const,
      mode: 'handler' as const,
      scripts: {},
      routes: { 'GET /x': { handler: 'src/x.ts' } },
      crons: {},
      webhooks: {},
      triggers: {},
      egress: [],
      browser: { sites: [] },
      csp: {},
      crossAppRequests: [],
      static: [],
      uploads: {},
      idleTimeoutMs: 60_000,
      resources: {},
      intents: [],
      share: [],
      appLinks: { exclude: [] },
    },
    commit: 'a'.repeat(40),
    buildDir,
    port: 8080,
    token: 'tok',
    label: 'test',
    egress: [],
    secrets: {},
    resources: { memoryMb: 128, cpus: 1 },
    env: {},
    internal: async () => new Response(null, { status: 204 }),
    onOutput: () => {},
  }
}

test('reports a missing sidecar before touching the build', async () => {
  const backend = createWasmRuntimeBackend({ binary: '/does/not/exist/hobwork-wasm-runtime' })
  const dir = tempDir()
  await expect(backend.start(spec(dir))).rejects.toThrow(/Wasm runtime sidecar at \/does\/not\/exist/)
  await expect(backend.start(spec(dir))).rejects.toBeInstanceOf(RuntimeUnavailable)
})

test('rejects a build without a valid component before spawning a sidecar', async () => {
  const dir = tempDir()
  const backend = createWasmRuntimeBackend({ binary: process.execPath })
  await expect(backend.start(spec(dir))).rejects.toThrow(/no \.wasm component in dist/)
  await expect(backend.start(spec(dir))).rejects.toBeInstanceOf(WasmComponentError)

  writeFileSync(join(dir, 'handler.wasm'), testComponent({ imports: ['wasi:sockets/network@0.2.12'] }))
  await expect(backend.start(spec(dir))).rejects.toThrow(/unsupported interface "wasi:sockets\/network@0.2.12"/)
})

test('reports a sidecar that exits during component startup before it is ready', async (context) => {
  let sidecar: string | undefined
  try {
    sidecar = locateWasmRuntimeBinary()
  } catch {
    sidecar = undefined
  }
  if (!sidecar) return context.skip()
  const dir = tempDir()
  const tmpBase = tempDir()
  // Synthetic component bytes pass the host name check but are not valid enough
  // for Wasmtime to load, so the sidecar exits before opening its socket. The
  // runtime's ready wait turns this into a failed deploy and auto-revert.
  writeFileSync(join(dir, 'handler.wasm'), testComponent())
  const backend = createWasmRuntimeBackend({ binary: sidecar, tmpBase })
  const handle = await backend.start(spec(dir))
  const result = (await handle.exited) as { exitCode?: number }
  expect(result.exitCode).not.toBe(0)
  await handle.stop()
  await backend.stopAll()
  expect(readdirSync(tmpBase)).toEqual([])
})
