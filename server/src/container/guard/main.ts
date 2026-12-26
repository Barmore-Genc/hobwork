// Runs inside the Hobwork network guard container in a runtime or build pod.
// The pod has `--network=none`, so the guard is the only bridge between the
// guest and the host policy proxy:
// - TCP 127.0.0.1:PROXY_PORT relays to the host proxy Unix socket;
// - UDP/TCP 127.0.0.1:53 forwards DNS queries to the host resolver socket;
// - the shared ingress Unix socket relays host requests to the app port.
// It never holds secrets or makes policy decisions: those stay on the host.
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createConnection, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net'
import { createSocket } from 'node:dgram'
import { join } from 'node:path'
import { looksLikeTls, parseClientHelloSni } from './tls.ts'

const netDir = process.env.HOBWORK_NET_DIR ?? '/run/hobwork/net'
const proxyPort = Number(process.env.HOBWORK_PROXY_PORT ?? 3128)
const dnsPort = Number(process.env.HOBWORK_DNS_PORT ?? 53)
const appPort = Number(process.env.HOBWORK_APP_PORT ?? 8080)
const proxySocket = join(netDir, 'proxy.sock')
const dnsSocket = join(netDir, 'dns.sock')
const ingressSocket = join(netDir, 'ingress.sock')
const transparent = process.env.HOBWORK_TRANSPARENT === '1'

function log(message: string): void {
  process.stderr.write(`guard: ${message}\n`)
}

function pipe(socket: Socket, upstream: Socket): void {
  socket.pipe(upstream)
  upstream.pipe(socket)
  const close = (): void => {
    socket.destroy()
    upstream.destroy()
  }
  socket.on('error', close)
  upstream.on('error', close)
  socket.on('close', () => upstream.destroy())
  upstream.on('close', () => socket.destroy())
}

function connectHost(socket: string): Socket {
  return createConnection({ path: socket })
}

// A plain proxy connection is relayed byte for byte. A transparently
// redirected raw TLS connection (netfilter sends it here without CONNECT) is
// wrapped in a synthetic CONNECT, and the proxy's 200 reply is swallowed so
// the TLS client sees only the handshake. If no SNI is present the connection
// is dropped rather than guessed at.
function handleProxy(client: Socket): void {
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    client.destroy()
  }
  client.on('error', close)
  client.once('data', (first: Buffer) => {
    if (closed) return
    if (!transparent || !looksLikeTls(first)) {
      const upstream = connectHost(proxySocket)
      upstream.once('connect', () => {
        upstream.write(first)
        pipe(client, upstream)
      })
      upstream.once('error', close)
      return
    }
    const sni = parseClientHelloSni(first)
    if (!sni) {
      log('dropped a transparent TLS connection without SNI')
      close()
      return
    }
    const upstream = connectHost(proxySocket)
    let preamble = Buffer.alloc(0)
    let established = false
    const onData = (chunk: Buffer): void => {
      if (established) {
        client.write(chunk)
        return
      }
      preamble = Buffer.concat([preamble, chunk])
      const end = preamble.indexOf('\r\n\r\n')
      if (end === -1) {
        if (preamble.length > 16384) close()
        return
      }
      const status = preamble.subarray(0, end).toString('latin1')
      const rest = preamble.subarray(end + 4)
      if (!/^HTTP\/1\.[01] 200\b/.test(status)) {
        log(`transparent CONNECT was refused: ${status.split('\r\n')[0]}`)
        close()
        upstream.destroy()
        return
      }
      established = true
      upstream.off('data', onData)
      if (rest.length) client.write(rest)
      pipe(client, upstream)
    }
    upstream.once('connect', () => {
      upstream.write(`CONNECT ${sni}:443 HTTP/1.1\r\nHost: ${sni}:443\r\n\r\n`)
      upstream.write(first)
      upstream.on('data', onData)
    })
    upstream.once('error', close)
  })
}

// DNS forwarded verbatim to the host resolver over a length-prefixed Unix
// stream, so the guard needs no resolver configuration and the host can
// answer local names (hobwork.internal) and real addresses consistently.
function forwardDns(query: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connectHost(dnsSocket)
    const chunks: Buffer[] = []
    let expected: number | undefined
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('DNS timed out'))
    }, 5000)
    timer.unref()
    socket.once('connect', () => {
      const length = Buffer.alloc(2)
      length.writeUInt16BE(query.length)
      socket.write(Buffer.concat([length, query]))
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      if (expected === undefined && all.length >= 2) expected = all.readUInt16BE(0)
      if (expected !== undefined && all.length >= expected + 2) {
        clearTimeout(timer)
        socket.destroy()
        resolve(all.subarray(2, 2 + expected))
      }
    })
    socket.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

function dnsError(query: Buffer): Buffer | undefined {
  // Minimal SERVFAIL if the host resolver is unreachable; preserves the header
  // and question when possible so clients fail fast rather than hang.
  if (query.length < 12) return undefined
  const response = Buffer.from(query)
  response[2] = 0x81
  response[3] = 0x82
  const qdcount = response.readUInt16BE(4)
  let offset = 12
  for (let i = 0; i < qdcount; i++) {
    while (offset < response.length && response[offset] !== 0) {
      if ((response[offset]! & 0xc0) === 0xc0) {
        offset += 2
        break
      }
      offset += response[offset]! + 1
    }
    if (offset < response.length && response[offset] === 0) offset += 1
    offset += 4
  }
  if (offset > response.length) return undefined
  response.writeUInt16BE(0, 6)
  response.writeUInt16BE(0, 8)
  response.writeUInt16BE(0, 10)
  return response.subarray(0, offset)
}

async function answerDns(query: Buffer): Promise<Buffer> {
  try {
    return await forwardDns(query)
  } catch {
    return dnsError(query) ?? Buffer.alloc(0)
  }
}

async function startDns(): Promise<void> {
  const udp = createSocket('udp4')
  udp.on('message', (message, remote) => {
    void answerDns(message).then((answer) => {
      if (answer.length) udp.send(answer, remote.port, remote.address)
    })
  })
  await new Promise<void>((resolve, reject) => {
    udp.once('error', reject)
    udp.bind(dnsPort, '127.0.0.1', () => resolve())
  })
  const tcp = createTcpServer((socket) => {
    let buffered = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      if (buffered.length < 2) return
      const length = buffered.readUInt16BE(0)
      if (buffered.length < 2 + length) return
      const query = buffered.subarray(2, 2 + length)
      buffered = buffered.subarray(2 + length)
      void answerDns(query).then((answer) => {
        if (!answer.length) return socket.destroy()
        const prefix = Buffer.alloc(2)
        prefix.writeUInt16BE(answer.length)
        socket.write(Buffer.concat([prefix, answer]))
      })
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve, reject) => {
    tcp.once('error', reject)
    tcp.listen(dnsPort, '127.0.0.1', () => resolve())
  })
}

function setupTransparent(): void {
  if (!transparent) return
  try {
    // Rootless containers own this pod's network namespace, so iptables only
    // affects the guest pod. Loopback stays untouched (proxy and app).
    execFileSync('iptables', ['-t', 'nat', '-A', 'OUTPUT', '!', '-o', 'lo', '-p', 'tcp', '-j', 'REDIRECT', '--to-ports', String(proxyPort)], {
      stdio: 'ignore',
    })
  } catch (err) {
    log(`transparent redirect unavailable, using HTTP_PROXY env: ${(err as Error).message}`)
  }
}

async function main(): Promise<void> {
  if (!existsSync(netDir)) throw new Error(`net dir ${netDir} is not mounted`)
  if (existsSync(ingressSocket)) {
    try {
      const { unlinkSync } = await import('node:fs')
      unlinkSync(ingressSocket)
    } catch {}
  }
  const proxy = createTcpServer(handleProxy)
  proxy.on('error', (err) => log(`proxy server error: ${err.message}`))
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(proxyPort, '127.0.0.1', () => resolve())
  })
  const ingress = createTcpServer((client) => {
    const app = createConnection({ host: '127.0.0.1', port: appPort })
    app.once('connect', () => pipe(client, app))
    app.once('error', () => client.destroy())
    client.on('error', () => app.destroy())
  })
  ingress.on('error', (err) => log(`ingress server error: ${err.message}`))
  await new Promise<void>((resolve, reject) => {
    ingress.once('error', reject)
    ingress.listen(ingressSocket, () => resolve())
  })
  chmodSync(ingressSocket, 0o600)
  await startDns().catch((err: unknown) => {
    log(`DNS server unavailable: ${(err as Error).message}`)
  })
  setupTransparent()
  writeFileSync(
    join(netDir, 'ready'),
    JSON.stringify({
      proxyPort: (proxy.address() as AddressInfo).port,
      appPort,
      pid: process.pid,
      transparent,
    }),
  )
  log(`ready with proxy 127.0.0.1:${proxyPort}, app ${appPort}, transparent=${transparent}`)
  const stop = (): void => process.exit(0)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((err: unknown) => {
  log(`failed to start: ${(err as Error).stack ?? String(err)}`)
  process.exit(1)
})
