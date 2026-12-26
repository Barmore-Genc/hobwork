import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuilder } from 'vite'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { handlerEntries, hobworkViteConfig } from '../src/vite.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-vite-'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function write(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

test('takes the handlers from a hobwork.json with comments', () => {
  write({
    'hobwork.json': `{
  // Answers the dashboard.
  "routes": { "GET /greeting": { "handler": "./src/greeting-route.ts" } },
  "crons": { "tick": { "schedule": "* * * * *", "handler": "src/jobs/tick.mts", }, },
}`,
  })
  expect(handlerEntries(dir)).toEqual({ 'src/greeting-route': './src/greeting-route.ts', 'src/jobs/tick': 'src/jobs/tick.mts' })
})

test('a Wasm build uses one work dir however many times Vite loads the config', () => {
  write({ 'hobwork.json': JSON.stringify({ runtime: 'wasm' }) })
  const first = hobworkViteConfig(dir)
  const second = hobworkViteConfig(dir)
  expect(first.environments?.handlers?.build?.outDir).toBeDefined()
  expect(first.environments?.handlers?.build?.outDir).toBe(second.environments?.handlers?.build?.outDir)
})

test('builds the dashboard and each handler', async () => {
  write({
    'hobwork.json': '{\n  // Greets.\n  "routes": { "GET /greeting": { "handler": "src/greeting-route.ts" } },\n}\n',
    'src/greeting-route.ts': "const greeting: string = 'hello'\nexport default () => ({ greeting })\n",
    'index.html': '<!doctype html><div id="root"></div><script type="module" src="/ui/main.ts"></script>',
    'ui/main.ts': "document.getElementById('root')!.textContent = 'hi'\n",
  })
  const builder = await createBuilder({ ...hobworkViteConfig(dir), root: dir, configFile: false, logLevel: 'silent' })
  await builder.buildApp()

  expect(existsSync(join(dir, 'dist/index.html'))).toBe(true)
  const handler = await import(join(dir, 'dist/handlers/src/greeting-route.js'))
  expect(handler.default()).toEqual({ greeting: 'hello' })
})

test('builds only the handlers when the hob has no index.html', async () => {
  write({
    'hobwork.json': '{ "routes": { "GET /greeting": { "handler": "src/greeting-route.ts" } } }\n',
    'src/greeting-route.ts': "export default () => ({ greeting: 'hello' })\n",
    // Left from a build before the UI was removed.
    'dist/index.html': '<!doctype html>',
  })
  const builder = await createBuilder({ ...hobworkViteConfig(dir), root: dir, configFile: false, logLevel: 'silent' })
  await builder.buildApp()

  expect(existsSync(join(dir, 'dist/index.html'))).toBe(false)
  const handler = await import(join(dir, 'dist/handlers/src/greeting-route.js'))
  expect(handler.default()).toEqual({ greeting: 'hello' })
})


// ComponentizeJS builds can take several seconds when the workspace test suite
// runs packages in parallel, so these two tests get a larger timeout.
test('runtime wasm builds the dashboard and a wasi:http component into dist/handler.wasm', { timeout: 30_000 }, async () => {
  write({
    'hobwork.json': JSON.stringify({
      runtime: 'wasm',
      routes: { 'GET /hello': { handler: 'src/hello.ts' } },
    }),
    'src/hello.ts': "export default async () => ({ greeting: 'hello' })\n",
    'index.html': '<!doctype html><div id="root"></div><script type="module" src="/ui/main.ts"></script>',
    'ui/main.ts': "document.getElementById('root')!.textContent = 'hi'\n",
  })
  const builder = await createBuilder({ ...hobworkViteConfig(dir), root: dir, configFile: false, logLevel: 'silent' })
  await builder.buildApp()
  expect(existsSync(join(dir, 'dist/index.html'))).toBe(true)
  const wasm = readFileSync(join(dir, 'dist/handler.wasm'))
  expect([...wasm.subarray(0, 8)]).toEqual([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0])
  expect(wasm.includes(Buffer.from('wasi:http/incoming-handler@0.2.12'))).toBe(true)
  expect(existsSync(join(dir, 'dist/handlers'))).toBe(false)
})

test('a Wasm build explains that ComponentizeJS evaluates module top level', { timeout: 30_000 }, async () => {
  write({
    'hobwork.json': JSON.stringify({ runtime: 'wasm', routes: { 'GET /bad': { handler: 'src/bad.ts' } } }),
    'src/bad.ts': "throw new Error('top level side effect')\nexport default () => ({})\n",
  })
  const builder = await createBuilder({ ...hobworkViteConfig(dir), root: dir, configFile: false, logLevel: 'silent' })
  await expect(builder.buildApp()).rejects.toThrow(/ComponentizeJS evaluates module top level at build time \(Wizer\)/)
})
