import { expect, test } from 'vitest'
import { Podman, PodmanUnavailable, assertRootlessPodman, cpuShares, deviceArgs, parsePodmanInfo, podCreateArgs, securityArgs, volumeArgs } from './podman.ts'
import { fakePodmanRunner } from './test-podman.ts'
import { imageArchives } from './images.ts'
import { cpuWeight } from '../sandbox/cpu-quota.ts'
import { fakeCgroupIo } from '../sandbox/test-cgroup.ts'

test('podman info parsing and rootless/cgroup checks refuse rootful and missing controllers', () => {
  expect(
    parsePodmanInfo(
      JSON.stringify({
        host: { security: { rootless: true }, cgroupsVersion: 'v2', cgroupControllers: ['cpu', 'memory', 'pids'] },
        version: { Version: '5.1.0' },
      }),
    ),
  ).toEqual({ rootless: true, cgroupsVersion: 'v2', controllers: ['cpu', 'memory', 'pids'], version: '5.1.0' })
  expect(() => assertRootlessPodman({ rootless: false })).toThrow(/rootless Podman/)
  expect(() => assertRootlessPodman({ rootless: true, cgroupsVersion: 'v1' })).toThrow(/cgroup v2/)
  expect(() => assertRootlessPodman({ rootless: true, cgroupsVersion: 'v2', controllers: ['cpu'] })).toThrow(/memory/)
  expect(() => assertRootlessPodman({ rootless: true, cgroupsVersion: 'v2', controllers: ['cpu', 'memory'] })).not.toThrow()
})

test('podman availability errors are clear for a missing binary, rootful connection and stopped machine', async () => {
  const missing = new Podman(fakePodmanRunner({ versionFail: 'ENOENT: podman not found' }).runner)
  await expect(missing.ensureAvailable()).rejects.toThrow(/Podman is not installed/)

  const rootful = new Podman(fakePodmanRunner({ info: { rootless: false } }).runner)
  await expect(rootful.ensureAvailable()).rejects.toThrow(/rootless Podman/)

  const failing = new Podman(
    fakePodmanRunner({ info: { fail: 'Cannot connect to Podman. Is the podman machine running?' } }).runner,
  )
  await expect(failing.ensureAvailable()).rejects.toBeInstanceOf(PodmanUnavailable)
  await expect(failing.ensureAvailable()).rejects.toThrow(/Rootless Podman is not available/)
})

test('images are checked and loaded from archives or explain how to build them', async () => {
  const fake = fakePodmanRunner({ images: ['hobwork-builder:latest'] })
  const podman = new Podman(fake.runner)
  await expect(podman.ensureImage('hobwork-builder:latest', 'builder')).resolves.toBeUndefined()
  await expect(podman.ensureImage('hobwork-runtime:latest', 'runtime')).rejects.toThrow(/images\/container\/build\.sh/)
  expect(fake.commandLines().some((line) => line === 'image exists hobwork-builder:latest')).toBe(true)
})

test('container arguments use no network, dropped caps, no-new-privileges and limits', () => {
  expect(podCreateArgs('pod-1')).toEqual(['pod', 'create', '--name', 'pod-1', '--network', 'none', '--share', 'net', '--label', 'hobwork=true'])
  expect(podCreateArgs('pod-1', 2, { cgroupParent: 'guests/pod-1' })).toContain('--cgroup-parent=guests/pod-1')
  const args = securityArgs({
    readOnlyRootfs: true,
    capAdd: ['NET_BIND_SERVICE'],
    pidsLimit: 256,
    memoryMb: 1536,
    cpus: 0.5,
    tmpfs: ['/tmp:rw,size=64m'],
  })
  expect(args).toContain('--cap-drop=ALL')
  expect(args).toContain('--cap-add=NET_BIND_SERVICE')
  expect(args).toContain('--security-opt=no-new-privileges')
  expect(args).toContain('--read-only')
  expect(args).toContain('--pids-limit=256')
  expect(args).toContain('--memory=1536M')
  expect(args).toContain('--cpu-shares=1287')
  expect(args).toContain('--tmpfs=/tmp:rw,size=64m')
  expect(volumeArgs('/host/app', '/app', true, { relabel: false })).toEqual(['--volume', '/host/app:/app:ro'])
})

test('device arguments pass host nodes by path and keep host groups for render nodes', () => {
  expect(deviceArgs([])).toEqual([])
  expect(deviceArgs([{ host: '/dev/dri/renderD128', container: '/dev/dri/renderD128' }])).toEqual([
    '--device',
    '/dev/dri/renderD128:/dev/dri/renderD128',
    '--group-add=keep-groups',
  ])
  expect(
    deviceArgs([
      { host: '/dev/dri/renderD128', container: '/dev/dri/renderD128' },
      { host: '/dev/kfd', container: '/dev/kfd' },
    ]),
  ).toEqual(['--device', '/dev/dri/renderD128:/dev/dri/renderD128', '--device', '/dev/kfd:/dev/kfd', '--group-add=keep-groups'])
})

test('OCI archive lookup maps Node x64 to the build script amd64 directory', () => {
  expect(imageArchives('builder', 'x64')[0]).toMatch(/images\/build\/container\/amd64\/builder\.oci$/)
  expect(imageArchives('runtime', 'arm64')[0]).toMatch(/images\/build\/container\/arm64\/runtime\.oci$/)
})

test('cpu shares give containers the same cgroup weight as VMs asking for the same vCPUs', () => {
  for (const cpus of [0.1, 0.25, 0.5, 1, 2, 8]) {
    const shares = cpuShares(cpus)
    const weight = 1 + Math.floor(((shares - 2) * 9999) / 262142)
    expect(weight).toBe(cpuWeight(cpus))
  }
  expect(cpuShares(0.5)).toBe(1287)
  expect(cpuShares(2)).toBe(5220)
})

test('a cgroup-aware Podman uses the cgroupfs manager and opens weighted guest cgroups', async () => {
  const fake = fakePodmanRunner()
  const io = fakeCgroupIo({ files: { '/sys/fs/cgroup/guests/pod-1/cgroup.controllers': 'cpu memory' } })
  const guest = { quota: { mode: 'cgroup', base: '/sys/fs/cgroup', mount: '/sys/fs/cgroup' } as const, maxCpus: 4 }
  const podman = new Podman(fake.runner, { cgroup: { guest, io } })
  await podman.run(['--version'])
  await podman.run(['pod', 'create', '--name', 'pod-1', '--cgroup-parent=guests/pod-1'])
  expect(fake.calls.map((call) => call.args[0])).toEqual(['--cgroup-manager=cgroupfs', '--cgroup-manager=cgroupfs'])
  const cgroup = await podman.openCgroup('container pod', 'pod-1', 0.5)
  expect(cgroup?.parent).toBe('guests/pod-1')
  expect(io.read('/sys/fs/cgroup/guests/pod-1/cpu.weight')).toBe('50')
  await cgroup!.release()
  expect(io.dirs).not.toContain('/sys/fs/cgroup/guests/pod-1')

  const plain = new Podman(fake.runner)
  await plain.run(['--version'])
  expect(await plain.openCgroup('container pod', 'pod-2', 0.5)).toBeUndefined()
  expect(fake.calls.at(-1)?.args).toEqual(['--version'])
})
