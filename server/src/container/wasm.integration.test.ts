import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { Podman } from './podman.ts'
import { containerImages, ensureContainerImage } from './images.ts'
import { caBundle, leafCertificate } from './ca.ts'
import { createProject } from '../projects.ts'
import { repoPath } from '../host.ts'
import { seedMain, type Files } from '../test-project.ts'
import { createTestHost } from '../test-host.ts'
import { createPodmanBuildBackend } from '../pipeline/podman-backend.ts'
import { runPipeline } from '../pipeline/runner.ts'
import { createSecretStore, type Actor } from '../secrets.ts'
import { recordVersion } from '../versions.ts'
import { createRuntime, type InvokeInput, type InvokeOutcome } from '../runtime/runtime.ts'
import { queryLogs } from '../runtime/logs.ts'
import { createWasmRuntimeBackend, locateWasmRuntimeBinary } from '../runtime/wasm-backend.ts'

// Real Wasm builds and invocations for Rust, Go/TinyGo and Python/componentize-py.
// Requires rootless Podman, the pinned builder image and a built Wasm sidecar.
const enabled = process.env.HOBWORK_PODMAN_TESTS === '1'
const sidecar = (() => {
  try {
    return locateWasmRuntimeBinary()
  } catch {
    return undefined
  }
})()
const FIXTURE_ROOT = join(import.meta.dirname, 'fixtures/wasm')
const WIT_ROOT = resolve(import.meta.dirname, '../../../packages/sdk/wit')
const HOST_ACTOR: Actor = { kind: 'host' }
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-wasm-lang-'))
  dirs.push(dir)
  return dir
}

function collectFiles(root: string, prefix = ''): Files {
  const out: Files = {}
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) Object.assign(out, collectFiles(root, path))
    else if (entry.isFile()) out[path] = readFileSync(join(root, path), 'utf8')
  }
  return out
}

function fixtureFiles(language: string): Files {
  const files = collectFiles(join(FIXTURE_ROOT, language))
  for (const [path, content] of Object.entries(collectFiles(WIT_ROOT))) {
    files[`wit/${path}`] = content
  }
  return files
}

function b64(value: string): string {
  return Buffer.from(value).toString('base64')
}

type Fixture = {
  language: string
  handler: string
  project: string
}

const FIXTURES: Fixture[] = [
  { language: 'rust', handler: 'src/lib.rs', project: 'wasmrust' },
  { language: 'go', handler: 'main.go', project: 'wasmgo' },
  { language: 'python', handler: 'app.py', project: 'wasmpython' },
]

describe.runIf(enabled)('rootless Podman Wasm language builds', { timeout: 600_000 }, () => {
  const podman = new Podman()
  const images = containerImages()
  const closers: (() => Promise<void>)[] = []

  beforeAll(async () => {
    await podman.ensureAvailable()
    await ensureContainerImage(podman, 'guard', images.guard)
    await ensureContainerImage(podman, 'builder', images.builder)
  })

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  async function listen(server: ReturnType<typeof createHttpServer>): Promise<number> {
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    closers.push(() => new Promise<void>((res) => server.close(() => res())))
    return (server.address() as { port: number }).port
  }

  for (const fixture of FIXTURES) {
    test(`builds and runs the ${fixture.language} Wasm fixture through the prompt pipeline and sidecar`, async (context) => {
      if (!sidecar) return context.skip()
      const host = createTestHost()
      let runtime: ReturnType<typeof createRuntime> | undefined
      let wasmBackend: ReturnType<typeof createWasmRuntimeBackend> | undefined
      let buildBackend: ReturnType<typeof createPodmanBuildBackend> | undefined
      try {
        const { caCert } = await caBundle()
        const leaf = await leafCertificate('secret.test')
        const seen: string[] = []
        const secureOrigin = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
          seen.push(req.headers.authorization ?? '')
          const authorized = req.headers.authorization === 'Bearer real-secret-value'
          res.writeHead(authorized ? 200 : 401, { 'content-type': 'text/plain' })
          res.end(authorized ? 'authorized' : 'denied')
        })
        const securePort = await listen(secureOrigin as unknown as ReturnType<typeof createHttpServer>)
        const plainOrigin = createHttpServer((_req, res) => {
          res.writeHead(200)
          res.end('plain')
        })
        const plainPort = await listen(plainOrigin)

        await createProject(host, fixture.project)
        const secrets = createSecretStore(host, randomBytes(32))
        const secret = secrets.create(
          { name: 'API', value: 'real-secret-value', hosts: ['secret.test'] },
          HOST_ACTOR,
        )
        secrets.assign(fixture.project, secret.id, 'API_KEY', HOST_ACTOR)

        const commit = await seedMain(host, fixture.project, fixtureFiles(fixture.language))
        buildBackend = createPodmanBuildBackend({ podman, tmpBase: join(tempDir(), 'builds') })
        const run = await runPipeline(
          host,
          { backend: buildBackend, stepTimeoutMs: 240_000 },
          {
            project: fixture.project,
            gitDir: repoPath(host, fixture.project),
            commit,
            runtime: 'wasm',
          },
        )
        if (run.status !== 'passed') {
          const detail = run.steps
            .map((step) => `${step.name} (${step.status}):\n${step.output}`)
            .join('\n\n')
          throw new Error(`Pipeline failed at ${run.failedStep}:\n${detail}`)
        }
        for (const step of ['test', 'build']) {
          expect(run.steps.find((item) => item.name === step)?.status).not.toBe('skipped')
        }

        const { id: projectId } = host.db
          .prepare('SELECT id FROM projects WHERE name = ?')
          .get(fixture.project) as { id: number }
        const version = recordVersion(host, { projectId, commit, summary: 'Wasm fixture' }).number
        wasmBackend = createWasmRuntimeBackend({
          binary: sidecar,
          tmpBase: join(tempDir(), 'sidecar'),
          resolve: async () => ['127.0.0.1'],
          checkAddress: () => true,
          extraCa: caCert,
          cpuMs: 60_000,
        })
        runtime = createRuntime(host, {
          runtimeBackends: { wasm: wasmBackend },
          buildBackend,
          secrets,
          readyTimeoutMs: 30_000,
          invocationTimeoutMs: 20_000,
        })
        await runtime.deploy({ project: fixture.project, version, commit, reason: 'merge' })

        const invoke = (params: Record<string, string>, extra: Partial<InvokeInput> = {}) =>
          runtime!.invoke(fixture.project, {
            kind: 'route',
            name: 'GET /test',
            manual: true,
            params,
            ...extra,
          })
        const responseBody = (outcome: InvokeOutcome): any => {
          if (!outcome.ok) throw new Error(`${outcome.error.name}: ${outcome.error.message}`)
          return JSON.parse(Buffer.from(outcome.response.body, 'base64').toString('utf8'))
        }

        const json = await invoke(
          { kind: 'json', x: 'y' },
          {
            request: {
              method: 'POST',
              url: 'http://localhost/test?x=1',
              headers: [],
              body: b64('hello'),
            },
          },
        )
        expect(json.ok).toBe(true)
        expect(responseBody(json)).toEqual({
          language: fixture.language,
          handler: fixture.handler,
          method: 'POST',
          path: '/test',
          body: 'hello',
          params: { kind: 'json', x: 'y' },
          secret: expect.stringMatching(/^GONDOLIN_SECRET_/),
          real: false,
        })

        const logged = await invoke({ kind: 'log' })
        expect(logged.ok).toBe(true)
        expect(responseBody(logged)).toEqual({ logged: true, status: 204 })
        expect(
          queryLogs(host, { project: fixture.project, invocationId: logged.invocationId, limit: 10 }).map(
            (line) => line.message,
          ),
        ).toContain(`${fixture.language} log ${logged.invocationId}`)

        const fetched = await invoke({
          kind: 'fetch',
          url: `https://secret.test:${securePort}/api`,
          auth: '1',
        })
        expect(responseBody(fetched)).toEqual({
          language: fixture.language,
          status: 200,
          body: 'authorized',
        })
        expect(seen).toEqual(['Bearer real-secret-value'])

        const insecure = await invoke({
          kind: 'fetch',
          url: `http://secret.test:${plainPort}/api`,
          auth: '1',
        })
        expect(responseBody(insecure)).toMatchObject({ language: fixture.language, status: 403 })
        expect(responseBody(insecure).body).toContain('only sends API_KEY over https')

        const refused = await invoke({ kind: 'fetch', url: 'http://blocked.test/api' })
        expect(responseBody(refused)).toMatchObject({ language: fixture.language, status: 403 })
        expect(responseBody(refused).body).toContain('not in the egress allowlist')

        const policyLogs = queryLogs(host, { project: fixture.project, limit: 100 })
        expect(
          policyLogs.some((line) => line.event === 'secret' && line.message.includes('secret.test')),
        ).toBe(true)
        expect(
          policyLogs.some(
            (line) => line.event === 'egress-blocked' && line.message.includes('blocked.test'),
          ),
        ).toBe(true)

        const failed = await invoke({ kind: 'error' })
        expect(failed.ok).toBe(false)
        if (!failed.ok) expect(failed.error.message).toContain(`${fixture.language} fixture exploded`)

        const printed = await invoke({ kind: 'stdout' })
        expect(responseBody(printed)).toEqual({ printed: true })
        await vi.waitFor(
          () => {
            const messages = queryLogs(host, { project: fixture.project, limit: 200 }).map(
              (line) => line.message,
            )
            expect(messages).toContain(`${fixture.language} fixture stdout`)
          },
          { timeout: 10_000 },
        )

        // Handler mode keeps one component instance per sidecar, so module state persists.
        expect(responseBody(await invoke({ kind: 'count' }))).toEqual({ count: 1 })
        expect(responseBody(await invoke({ kind: 'count' }))).toEqual({ count: 2 })

        await runtime.stop()
        runtime = undefined
      } finally {
        await runtime?.stop().catch(() => undefined)
        await wasmBackend?.stopAll().catch(() => undefined)
        await buildBackend?.stopAll().catch(() => undefined)
        host.dispose()
      }
    }, 300_000)
  }
})
