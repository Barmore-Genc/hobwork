import { expect, test } from 'vitest'
import { looksLikeTls, parseClientHelloSni } from './guard/tls.ts'

function clientHello(sni?: string): Buffer {
  const bodyParts: Buffer[] = [Buffer.from([3, 3]), Buffer.alloc(32, 1), Buffer.from([0]), Buffer.from([0, 2, 0, 0x2f]), Buffer.from([1, 0])]
  const extensions: Buffer[] = []
  if (sni) {
    const name = Buffer.from(sni, 'ascii')
    const entry = Buffer.concat([Buffer.from([0]), Buffer.from([name.length >> 8, name.length & 0xff]), name])
    const list = Buffer.concat([Buffer.from([entry.length >> 8, entry.length & 0xff]), entry])
    extensions.push(Buffer.concat([Buffer.from([0, 0]), Buffer.from([list.length >> 8, list.length & 0xff]), list]))
  }
  const ext = Buffer.concat(extensions)
  bodyParts.push(Buffer.from([ext.length >> 8, ext.length & 0xff]), ext)
  const body = Buffer.concat(bodyParts)
  const handshake = Buffer.concat([
    Buffer.from([1, (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff]),
    body,
  ])
  return Buffer.concat([Buffer.from([0x16, 3, 1, (handshake.length >> 8) & 0xff, handshake.length & 0xff]), handshake])
}

test('parses the SNI from a TLS ClientHello and ignores non-TLS bytes', () => {
  expect(parseClientHelloSni(clientHello('api.example.com'))).toBe('api.example.com')
  expect(parseClientHelloSni(clientHello())).toBeUndefined()
  expect(parseClientHelloSni(Buffer.from('GET / HTTP/1.1\r\n'))).toBeUndefined()
  expect(looksLikeTls(clientHello('a.test'))).toBe(true)
  expect(looksLikeTls(Buffer.from('GET /'))).toBe(false)
})
