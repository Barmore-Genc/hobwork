import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'
import { checkViteConfig, validateHobworkJson, VITE_CONFIG } from './validate.ts'
import { cpuQuota } from '../sandbox/cpu-quota.ts'
import { resourceLimits } from '../sandbox/budget.ts'

const OLD_VITE_CONFIG = "const config = JSON.parse(readFileSync('hobwork.json', 'utf8')) as HobworkJson\n"
const JSONC = '{\n  // Greets.\n  "routes": { "GET /greeting": { "handler": "src/greeting-route.ts" }, },\n}\n'

test('accepts comments and trailing commas', () => {
  expect(validateHobworkJson(JSONC)).toEqual([])
})

test('validates the parsed value against the schema', () => {
  expect(validateHobworkJson('{\n  // Nightly.\n  "crons": { "a": { "handler": "src/a.ts" } },\n}')).toEqual([
    "/crons/a: must have required property 'schedule'",
  ])
})

test('checks that cron time zones exist', () => {
  expect(validateHobworkJson('{ "crons": { "a": { "schedule": "0 8 * * *", "timeZone": "Europe/Istanbul", "handler": "src/a.ts" } } }')).toEqual([])
  expect(validateHobworkJson('{ "crons": { "a": { "schedule": "0 8 * * *", "timeZone": "person", "handler": "src/a.ts" } } }')).toEqual([])
  expect(validateHobworkJson('{ "crons": { "a": { "schedule": "0 8 * * *", "timeZone": "Mars/Olympus", "handler": "src/a.ts" } } }')).toEqual([
    '/crons/a/timeZone: "Mars/Olympus" is not a known time zone, such as "Europe/Istanbul"',
  ])
})

test('validates resources', () => {
  expect(validateHobworkJson('{ "resources": { "runtime": { "memoryMb": 256, "cpus": 1 }, "workspace": {} } }')).toEqual([])
  expect(validateHobworkJson('{ "resources": { "runtime": { "memoryMb": 64, "cpus": 8 } } }')).toEqual([])
  expect(validateHobworkJson('{ "resources": { "runtime": { "cpus": 0.05 } } }')).toEqual([
    '/resources/runtime/cpus: must be >= 0.1',
  ])
  expect(validateHobworkJson('{ "resources": { "runtime": { "cpus": 16 } } }')).toEqual([
    '/resources/runtime/cpus: must be <= 8',
  ])
  expect(validateHobworkJson('{ "resources": { "runtime": { "memoryMb": 12 } } }')).toEqual([
    '/resources/runtime/memoryMb: must be >= 64',
  ])
  expect(validateHobworkJson('{ "resources": { "runtime": { "memoryMb": 16384 } } }')).toEqual([
    '/resources/runtime/memoryMb: must be <= 8192',
  ])
  expect(validateHobworkJson('{ "resources": { "build": {} } }')).toEqual([
    '/resources: must NOT have additional properties ("build")',
  ])
})

test('validates host devices', () => {
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/dri/renderD128" }] }')).toEqual([])
  expect(
    validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/models-render", "container": "/dev/dri/renderD128" }] }'),
  ).toEqual([])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [] }')).toEqual([])
  expect(validateHobworkJson('{ "runtime": "vm", "devices": [] }')).toEqual([])
  const needsContainer = (name: string) =>
    `/devices: only container hobs can request host devices, and this hob uses the "${name}" runtime. Set "runtime": "container" or remove devices`
  expect(validateHobworkJson('{ "devices": [{ "host": "/dev/dri/renderD128" }] }')).toEqual([needsContainer('vm')])
  expect(validateHobworkJson('{ "runtime": "vm", "devices": [{ "host": "/dev/dri/renderD128" }] }')).toEqual([needsContainer('vm')])
  expect(validateHobworkJson('{ "runtime": "wasm", "devices": [{ "host": "/dev/dri/renderD128" }] }')).toEqual([needsContainer('wasm')])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/sda" }] }')).toEqual([
    '/devices/0: "/dev/sda" is a disk or block device, which a container hob cannot request',
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/kvm" }] }')).toEqual([
    '/devices/0: "/dev/kvm" is a host kernel interface, which a container hob cannot request',
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/null", "container": "/dev/mem" }] }')).toEqual([
    '/devices/0/container: "/dev/mem" is a host memory or kernel device, which a container hob cannot request',
  ])
  expect(validateHobworkJson('{ "runtime": "container", "resources": { "runtime": { "devices": [{ "host": "/dev/null" }] } } }')).toEqual([
    '/resources/runtime: must NOT have additional properties ("devices")',
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "/dev/dri/by-path/pci-0000:12:00.0-render" }] }')).toEqual([
    expect.stringContaining('/devices/0/host: must match pattern'),
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{ "host": "renderD128" }] }')).toEqual([
    expect.stringContaining('/devices/0/host: must match pattern'),
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": [{}] }')).toEqual([
    expect.stringContaining("/devices/0: must have required property 'host'"),
  ])
  expect(validateHobworkJson('{ "runtime": "container", "devices": ["/dev/dri/renderD128"] }')).toEqual([
    expect.stringContaining('/devices/0: must be object'),
  ])
})

test('the schema resource limits match the host limits', () => {
  const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../packages/sdk/hobwork.schema.json'), 'utf8'))
  expect(schema.definitions.vmResources.properties).toEqual({
    memoryMb: { type: 'integer', minimum: resourceLimits.memoryMb.min, maximum: resourceLimits.memoryMb.max },
    cpus: { type: 'number', minimum: resourceLimits.cpus.min, maximum: resourceLimits.cpus.max },
  })
})

test('a share of a core is only valid where the host can share CPU with a VM', () => {
  const quota = cpuQuota()
  const json = '{ "resources": { "runtime": { "cpus": 0.1 } } }'
  if (quota.mode === 'cgroup') {
    expect(validateHobworkJson(json)).toEqual([])
  } else {
    expect(validateHobworkJson(json)).toEqual([
      `/resources/runtime/cpus: this host cannot limit a VM to 0.1 vCPUs, because ${quota.reason}. Ask for a whole number of vCPUs, at least 1.`,
    ])
  }
  expect(validateHobworkJson('{ "runtime": "wasm", "resources": { "runtime": { "cpus": 0.1 } } }')).toEqual([])
  expect(validateHobworkJson('{ "runtime": "wasm", "resources": { "runtime": { "cpus": 1 } } }')).toEqual([])
  expect(validateHobworkJson('{ "runtime": "wasm", "resources": { "runtime": { "cpus": 2 } } }')).toEqual([
    '/resources/runtime/cpus: a Wasm guest can use at most 1 vCPU',
  ])
})

test('accepts runtime fields and rejects conflicting modes clearly', () => {
  expect(validateHobworkJson('{ "runtime": "vm", "mode": "app", "entrypoint": "dist/server.js", "port": 3000, "health": "/healthz", "scripts": { "build": "make" } }')).toEqual([])
  expect(validateHobworkJson('{ "runtime": "container" }')).toEqual([])
  expect(validateHobworkJson('{ "runtime": "wasm" }')).toEqual([])
  expect(validateHobworkJson('{ "mode": "app", "entrypoint": "dist/server.js", "webhooks": { "a": { "handler": "src/a.ts" } } }')).toEqual([
    '/mode: app mode cannot declare handler entries in routes, crons, webhooks or triggers',
  ])
})

test('reports where hobwork.json cannot be parsed', () => {
  expect(validateHobworkJson('{\n  "egress": ["a.example.com" "b.example.com"]\n}')).toEqual([
    'hobwork.json cannot be parsed: Comma expected at line 2 column 30',
  ])
})


test('asks old projects to switch vite.config.ts when hobwork.json has comments', () => {
  expect(checkViteConfig(JSONC, OLD_VITE_CONFIG)).toContain(VITE_CONFIG)
  expect(checkViteConfig('{ "routes": {} }', OLD_VITE_CONFIG)).toBeUndefined()
  expect(checkViteConfig(JSONC, VITE_CONFIG)).toBeUndefined()
  expect(checkViteConfig(JSONC, undefined)).toBeUndefined()
})

test('the replacement is the template vite.config.ts', () => {
  expect(readFileSync(resolve(import.meta.dirname, '../../../templates/project/vite.config.ts'), 'utf8')).toBe(VITE_CONFIG)
})

test('names the event a device trigger capability takes', () => {
  const config = { triggers: { t: { device: { capability: 'focus', event: 'action' }, handler: 'src/t.ts' } } }
  expect(validateHobworkJson(JSON.stringify(config))).toEqual(['/triggers/t/device/event: must be equal to constant ("changed")'])
})

test('the widget and intents must name routes hobwork.json declares', () => {
  const routes = { 'GET /widget': { handler: 'src/w.ts' }, 'POST /dryer/:id/start': { handler: 'src/d.ts' } }
  const ok = {
    routes,
    widget: { route: '/widget' },
    intents: [
      { id: 'start-dryer', title: 'Start the dryer timer', route: '/dryer/1/start', parameters: [{ id: 'hours', title: 'Hours', type: 'number' }] },
      { id: 'scan', title: 'Open Scan', open: '/scan' },
    ],
  }
  expect(validateHobworkJson(JSON.stringify(ok))).toEqual([])
  const bad = {
    routes,
    widget: { route: '/now' },
    intents: [
      { id: 'a', title: 'A', route: '/dryer/1/start', method: 'GET' },
      { id: 'a', title: 'B', open: '/b' },
    ],
  }
  expect(validateHobworkJson(JSON.stringify(bad))).toEqual([
    '/widget/route: no "GET" route in routes matches /now',
    '/intents/0/route: no "GET" route in routes matches /dryer/1/start',
    '/intents/1/id: "a" is used twice',
  ])
})

test('an intent needs a route or open', () => {
  expect(validateHobworkJson(JSON.stringify({ intents: [{ id: 'a', title: 'A' }] }))).not.toEqual([])
})

test('share targets must name a POST route and an upload hobwork.json declares', () => {
  const routes = { 'POST /share': { handler: 'src/share.ts' } }
  const uploads = { inbox: { prefix: 'inbox/', types: ['.3mf', 'image/*'] } }
  const ok = {
    routes,
    uploads,
    share: [
      { id: 'queue', title: 'Add to the queue', accepts: { urls: true, files: ['model/3mf', '.3mf'] }, upload: 'inbox', route: '/share' },
      { id: 'note', title: 'Note', accepts: { text: true }, route: '/share' },
    ],
    appLinks: { include: ['/spool/*', '/bin/?'], exclude: ['/print/*'] },
  }
  expect(validateHobworkJson(JSON.stringify(ok))).toEqual([])
  const bad = {
    routes,
    uploads,
    share: [
      { id: 'a', title: 'A', accepts: { files: ['.3mf'] }, route: '/other' },
      { id: 'a', title: 'B', accepts: { urls: true }, upload: 'photos', route: '/share' },
    ],
  }
  expect(validateHobworkJson(JSON.stringify(bad))).toEqual([
    '/share/0/route: no "POST" route in routes matches /other',
    '/share/0: a target that accepts files needs upload',
    '/share/1/id: "a" is used twice',
    '/share/1/upload: there is no upload "photos" in uploads',
  ])
})
