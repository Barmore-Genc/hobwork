import { createServer, type AddressInfo } from 'node:net'
import { Client } from 'undici'
import { expect, test } from 'vitest'

// The host reaches egress targets for VM hobs through gondolin's undici client. When the guest
// reads a big answer slowly the parser pauses; a server that closes the connection then used to
// trip `assert(!this.paused)` in undici 6.29.0 and took the whole host down with it, in the middle
// of Wickula's background removal. undici 6.29.2 completes the paused parser instead
// (https://github.com/nodejs/undici/issues/5360).
test('a response paused by backpressure completes when the server closes the connection', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x61)
  const server = createServer((socket) => {
    socket.once('data', () => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`)
      socket.write(payload)
      socket.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const client = new Client(`http://127.0.0.1:${port}`)
  try {
    const body = await new Promise<Buffer>((resolve, reject) => {
      client.request({ path: '/', method: 'GET' }, (err, data) => {
        if (err) return reject(err)
        const chunks: Buffer[] = []
        data.body.on('end', () => resolve(Buffer.concat(chunks)))
        data.body.on('error', reject)
        // Attach 'data' only after the FIN, so the parser is still paused when it arrives.
        setTimeout(() => data.body.on('data', (chunk) => chunks.push(chunk)), 100)
      })
    })
    expect(body.equals(payload)).toBe(true)
  } finally {
    await client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
