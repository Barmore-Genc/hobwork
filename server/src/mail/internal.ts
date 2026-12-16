import type { MailFetchResult, MailMessage } from '../../../packages/sdk/src/mail.ts'
import {
  MAIL_DEFAULT_LIMIT,
  MAIL_DEFAULT_PORT,
  MAIL_MAX_LIMIT,
  MAIL_MAX_MESSAGE_BYTES,
  MAIL_MAX_TEXT_CHARS,
  MAIL_TIMEOUT_MS,
  type MailRequest,
  type MailResponse,
} from '../../../packages/sdk/src/runner/protocol.ts'
import { hostMatches } from '../sandbox/egress.ts'
import { connectTls, ImapError, ImapSession, isPlainAscii, type ImapConnect } from './imap.ts'
import { parseMessage } from './mime.ts'

export type MailSecret = { value: string; hosts: string[] }

export type MailCallLog = {
  invocation?: number
  level: 'debug' | 'info' | 'warn'
  message: string
}

export type MailEndpointOptions = {
  // Secrets assigned to the hob, by env name.
  secrets: () => Record<string, MailSecret>
  connect?: ImapConnect
  timeoutMs?: number
  log?: (entry: MailCallLog) => void
}

const STATUS_BY_CODE: Record<string, number> = {
  no_login: 400,
  bad_login: 400,
  bad_request: 400,
  not_allowed: 403,
  login_failed: 403,
  mailbox_not_found: 404,
  connect_failed: 502,
  imap_error: 502,
  timeout: 504,
}

class BadRequest extends ImapError {
  constructor(message: string) {
    super('bad_request', message)
  }
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/

function wholeNumber(value: unknown, what: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequest(`${what} must be a whole number from ${min} to ${max}, got ${JSON.stringify(value)}`)
  }
  return value
}

function searchText(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 200 || !isPlainAscii(value)) {
    throw new BadRequest(`${what} must be plain ASCII text of at most 200 characters`)
  }
  return value
}

export function parseMailRequest(body: string): MailRequest {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    throw new BadRequest('The body is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadRequest('The body must be an object')
  const v = value as Record<string, unknown>
  if (v.action !== 'fetch') throw new BadRequest(`Unknown action ${JSON.stringify(v.action)}; the only one is "fetch"`)
  if (typeof v.login !== 'string' || !ENV.test(v.login)) {
    throw new BadRequest('login must be the env name of the secret with the login, e.g. "MAIL_LOGIN" (not ctx.secrets.MAIL_LOGIN)')
  }
  const host = typeof v.host === 'string' ? v.host.trim().toLowerCase().replace(/\.$/, '') : ''
  if (!HOST.test(host)) throw new BadRequest(`host must be the IMAP server's name, e.g. "imap.gmail.com", got ${JSON.stringify(v.host)}`)
  let mailbox: string | undefined
  if (v.mailbox !== undefined) {
    if (typeof v.mailbox !== 'string' || !v.mailbox || v.mailbox.length > 200 || !isPlainAscii(v.mailbox)) {
      throw new BadRequest('mailbox must be a plain ASCII mailbox name, e.g. "INBOX"')
    }
    mailbox = v.mailbox
  }
  let since: string | undefined
  if (v.since !== undefined && v.since !== null) {
    if (typeof v.since !== 'string' || !DAY.test(v.since) || Number.isNaN(Date.parse(v.since))) {
      throw new BadRequest(`since must be a day as YYYY-MM-DD or a Date, got ${JSON.stringify(v.since)}`)
    }
    since = v.since
  }
  const invocation = wholeNumber(v.invocation, 'invocation', 0, Number.MAX_SAFE_INTEGER)
  return {
    action: 'fetch',
    login: v.login,
    host,
    port: wholeNumber(v.port, 'port', 1, 65535),
    mailbox,
    afterUid: wholeNumber(v.afterUid, 'afterUid', 0, 2 ** 32 - 1),
    uidValidity: wholeNumber(v.uidValidity, 'uidValidity', 0, 2 ** 32 - 1),
    since,
    from: searchText(v.from, 'from'),
    subject: searchText(v.subject, 'subject'),
    limit: wholeNumber(v.limit, 'limit', 1, MAIL_MAX_LIMIT),
    ...(invocation === undefined ? {} : { invocation }),
  }
}

// A secret saved as a login on the Secrets page is "Basic base64(user:pass)",
// the Authorization header HTTP services take. "user:pass" works too.
export function readLogin(value: string): { user: string; password: string } | undefined {
  let pair = value
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value)
  if (basic) pair = Buffer.from(basic[1]!, 'base64').toString('utf8')
  const colon = pair.indexOf(':')
  if (colon <= 0 || colon === pair.length - 1) return undefined
  return { user: pair.slice(0, colon), password: pair.slice(colon + 1) }
}

function cut(text: string): { text: string; cut: boolean } {
  return text.length > MAIL_MAX_TEXT_CHARS ? { text: text.slice(0, MAIL_MAX_TEXT_CHARS), cut: true } : { text, cut: false }
}

function answer(response: MailResponse, status = 200): Response {
  return Response.json(response, { status })
}

function failure(code: string, message: string): Response {
  return answer({ ok: false, error: { code, message } }, STATUS_BY_CODE[code] ?? 502)
}

async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout()
          reject(new ImapError('timeout', `The mail server did not finish within ${Math.round(ms / 1000)} seconds`))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchMail(
  request: MailRequest,
  login: { user: string; password: string },
  connect: ImapConnect,
  timeoutMs: number,
): Promise<MailFetchResult> {
  const session = new ImapSession({ host: request.host, port: request.port ?? MAIL_DEFAULT_PORT, ...login, connect })
  const mailbox = request.mailbox ?? 'INBOX'
  const limit = request.limit ?? MAIL_DEFAULT_LIMIT
  const work = async (): Promise<MailFetchResult> => {
    await session.open()
    await session.login()
    const { uidValidity } = await session.examine(mailbox)
    const reset = request.uidValidity !== undefined && request.uidValidity !== uidValidity
    const afterUid = reset ? undefined : request.afterUid
    const uids = await session.search({ afterUid, since: request.since, from: request.from, subject: request.subject })
    // Carrying on: the oldest new ones, so nothing is skipped. Otherwise the newest.
    const picked = afterUid !== undefined ? uids.slice(0, limit) : uids.slice(-limit)
    const fetched = await session.fetch(picked, MAIL_MAX_MESSAGE_BYTES)
    await session.close()
    const messages: MailMessage[] = fetched.map((item) => {
      const parsed = parseMessage(item.raw)
      const text = cut(parsed.text)
      const html = cut(parsed.html)
      return {
        uid: item.uid,
        receivedAt: item.receivedAt,
        date: parsed.date,
        messageId: parsed.messageId,
        subject: parsed.subject,
        from: parsed.from,
        to: parsed.to,
        text: text.text,
        html: html.text,
        attachments: parsed.attachments,
        size: item.size,
        truncated: item.size > MAIL_MAX_MESSAGE_BYTES || text.cut || html.cut,
      }
    })
    return { mailbox, uidValidity, messages, more: uids.length > picked.length, reset }
  }
  try {
    return await withTimeout(work(), timeoutMs, () => session.destroy())
  } catch (err) {
    session.destroy()
    throw err
  }
}

export async function mailResponse(body: string, options: MailEndpointOptions): Promise<Response> {
  let request: MailRequest
  try {
    request = parseMailRequest(body)
  } catch (err) {
    if (err instanceof ImapError) return failure(err.code, err.message)
    throw err
  }
  const invocation = request.invocation
  const log = (level: MailCallLog['level'], message: string) => options.log?.({ invocation, level, message })
  const where = `${request.host} ${request.mailbox ?? 'INBOX'}`

  const secret = options.secrets()[request.login]
  if (!secret) {
    const message = `No secret is assigned to this hob as ${request.login}. Ask the user to save the mail login as a secret in Hobwork (Secrets, username and password; an app password for Gmail or iCloud) bound to ${request.host}, then assign it with assign_secret`
    log('warn', `Mail: ${where} refused: ${message}`)
    return failure('no_login', message)
  }
  if (!hostMatches(request.host, secret.hosts)) {
    const message = `The secret ${request.login} is not bound to ${request.host}. Ask for it with request_secret_hosts; the user approves it in Hobwork`
    log('warn', `Mail: ${where} refused: ${message}`)
    return failure('not_allowed', message)
  }
  const login = readLogin(secret.value)
  if (!login) {
    const message = `The secret ${request.login} is not a username and password. Ask the user to save it as a login on the Secrets page in Hobwork`
    log('warn', `Mail: ${where} refused: ${message}`)
    return failure('bad_login', message)
  }

  try {
    const result = await fetchMail(request, login, options.connect ?? connectTls, options.timeoutMs ?? MAIL_TIMEOUT_MS)
    log('info', `Mail: ${result.messages.length} message${result.messages.length === 1 ? '' : 's'} from ${where}${result.more ? ', more waiting' : ''}`)
    return answer({ ok: true, result })
  } catch (err) {
    const code = err instanceof ImapError ? err.code : 'imap_error'
    // The server's words, never the password: it is only ever sent, not echoed.
    const raw = err instanceof Error ? err.message : String(err)
    const message = raw.split(login.password).join('[password]')
    log('warn', `Mail: ${where} failed (${code}): ${message}`)
    return failure(code, message)
  }
}
