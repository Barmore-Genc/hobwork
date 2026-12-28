import { expect, test } from 'vitest'
import { MAX_IDLE_TIMEOUT_MS, parseProjectConfig } from './config.ts'

test('reads runtime, mode, entrypoint and build settings with backward compatible defaults', () => {
  const old = parseProjectConfig('{ "routes": { "GET /a": { "handler": "src/a.ts" } }, "crons": { "x": { "schedule": "0 8 * * *", "handler": "src/x.ts" } } }')
  expect(old.runtime).toBe('vm')
  expect(old.mode).toBe('handler')
  expect(old.entrypoint).toBeUndefined()
  expect(old.scripts).toEqual({})

  const app = parseProjectConfig(
    JSON.stringify({
      runtime: 'container',
      mode: 'app',
      entrypoint: 'dist/server.js',
      port: 3000,
      health: '/healthz',
      scripts: { build: 'npm run build', test: 'npm test', bogus: 'x' },
    }),
  )
  expect(app).toMatchObject({
    runtime: 'container',
    mode: 'app',
    entrypoint: 'dist/server.js',
    port: 3000,
    health: '/healthz',
    scripts: { build: 'npm run build', test: 'npm test' },
  })

  // No handler entries and an entrypoint implies app mode; an argv entrypoint works too.
  expect(parseProjectConfig('{ "entrypoint": ["python3", "server.py"] }')).toMatchObject({
    mode: 'app',
    entrypoint: ['python3', 'server.py'],
  })
  // Handler entries keep handler mode even without an explicit mode.
  expect(parseProjectConfig('{ "entrypoint": ["python3", "server.py"], "webhooks": { "a": { "handler": "src/a.ts" } } }').mode).toBe('handler')
  expect(parseProjectConfig('{ "mode": "handler" }').mode).toBe('handler')
  const invalid = parseProjectConfig('{ "port": 0, "health": "no-slash", "entrypoint": "/abs" }')
  expect(invalid.port).toBeUndefined()
  expect(invalid.health).toBeUndefined()
  expect(invalid.entrypoint).toBeUndefined()
})

test('reads a hobwork.json with comments and trailing commas', () => {
  const config = parseProjectConfig('{\n  // Every hour.\n  "crons": { "a": { "schedule": "0 * * * *", "handler": "src/a.ts" } },\n  "idleTimeout": "5m",\n}')
  expect(config.crons).toEqual({ a: { schedule: '0 * * * *', handler: 'src/a.ts' } })
  expect(config.idleTimeoutMs).toBe(5 * 60_000)
})

test('reads requested resources', () => {
  expect(parseProjectConfig('{}').resources).toEqual({})
  expect(parseProjectConfig('{ "resources": { "runtime": { "memoryMb": 256 } } }').resources).toEqual({
    runtime: { memoryMb: 256 },
  })
})

test('reads host devices for container hobs and drops entries the host must not pass', () => {
  expect(parseProjectConfig('{}').devices).toEqual([])
  expect(
    parseProjectConfig(
      JSON.stringify({
        runtime: 'container',
        devices: [
          { host: '/dev/dri/renderD128' },
          { host: '/dev/models-render', container: '/dev/dri/renderD128' },
          { host: '/srv/data/disk.img' },
          { host: '/dev/sda' },
          { host: '/dev/dri/../mem' },
          { host: '/dev/null', container: 'render' },
          '/dev/null',
        ],
      }),
    ).devices,
  ).toEqual([{ host: '/dev/dri/renderD128' }, { host: '/dev/models-render', container: '/dev/dri/renderD128' }])
})

test('no other app may send requests to an app unless crossAppRequests lists it', () => {
  expect(parseProjectConfig('{}').crossAppRequests).toEqual([])
  expect(parseProjectConfig('{ "crossAppRequests": ["sleep"] }').crossAppRequests).toEqual(['sleep'])
})

test('clamps idleTimeout below the largest setTimeout delay', () => {
  expect(parseProjectConfig('{ "idleTimeout": "365d" }').idleTimeoutMs).toBe(MAX_IDLE_TIMEOUT_MS)
  expect(parseProjectConfig('{ "idleTimeout": "99999999999999999999ms" }').idleTimeoutMs).toBe(MAX_IDLE_TIMEOUT_MS)
})

test('reads static mounts, longest prefix first, and drops any that could serve something else', () => {
  expect(parseProjectConfig('{}').static).toEqual([])
  const mounts = parseProjectConfig(
    JSON.stringify({
      static: {
        '/photos': { dir: 'photos' },
        '/photos/shared': { dir: 'shared', public: true },
        '/api/files': { dir: 'x' },
        '/_hobwork/x': { dir: 'x' },
        '/theme': { dir: 'x' },
        '/up': { dir: '../etc' },
        '/.git': { dir: 'x' },
        'nope': { dir: 'x' },
      },
    }),
  ).static
  expect(mounts).toEqual([
    { prefix: '/photos/shared', dir: 'shared', public: true },
    { prefix: '/photos', dir: 'photos', public: false },
  ])
})

test('reads uploads with defaults, and drops any that could write elsewhere', () => {
  const config = parseProjectConfig(
    JSON.stringify({
      uploads: {
        inbox: { prefix: 'prints/inbox/', types: ['.3mf'] },
        big: { prefix: 'big/', maxBytes: 5 * 1024 ** 3 },
        up: { prefix: '../etc/' },
        bare: { prefix: 'inbox' },
      },
    }),
  )
  expect(config.uploads).toEqual({
    inbox: { prefix: 'prints/inbox/', maxBytes: 100 * 1024 * 1024, types: ['.3mf'] },
    big: { prefix: 'big/', maxBytes: 1024 ** 3, types: [] },
  })
  expect(parseProjectConfig('{}').uploads).toEqual({})
})
