import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createProject, DEFAULT_BRANCH } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { seedMain } from '../test-project.ts'
import { git } from '../git.ts'
import { repoPath } from '../host.ts'
import { fakePodmanRunner } from '../container/test-podman.ts'
import { Podman, cpuShares } from '../container/podman.ts'
import { fakeCgroupIo } from '../sandbox/test-cgroup.ts'
import { createPodmanBuildBackend, workspaceBuildCommands } from './podman-backend.ts'
import { combinePipelineBackends } from './backend.ts'

const IMAGES = ['hobwork-builder:latest', 'hobwork-guard:latest', 'hobwork-runtime:latest']
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-pb-'))
  dirs.push(dir)
  return dir
}

function envMap(args: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env' && args[i + 1]) {
      const value = args[i + 1]!
      const eq = value.indexOf('=')
      out[value.slice(0, eq)] = value.slice(eq + 1)
    }
  }
  return out
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let host: ReturnType<typeof createTestHost>

beforeEach(async () => {
  host = createTestHost()
  await createProject(host, 'filament')
})

test('starts a fresh builder pod with guard, checkout mount, egress isolation and pnpm protections', async () => {
  const fake = fakePodmanRunner({ images: IMAGES })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: tempDir() })
  const checkout = tempDir()
  const vm = await backend.start({ dir: checkout, project: 'filament', kind: 'pipeline', runtime: 'container', language: 'node' })

  expect(fake.calls.find((call) => call.args[0] === 'pod' && call.args[1] === 'create')?.args).toEqual(
    expect.arrayContaining(['--network', 'none', '--share', 'net']),
  )
  const guard = fake.findRun((args) => args.includes('/opt/hobwork/guard/main.ts'))
  expect(guard?.args).toContain('--read-only')
  expect(guard?.args).toContain('--cap-drop=ALL')
  expect(guard?.args).toContain('--security-opt=no-new-privileges')

  const builder = fake.findRun((args) => args.includes('hobwork-builder:latest'))
  expect(builder).toBeDefined()
  expect(builder!.args).toContain('--pod')
  expect(builder!.args).toContain('--read-only')
  expect(builder!.args).toContain('--cap-drop=ALL')
  expect(builder!.args).toContain('--security-opt=no-new-privileges')
  expect(builder!.args).toContain('--memory=1536M')
  expect(builder!.args).toContain('--cpu-shares=5220')
  expect(builder!.args.some((arg) => arg.includes(`${checkout}:/workspace:rw`))).toBe(true)
  expect(builder!.args.some((arg) => arg.includes(':/opt/hobwork/icons:ro'))).toBe(true)
  expect(builder!.args.some((arg) => arg.includes(':/opt/hobwork/cli:ro'))).toBe(true)
  expect(builder!.args.some((arg) => arg.includes(':/etc/resolv.conf:ro'))).toBe(true)
  const env = envMap(builder!.args)
  expect(env.CI).toBe('true')
  expect(env.pnpm_config_minimum_release_age).toBe('4320')
  expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128')
  expect(env.HOME).toBe('/tmp/home')
  expect(env.PATH?.split(':')[0]).toBe('/opt/hobwork/cli/bin')
  expect(vm.iconsCommand).toBe('node /opt/hobwork/icons/main.ts')

  await vm.stop()
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)
})

test('exec streams output, maps cwd inside the checkout and enforces timeouts', async () => {
  const commands: string[] = []
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (args, options) => {
      expect(args.slice(-3)).toEqual(['/bin/sh', '-c', args.at(-1)])
      const command = args.at(-1)!
      commands.push(`${args[2]} ${command}`)
      options.onOutput?.({ stream: 'stdout', text: `running ${command}\n` })
      options.onOutput?.({ stream: 'stderr', text: 'warned\n' })
      return Promise.resolve({ exitCode: command === 'false' ? 1 : 0, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: tempDir(), stepTimeoutMs: 30 })
  const vm = await backend.start({ dir: tempDir(), project: 'filament', runtime: 'container', language: 'node' })
  const streamed: string[] = []
  const ok = await vm.exec('pnpm run test', {
    cwd: './packages/app',
    timeoutMs: 5000,
    onOutput: (stream, chunk) => streamed.push(`${stream}:${chunk}`),
  })
  expect(ok.exitCode).toBe(0)
  expect(streamed).toEqual(['stdout:running pnpm run test\n', 'stderr:warned\n'])
  expect(commands).toEqual(['/workspace/packages/app pnpm run test'])

  const failed = await vm.exec('false', { cwd: '.', timeoutMs: 5000 })
  expect(failed).toEqual({ exitCode: 1, stdout: 'running false\n', stderr: 'warned\n' })

  // A step that never finishes is killed by removing the builder container.
  const hanging = fakePodmanRunner({
    images: IMAGES,
    onExec: () => new Promise(() => {}),
  })
  const hangingBackend = createPodmanBuildBackend({ runner: hanging.runner, tmpBase: tempDir(), stepTimeoutMs: 20 })
  const hangingVm = await hangingBackend.start({ dir: tempDir(), project: 'filament', runtime: 'container' })
  const timedOut = await hangingVm.exec('sleep 99', { cwd: '.', timeoutMs: 20 })
  expect(timedOut.exitCode).toBe(124)
  expect(
    hanging.calls.some(
      (call) => call.args[0] === 'rm' && call.args.some((arg) => arg.startsWith('hobwork-build-filament-')),
    ),
  ).toBe(true)
  await hangingVm.stop()
  await vm.stop()
})

test('rejects starting a VM build with a clear error and reports missing images', async () => {
  const missing = fakePodmanRunner({ images: [] })
  const backend = createPodmanBuildBackend({ runner: missing.runner, tmpBase: tempDir() })
  await expect(backend.start({ dir: tempDir(), project: 'filament', runtime: 'vm' })).rejects.toThrow(/Gondolin pipeline VMs/)
  await expect(backend.start({ dir: tempDir(), project: 'filament', runtime: 'container' })).rejects.toThrow(
    /images\/container\/build\.sh/,
  )
})

test('container-image artifacts build from the committed Containerfile in a restricted build pod', async () => {
  const containerfile = 'FROM scratch\nCOPY index.txt /index.txt\n'
  await seedMain(host, 'filament', {
    'package.json': JSON.stringify({ name: 'fake', private: true, scripts: { test: 'true', build: 'true', typecheck: 'true', lint: 'true' } }),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
    Containerfile: containerfile,
    'dist/index.txt': 'hello\n',
  })
  const gitDir = repoPath(host, 'filament')
  const commit = (await git(['--git-dir', gitDir, 'rev-parse', DEFAULT_BRANCH])).trim()
  const checkout = tempDir()
  writeFileSync(join(checkout, 'index.txt'), 'hello\n')
  const builds: { args: string[]; env?: Record<string, string>; containerfile: string }[] = []
  const fake = fakePodmanRunner({
    images: IMAGES,
    onBuild: (args, options) => {
      const file = args[args.indexOf('--file') + 1]!
      builds.push({ args, containerfile: readFileSync(file, 'utf8'), ...(options.env ? { env: options.env } : {}) })
      return Promise.resolve({ exitCode: 0, timedOut: false, killed: false, stdout: 'built\n', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: tempDir(), stepTimeoutMs: 5000 })
  const target = await backend.saveArtifact({
    host,
    project: 'filament',
    gitDir,
    commit,
    dir: checkout,
    kind: 'container-image',
    runtime: 'container',
  })
  expect(existsSync(target)).toBe(true)
  const ref = readFileSync(join(target, 'image-ref'), 'utf8').trim()
  expect(ref).toMatch(/^localhost\/hobwork-filament-/)
  expect(fake.images.has(ref)).toBe(true)
  expect(readFileSync(join(target, 'image-containerfile'), 'utf8').trim()).toBe('Containerfile')

  const build = builds[0]!
  expect(build.args).toEqual(expect.arrayContaining(['build', '--network', expect.stringMatching(/^container:hobwork-cimage-filament-/)]))
  expect(build.args).toContain('--tag')
  expect(build.args).toContain(ref)
  expect(build.containerfile).toBe(containerfile)
  expect(build.args.at(-1)).toBe(checkout)
  expect(build.env?.HTTPS_PROXY).toBe('http://127.0.0.1:3128')
  expect(build.env?.NO_PROXY).not.toContain('hobwork.internal')

  // A second save of the same tree reuses the image while Podman still has it.
  const again = await backend.saveArtifact({ host, project: 'filament', gitDir, commit, dir: checkout, kind: 'container-image', runtime: 'container' })
  expect(again).toBe(target)
  expect(builds).toHaveLength(1)

  // Once the image is gone from Podman storage, it is rebuilt.
  fake.images.delete(ref)
  await backend.saveArtifact({ host, project: 'filament', gitDir, commit, dir: checkout, kind: 'container-image', runtime: 'container' })
  expect(builds).toHaveLength(2)
})

test('container-image artifacts without a Containerfile fall back to a dist build and dist artifacts are copied', async () => {
  await seedMain(host, 'filament', {
    'package.json': JSON.stringify({ name: 'fake', private: true, scripts: { test: 'true', build: 'true', typecheck: 'true', lint: 'true' } }),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
  })
  const gitDir = repoPath(host, 'filament')
  const commit = (await git(['--git-dir', gitDir, 'rev-parse', DEFAULT_BRANCH])).trim()
  const checkout = tempDir()
  mkdirSync(join(checkout, 'dist'), { recursive: true })
  writeFileSync(join(checkout, 'dist', 'server.js'), 'console.log(1)\n')
  const fake = fakePodmanRunner({ images: IMAGES })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: tempDir() })
  const target = await backend.saveArtifact({ host, project: 'filament', gitDir, commit, dir: checkout, kind: 'container-image', runtime: 'container' })
  expect(readFileSync(join(target, 'server.js'), 'utf8')).toBe('console.log(1)\n')
  expect(fake.calls.some((call) => call.args[0] === 'build')).toBe(false)
})

test('workspace commands run in the builder container and reject VM hobs', async () => {
  const fake = fakePodmanRunner({
    images: IMAGES,
    onExec: (args, options) => {
      options.onOutput?.({ stream: 'stdout', text: `ran ${args.at(-1)}\n` })
      return Promise.resolve({ exitCode: args.at(-1) === 'pnpm run test' ? 2 : 0, timedOut: false, killed: false, stdout: '', stderr: '' })
    },
  })
  const backend = createPodmanBuildBackend({ runner: fake.runner, tmpBase: tempDir() })
  const result = await backend.runWorkspaceCommand({
    dir: tempDir(),
    project: 'filament',
    runtime: 'container',
    language: 'node',
    commands: ['pnpm run build', 'pnpm run test'],
  })
  expect(result.ok).toBe(false)
  expect(result.exitCode).toBe(2)
  expect(result.output).toContain('$ pnpm run build')
  expect(result.output).toContain('ran pnpm run build')
  expect(result.output).toContain('$ pnpm run test')
  expect(result.output).toContain('exit code: 2')
  expect(fake.calls.some((call) => call.args[0] === 'pod' && call.args[1] === 'rm')).toBe(true)

  const vm = await backend.runWorkspaceCommand({
    dir: tempDir(),
    project: 'filament',
    runtime: 'vm',
    commands: ['true'],
  })
  expect(vm.ok).toBe(false)
  expect(vm.output).toContain('Gondolin')
})

test('combinePipelineBackends routes by runtime and workspace build commands include install', () => {
  const calls: string[] = []
  const make = (name: string) => ({
    runtime: 'vm' as const,
    async start() {
      calls.push(`${name}:start`)
      return { stop: async () => {}, exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }) }
    },
    async saveArtifact() {
      calls.push(`${name}:save`)
      return '/build'
    },
  })
  const backend = combinePipelineBackends({ vm: make('vm'), container: make('pc'), wasm: make('pc') })
  void backend.start({ dir: '/x', runtime: 'container' })
  void backend.saveArtifact({ host, project: 'p', gitDir: '/g', commit: 'c', dir: '/d', kind: 'container-image', runtime: 'wasm' })
  expect(calls).toEqual(['pc:start', 'pc:save'])
  expect(() => combinePipelineBackends({ vm: make('vm') }).start({ dir: '/x', runtime: 'container' })).toThrow(
    /no pipeline build backend/,
  )

  const plan = {
    steps: {
      install: { kind: 'run' as const, command: 'pnpm install' },
      build: { kind: 'run' as const, command: 'pnpm run build' },
      test: { kind: 'run' as const, command: 'pnpm run test' },
      typecheck: { kind: 'skip' as const, output: '' },
      lint: { kind: 'skip' as const, output: '' },
    },
  }
  expect(workspaceBuildCommands(plan, 'build')).toEqual({ commands: ['pnpm install', 'pnpm run build'] })
  expect(workspaceBuildCommands(plan, 'test')).toEqual({ commands: ['pnpm install', 'pnpm run test'] })
  expect(
    workspaceBuildCommands({ steps: { ...plan.steps, install: { kind: 'fail', output: 'lockfile missing' } } }, 'build'),
  ).toEqual({ fail: 'lockfile missing' })
})


test('builder pods and image builds run under the shared guest slice and clean up their cgroups', async () => {
  const fake = fakePodmanRunner({ images: IMAGES })
  const io = fakeCgroupIo()
  const guest = { quota: { mode: 'cgroup', base: '/sys/fs/cgroup/hobwork.service', mount: '/sys/fs/cgroup' } as const, maxCpus: 8 }
  const podman = new Podman(fake.runner, { cgroup: { guest, io } })
  const backend = createPodmanBuildBackend({ podman, tmpBase: tempDir() })
  const vm = await backend.start({ dir: tempDir(), project: 'filament', runtime: 'container', language: 'node' })

  const podCreate = fake.calls.find((call) => call.args[1] === 'pod' && call.args[2] === 'create')!
  const podName = podCreate.args[podCreate.args.indexOf('--name') + 1]!
  expect(podCreate.args[0]).toBe('--cgroup-manager=cgroupfs')
  expect(podCreate.args).toContain('--cpu-shares=' + cpuShares(2.25))
  expect(podCreate.args).toContain(`--cgroup-parent=hobwork.service/guests/${podName}`)
  expect(io.read(`/sys/fs/cgroup/hobwork.service/guests/${podName}/cpu.weight`)).toBe('225')
  expect(io.read(`/sys/fs/cgroup/hobwork.service/guests/${podName}/cgroup.subtree_control`)).toBe('+cpu')
  expect(fake.calls.filter((call) => call.args[0] === '--cgroup-manager=cgroupfs').length).toBe(fake.calls.length)

  await vm.stop()
  expect(io.dirs).not.toContain(`/sys/fs/cgroup/hobwork.service/guests/${podName}`)

  const containerfile = 'FROM scratch\nCOPY index.txt /index.txt\n'
  await seedMain(host, 'filament', {
    'package.json': JSON.stringify({ name: 'fake', private: true, scripts: { test: 'true', build: 'true', typecheck: 'true', lint: 'true' } }),
    'hobwork.json': JSON.stringify({ runtime: 'container', mode: 'app', entrypoint: ['node', 'server.js'] }),
    Containerfile: containerfile,
    'dist/index.txt': 'hello\n',
  })
  const gitDir = repoPath(host, 'filament')
  const commit = (await git(['--git-dir', gitDir, 'rev-parse', DEFAULT_BRANCH])).trim()
  await backend.saveArtifact({
    host,
    project: 'filament',
    gitDir,
    commit,
    dir: tempDir(),
    kind: 'container-image',
    runtime: 'container',
  })
  const build = fake.calls.find((call) => call.args[0] === 'build' || call.args[1] === 'build')!
  const buildParent = build.args.find((arg) => arg.startsWith('--cgroup-parent='))!.slice('--cgroup-parent='.length)
  expect(buildParent).toMatch(/^hobwork\.service\/guests\/hobwork-cimage-filament-[0-9a-f]+-build\/step$/)
  const parentDir = '/sys/fs/cgroup/' + buildParent.replace(/\/step$/, '')
  expect(io.read(`${parentDir}/cpu.weight`)).toBe('200')
  expect(io.dirs).not.toContain(parentDir)
})
