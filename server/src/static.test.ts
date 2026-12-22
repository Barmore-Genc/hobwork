import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { sendFile } from './static.ts'

// Big enough that socket buffers cannot take it all from a client that stops
// reading, so an abort really lands midway.
const SIZE = 32 * 1024 * 1024
const content = Buffer.alloc(SIZE)
for (let i = 0; i < SIZE; i += 4) content.writeUInt32LE(i, i)

let dir: string
let path: string
let server: Server | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-static-'))
  path = join(dir, 'a.bin')
  writeFileSync(path, content)
})

afterEach(async () => {
  server?.closeAllConnections()
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

// Serves the file from a FileHandle, as static mounts do. `before` runs first,
// so a test can hold a request until its client is gone.
async function serve(before?: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>) {
  const handles: FileHandle[] = []
  server = createServer(async (req, res) => {
    await before?.(req, res)
    const handle = await open(path, 'r')
    sendFile(req, res, path, statSync(path), 'no-cache', {}, handle)
    handles.push(handle)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, handles }
}

const closed = (handle: FileHandle) => handle.fd === -1

async function download(port: number, options: { method?: string; headers?: Record<string, string> } = {}) {
  const req = request({ port, host: '127.0.0.1', ...options }).end()
  const [res] = (await once(req, 'response')) as [IncomingMessage]
  const chunks: Buffer[] = []
  for await (const chunk of res) chunks.push(chunk as Buffer)
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }
}

test('closes the file when the client leaves midway', async () => {
  const { port, handles } = await serve()
  const socket = connect(port, '127.0.0.1')
  socket.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n')
  await once(socket, 'data')
  socket.pause()
  expect(handles.map(closed)).toEqual([false])
  socket.resetAndDestroy()
  await vi.waitFor(() => expect(handles.map(closed)).toEqual([true]))
})

test('closes the file when the client left before sending started', async () => {
  let arrived!: () => void
  const waiting = new Promise<void>((resolve) => (arrived = resolve))
  const { port, handles } = await serve((_req, res) => {
    arrived()
    return once(res, 'close')
  })
  const socket = connect(port, '127.0.0.1')
  socket.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n')
  await waiting
  socket.resetAndDestroy()
  await vi.waitFor(() => expect(handles.map(closed)).toEqual([true]))
})

test('sends whole files, ranges and HEAD unchanged, and closes each', async () => {
  const { port, handles } = await serve()
  const whole = await download(port)
  expect(whole.status).toBe(200)
  expect(whole.body.equals(content)).toBe(true)
  const range = await download(port, { headers: { range: 'bytes=1001-2000000' } })
  expect(range.status).toBe(206)
  expect(range.headers['content-range']).toBe(`bytes 1001-2000000/${SIZE}`)
  expect(range.body.equals(content.subarray(1001, 2000001))).toBe(true)
  const head = await download(port, { method: 'HEAD' })
  expect(head.headers['content-length']).toBe(String(SIZE))
  expect(head.body).toHaveLength(0)
  await vi.waitFor(() => expect(handles.map(closed)).toEqual([true, true, true]))
})

// An open FileHandle ends the process only once it is garbage collected, so
// this needs its own process to force that in.
test('the process survives garbage collection after aborted downloads', () => {
  const script = `
    const { createServer } = await import('node:http')
    const { connect } = await import('node:net')
    const { once } = await import('node:events')
    const { serveStaticFile } = await import(${JSON.stringify(join(import.meta.dirname, 'runtime/files.ts'))})
    let held = false
    const server = createServer(async (req, res) => {
      if (held) await once(res, 'close')
      await serveStaticFile(req, res, { files: ${JSON.stringify(dirname(dir))}, mount: { prefix: '/f', dir: ${JSON.stringify(basename(dir))}, public: false }, pathname: '/f/a.bin' })
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    for (held of [false, true]) {
      for (let i = 0; i < 5; i++) {
        const socket = connect(server.address().port, '127.0.0.1')
        socket.write('GET /f/a.bin HTTP/1.1\\r\\nHost: a\\r\\n\\r\\n')
        if (held) await pause(20)
        else if (!String((await once(socket, 'data'))[0]).startsWith('HTTP/1.1 200')) throw new Error('the file was not sent')
        socket.resetAndDestroy()
        await pause(20)
      }
    }
    for (let i = 0; i < 10; i++) {
      gc()
      await pause(20)
    }
    console.log('survived')
    process.exit(0)
  `
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 })
  expect(child.stderr).not.toContain('ERR_INVALID_STATE')
  expect(child.stdout).toBe('survived\n')
  expect(child.status).toBe(0)
}, 30_000)
