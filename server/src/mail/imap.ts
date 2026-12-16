import { lookup } from 'node:dns/promises'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import type { MailErrorCode } from '../../../packages/sdk/src/mail.ts'
import { isPublicAddress } from '../public-address.ts'

// A read-only IMAP4rev1 client for one mailbox fetch: sign in, EXAMINE (never
// SELECT, so nothing is marked read or expunged), UID SEARCH, UID FETCH with
// BODY.PEEK, LOGOUT. Hand-written rather than a dependency: the host only
// needs this much, and every line of it runs with a person's mail password.

export class ImapError extends Error {
  code: MailErrorCode
  constructor(code: MailErrorCode, message: string) {
    super(message)
    this.name = 'ImapError'
    this.code = code
  }
}

export type ImapConnect = (host: string, port: number) => Promise<Duplex>

// Connects over TLS to a public address of the host, checked after the lookup
// and connected by address so a second lookup cannot point somewhere else.
export const connectTls: ImapConnect = async (host, port) => {
  let addresses: { address: string }[]
  try {
    addresses = await lookup(host, { all: true })
  } catch (err) {
    throw new ImapError('connect_failed', `Could not look up ${host}: ${(err as Error).message}`)
  }
  const address = addresses.find((a) => isPublicAddress(a.address))?.address
  if (!address) throw new ImapError('not_allowed', `${host} is not on the public internet, and the host reads mail only from public servers`)
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: address, port, servername: host })
    socket.once('secureConnect', () => {
      socket.removeAllListeners('error')
      resolve(socket)
    })
    socket.once('error', (err) => reject(new ImapError('connect_failed', `Could not connect to ${host}:${port}: ${err.message}`)))
  })
}

// One token of a response: an atom, a string (quoted or literal) or a list.
export type Token = string | Buffer | Token[] | null

type Line = { segments: (string | Buffer)[]; text: string }

export class ResponseReader {
  private buffer: Buffer = Buffer.alloc(0)
  private waiting: (() => void) | undefined
  private ended: Error | undefined

  constructor(socket: Duplex) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
      this.wake()
    })
    const end = (err?: Error) => {
      this.ended ??= err ?? new ImapError('imap_error', 'The server closed the connection')
      this.wake()
    }
    socket.on('end', () => end())
    socket.on('close', () => end())
    socket.on('error', (err) => end(new ImapError('imap_error', `Connection error: ${err.message}`)))
  }

  private wake() {
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.()
  }

  private async need(test: () => boolean): Promise<void> {
    while (!test()) {
      if (this.ended) throw this.ended
      await new Promise<void>((resolve) => (this.waiting = resolve))
    }
  }

  // A whole response: lines joined across literals ({n} then n bytes).
  async read(): Promise<Line> {
    const segments: (string | Buffer)[] = []
    let text = ''
    for (;;) {
      await this.need(() => this.buffer.indexOf('\r\n') !== -1)
      const end = this.buffer.indexOf('\r\n')
      const line = this.buffer.subarray(0, end).toString('utf8')
      this.buffer = this.buffer.subarray(end + 2)
      const literal = /\{(\d+)\+?\}$/.exec(line)
      if (!literal) {
        segments.push(line)
        text += line
        return { segments, text }
      }
      const size = Number(literal[1])
      const before = line.slice(0, literal.index)
      segments.push(before)
      text += `${before}{literal}`
      await this.need(() => this.buffer.length >= size)
      segments.push(Buffer.from(this.buffer.subarray(0, size)))
      this.buffer = this.buffer.subarray(size)
    }
  }
}

// Turns a response's segments into tokens. Brackets stay inside atoms
// (BODY[]<0>), which is all this client asks for.
export function tokenize(segments: (string | Buffer)[]): Token[] {
  const root: Token[] = []
  const stack: Token[][] = [root]
  const top = () => stack[stack.length - 1]!
  for (const segment of segments) {
    if (Buffer.isBuffer(segment)) {
      top().push(segment)
      continue
    }
    let i = 0
    while (i < segment.length) {
      const c = segment[i]!
      if (c === ' ') {
        i++
      } else if (c === '(') {
        const list: Token[] = []
        top().push(list)
        stack.push(list)
        i++
      } else if (c === ')') {
        if (stack.length > 1) stack.pop()
        i++
      } else if (c === '"') {
        let value = ''
        i++
        while (i < segment.length && segment[i] !== '"') {
          if (segment[i] === '\\' && i + 1 < segment.length) i++
          value += segment[i]
          i++
        }
        i++
        top().push(value)
      } else {
        let j = i
        let depth = 0
        while (j < segment.length) {
          const d = segment[j]!
          if (d === '[') depth++
          else if (d === ']') depth = Math.max(0, depth - 1)
          else if (depth === 0 && (d === ' ' || d === '(' || d === ')')) break
          j++
        }
        const atom = segment.slice(i, j)
        top().push(atom === 'NIL' ? null : atom)
        i = j
      }
    }
  }
  return root
}

// IMAP's quoted string. Anything else (non-ASCII, line breaks) is refused by
// the caller, so no literal is ever needed for a search.
export function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`
}

export function isPlainAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// YYYY-MM-DD to IMAP's 1-Feb-2026.
export function imapDate(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  return `${d}-${MONTHS[m! - 1]}-${y}`
}

export type SearchQuery = { afterUid?: number; since?: string; from?: string; subject?: string }

export function searchCriteria(query: SearchQuery): string {
  const parts: string[] = []
  if (query.afterUid !== undefined) parts.push(`UID ${query.afterUid + 1}:*`)
  if (query.since !== undefined) parts.push(`SINCE ${imapDate(query.since)}`)
  if (query.from !== undefined) parts.push(`FROM ${quote(query.from)}`)
  if (query.subject !== undefined) parts.push(`SUBJECT ${quote(query.subject)}`)
  return parts.length ? parts.join(' ') : 'ALL'
}

export type FetchedRaw = { uid: number; receivedAt: string; size: number; raw: Buffer }

export type ImapSessionOptions = {
  host: string
  port: number
  user: string
  password: string
  connect: ImapConnect
}

export class ImapSession {
  private reader!: ResponseReader
  private socket!: Duplex
  private tag = 0
  private readonly options: ImapSessionOptions

  constructor(options: ImapSessionOptions) {
    this.options = options
  }

  async open(): Promise<void> {
    this.socket = await this.options.connect(this.options.host, this.options.port)
    this.reader = new ResponseReader(this.socket)
    const greeting = await this.reader.read()
    if (/^\* BYE/i.test(greeting.text)) throw new ImapError('connect_failed', `The server refused the connection: ${greeting.text.slice(6)}`)
    if (!/^\* (OK|PREAUTH)/i.test(greeting.text)) throw new ImapError('imap_error', `Not an IMAP server: ${greeting.text.slice(0, 100)}`)
  }

  // Runs a command and returns the untagged responses before its tagged OK.
  async command(command: string, failure: MailErrorCode = 'imap_error', continuation?: string): Promise<Line[]> {
    const tag = `h${++this.tag}`
    this.socket.write(`${tag} ${command}\r\n`)
    const untagged: Line[] = []
    for (;;) {
      const line = await this.reader.read()
      if (line.text.startsWith('+')) {
        // Only AUTHENTICATE asks for more; anything else is cancelled.
        this.socket.write(`${continuation ?? '*'}\r\n`)
        continuation = '*'
        continue
      }
      if (line.text.startsWith(`${tag} `)) {
        const status = line.text.slice(tag.length + 1)
        if (/^OK/i.test(status)) return untagged
        throw new ImapError(failure, status.replace(/^(NO|BAD)\s*/i, '').replace(/^\[[^\]]*\]\s*/, '') || status)
      }
      untagged.push(line)
    }
  }

  async login(): Promise<void> {
    const { user, password } = this.options
    if (isPlainAscii(user) && isPlainAscii(password)) {
      await this.command(`LOGIN ${quote(user)} ${quote(password)}`, 'login_failed')
    } else {
      // A UTF-8 password does not fit a quoted string; SASL PLAIN carries it.
      const plain = Buffer.from(`\0${user}\0${password}`, 'utf8').toString('base64')
      await this.command('AUTHENTICATE PLAIN', 'login_failed', plain)
    }
  }

  async examine(mailbox: string): Promise<{ uidValidity: number }> {
    if (!isPlainAscii(mailbox)) throw new ImapError('bad_request', 'mailbox must be plain ASCII')
    const lines = await this.command(`EXAMINE ${quote(mailbox)}`, 'mailbox_not_found')
    for (const line of lines) {
      const m = /\[UIDVALIDITY (\d+)\]/i.exec(line.text)
      if (m) return { uidValidity: Number(m[1]) }
    }
    throw new ImapError('imap_error', 'The server did not say the mailbox UIDVALIDITY')
  }

  async search(query: SearchQuery): Promise<number[]> {
    const lines = await this.command(`UID SEARCH ${searchCriteria(query)}`)
    const uids: number[] = []
    for (const line of lines) {
      const m = /^\* SEARCH\b(.*)$/i.exec(line.text)
      if (!m) continue
      for (const n of m[1]!.trim().split(/\s+/)) if (/^\d+$/.test(n)) uids.push(Number(n))
    }
    // "UID n:*" always matches the newest message, even below n.
    const after = query.afterUid
    return [...new Set(uids)].filter((uid) => after === undefined || uid > after).sort((a, b) => a - b)
  }

  async fetch(uids: number[], maxBytes: number): Promise<FetchedRaw[]> {
    if (!uids.length) return []
    const lines = await this.command(`UID FETCH ${uids.join(',')} (UID INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${maxBytes}>)`)
    const out: FetchedRaw[] = []
    for (const line of lines) {
      if (!/^\* \d+ FETCH/i.test(line.text)) continue
      const tokens = tokenize(line.segments)
      const items = tokens.find((t): t is Token[] => Array.isArray(t))
      if (!items) continue
      const item: Record<string, Token> = {}
      for (let i = 0; i + 1 < items.length; i += 2) {
        const key = items[i]
        if (typeof key === 'string') item[key.toUpperCase().replace(/^BODY\[\]<0>$/, 'BODY[]')] = items[i + 1]!
      }
      const uid = Number(item.UID)
      if (!Number.isInteger(uid)) continue
      const body = item['BODY[]']
      const received = Date.parse(String(item.INTERNALDATE ?? ''))
      out.push({
        uid,
        receivedAt: Number.isNaN(received) ? new Date(0).toISOString() : new Date(received).toISOString(),
        size: Number(item['RFC822.SIZE']) || 0,
        raw: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : '', 'utf8'),
      })
    }
    return out.sort((a, b) => a.uid - b.uid)
  }

  async close(): Promise<void> {
    try {
      this.socket.write('h0 LOGOUT\r\n')
    } catch {
      // Closing anyway.
    }
    this.socket.destroy()
  }

  destroy(): void {
    this.socket?.destroy()
  }
}
