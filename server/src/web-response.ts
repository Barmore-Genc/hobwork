import type { ServerResponse } from 'node:http'

// Writes a Response to a hob's VM. The body is always read to the end or
// cancelled: one from ctx.files holds an open file, and Node ends the process
// when it garbage collects an open FileHandle. A VM that stops in the middle
// never drains, so waiting for 'drain' alone left the file open.
export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const reader = response.body?.getReader()
  const cancel = () => void reader?.cancel().catch(() => {})
  if (res.destroyed) return cancel()
  res.once('close', cancel)
  try {
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of response.headers) {
      if (name.toLowerCase() === 'set-cookie') continue
      headers[name.toLowerCase()] = value
    }
    const cookies = response.headers.getSetCookie()
    if (cookies.length) headers['set-cookie'] = cookies
    res.writeHead(response.status, headers)
    while (reader) {
      const { done, value } = await reader.read()
      if (done || res.destroyed) break
      if (!res.write(Buffer.from(value))) await drained(res)
    }
    res.end()
  } catch (err) {
    cancel()
    res.destroy()
    throw err
  }
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
  })
}
