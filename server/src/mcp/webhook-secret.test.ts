import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { createProject } from '../projects.ts'
import { queryLogs } from '../runtime/logs.ts'
import { rotateWebhookToken, verifyWebhookToken } from '../runtime/webhooks.ts'
import { createSecretStore, type SecretStore } from '../secrets.ts'
import { startTestMcp, textOf, type TestMcp } from './test-mcp.ts'

let mcp: TestMcp
let secrets: SecretStore

beforeEach(async () => {
  mcp = await startTestMcp({
    setup: async (host) => {
      await createProject(host, 'notify')
      await createProject(host, 'seedlink')
    },
    secrets: (host) => (secrets = createSecretStore(host, randomBytes(32))),
  })
})

afterEach(() => mcp.close())

const HOOK = { hob: 'notify', webhook: 'send', secret: 'Notify webhook token' }

// The value the sandbox would put in seedlink's Authorization header.
function seedlinkToken(): string {
  return secrets.forSandbox('seedlink').NOTIFY_TOKEN!.value
}

test('rotate_webhook_token with secret puts the new token in a secret only sent to that hob, without showing it', async () => {
  const old = rotateWebhookToken(mcp.host, 'notify', 'send')
  const result = await mcp.call('rotate_webhook_token', HOOK)
  const text = textOf(result)
  expect(result.isError, text).toBeFalsy()

  const [secret] = secrets.list()
  expect(secret).toMatchObject({ name: 'Notify webhook token', headers: [] })
  expect(secret!.hosts).toHaveLength(1)
  expect(secret!.hosts[0]).toMatch(/^notify\./)
  expect(text).toContain(`only sent to ${secret!.hosts[0]}`)
  expect(text).toMatch(/_hobwork\/hooks\/send with "Authorization: Bearer \$\{ctx\.secrets\.<ENV>\}"/)
  expect(text).toContain('assign_secret')

  expect(verifyWebhookToken(mcp.host, 'notify', 'send', old)).toBe(false)
  expect((await mcp.call('assign_secret', { hob: 'seedlink', secret: HOOK.secret, env_name: 'NOTIFY_TOKEN' })).isError).toBeFalsy()
  const token = seedlinkToken()
  expect(verifyWebhookToken(mcp.host, 'notify', 'send', token)).toBe(true)
  expect(text).not.toContain(token)
})

test('rotating into the same secret again replaces its value, and the hobs that have it see it in their log', async () => {
  await mcp.call('rotate_webhook_token', HOOK)
  await mcp.call('assign_secret', { hob: 'seedlink', secret: HOOK.secret, env_name: 'NOTIFY_TOKEN' })
  const first = seedlinkToken()

  const text = textOf(await mcp.call('rotate_webhook_token', HOOK))
  expect(text).toContain('Hobs with this secret: seedlink (NOTIFY_TOKEN)')
  const second = seedlinkToken()
  expect(second).not.toBe(first)
  expect(verifyWebhookToken(mcp.host, 'notify', 'send', first)).toBe(false)
  expect(verifyWebhookToken(mcp.host, 'notify', 'send', second)).toBe(true)
  expect(secrets.list()).toHaveLength(1)
  const log = queryLogs(mcp.host, { project: 'seedlink', eventsOnly: true, limit: 20 }).map((l) => l.message)
  expect(log.some((m) => m.includes('put a new token in the secret "Notify webhook token" (NOTIFY_TOKEN)'))).toBe(true)
})

test('a secret a person made for other hosts is never overwritten or repointed, and the token is left alone', async () => {
  const old = rotateWebhookToken(mcp.host, 'notify', 'send')
  secrets.create({ name: 'Notify webhook token', value: 'kept', hosts: ['api.example.com'] }, { kind: 'host' })
  const result = await mcp.call('rotate_webhook_token', HOOK)
  expect(result.isError).toBe(true)
  expect(textOf(result)).toContain('is not only sent to notify.')
  expect(secrets.get('Notify webhook token')).toMatchObject({ hosts: ['api.example.com'] })
  expect(verifyWebhookToken(mcp.host, 'notify', 'send', old)).toBe(true)
})

test('a secret with extra headers is not overwritten either', async () => {
  await mcp.call('rotate_webhook_token', { ...HOOK, secret: 'Probe' })
  const appHost = secrets.get('Probe')!.hosts[0]!
  secrets.create({ name: 'Notify webhook token', value: 'kept', hosts: [appHost], headers: ['x-api-key'] }, { kind: 'host' })
  expect((await mcp.call('rotate_webhook_token', HOOK)).isError).toBe(true)
})

test('secret does not work with branch', async () => {
  const result = await mcp.call('rotate_webhook_token', { ...HOOK, branch: 'add-spools' })
  expect(result.isError).toBe(true)
  expect(textOf(result)).toContain('not with branch')
  expect(secrets.list()).toEqual([])
})
