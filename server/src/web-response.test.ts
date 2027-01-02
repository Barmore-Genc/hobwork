import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from 'vitest'
import { writeWebResponse } from './web-response.ts'

async function serve(response: Response, client: (port: number) => void): Promise<void> {
  let written!: Promise<void>
  let called!: () => void
  const handled = new Promise<void>((resolve) => (called = resolve))
  const server = createServer((_req, res) => {
    written = writeWebResponse(res, response)
    called()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    client((server.address() as AddressInfo).port)
    await handled
    await written
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('cancels the body when the reader goes away before reading it all', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
    cancel: () => {
      cancelled = true
    },
  })
  // The client never reads, so the write backs up, and then it hangs up.
  await serve(new Response(body), (port) => {
    const req = request({ port, host: '127.0.0.1' }, (res) => {
      res.pause()
      setTimeout(() => req.destroy(), 200)
    })
    req.on('error', () => {})
    req.end()
  })
  expect(cancelled).toBe(true)
})

test('sends the whole body to a reader that stays', async () => {
  let text = ''
  let end!: () => void
  const ended = new Promise<void>((resolve) => (end = resolve))
  const client = (port: number) =>
    void request({ port, host: '127.0.0.1' }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => (text += chunk))
      res.on('end', end)
    }).end()
  let received!: Promise<void>
  await serve(new Response('hello'), (port) => {
    client(port)
    received = ended
  })
  await received
  expect(text).toBe('hello')
})
