// Entry point of the runner in a project runtime VM: node main.ts
import { readFileSync, unlinkSync } from 'node:fs'
import { setDefaultAutoSelectFamilyAttemptTimeout, type AddressInfo } from 'node:net'
import { RUNNER_PORT, RUNNER_TOKEN_FILE } from './protocol.ts'
import { startRunner } from './runner.ts'

// Every host name has an IPv4 and an IPv6 address in the VM, and only IPv4 works.
// By default Node gives up on IPv4 after 250ms to try the other one, so any
// short stall of the host or the VM failed the call with ETIMEDOUT. fetch has a
// connect timeout of 10s of its own.
setDefaultAutoSelectFamilyAttemptTimeout(10_000)

// A handler's stray promise or timer must not take down the other invocations.
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection outside an invocation:', reason))
process.on('uncaughtException', (err) => console.error('Uncaught exception outside an invocation:', err))

try {
  // Read from a file that is deleted at once, unlike an env var, which handler
  // code could still read from /proc/self/environ.
  const tokenFile = process.env.HOBWORK_RUNNER_TOKEN_FILE ?? RUNNER_TOKEN_FILE
  const token = readFileSync(tokenFile, 'utf8').trim()
  unlinkSync(tokenFile)
  if (!token) throw new Error('The runner token is empty')
  const runner = await startRunner(
    {
      token,
      appDir: process.env.HOBWORK_APP_DIR ?? '/app',
      internalUrl: process.env.HOBWORK_INTERNAL_URL ?? 'http://hobwork.internal',
      handlers: JSON.parse(process.env.HOBWORK_HANDLERS ?? '[]') as string[],
      // The sandbox puts each secret's placeholder in an env var of the same name.
      secrets: Object.fromEntries(
        (JSON.parse(process.env.HOBWORK_SECRETS ?? '[]') as string[]).map((name) => [name, process.env[name] ?? '']),
      ),
    },
    Number(process.env.HOBWORK_RUNNER_PORT ?? RUNNER_PORT),
  )
  // With port 0 the system picks a free port, and this line is the only way
  // to learn which one.
  console.log(`Runner ready on port ${(runner.server.address() as AddressInfo).port}`)
} catch (err) {
  console.error('Runner could not start:', err)
  process.exit(1)
}
