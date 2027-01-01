// Local ctx.files API for the Wasm CLI. It follows the host's path rules and
// response shapes in server/src/runtime/files.ts and stores files under the
// CLI's state directory.
import { randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, rmdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const FILES_PATH = '/v1/files'
export const MAX_FILE_BYTES = 1024 * 1024 * 1024
export const FILE_SIZE_HEADER = 'x-hobwork-size'
export const FILE_MODIFIED_HEADER = 'x-hobwork-modified'
export const MAX_FILE_LIST = 1000

const MAX_REQUEST_BYTES = 64 * 1024
const MAX_FILE_PATH_LENGTH = 512
const MAX_FILE_PATH_DEPTH = 16
const FILE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/
const LIST_TEXT = /^[A-Za-z0-9._/-]*$/

export function filePathProblem(path) {
  if (typeof path !== 'string' || path === '') return 'A file path must be a non-empty string'
  if (path.length > MAX_FILE_PATH_LENGTH) return `A file path is at most ${MAX_FILE_PATH_LENGTH} characters`
  const segments = path.split('/')
  if (segments.length > MAX_FILE_PATH_DEPTH) return `A file path has at most ${MAX_FILE_PATH_DEPTH} segments`
  if (!segments.every((segment) => FILE_SEGMENT.test(segment))) {
    return `"${path}" is not a valid file path: use segments of letters, digits, ".", "_" and "-" separated by "/", none starting with "."`
  }
  return undefined
}

function decodeFilePath(encoded) {
  let path
  try {
    path = encoded.split('/').map(decodeURIComponent).join('/')
  } catch {
    return undefined
  }
  return filePathProblem(path) ? undefined : path
}

class FilesFailure extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const tooLarge = (max) => new FilesFailure(413, 'too_large', `A file is at most ${max / 1024 / 1024}MB`)

function errnoOf(err) {
  return err?.code
}

function infoOf(path, stats) {
  return { path, size: stats.size, modified: stats.mtime.toISOString() }
}

function locate(files, path) {
  return join(files, ...path.split('/'))
}

async function regularFile(path) {
  const stats = await lstat(path).catch(() => undefined)
  return stats?.isFile() ? stats : undefined
}

async function place(files, temp, path) {
  const target = locate(files, path)
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(dirname(target), { recursive: true })
    } catch (err) {
      if (errnoOf(err) === 'ENOTDIR' || errnoOf(err) === 'EEXIST') {
        throw new FilesFailure(409, 'conflict', `A parent of "${path}" is a file`)
      }
      throw err
    }
    try {
      await rename(temp, target)
      return
    } catch (err) {
      if (errnoOf(err) === 'ENOENT' && attempt < 3) continue
      if (['EISDIR', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'EPERM'].includes(errnoOf(err) ?? '')) {
        throw new FilesFailure(409, 'conflict', `"${path}" is a directory`)
      }
      throw err
    }
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}

function failure(res, err) {
  sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message } })
}

async function put(req, res, files, path, max) {
  if (Number(req.headers['content-length']) > max) {
    req.resume()
    throw tooLarge(max)
  }
  const uploads = join(dirname(files), 'files.tmp')
  await mkdir(uploads, { recursive: true })
  const temp = join(uploads, randomUUID())
  const out = createWriteStream(temp, { flags: 'wx', mode: 0o600 })
  let size = 0
  let done = false
  try {
    for await (const chunk of req) {
      size += chunk.length
      if (size > max) throw tooLarge(max)
      if (!out.write(chunk)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()))
    })
    done = true
    await place(files, temp, path)
  } catch (err) {
    out.destroy()
    await rm(temp, { force: true })
    throw err
  } finally {
    if (!done) out.destroy()
  }
  const stats = await regularFile(locate(files, path))
  if (!stats) throw new FilesFailure(409, 'conflict', `"${path}" changed while it was stored`)
  sendJson(res, 200, { ok: true, result: infoOf(path, stats) })
}

async function openFile(target) {
  let handle
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return undefined
  }
  const stats = await handle.stat().catch(() => undefined)
  if (stats?.isFile()) return { handle, stats }
  await handle.close()
  return undefined
}

async function get(req, res, files, path) {
  const opened = await openFile(locate(files, path))
  if (!opened) throw new FilesFailure(404, 'not_found', `There is no file "${path}"`)
  const { handle, stats } = opened
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(stats.size),
    [FILE_SIZE_HEADER]: String(stats.size),
    [FILE_MODIFIED_HEADER]: stats.mtime.toISOString(),
  })
  handle
    .createReadStream()
    .on('error', () => res.destroy())
    .pipe(res)
}

async function remove(files, path) {
  const target = locate(files, path)
  if (!(await regularFile(target))) return false
  try {
    await unlink(target)
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') return false
    throw err
  }
  for (let dir = dirname(target); dir !== files && dir.startsWith(files); dir = dirname(dir)) {
    try {
      await rmdir(dir)
    } catch {
      break
    }
  }
  return true
}

async function list(files, request) {
  const { prefix = '', after = '', limit = MAX_FILE_LIST } = request
  for (const [name, value] of [
    ['prefix', prefix],
    ['after', after],
  ]) {
    if (typeof value !== 'string' || value.length > 512 || !LIST_TEXT.test(value)) {
      throw new FilesFailure(400, 'invalid_path', `${name} must be part of a file path`)
    }
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FILE_LIST) {
    throw new FilesFailure(400, 'invalid_path', `limit must be a whole number from 1 to ${MAX_FILE_LIST}`)
  }
  const base = prefix.slice(0, prefix.lastIndexOf('/') + 1).replace(/\/$/, '')
  if (base && filePathProblem(base)) return []
  const found = []
  async function walk(dir, relative) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(join(dir, entry.name), path)
      else if (entry.isFile() && path.startsWith(prefix) && path > after) {
        const stats = await regularFile(join(dir, entry.name))
        if (stats) found.push({ path, stats })
      }
    }
  }
  await walk(base ? locate(files, base) : files, base)
  found.sort((a, b) => (a.path < b.path ? -1 : 1))
  return found.slice(0, limit).map(({ path, stats }) => infoOf(path, stats))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw new FilesFailure(413, 'too_large', 'Request body too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new FilesFailure(400, 'invalid_path', 'Body must be JSON')
  }
}

function checkPath(path) {
  const problem = filePathProblem(path)
  if (problem) throw new FilesFailure(400, 'invalid_path', problem)
}

export async function handleFilesRequest(req, res, files, pathname, maxFileBytes = MAX_FILE_BYTES) {
  try {
    if (pathname === FILES_PATH) {
      if (req.method !== 'POST') throw new FilesFailure(405, 'invalid_path', `${req.method} ${pathname} does not exist`)
      const body = await readJson(req)
      let result
      if (body.action === 'stat') {
        checkPath(body.path)
        const stats = await regularFile(locate(files, body.path))
        result = stats ? infoOf(body.path, stats) : null
      } else if (body.action === 'delete') {
        checkPath(body.path)
        result = await remove(files, body.path)
      } else if (body.action === 'list') {
        result = await list(files, body)
      } else {
        throw new FilesFailure(400, 'invalid_path', 'Unknown action')
      }
      return sendJson(res, 200, { ok: true, result })
    }
    const encoded = pathname.slice(FILES_PATH.length + 1)
    const path = decodeFilePath(encoded)
    if (path === undefined) {
      req.resume()
      throw new FilesFailure(400, 'invalid_path', `"${encoded}" is not a valid file path`)
    }
    if (req.method === 'PUT') return await put(req, res, files, path, maxFileBytes)
    if (req.method === 'GET') return await get(req, res, files, path)
    req.resume()
    throw new FilesFailure(405, 'invalid_path', `${req.method} ${FILES_PATH}/<path> does not exist`)
  } catch (err) {
    if (err instanceof FilesFailure) return failure(res, err)
    sendJson(res, 500, { ok: false, error: { code: 'unavailable', message: err instanceof Error ? err.message : String(err) } })
  }
}
