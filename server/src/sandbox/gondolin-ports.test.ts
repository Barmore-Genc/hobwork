import { Duplex } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { QemuNetworkBackend } from '../../../vendor/gondolin/dist/src/qemu/net.js'

const SYN = 0x02
const ACK = 0x10
const PSH = 0x08
const FIN = 0x01
const PORT = 40000
const GUEST = [192, 168, 127, 3]
const HOST = [192, 0, 2, 1]

type Segment = { port: number, seq: number, ack: number, flags: number, payload: string }

// The guest's side of the network, one TCP segment at a time. Without a VM
// there is no kernel, so a test decides when the guest closes and which port it uses.
function guest(onRequest: (request: Request) => Promise<Response>) {
  const received: Segment[] = []
  const wire = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      for (let at = 0; at < chunk.length; at += 4 + chunk.readUInt32BE(at)) {
        const tcp = chunk.subarray(at + 4 + 14 + 20, at + 4 + chunk.readUInt32BE(at))
        received.push({
          port: tcp.readUInt16BE(2),
          seq: tcp.readUInt32BE(4),
          ack: tcp.readUInt32BE(8),
          flags: tcp[13]!,
          payload: tcp.subarray(20).toString(),
        })
      }
      done()
    },
  })
  const backend = new QemuNetworkBackend({ socketPath: 'unused', httpHooks: { onRequest } })
  // Not in the types: QEMU's end of the network socket.
  ;(backend as unknown as { attachSocket(socket: Duplex): void }).attachSocket(wire)

  function send(port: number, seq: number, ack: number, flags: number, payload = '') {
    const data = Buffer.from(payload)
    const frame = Buffer.alloc(4 + 14 + 20 + 20 + data.length)
    frame.writeUInt32BE(frame.length - 4, 0)
    frame.writeUInt16BE(0x0800, 4 + 12)
    const ip = frame.subarray(18)
    ip[0] = 0x45
    ip.writeUInt16BE(40 + data.length, 2)
    ip[9] = 6
    ip.set(GUEST, 12)
    ip.set(HOST, 16)
    const tcp = ip.subarray(20)
    tcp.writeUInt16BE(port, 0)
    tcp.writeUInt16BE(80, 2)
    tcp.writeUInt32BE(seq, 4)
    tcp.writeUInt32BE(ack, 8)
    tcp[12] = 0x50
    tcp[13] = flags
    tcp.writeUInt16BE(65535, 14)
    data.copy(tcp, 20)
    wire.push(frame)
  }
  const synAck = (isn: number) => received.find((s) => s.flags === (SYN | ACK) && s.ack === isn + 1)

  async function connect(isn: number) {
    send(PORT, isn, 0, SYN)
    const reply = await vi.waitFor(() => synAck(isn) ?? Promise.reject(new Error('the host did not answer the connection')))
    const seq = isn + 1
    const ack = reply.seq + 1
    send(PORT, seq, ack, ACK)
    return {
      request(path: string) {
        const head = `GET ${path} HTTP/1.1\r\nhost: hobwork.internal\r\n\r\n`
        send(PORT, seq, ack, ACK | PSH, head)
        return seq + head.length
      },
      close: (at = seq) => send(PORT, at, ack, ACK | FIN),
    }
  }
  return { backend, received, send, synAck, connect }
}

const pathname = (request: Request) => new URL(request.url).pathname

// The guest's kernel uses a port again once it is done with it. The host kept
// the connection of a call the guest gave up on, so that port was dead: the
// next call from it failed with "fetch failed (ETIMEDOUT)".
test('answers a new connection from a port whose last connection the guest closed first', async () => {
  const { backend, received, connect } = guest(async (request) => new Response(`answer to ${pathname(request)}`))
  const first = await connect(1000)
  first.close()
  await vi.waitFor(() => expect(received.some((s) => s.ack === 1002)).toBe(true))
  const second = await connect(500_000)
  second.request('/second')
  await vi.waitFor(() => expect(received.map((s) => s.payload).join('')).toContain('answer to /second'))
  await backend.close()
})

test('a late answer to a call the guest gave up on does not reach the next connection from its port', async () => {
  const answers = new Map<string, () => void>()
  const { backend, received, connect } = guest(async (request) => {
    const path = pathname(request)
    await new Promise<void>((resolve) => answers.set(path, resolve))
    return new Response(`answer to ${path}`)
  })
  const first = await connect(1000)
  const end = first.request('/first')
  await vi.waitFor(() => expect(answers.has('/first')).toBe(true))
  first.close(end)
  const second = await connect(500_000)
  second.request('/second')
  await vi.waitFor(() => expect(answers.has('/second')).toBe(true))
  received.length = 0
  answers.get('/first')!()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(received.map((s) => s.payload).join('')).toBe('')
  expect(received.some((s) => s.flags & FIN)).toBe(false)
  answers.get('/second')!()
  await vi.waitFor(() => expect(received.map((s) => s.payload).join('')).toContain('answer to /second'))
  await backend.close()
})

test('a repeated SYN gets the same answer and keeps the connection', async () => {
  const { backend, received, send, connect } = guest(async () => new Response('answer'))
  send(PORT, 1000, 0, SYN)
  const connection = await connect(1000)
  const replies = received.filter((s) => s.flags === (SYN | ACK))
  expect(replies).toHaveLength(2)
  expect(replies[1]).toEqual(replies[0])
  connection.request('/')
  await vi.waitFor(() => expect(received.map((s) => s.payload).join('')).toContain('answer'))
  await backend.close()
})
