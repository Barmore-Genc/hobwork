import { expect, test } from 'vitest'
import { DeviceUnavailable, devicePathProblem, parseDevices, resolveDevices, type DeviceFs } from './devices.ts'

type FakeNode = { kind: 'char' | 'block' | 'file'; link?: string; readable?: boolean }

function fakeFs(nodes: Record<string, FakeNode>): DeviceFs {
  const realpath = (path: string): string => {
    const node = nodes[path]
    const target = node?.link ?? path
    if (!node || !nodes[target]) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: 'ENOENT' })
    }
    return target
  }
  return {
    realpath,
    stat(path: string) {
      const node = nodes[path]
      if (!node) throw new Error(`ENOENT: ${path}`)
      return { isCharacterDevice: () => node.kind === 'char' }
    },
    readable: (path: string) => nodes[path]?.readable !== false,
  }
}

test('device paths must be absolute nodes under /dev with no traversal or separators', () => {
  for (const path of ['/dev/dri/renderD128', '/dev/dri/card0', '/dev/models-render', '/dev/kfd', '/dev/nvidia-uvm', '/dev/accel/accel0', '/dev/dma_heap/system']) {
    expect(devicePathProblem(path), path).toBeUndefined()
  }
  expect(devicePathProblem('')).toBe('A device path must be a non-empty string')
  expect(devicePathProblem(42)).toBe('A device path must be a non-empty string')
  expect(devicePathProblem('dri/renderD128')).toMatch(/must be a device node path under \/dev/)
  expect(devicePathProblem('/etc/passwd')).toMatch(/must be a device node path under \/dev/)
  expect(devicePathProblem('/dev')).toMatch(/must be a device node path under \/dev/)
  expect(devicePathProblem('/dev/')).toMatch(/must not have empty/)
  expect(devicePathProblem('/dev/dri/')).toMatch(/must not have empty/)
  expect(devicePathProblem('/dev//dri')).toMatch(/must not have empty/)
  expect(devicePathProblem('/dev/dri/./card0')).toMatch(/must not have empty, "\." or "\.\."/)
  expect(devicePathProblem('/dev/dri/../mem')).toMatch(/must not have empty, "\." or "\.\."/)
  expect(devicePathProblem('/dev/dri/by-path/pci-0000:12:00.0-render')).toMatch(/must not contain spaces, backslashes or colons/)
  expect(devicePathProblem('/dev/dri/render D128')).toMatch(/must not contain spaces, backslashes or colons/)
  expect(devicePathProblem(`/dev/${'a'.repeat(260)}`)).toMatch(/at most 256 characters/)
})

test('host memory, disk, input, console and kernel devices are refused', () => {
  for (const path of [
    '/dev/mem',
    '/dev/kmem',
    '/dev/port',
    '/dev/kmsg',
    '/dev/sda',
    '/dev/sda1',
    '/dev/nvme0n1',
    '/dev/vda',
    '/dev/loop0',
    '/dev/dm-0',
    '/dev/disk/by-id/ata-disk',
    '/dev/mapper/root',
    '/dev/kvm',
    '/dev/vhost-net',
    '/dev/net/tun',
    '/dev/fuse',
    '/dev/input/event0',
    '/dev/uinput',
    '/dev/hidraw0',
    '/dev/video0',
    '/dev/snd/controlC0',
    '/dev/bus/usb/001/002',
    '/dev/tty0',
    '/dev/ttyS0',
    '/dev/console',
    '/dev/watchdog',
  ]) {
    expect(devicePathProblem(path), path).toMatch(/cannot request/)
  }
})

test('parses manifest devices and drops entries the host must not pass', () => {
  expect(parseDevices(undefined)).toEqual([])
  expect(parseDevices('nope')).toEqual([])
  expect(
    parseDevices([
      { host: '/dev/dri/renderD128' },
      { host: '/dev/models-render', container: '/dev/dri/renderD128' },
      { host: '/dev/kfd' },
      '/dev/dri/renderD128',
      { host: '/etc/passwd' },
      { host: '/dev/sda' },
      { host: '/dev/dri/../mem' },
      { host: '/dev/null', container: '../x' },
      { host: '/dev/null', extra: true },
      { container: '/dev/dri/renderD128' },
      7,
    ]),
  ).toEqual([
    { host: '/dev/dri/renderD128' },
    { host: '/dev/models-render', container: '/dev/dri/renderD128' },
    { host: '/dev/kfd' },
    { host: '/dev/null' },
  ])
})

test('a device row resolves udev symlinks on the host and keeps the container path', () => {
  const fs = fakeFs({
    '/dev/models-render': { kind: 'char', link: '/dev/dri/renderD128' },
    '/dev/dri/renderD128': { kind: 'char' },
    '/dev/null': { kind: 'char' },
  })
  expect(resolveDevices([{ host: '/dev/models-render' }], fs)).toEqual([
    { requested: '/dev/models-render', host: '/dev/dri/renderD128', container: '/dev/dri/renderD128' },
  ])
  expect(resolveDevices([{ host: '/dev/models-render', container: '/dev/dri/renderD128' }], fs)).toEqual([
    { requested: '/dev/models-render', host: '/dev/dri/renderD128', container: '/dev/dri/renderD128' },
  ])
  expect(resolveDevices([{ host: '/dev/null', container: '/dev/dri/renderD128' }], fs)).toEqual([
    { requested: '/dev/null', host: '/dev/null', container: '/dev/dri/renderD128' },
  ])
  // The same device listed twice is passed once.
  expect(resolveDevices([{ host: '/dev/models-render' }, { host: '/dev/dri/renderD128' }], fs)).toEqual([
    { requested: '/dev/models-render', host: '/dev/dri/renderD128', container: '/dev/dri/renderD128' },
  ])
})

test('a missing, blocked, non-node or unreadable device fails naming the path the hob asked for', () => {
  const fs = fakeFs({
    '/dev/models-render': { kind: 'char', link: '/dev/dri/renderD128' },
    '/dev/dri/renderD128': { kind: 'char' },
    '/dev/private-render': { kind: 'char', readable: false },
    '/dev/disk-link': { kind: 'char', link: '/dev/sda' },
    '/dev/sda': { kind: 'block' },
    '/dev/shm': { kind: 'file' },
    '/dev/escape': { kind: 'char', link: '/tmp/escape' },
    '/tmp/escape': { kind: 'char' },
    '/dev/other': { kind: 'char' },
  })
  expect(() => resolveDevices([{ host: '/dev/dri/renderD129' }], fs)).toThrow(DeviceUnavailable)
  expect(() => resolveDevices([{ host: '/dev/dri/renderD129' }], fs)).toThrow(
    /\/dev\/dri\/renderD129 that this hob asks for in hobwork\.json does not exist on this host/,
  )
  expect(() => resolveDevices([{ host: '/dev/disk-link' }], fs)).toThrow(/\/dev\/disk-link resolves to \/dev\/sda, a disk or block device/)
  expect(() => resolveDevices([{ host: '/dev/shm' }], fs)).toThrow(/\/dev\/shm \(\/dev\/shm\) is not a character device node/)
  expect(() => resolveDevices([{ host: '/dev/escape' }], fs)).toThrow(/\/dev\/escape resolves to \/tmp\/escape, outside \/dev/)
  expect(() => resolveDevices([{ host: '/dev/private-render' }], fs)).toThrow(/cannot read \/dev\/private-render/)
  expect(() => resolveDevices([{ host: '/dev/private-render' }], fs)).toThrow(/render or video/)
  expect(() => resolveDevices([{ host: '/dev/models-render', container: '/etc/render' }], fs)).toThrow(/must be a device node path under \/dev/)
  expect(() => resolveDevices([{ host: '/dev/null' }, { host: '/dev/other', container: '/dev/null' }], fakeFs({ '/dev/null': { kind: 'char' }, '/dev/other': { kind: 'char' } }))).toThrow(
    /Two devices, \/dev\/null and \/dev\/other, are mapped to the same path \/dev\/null in the container/,
  )
})
