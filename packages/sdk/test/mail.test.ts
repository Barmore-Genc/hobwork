import { expect, test } from 'vitest'
import { MailError } from '../src/index.ts'
import { createMailClient, type MailSend } from '../src/runner/mail-client.ts'
import { createTestContext } from '../src/testing.ts'

test('sends the options as one fetch request, with a Date as its day', async () => {
  const requests: unknown[] = []
  const send: MailSend = async (request) => {
    requests.push(request)
    return { ok: true, result: { mailbox: 'INBOX', uidValidity: 1, messages: [], more: false, reset: false } }
  }
  const mail = createMailClient(send)
  const result = await mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.gmail.com', since: new Date('2026-12-03T22:00:00Z'), from: 'bathandbodyworks', afterUid: 4 })
  expect(result).toEqual({ mailbox: 'INBOX', uidValidity: 1, messages: [], more: false, reset: false })
  expect(requests).toEqual([{ action: 'fetch', login: 'MAIL_LOGIN', host: 'imap.gmail.com', since: '2026-12-03', from: 'bathandbodyworks', afterUid: 4 }])
})

test('a refusal becomes a MailError with its code', async () => {
  const mail = createMailClient(async () => ({ ok: false, error: { code: 'login_failed', message: 'Invalid credentials' } }))
  const error = await mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.gmail.com' }).catch((err: unknown) => err)
  expect(error).toBeInstanceOf(MailError)
  expect(error).toMatchObject({ code: 'login_failed', message: 'Invalid credentials' })
  await expect(mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.gmail.com', since: new Date('nope') })).rejects.toMatchObject({ code: 'bad_request' })
})

test('createTestContext: ctx.mail rejects until stubbed, and a stub is used as given', async () => {
  await expect(createTestContext().mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.gmail.com' })).rejects.toThrow('Pass mail: { fetch } to createTestContext')
  const ctx = createTestContext({ mail: { fetch: async () => ({ mailbox: 'INBOX', uidValidity: 3, messages: [], more: false, reset: false }) } })
  expect((await ctx.mail.fetch({ login: 'MAIL_LOGIN', host: 'imap.gmail.com' })).uidValidity).toBe(3)
})
