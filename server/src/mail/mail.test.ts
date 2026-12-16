import { afterEach, expect, test } from 'vitest'
import type { MailFetchResult } from '../../../packages/sdk/src/mail.ts'
import { startFakeImap, type FakeImap, type FakeImapOptions } from './fake-imap.ts'
import { searchCriteria, tokenize } from './imap.ts'
import { mailResponse, readLogin, type MailCallLog, type MailEndpointOptions } from './internal.ts'
import { decodeWords, htmlToText, parseAddresses, parseMessage } from './mime.ts'

const CRLF = (lines: string[]) => lines.join('\r\n')

const SALE = CRLF([
  'From: "Bath & Body Works" <bathandbodyworks@e.bathandbodyworks.com>',
  'To: Someone <someone@example.com>',
  'Subject: =?UTF-8?Q?=F0=9F=95=AF=EF=B8=8F_ALL_3-Wick_Candles_=2412.95?= =?UTF-8?Q?_today_only?=',
  'Date: Fri, 04 Dec 2026 07:02:11 -0600',
  'Message-ID: <sale-1@e.bathandbodyworks.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Candle Day =E2=80=93 all 3-wick candles $12.95. Ends 12/6. Use code CANDLE=',
  'DAY at checkout.',
  '--b1',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('<html><body><p>Candle Day</p><p>All 3-wick candles <b>$12.95</b></p></body></html>').toString('base64'),
  '--b1--',
  '',
])

const HTML_ONLY = CRLF([
  'From: Bath & Body Works <bathandbodyworks@e.bathandbodyworks.com>',
  'Subject: Buy 3, Get 3 FREE',
  'Date: Mon, 07 Dec 2026 09:00:00 +0000',
  'Content-Type: text/html; charset=iso-8859-1',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<style>p{color:red}</style><p>Buy 3, Get 3 FREE&nbsp;on body care</p><a href=3D"https://www.bathandbodyworks.com/s">Shop now</a><p>Caf=E9 sale</p>',
  '',
])

const WITH_ATTACHMENT = CRLF([
  'From: shop@example.com',
  'Subject: Your receipt',
  'Content-Type: multipart/mixed; boundary=outer',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary=inner',
  '',
  '--inner',
  'Content-Type: text/plain',
  '',
  'Thanks for your order.',
  '--inner--',
  '--outer',
  'Content-Type: application/pdf; name="receipt.pdf"',
  'Content-Disposition: attachment; filename*=utf-8\'\'re%C3%A7u.pdf',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 fake').toString('base64'),
  '--outer--',
  '',
])

const OTHER = CRLF(['From: friend@example.com', 'Subject: Dinner?', 'Content-Type: text/plain', '', 'See you at 7.', ''])

const USER = 'someone@example.com'
const PASSWORD = 'abcd efgh ijkl mnop'
const LOGIN = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`

let imap: FakeImap | undefined

afterEach(async () => {
  await imap?.close()
  imap = undefined
})

async function fake(options: Partial<FakeImapOptions> = {}): Promise<FakeImap> {
  imap = await startFakeImap({
    user: USER,
    password: PASSWORD,
    mailboxes: {
      INBOX: [
        { uid: 3, raw: OTHER, receivedAt: '2026-11-20T10:00:00Z' },
        { uid: 5, raw: SALE, receivedAt: '2026-12-04T13:02:11Z' },
        { uid: 9, raw: HTML_ONLY, receivedAt: '2026-12-07T09:00:00Z' },
        { uid: 12, raw: WITH_ATTACHMENT, receivedAt: '2026-12-08T09:00:00Z' },
      ],
    },
    ...options,
  })
  return imap
}

type Answer = { status: number; body: { ok: boolean; result?: MailFetchResult; error?: { code: string; message: string } } }

async function call(request: object, options: Partial<MailEndpointOptions> = {}, logged: MailCallLog[] = []): Promise<Answer> {
  const res = await mailResponse(JSON.stringify(request), {
    secrets: () => ({ MAIL_LOGIN: { value: LOGIN, hosts: ['imap.example.com'] } }),
    connect: imap?.connect,
    log: (entry) => logged.push(entry),
    ...options,
  })
  return { status: res.status, body: (await res.json()) as Answer['body'] }
}

const FETCH = { action: 'fetch', login: 'MAIL_LOGIN', host: 'imap.example.com' }

test('parses a multipart sale email: encoded subject, quoted-printable text, base64 HTML', () => {
  const message = parseMessage(Buffer.from(SALE))
  expect(message.subject).toBe('🕯️ ALL 3-Wick Candles $12.95 today only')
  expect(message.from).toEqual([{ name: 'Bath & Body Works', address: 'bathandbodyworks@e.bathandbodyworks.com' }])
  expect(message.to).toEqual([{ name: 'Someone', address: 'someone@example.com' }])
  expect(message.date).toBe('2026-12-04T13:02:11.000Z')
  expect(message.messageId).toBe('<sale-1@e.bathandbodyworks.com>')
  expect(message.text).toBe('Candle Day – all 3-wick candles $12.95. Ends 12/6. Use code CANDLEDAY at checkout.')
  expect(message.html).toContain('<b>$12.95</b>')
  expect(message.attachments).toEqual([])
})

test('an HTML-only email gets text made from its HTML, in its own charset', () => {
  const message = parseMessage(Buffer.from(HTML_ONLY))
  expect(message.html).toContain('Café sale')
  expect(message.text).toBe('Buy 3, Get 3 FREE on body care\nShop now (https://www.bathandbodyworks.com/s)\nCafé sale')
})

test('nested multiparts find the text, and attachments are listed with RFC 2231 names', () => {
  const message = parseMessage(Buffer.from(WITH_ATTACHMENT))
  expect(message.text).toBe('Thanks for your order.')
  expect(message.attachments).toEqual([{ filename: 'reçu.pdf', type: 'application/pdf', size: 13 }])
})

test('header helpers: encoded words, address lists, HTML entities', () => {
  expect(decodeWords('=?ISO-8859-1?Q?Andr=E9?= =?ISO-8859-1?Q?_Pirard?=')).toBe('André Pirard')
  expect(decodeWords('=?utf-8?B?U2FsZSDwn5Wv?=')).toBe('Sale 🕯')
  expect(parseAddresses('"Doe, Jane" <jane@x.com>, bob@y.org (Bob), Team: a@z.com;')).toEqual([
    { name: 'Doe, Jane', address: 'jane@x.com' },
    { name: '', address: 'bob@y.org' },
    { name: '', address: 'a@z.com' },
  ])
  expect(htmlToText('<div>A &amp; B&#33;</div><script>x()</script><br>C')).toBe('A & B!\nC')
})

test('reads a login saved as a username and password, or as user:password', () => {
  expect(readLogin(LOGIN)).toEqual({ user: USER, password: PASSWORD })
  expect(readLogin('me@example.com:pass:with:colons')).toEqual({ user: 'me@example.com', password: 'pass:with:colons' })
  expect(readLogin('justatoken')).toBeUndefined()
  expect(readLogin('Bearer abc')).toBeUndefined()
})

test('tokenizes literals, quoted strings, lists and NIL', () => {
  const tokens = tokenize(['* 1 FETCH (UID 5 INTERNALDATE "04-Dec-2026 13:02:11 +0000" BODY[]<0> ', Buffer.from('raw'), ' X NIL)'])
  expect(tokens).toEqual(['*', '1', 'FETCH', ['UID', '5', 'INTERNALDATE', '04-Dec-2026 13:02:11 +0000', 'BODY[]<0>', Buffer.from('raw'), 'X', null]])
  expect(searchCriteria({})).toBe('ALL')
  expect(searchCriteria({ afterUid: 4, since: '2026-12-01', from: 'bath"and', subject: 'a\\b' })).toBe(
    'UID 5:* SINCE 1-Dec-2026 FROM "bath\\"and" SUBJECT "a\\\\b"',
  )
})

test('fetches matching mail read-only, newest first page, then carries on after a UID', async () => {
  const server = await fake()
  const logged: MailCallLog[] = []
  const first = await call({ ...FETCH, from: 'bathandbodyworks', limit: 1, invocation: 3 }, {}, logged)
  expect(first.status).toBe(200)
  expect(first.body.result).toMatchObject({ mailbox: 'INBOX', uidValidity: 7, more: true, reset: false })
  // Without afterUid: the newest one.
  expect(first.body.result!.messages.map((m) => m.uid)).toEqual([9])
  expect(first.body.result!.messages[0]).toMatchObject({
    subject: 'Buy 3, Get 3 FREE',
    receivedAt: '2026-12-07T09:00:00.000Z',
    truncated: false,
  })

  const next = await call({ ...FETCH, from: 'bathandbodyworks', afterUid: 5, uidValidity: 7 })
  expect(next.body.result!.messages.map((m) => m.uid)).toEqual([9])
  expect(next.body.result!.more).toBe(false)

  const carry = await call({ ...FETCH, afterUid: 0, uidValidity: 7, limit: 2 })
  // Carrying on: the oldest new ones first, so none is skipped.
  expect(carry.body.result!.messages.map((m) => m.uid)).toEqual([3, 5])
  expect(carry.body.result!.more).toBe(true)

  const none = await call({ ...FETCH, afterUid: 12, uidValidity: 7 })
  expect(none.body.result!.messages).toEqual([])

  // Never SELECT (marks read, may expunge), never a fetch without PEEK.
  expect(server.commands.some((c) => /^SELECT/i.test(c))).toBe(false)
  const fetches = server.commands.filter((c) => /^UID FETCH/i.test(c))
  expect(fetches.length).toBeGreaterThan(0)
  for (const c of fetches) expect(c).toContain('BODY.PEEK[]')
  expect(server.connectedTo[0]).toEqual({ host: 'imap.example.com', port: 993 })
  expect(logged).toEqual([{ invocation: 3, level: 'info', message: 'Mail: 1 message from imap.example.com INBOX, more waiting' }])
  expect(JSON.stringify(logged)).not.toContain(PASSWORD)
})

test('searches by day and subject and reads another mailbox', async () => {
  await fake({ mailboxes: { INBOX: [], 'Deals/BBW': [{ uid: 1, raw: SALE, receivedAt: '2026-12-04T13:02:11Z' }, { uid: 2, raw: OTHER, receivedAt: '2026-11-01T00:00:00Z' }] } })
  const answer = await call({ ...FETCH, mailbox: 'Deals/BBW', since: '2026-12-01', subject: 'candles' })
  expect(answer.body.result!.messages.map((m) => m.uid)).toEqual([1])
  expect(answer.body.result!.mailbox).toBe('Deals/BBW')
  const missing = await call({ ...FETCH, mailbox: 'Nope' })
  expect(missing.status).toBe(404)
  expect(missing.body.error!.code).toBe('mailbox_not_found')
})

test('a changed UIDVALIDITY ignores afterUid and says reset', async () => {
  await fake({ uidValidity: 99 })
  const answer = await call({ ...FETCH, afterUid: 12, uidValidity: 7, limit: 2 })
  expect(answer.body.result).toMatchObject({ uidValidity: 99, reset: true, more: true })
  expect(answer.body.result!.messages.map((m) => m.uid)).toEqual([9, 12])
})

test('a wrong password is login_failed, and the password never appears in the answer or log', async () => {
  await fake({ password: 'something else' })
  const logged: MailCallLog[] = []
  const answer = await call(FETCH, {}, logged)
  expect(answer.status).toBe(403)
  expect(answer.body.error).toEqual({ code: 'login_failed', message: 'Invalid credentials (Failure)' })
  expect(logged[0]).toMatchObject({ level: 'warn', message: 'Mail: imap.example.com INBOX failed (login_failed): Invalid credentials (Failure)' })
  expect(JSON.stringify([answer, logged])).not.toContain(PASSWORD)
})

test('a password outside ASCII signs in with AUTHENTICATE PLAIN', async () => {
  const server = await fake({ password: 'pässwörd' })
  const login = `Basic ${Buffer.from(`${USER}:pässwörd`).toString('base64')}`
  const answer = await call(FETCH, { secrets: () => ({ MAIL_LOGIN: { value: login, hosts: ['imap.example.com'] } }) })
  expect(answer.body.ok).toBe(true)
  expect(server.commands).toContain('AUTHENTICATE PLAIN')
  expect(server.commands.some((c) => c.startsWith('LOGIN'))).toBe(false)
})

test('refuses before connecting: no secret, a server the secret is not bound to, a secret that is not a login', async () => {
  const server = await fake()
  const missing = await call({ ...FETCH, login: 'OTHER' })
  expect(missing.status).toBe(400)
  expect(missing.body.error!.code).toBe('no_login')
  expect(missing.body.error!.message).toContain('assign_secret')

  const elsewhere = await call({ ...FETCH, host: 'imap.attacker.example' })
  expect(elsewhere.status).toBe(403)
  expect(elsewhere.body.error!.code).toBe('not_allowed')
  expect(elsewhere.body.error!.message).toContain('request_secret_hosts')

  const token = await call(FETCH, { secrets: () => ({ MAIL_LOGIN: { value: 'sk-abc', hosts: ['imap.example.com'] } }) })
  expect(token.body.error!.code).toBe('bad_login')

  // A wildcard binding covers the server.
  const wildcard = await call(FETCH, { secrets: () => ({ MAIL_LOGIN: { value: LOGIN, hosts: ['*.example.com'] } }) })
  expect(wildcard.body.ok).toBe(true)
  expect(server.connectedTo).toHaveLength(1)
})

test('bad requests say what is wrong', async () => {
  const cases: [object, string][] = [
    [{ ...FETCH, action: 'send' }, 'Unknown action'],
    [{ ...FETCH, login: 'GONDOLIN_SECRET_x y' }, 'env name'],
    [{ ...FETCH, host: 'http://imap.example.com' }, "IMAP server's name"],
    [{ ...FETCH, limit: 500 }, 'limit must be a whole number from 1 to 25'],
    [{ ...FETCH, since: 'yesterday' }, 'YYYY-MM-DD'],
    [{ ...FETCH, from: 'café' }, 'plain ASCII'],
  ]
  for (const [request, message] of cases) {
    const answer = await call(request)
    expect(answer.status).toBe(400)
    expect(answer.body.error!.message).toContain(message)
  }
})

test('a server that stops answering times out', async () => {
  await fake({ stall: true })
  const answer = await call(FETCH, { timeoutMs: 200 })
  expect(answer.status).toBe(504)
  expect(answer.body.error!.code).toBe('timeout')
})

test('a message larger than the fetch limit is cut and marked truncated', async () => {
  const big = CRLF(['From: bathandbodyworks@e.bathandbodyworks.com', 'Subject: Big', 'Content-Type: text/plain', '', 'x'.repeat(150_000), ''])
  await fake({ mailboxes: { INBOX: [{ uid: 1, raw: big }] } })
  const answer = await call(FETCH)
  const message = answer.body.result!.messages[0]!
  expect(message.text.length).toBe(100_000)
  expect(message.truncated).toBe(true)
})
