import { expect, test, vi } from 'vitest'
import { fetchHookRequestAndRespond } from '../../../vendor/gondolin/dist/src/qemu/http.js'
import { QemuNetworkBackend } from '../../../vendor/gondolin/dist/src/qemu/net.js'

// A ctx.files download reads from an open FileHandle. It has to be canceled
// when the VM stops while the guest is not taking more, or the handle stays
// open until garbage collection, which ends the process.
test('an answer the guest stopped taking is canceled when the VM stops', async () => {
  let canceled = false
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new Uint8Array(1024)),
    cancel: () => void (canceled = true),
  })
  const backend = new QemuNetworkBackend({ socketPath: 'unused', httpHooks: { onRequest: async () => new Response(body) } })
  // Not in the types: the connections, and the wait for one to take more.
  const inside = backend as unknown as {
    tcpSessions: Map<string, { flowControlPaused: boolean }>
    waitForFlowResume(key: string): Promise<void>
  }
  // A guest connection that asked the host to hold on.
  inside.tcpSessions.set('guest', { flowControlPaused: true })
  let written = 0
  const answered = fetchHookRequestAndRespond(backend as unknown as Parameters<typeof fetchHookRequestAndRespond>[0], {
    request: { method: 'GET', url: 'http://hobwork.internal/v1/files/a.bin', headers: {}, body: null },
    httpVersion: 'HTTP/1.1',
    httpSession: {} as never,
    write: (chunk) => void (written += chunk.length),
    waitForWritable: () => inside.waitForFlowResume('guest'),
  })
  const outcome = answered.catch((err: unknown) => err)
  await vi.waitFor(() => expect(written).toBeGreaterThan(1024))
  expect(canceled).toBe(false)
  await backend.close()
  await outcome
  expect(canceled).toBe(true)
})
