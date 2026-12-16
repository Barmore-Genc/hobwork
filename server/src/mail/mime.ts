import type { MailAddress, MailAttachment } from '../../../packages/sdk/src/mail.ts'

// Enough of RFC 5322, 2045-2047 and 2231 to read newsletters and receipts:
// headers, encoded words, nested multiparts, base64 and quoted-printable,
// charsets. Attachments are listed, never decoded for the hob.

export type ParsedMessage = {
  subject: string
  from: MailAddress[]
  to: MailAddress[]
  date: string | null
  messageId: string | null
  text: string
  html: string
  attachments: MailAttachment[]
}

type Headers = Map<string, string[]>

type Part = { headers: Headers; body: Buffer }

const MAX_DEPTH = 10

function splitHead(raw: Buffer): { head: string; body: Buffer } {
  const crlf = raw.indexOf('\r\n\r\n')
  const lf = raw.indexOf('\n\n')
  if (crlf === -1 && lf === -1) return { head: raw.toString('latin1'), body: Buffer.alloc(0) }
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) return { head: raw.subarray(0, crlf).toString('latin1'), body: raw.subarray(crlf + 4) }
  return { head: raw.subarray(0, lf).toString('latin1'), body: raw.subarray(lf + 2) }
}

function parseHeaders(head: string): Headers {
  const headers: Headers = new Map()
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ')
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const list = headers.get(name) ?? []
    list.push(line.slice(colon + 1).trim())
    headers.set(name, list)
  }
  return headers
}

function first(headers: Headers, name: string): string | undefined {
  return headers.get(name)?.[0]
}

export function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  const label = (charset ?? 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '')
  try {
    return new TextDecoder(label === 'us-ascii' || label === 'ascii' ? 'utf-8' : label).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function decodeQ(text: string, underscoreIsSpace: boolean): Buffer {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      out.push(parseInt(text.slice(i + 1, i + 3), 16))
      i += 2
    } else if (c === '_' && underscoreIsSpace) {
      out.push(0x20)
    } else {
      out.push(c.charCodeAt(0) & 0xff)
    }
  }
  return Buffer.from(out)
}

export function decodeQuotedPrintable(body: Buffer): Buffer {
  // Soft line breaks first, then escapes.
  return decodeQ(body.toString('latin1').replace(/=\r?\n/g, ''), false)
}

// RFC 2047. Whitespace between two encoded words is dropped.
export function decodeWords(value: string): string {
  const joined = value.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?[^?]+\?[BbQq]\?[^?]*\?=)/g, '$1')
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset: string, encoding: string, text: string) => {
    const bytes = encoding.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : decodeQ(text, true)
    return decodeBytes(bytes, charset.split('*')[0])
  })
}

// Header text arrives as latin1 bytes; UTF-8 sent raw (RFC 6532) is read back as UTF-8.
function headerText(value: string | undefined): string {
  if (value === undefined) return ''
  const bytes = Buffer.from(value, 'latin1')
  const utf8 = bytes.toString('utf8')
  return decodeWords(utf8.includes('�') ? value : utf8).trim()
}

type ContentType = { type: string; params: Record<string, string> }

function parseParams(value: string): ContentType {
  const [type = '', ...rest] = value.split(';')
  const params: Record<string, string> = {}
  const continued: Record<string, string[]> = {}
  for (const raw of rest) {
    const eq = raw.indexOf('=')
    if (eq === -1) continue
    let key = raw.slice(0, eq).trim().toLowerCase()
    let val = raw.slice(eq + 1).trim().replace(/^"(.*)"$/s, '$1')
    // RFC 2231: name*=utf-8''text and name*0=..., name*1=...
    const extended = key.endsWith('*')
    if (extended) {
      key = key.slice(0, -1)
      const m = /^([^']*)'[^']*'(.*)$/.exec(val)
      val = m ? decodeBytes(decodeQ(m[2]!.replace(/%/g, '='), false), m[1] || 'utf-8') : decodeQ(val.replace(/%/g, '='), false).toString('latin1')
    }
    const section = /^(.*)\*(\d+)$/.exec(key)
    if (section) {
      ;(continued[section[1]!] ??= [])[Number(section[2])] = val
    } else {
      params[key] = val
    }
  }
  for (const [key, parts] of Object.entries(continued)) params[key] ??= parts.join('')
  return { type: type.trim().toLowerCase(), params }
}

function transferDecode(body: Buffer, encoding: string | undefined): Buffer {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case 'base64':
      return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
    case 'quoted-printable':
      return decodeQuotedPrintable(body)
    default:
      return body
  }
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const text = body.toString('latin1')
  const delimiter = `--${boundary}`
  const parts: Buffer[] = []
  let start = -1
  let pos = 0
  while (pos <= text.length) {
    const at = text.indexOf(delimiter, pos)
    if (at === -1) break
    // A delimiter only counts at the start of a line.
    if (at !== 0 && text[at - 1] !== '\n') {
      pos = at + delimiter.length
      continue
    }
    if (start !== -1) {
      let end = at
      if (text[end - 1] === '\n') end--
      if (text[end - 1] === '\r') end--
      parts.push(body.subarray(start, Math.max(start, end)))
    }
    const after = at + delimiter.length
    if (text.startsWith('--', after)) return parts
    const lineEnd = text.indexOf('\n', after)
    if (lineEnd === -1) return parts
    start = lineEnd + 1
    pos = start
  }
  // No closing delimiter: the message was cut, keep what arrived.
  if (start !== -1 && start < body.length) parts.push(body.subarray(start))
  return parts
}

function leaves(part: Part, depth: number, out: Part[]): void {
  const contentType = parseParams(first(part.headers, 'content-type') ?? 'text/plain')
  const boundary = contentType.params.boundary
  if (contentType.type.startsWith('multipart/') && boundary && depth < MAX_DEPTH) {
    for (const raw of splitMultipart(part.body, boundary)) {
      const { head, body } = splitHead(raw)
      leaves({ headers: parseHeaders(head), body }, depth + 1, out)
    }
    return
  }
  out.push(part)
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '', zwj: '', shy: '' }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    return ENTITIES[name.toLowerCase()] ?? whole
  })
}

// Readable text from an HTML-only email: blocks become lines (empty ones
// dropped, newsletters are full of spacer rows), links keep their address
// after the words.
export function htmlToText(html: string): string {
  const text = html
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href: string, inner: string) => {
      const words = inner.replace(/<[^>]+>/g, ' ').trim()
      return /^https?:/i.test(href) && words ? `${words} (${href})` : inner
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(p|div|tr|li|h[1-6]|table|section|center)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|td|th|section|center)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/͏/g, '').replace(/[ \t ‌​]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n')
    .trim()
}

// "Name" <a@b>, c@d, Group: e@f; are all read as plain addresses.
export function parseAddresses(value: string | undefined): MailAddress[] {
  if (!value) return []
  const text = headerText(value)
  const out: MailAddress[] = []
  const pieces: string[] = []
  let current = ''
  let quoted = false
  let angle = 0
  for (const c of text) {
    if (c === '"' && angle === 0) quoted = !quoted
    if (!quoted) {
      if (c === '<') angle++
      if (c === '>') angle = Math.max(0, angle - 1)
    }
    if ((c === ',' || c === ';') && !quoted && angle === 0) {
      pieces.push(current)
      current = ''
    } else {
      current += c
    }
  }
  pieces.push(current)
  for (let piece of pieces) {
    piece = piece.replace(/^[^"<]*:\s*/, (group) => (group.includes('@') ? group : '')).trim()
    if (!piece) continue
    const angled = /^(.*?)<([^>]*)>\s*$/.exec(piece)
    if (angled) {
      out.push({ name: angled[1]!.trim().replace(/^"(.*)"$/, '$1').trim(), address: angled[2]!.trim() })
    } else if (piece.includes('@')) {
      out.push({ name: '', address: piece.replace(/\s*\(.*\)\s*$/, '').trim() })
    }
  }
  return out
}

function isoDate(value: string | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value.replace(/\s*\([^)]*\)\s*$/, ''))
  return Number.isNaN(time) ? null : new Date(time).toISOString()
}

export function parseMessage(raw: Buffer): ParsedMessage {
  const { head, body } = splitHead(raw)
  const headers = parseHeaders(head)
  const parts: Part[] = []
  leaves({ headers, body }, 0, parts)
  let text: string | undefined
  let html: string | undefined
  const attachments: MailAttachment[] = []
  for (const part of parts) {
    const contentType = parseParams(first(part.headers, 'content-type') ?? 'text/plain; charset=us-ascii')
    const disposition = parseParams(first(part.headers, 'content-disposition') ?? '')
    const filename = disposition.params.filename ?? contentType.params.name
    const inline = disposition.type !== 'attachment' && filename === undefined
    if (inline && contentType.type === 'text/plain' && text === undefined) {
      text = decodeBytes(transferDecode(part.body, first(part.headers, 'content-transfer-encoding')), contentType.params.charset)
    } else if (inline && contentType.type === 'text/html' && html === undefined) {
      html = decodeBytes(transferDecode(part.body, first(part.headers, 'content-transfer-encoding')), contentType.params.charset)
    } else if (!contentType.type.startsWith('multipart/')) {
      attachments.push({
        filename: filename !== undefined ? decodeWords(filename) : '',
        type: contentType.type,
        size: transferDecode(part.body, first(part.headers, 'content-transfer-encoding')).length,
      })
    }
  }
  const messageId = first(headers, 'message-id')?.trim() || null
  return {
    subject: headerText(first(headers, 'subject')),
    from: parseAddresses(first(headers, 'from')),
    to: parseAddresses(headers.get('to')?.join(', ')),
    date: isoDate(first(headers, 'date')),
    messageId,
    text: (text ?? (html !== undefined ? htmlToText(html) : '')).replace(/\r\n/g, '\n'),
    html: html ?? '',
    attachments,
  }
}
