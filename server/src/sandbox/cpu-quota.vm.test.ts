import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, test } from 'vitest'
import { cpuQuota, guestCpu } from './cpu-quota.ts'
import { createGondolinSandbox } from './gondolin.ts'
import { imageDir, imageExists } from './image.ts'
import type { Sandbox } from './sandbox.ts'

const quota = cpuQuota()

// Boots real VMs, so it only runs with HOBWORK_VM_TESTS=1 (`pnpm test:vm`), and
// only where the host can cap one. Everywhere else a share is refused before a
// VM starts, which `gondolin.test.ts` covers.
describe.runIf(process.env.HOBWORK_VM_TESTS === '1' && quota.mode === 'cgroup')(
  'fractional CPU shares',
  { timeout: 300_000 },
  () => {
    const started: Sandbox[] = []

    async function boot(cpus: number): Promise<Sandbox> {
      if (!imageExists(imageDir())) throw new Error(`no guest image at ${imageDir()}, run images/build.sh`)
      const sandbox = await createGondolinSandbox({ image: imageDir(), memory: '256M', cpus })
      started.push(sandbox)
      return sandbox
    }

    async function exec(sandbox: Sandbox, command: string): Promise<string> {
      const result = await sandbox.exec(command).result
      if (result.exitCode !== 0) throw new Error(`${command} exited with ${result.exitCode}: ${result.stderr}`)
      return result.stdout.trim()
    }

    afterAll(async () => {
      await Promise.all(started.map((sandbox) => sandbox.stop()))
    })

    test('holds every VM under one shared ceiling, weighed by its share', async () => {
      const half = await boot(0.5)
      const whole = await boot(2)
      const guest = guestCpu()
      if (guest.quota.mode !== 'cgroup') throw new Error('expected a cgroup host')
      const base = `${guest.quota.base}/guests`
      const halfPid = half.hostPid()
      const wholePid = whole.hostPid()
      expect(halfPid).not.toBeNull()
      expect(wholePid).not.toBeNull()
      expect(readFileSync(`/proc/${halfPid}/cgroup`, 'utf8')).toContain(`/guests/vm-${halfPid}`)
      expect(readFileSync(`${base}/vm-${halfPid}/cpu.weight`, 'utf8').trim()).toBe('50')
      expect(readFileSync(`${base}/vm-${wholePid}/cpu.weight`, 'utf8').trim()).toBe('200')
      expect(readFileSync(`${base}/cpu.max`, 'utf8').trim()).toBe(guest.maxCpus > 0 ? `${guest.maxCpus * 100_000} 100000` : 'max')
      expect(await exec(half, 'echo running')).toBe('running')
    }, 300_000)
  },
)
