import { accessSync, constants, realpathSync, statSync } from 'node:fs'

// A host device node a container hob asks for in hobwork.json `devices`.
export type HostDevice = { host: string; container?: string }

export type ResolvedDevice = {
  // The path as the hob wrote it.
  requested: string
  // The node it resolves to on the host.
  host: string
  // Where the node appears inside the app container.
  container: string
}

// Raised when a requested device cannot be passed to a container on this host.
export class DeviceUnavailable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeviceUnavailable'
  }
}

const DEVICE_PATH_MAX = 256

// Nodes that would let a hob read host memory or disks, talk to input or
// capture hardware, or drive kernel interfaces. GPU and accelerator nodes
// (/dev/dri, /dev/kfd, /dev/nvidia*, /dev/accel, /dev/dma_heap) stay available.
const DENIED_DEVICES: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /^\/dev\/(?:mem|kmem|port|oldmem|kmsg|hpet)$/, reason: 'a host memory or kernel device' },
  { pattern: /^\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|loop|dm-|md\d|sr|nbd|zram|rbd|ublk|block\/|disk\/|mapper\/)/, reason: 'a disk or block device' },
  { pattern: /^\/dev\/(?:kvm|vhost-|net\/tun|net\/tap|fuse|userfaultfd|vfio\/)/, reason: 'a host kernel interface' },
  { pattern: /^\/dev\/(?:input\/|uinput|hidraw|video|v4l\/|media|snd\/|dsp|audio|mixer|sequencer|bus\/usb\/)/, reason: 'an input, camera or sound device' },
  { pattern: /^\/dev\/(?:console|ptmx|tty|pts\/|vcs|serial\/|watchdog|rfkill)/, reason: 'a console or serial device' },
]

export function deniedDeviceReason(path: string): string | undefined {
  return DENIED_DEVICES.find(({ pattern }) => pattern.test(path))?.reason
}

export function devicePathProblem(path: unknown): string | undefined {
  if (typeof path !== 'string' || path === '') return 'A device path must be a non-empty string'
  if (path.length > DEVICE_PATH_MAX) return `A device path is at most ${DEVICE_PATH_MAX} characters`
  if (/[\s\\:]/.test(path)) {
    return `"${path}" must not contain spaces, backslashes or colons. Give a symlink without them for device paths that have them, such as the udev links in /dev/dri/by-path`
  }
  if (!path.startsWith('/dev/')) return `"${path}" must be a device node path under /dev, like "/dev/dri/renderD128"`
  const parts = path.slice('/dev/'.length).split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return `"${path}" must not have empty, "." or ".." segments`
  }
  const denied = deniedDeviceReason(path)
  if (denied) return `"${path}" is ${denied}, which a container hob cannot request`
  return undefined
}

// Normalizes hobwork.json `devices`, dropping entries the host must not pass.
// The pipeline reports those; the schema already rejected malformed ones.
export function parseDevices(entries: unknown): HostDevice[] {
  if (!Array.isArray(entries)) return []
  const devices: HostDevice[] = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const raw = entry as { host?: unknown; container?: unknown }
    if (typeof raw.host !== 'string' || devicePathProblem(raw.host) !== undefined) continue
    if (raw.container !== undefined && devicePathProblem(raw.container) !== undefined) continue
    devices.push({ host: raw.host, ...(typeof raw.container === 'string' ? { container: raw.container } : {}) })
  }
  return devices
}

export type DeviceFs = {
  realpath(path: string): string
  stat(path: string): { isCharacterDevice(): boolean }
  readable(path: string): boolean
}

const hostDeviceFs: DeviceFs = {
  realpath: (path) => realpathSync(path),
  stat: (path) => statSync(path),
  readable(path) {
    try {
      accessSync(path, constants.R_OK)
      return true
    } catch {
      return false
    }
  },
}

// Resolves each requested device on this host before a container starts, so a
// missing or unusable node fails with the path the hob asked for instead of a
// Podman error. A udev symlink resolves to the node it names, which is also
// where it appears in the container unless the entry maps it elsewhere.
export function resolveDevices(devices: readonly HostDevice[], fs: DeviceFs = hostDeviceFs): ResolvedDevice[] {
  const resolved: ResolvedDevice[] = []
  const byContainer = new Map<string, string>()
  for (const device of devices) {
    if (device.container !== undefined) {
      const problem = devicePathProblem(device.container)
      if (problem) throw new DeviceUnavailable(problem)
    }
    let host: string
    try {
      host = fs.realpath(device.host)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new DeviceUnavailable(
          `The device ${device.host} that this hob asks for in hobwork.json does not exist on this host. Connect it, or remove it from "devices"`,
        )
      }
      throw new DeviceUnavailable(`Could not resolve the device ${device.host}: ${(err as Error).message}`)
    }
    if (host !== '/dev' && !host.startsWith('/dev/')) {
      throw new DeviceUnavailable(
        `The device ${device.host} resolves to ${host}, outside /dev. Only device nodes under /dev can be passed to a container`,
      )
    }
    const denied = deniedDeviceReason(host)
    if (denied) {
      throw new DeviceUnavailable(
        `The device ${device.host} resolves to ${host}, ${denied}, which a container hob cannot request`,
      )
    }
    if (!fs.stat(host).isCharacterDevice()) {
      throw new DeviceUnavailable(`${device.host} (${host}) is not a character device node, so it cannot be passed to a container`)
    }
    if (!fs.readable(host)) {
      throw new DeviceUnavailable(
        `This host's Hobwork user cannot read ${host}, which ${device.host} resolves to. Give the user access, for example by adding it to the group that owns the device (render or video for GPU nodes)`,
      )
    }
    const container = device.container ?? host
    const existing = byContainer.get(container)
    if (existing !== undefined) {
      if (existing === host) continue
      throw new DeviceUnavailable(`Two devices, ${existing} and ${host}, are mapped to the same path ${container} in the container`)
    }
    byContainer.set(container, host)
    resolved.push({ requested: device.host, host, container })
  }
  return resolved
}
