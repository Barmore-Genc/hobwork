import { isIP } from 'node:net'

// Minimal DNS wire helpers for the container guard's local resolver. Queries
// are forwarded to the host over a Unix socket; the host answers A/AAAA with
// addresses resolved on the host (hobwork.internal is always 127.0.0.1).
// Anything else gets an empty NOERROR/NXDOMAIN answer so clients fail fast
// instead of hanging against `--network=none`.

const TYPE_A = 1
const TYPE_AAAA = 28
const CLASS_IN = 1

export type DnsQuery = {
  id: number
  flags: number
  name: string
  type: number
  questionEnd: number // byte offset after the question section
}

function readName(message: Buffer, start: number): { name: string; next: number } | undefined {
  const labels: string[] = []
  let offset = start
  let next = start
  let jumped = false
  for (let depth = 0; depth < 64; depth++) {
    if (offset >= message.length) return undefined
    const length = message[offset]!
    if (length === 0) {
      if (!jumped) next = offset + 1
      return { name: labels.join('.'), next }
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= message.length) return undefined
      const pointer = ((length & 0x3f) << 8) | message[offset + 1]!
      if (!jumped) next = offset + 2
      jumped = true
      offset = pointer
      continue
    }
    if (length > 63 || offset + 1 + length > message.length) return undefined
    labels.push(message.subarray(offset + 1, offset + 1 + length).toString('ascii'))
    offset += 1 + length
  }
  return undefined
}

export function parseDnsQuestion(message: Buffer): DnsQuery | undefined {
  if (message.length < 12) return undefined
  const qdcount = message.readUInt16BE(4)
  if (qdcount !== 1) return undefined
  const parsed = readName(message, 12)
  if (!parsed) return undefined
  const questionEnd = parsed.next + 4
  if (questionEnd > message.length) return undefined
  return {
    id: message.readUInt16BE(0),
    flags: message.readUInt16BE(2),
    name: parsed.name.toLowerCase().replace(/\.$/, ''),
    type: message.readUInt16BE(parsed.next),
    questionEnd,
  }
}

function encodeName(name: string): Buffer {
  if (!name) return Buffer.from([0])
  const parts = name.split('.').filter(Boolean)
  const chunks: Buffer[] = []
  for (const part of parts) {
    const bytes = Buffer.from(part, 'ascii')
    if (bytes.length > 63) throw new Error('DNS label too long')
    chunks.push(Buffer.from([bytes.length]), bytes)
  }
  chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

function ipv4Bytes(address: string): Buffer | undefined {
  if (isIP(address) !== 4) return undefined
  return Buffer.from(address.split('.').map((part) => Number(part)))
}

function ipv6Bytes(address: string): Buffer | undefined {
  if (isIP(address) !== 6) return undefined
  // Expand :: and parse hex groups.
  const [left, right] = address.split('::')
  const leftParts = left ? left.split(':') : []
  const rightParts = right ? right.split(':') : []
  const missing = 8 - (leftParts.length + rightParts.length)
  const parts = [...leftParts, ...Array(Math.max(0, missing)).fill('0'), ...rightParts]
  if (parts.length !== 8) return undefined
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(parts[i] || '0', 16) & 0xffff, i * 2)
  return out
}

export function buildDnsResponse(
  query: Buffer,
  addresses: string[],
  options: { nxdomain?: boolean } = {},
): Buffer {
  const parsed = parseDnsQuestion(query)
  if (!parsed) {
    if (query.length < 12) return Buffer.alloc(0)
    const response = Buffer.alloc(12)
    query.copy(response, 0, 0, 2)
    response.writeUInt16BE(0x8182, 2)
    return response
  }
  const question = query.subarray(12, parsed.questionEnd)
  const records: Buffer[] = []
  if (!options.nxdomain) {
    for (const address of addresses) {
      if (parsed.type === TYPE_A) {
        const bytes = ipv4Bytes(address)
        if (!bytes) continue
        const header = Buffer.alloc(12)
        header.writeUInt16BE(0xc00c, 0) // pointer to question name
        header.writeUInt16BE(TYPE_A, 2)
        header.writeUInt16BE(CLASS_IN, 4)
        header.writeUInt32BE(30, 6) // TTL
        header.writeUInt16BE(bytes.length, 10)
        records.push(Buffer.concat([header, bytes]))
      } else if (parsed.type === TYPE_AAAA) {
        const bytes = ipv6Bytes(address)
        if (!bytes) continue
        const header = Buffer.alloc(12)
        header.writeUInt16BE(0xc00c, 0)
        header.writeUInt16BE(TYPE_AAAA, 2)
        header.writeUInt16BE(CLASS_IN, 4)
        header.writeUInt32BE(30, 6)
        header.writeUInt16BE(bytes.length, 10)
        records.push(Buffer.concat([header, bytes]))
      }
    }
  }
  const header = Buffer.alloc(12)
  header.writeUInt16BE(parsed.id, 0)
  const rcode = options.nxdomain && records.length === 0 ? 3 : 0
  // QR=1, AA=1, RD copied, RA=0.
  const flags = 0x8180 | (parsed.flags & 0x0100) | rcode
  header.writeUInt16BE(flags, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(0, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(records.length, 10)
  // Re-encode the question from the parsed name to avoid copying compressed
  // pointers from a query we might not preserve.
  const questionBytes = parsed.type === TYPE_A || parsed.type === TYPE_AAAA
    ? Buffer.concat([encodeName(parsed.name), Buffer.from([parsed.type >> 8, parsed.type & 0xff, 0, 1])])
    : question
  return Buffer.concat([header, questionBytes, ...records])
}

export function dnsAddressesFor(name: string, addresses: string[]): { addresses: string[]; nxdomain: boolean } {
  if (name === 'hobwork.internal') return { addresses: ['127.0.0.1'], nxdomain: false }
  return { addresses, nxdomain: addresses.length === 0 }
}
