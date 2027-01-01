// Git's credential helper in workspace VMs (installed as git-credential-hobwork).
// It asks the host through the root broker for a short-lived token for the
// workspace branch's remote and hands it to git only for hobwork.internal.
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { createInterface } from 'node:readline'

const BASE_URL = process.env.HOBWORK_INTERNAL_URL ?? 'http://hobwork.internal'
const BROKER = ['doas', '/usr/local/bin/hobwork-broker']
const PATH = '/v1/workspace/git-credential'

type Reply = { status: number; body: string }

function direct(session: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(new URL(PATH, BASE_URL), { method: 'POST', headers: { 'x-hobwork-session': session } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

function viaBroker(): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const child = spawn(BROKER[0]!, BROKER.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
    let reply: Reply | undefined
    child.on('error', (err) => reject(new Error(`Could not start the session helper: ${err.message}`)))
    createInterface({ input: child.stdout }).on('line', (line) => {
      reply = JSON.parse(line) as Reply
    })
    child.on('close', () => (reply ? resolve(reply) : reject(new Error('The session helper did not answer'))))
    child.stdin.end(`${JSON.stringify({ id: 1, method: 'POST', path: PATH })}\n`)
  })
}

function readRequest(): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    const fields: Record<string, string> = {}
    const lines = createInterface({ input: process.stdin })
    lines.on('line', (line) => {
      if (!line) {
        lines.close()
        process.stdin.destroy()
        resolve(fields)
        return
      }
      const equals = line.indexOf('=')
      if (equals > 0) fields[line.slice(0, equals)] = line.slice(equals + 1)
    })
    lines.on('close', () => resolve(fields))
  })
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

async function main(): Promise<void> {
  const [operation] = process.argv.slice(2)
  if (operation !== 'get' && operation !== 'store' && operation !== 'erase') return
  const fields = await readRequest()
  if (operation !== 'get') return
  const base = new URL(BASE_URL)
  if (fields.protocol !== base.protocol.replace(':', '') || fields.host !== base.host) return

  const session = process.env.HOBWORK_SESSION
  const reply = session ? await direct(session) : await viaBroker()
  const body = parseJson(reply.body)
  if (reply.status !== 200) throw new Error(typeof body?.error === 'string' ? body.error : `The host answered HTTP ${reply.status}`)
  if (typeof body?.output !== 'string') throw new Error('The host answered without a token')
  process.stdout.write(`username=hobwork\npassword=${body.output}\n`)
}

main().catch((err: unknown) => {
  process.stderr.write(`git-credential-hobwork: ${(err as Error).message}\n`)
  process.exit(1)
})
