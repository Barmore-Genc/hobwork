// Local stand-in for the host's http://hobwork.internal API while running a
// Wasm component. It supports logs, ctx.db and ctx.files; the host-only
// capabilities return a clear not-available error.
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { openLocalDb } from './db.js'
import { FILES_PATH, handleFilesRequest } from './files.js'

const MAX_INTERNAL_BODY_BYTES = 64 * 1024 * 1024

function readBody(req, max = MAX_INTERNAL_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > max) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}

const UNSUPPORTED = {
  '/v1/ha': 'ctx.ha',
  '/v1/browser': 'ctx.browser',
  '/v1/devices': 'ctx.device',
  '/v1/mail': 'ctx.mail',
}

async function handleDb(res, body, execute) {
  let request
  try {
    request = JSON.parse(body)
  } catch {
    return sendJson(res, 400, { error: 'Body must be JSON' })
  }
  if (typeof request !== 'object' || request === null) return sendJson(res, 400, { error: 'Body must be an object' })
  let response
  try {
    response = execute(request)
  } catch (err) {
    response = {
      ok: false,
      error: { message: `The local DB could not run the query: ${err instanceof Error ? err.message : String(err)}`, code: 'db_unavailable' },
    }
  }
  sendJson(res, response.ok ? 200 : 400, response)
}

function handleLogs(body, log) {
  let batch
  try {
    batch = JSON.parse(body)
  } catch {
    return false
  }
  for (const line of Array.isArray(batch?.lines) ? batch.lines : []) {
    const level = ['debug', 'info', 'warn', 'error'].includes(line?.level) ? line.level : 'info'
    const prefix = typeof line?.invocation === 'number' ? `#${line.invocation} ` : ''
    log(`${prefix}[${level}] ${String(line?.message ?? '')}`)
  }
  return true
}

export async function startInternalServer({ projectDir, stateDir, log = (line) => process.stderr.write(`${line}\n`) }) {
  mkdirSync(join(stateDir, 'files'), { recursive: true })
  const db = openLocalDb(join(stateDir, 'local.db'), join(projectDir, 'migrations'), log)
  const files = join(stateDir, 'files')

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://hobwork.internal')
        if (url.pathname === FILES_PATH || url.pathname.startsWith(`${FILES_PATH}/`)) {
          return await handleFilesRequest(req, res, files, url.pathname)
        }
        if (req.method === 'POST' && url.pathname === '/v1/db') {
          return await handleDb(res, await readBody(req), db.execute)
        }
        if (req.method === 'POST' && url.pathname === '/v1/logs') {
          const ok = handleLogs(await readBody(req), log)
          return sendJson(res, ok ? 200 : 400, ok ? {} : { error: 'Body must be JSON' })
        }
        const unsupported = UNSUPPORTED[url.pathname]
        if (req.method === 'POST' && unsupported) {
          await readBody(req).catch(() => '')
          return sendJson(res, 501, {
            ok: false,
            error: { code: 'not_available', message: `${unsupported} is not available in the local Wasm CLI` },
          })
        }
        res.resume()
        sendJson(res, 404, { error: `${req.method} ${url.pathname} does not exist` })
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, err instanceof Error && err.message === 'Request body too large' ? 413 : 500, {
            error: err instanceof Error ? err.message : String(err),
          })
        } else {
          res.destroy()
        }
      }
    })()
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  let closed = false
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      if (closed) return
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
      db.close()
    },
  }
}
