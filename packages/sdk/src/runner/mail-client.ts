import type { Mail, MailErrorCode, MailFetchOptions, MailFetchResult } from '../mail.ts'
import type { InternalPost } from './internal-post.ts'
import type { MailRequest, MailResponse } from './protocol.ts'

// The runner and the handler bundle each have their own copy of this class, so
// instanceof checks a brand instead of the prototype chain.
const BRAND = Symbol.for('hobwork.MailError')

export class MailError extends Error {
  code: MailErrorCode

  constructor(code: MailErrorCode, message: string) {
    super(message)
    this.name = 'MailError'
    this.code = code
    Object.defineProperty(this, BRAND, { value: true })
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[BRAND] === true
  }
}

export type MailSend = (request: Omit<MailRequest, 'invocation'>) => Promise<MailResponse>

function day(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new MailError('bad_request', 'since is not a valid date')
    return value.toISOString().slice(0, 10)
  }
  return value
}

export function createMailClient(send: MailSend): Mail {
  return {
    async fetch(options: MailFetchOptions): Promise<MailFetchResult> {
      const { since, ...rest } = options
      const sinceDay = day(since)
      const answer = await send({ action: 'fetch', ...rest, ...(sinceDay === undefined ? {} : { since: sinceDay }) })
      if (!answer.ok) throw new MailError(answer.error.code as MailErrorCode, answer.error.message)
      return answer.result as MailFetchResult
    },
  }
}

export function postMailSender(post: InternalPost, baseUrl: string, invocation?: () => number | undefined): MailSend {
  return async (request) => {
    const res = await post(baseUrl, '/v1/mail', JSON.stringify({ ...request, invocation: invocation?.() }))
    const body = (await res.json().catch(() => undefined)) as MailResponse | { error?: string } | undefined
    if (body && 'ok' in body) return body
    if (res.status === 404) {
      throw new MailError('not_available', 'Mail is read by deployed handlers and branch previews, not in workspaces. In tests, pass mail to createTestContext')
    }
    throw new MailError('host_error', `The host could not answer the mail call: HTTP ${res.status}${body?.error ? ` ${body.error}` : ''}`)
  }
}
