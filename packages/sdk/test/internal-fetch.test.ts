import { createServer } from 'node:net'
import { expect, test } from 'vitest'
import { internalPost } from '../src/runner/internal-fetch.ts'

// A port nothing listens on.
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('a failed call to the host says why, not only "fetch failed"', async () => {
  const port = await closedPort()
  await expect(internalPost(`http://127.0.0.1:${port}`, '/db', '{}')).rejects.toThrow(/^fetch failed \(ECONNREFUSED: /)
})
