import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { GondolinSandbox } from './gondolin.ts'

// A VM that stops while the kill script runs: the script's exec rejects, the
// way Gondolin rejects execs of a closed VM.
function stoppedVm() {
  const vm = {
    id: 'vm',
    exited: new Promise(() => {}),
    exec(command: string | string[]) {
      if (Array.isArray(command)) return Promise.reject(new Error('server_shutdown'))
      return Object.assign(new Promise(() => {}), { resize() {} })
    },
  }
  return new GondolinSandbox(vm as unknown as ConstructorParameters<typeof GondolinSandbox>[0], undefined)
}

const unhandled: unknown[] = []
const record = (reason: unknown) => void unhandled.push(reason)

beforeEach(() => {
  unhandled.length = 0
  process.on('unhandledRejection', record)
})

afterEach(() => {
  process.off('unhandledRejection', record)
})

// Unhandled rejections are reported once the microtask queue has drained.
async function settle() {
  await setImmediate()
  await setImmediate()
}

test('a kill nobody waits for does not leave a rejection unhandled', async () => {
  const abort = new AbortController()
  const proc = stoppedVm().exec('sleep 100', { signal: abort.signal })
  abort.abort()
  await settle()
  expect(unhandled).toEqual([])
  await expect(proc.kill()).rejects.toThrow('server_shutdown')
})

test('an interactive process kill that is not awaited does not either', async () => {
  const proc = stoppedVm().spawn('sh', { onData() {} })
  const killing = proc.kill()
  await settle()
  expect(unhandled).toEqual([])
  await expect(killing).rejects.toThrow('server_shutdown')
})
