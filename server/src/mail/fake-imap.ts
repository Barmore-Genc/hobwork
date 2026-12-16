import { createServer, connect, type Server, type Socket } from 'node:net'
import type { ImapConnect } from './imap.ts'

// A small IMAP server for tests: one account, mailboxes of raw messages, and a
// record of every command, so tests can check the client only reads.

export type FakeMessage = { uid: number; raw: string; receivedAt?: string }

export type FakeImapOptions = {
  user: string
  password: string
  mailboxes: Record<string, FakeMessage[]>
  uidValidity?: number
  // Stop answering after the greeting, for timeout tests.
  stall?: boolean
}

export type FakeImap = {
  connect: ImapConnect
  commands: string[]
  connectedTo: { host: string; port: number }[]
  close(): Promise<void>
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 }

function header(raw: string, name: string): string {
  const m = new RegExp(`^${name}:(.*(?:\\r?\\n[ \\t].*)*)`, 'im').exec(raw)
  return m ? m[1]!.replace(/\r?\n[ \t]+/g, ' ').trim() : ''
}

function imapInternalDate(iso: string): string {
  const d = new Date(iso)
  const mon = Object.keys(MONTHS)[d.getUTCMonth()]!
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getUTCDate())}-${mon[0]!.toUpperCase()}${mon.slice(1)}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`
}

function unquote(text: string): string {
  return text.replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1')
}

function search(messages: FakeMessage[], criteria: string): number[] {
  let out = messages
  const uid = /UID (\d+):\*/.exec(criteria)
  if (uid) {
    const from = Number(uid[1])
    const max = Math.max(0, ...messages.map((m) => m.uid))
    // Like real servers: n:* with n above the newest UID still means the newest.
    out = out.filter((m) => m.uid >= Math.min(from, max))
  }
  const since = /SINCE (\d+)-(\w+)-(\d+)/.exec(criteria)
  if (since) {
    const day = Date.UTC(Number(since[3]), MONTHS[since[2]!.toLowerCase()]!, Number(since[1]))
    out = out.filter((m) => Date.parse(m.receivedAt ?? '2026-01-01T00:00:00Z') >= day)
  }
  const from = /FROM ("(?:[^"\\]|\\.)*")/.exec(criteria)
  if (from) out = out.filter((m) => header(m.raw, 'From').toLowerCase().includes(unquote(from[1]!).toLowerCase()))
  const subject = /SUBJECT ("(?:[^"\\]|\\.)*")/.exec(criteria)
  if (subject) out = out.filter((m) => header(m.raw, 'Subject').toLowerCase().includes(unquote(subject[1]!).toLowerCase()))
  return out.map((m) => m.uid)
}

export async function startFakeImap(options: FakeImapOptions): Promise<FakeImap> {
  const commands: string[] = []
  const connectedTo: { host: string; port: number }[] = []
  const sockets = new Set<Socket>()

  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let authed = false
    let selected: FakeMessage[] | undefined
    let pendingAuth: string | undefined
    let buffer = ''
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] Fake IMAP ready\r\n')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let end: number
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (pendingAuth) {
          const tag = pendingAuth
          pendingAuth = undefined
          const [, user, password] = Buffer.from(line, 'base64').toString('utf8').split('\0')
          commands.push('AUTHENTICATE (response)')
          if (user === options.user && password === options.password) {
            authed = true
            socket.write(`${tag} OK Logged in\r\n`)
          } else {
            socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
          }
          continue
        }
        const space = line.indexOf(' ')
        const tag = line.slice(0, space)
        const command = line.slice(space + 1)
        commands.push(command)
        if (options.stall) continue
        const login = /^LOGIN ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/i.exec(command)
        if (login) {
          if (unquote(login[1]!) === options.user && unquote(login[2]!) === options.password) {
            authed = true
            socket.write(`${tag} OK Logged in\r\n`)
          } else {
            socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`)
          }
        } else if (/^AUTHENTICATE PLAIN$/i.test(command)) {
          pendingAuth = tag
          socket.write('+ \r\n')
        } else if (!authed) {
          socket.write(`${tag} BAD Not signed in\r\n`)
        } else if (/^EXAMINE /i.test(command)) {
          const name = unquote(command.slice('EXAMINE '.length))
          selected = options.mailboxes[name]
          if (!selected) {
            socket.write(`${tag} NO [NONEXISTENT] Unknown Mailbox: ${name}\r\n`)
          } else {
            socket.write(`* ${selected.length} EXISTS\r\n* OK [UIDVALIDITY ${options.uidValidity ?? 7}] UIDs valid\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
          }
        } else if (/^UID SEARCH /i.test(command) && selected) {
          const criteria = command.slice('UID SEARCH '.length)
          const uids = criteria === 'ALL' ? selected.map((m) => m.uid) : search(selected, criteria)
          socket.write(`* SEARCH${uids.map((u) => ` ${u}`).join('')}\r\n${tag} OK SEARCH completed\r\n`)
        } else if (/^UID FETCH /i.test(command) && selected) {
          const set = new Set(command.split(' ')[2]!.split(',').map(Number))
          const max = Number(/<0\.(\d+)>/.exec(command)?.[1] ?? Infinity)
          selected.forEach((message, index) => {
            if (!set.has(message.uid)) return
            const bytes = Buffer.from(message.raw, 'utf8')
            const body = bytes.subarray(0, max)
            const date = imapInternalDate(message.receivedAt ?? '2026-01-01T00:00:00Z')
            socket.write(`* ${index + 1} FETCH (UID ${message.uid} INTERNALDATE "${date}" RFC822.SIZE ${bytes.length} BODY[]<0> {${body.length}}\r\n`)
            socket.write(body)
            socket.write(')\r\n')
          })
          socket.write(`${tag} OK FETCH completed\r\n`)
        } else if (/^LOGOUT$/i.test(command)) {
          socket.end(`* BYE\r\n${tag} OK LOGOUT completed\r\n`)
        } else {
          socket.write(`${tag} BAD Unknown command\r\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  return {
    commands,
    connectedTo,
    connect: async (host, wantedPort) => {
      connectedTo.push({ host, port: wantedPort })
      const socket = connect(port, '127.0.0.1')
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })
      return socket
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
