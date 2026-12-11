import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createWebPush, encryptWebPush, isPushEndpoint, loadWebPushKey } from './web-push.ts'

// RFC 8291, appendix A.
test('a push is encrypted as RFC 8291 says', () => {
  const body = encryptWebPush(
    { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    'When I grow up, I want to be a watermelon',
    { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') },
  )
  expect(body.toString('base64url')).toBe(
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  )
})

test('a push goes to Apple signed with the host key, and nowhere else', async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const requests: { url: string; init: RequestInit }[] = []
  let reply = new Response(null, { status: 201 })
  const push = createWebPush({
    key: privateKey,
    subject: 'https://hobwork.test',
    now: () => 1_000_000,
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init! })
      return reply
    },
  })
  const target = {
    endpoint: 'https://web.push.apple.com/abc',
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }
  expect(await push.send(target, { payload: '{}', urgency: 'high', ttl: 60 })).toEqual({ ok: true })
  expect(requests[0]!.url).toBe(target.endpoint)
  const headers = requests[0]!.init.headers as Record<string, string>
  expect(headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: '60', urgency: 'high' })
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(headers.authorization!)!
  expect(key).toBe(push.publicKey)
  const [head, claims, signature] = token!.split('.')
  expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toEqual({ aud: 'https://web.push.apple.com', exp: 1000 + 43200, sub: 'https://hobwork.test' })
  const valid = createVerify('sha256')
    .update(`${head}.${claims}`)
    .verify({ key: createPublicKey(privateKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))
  expect(valid).toBe(true)

  reply = new Response('', { status: 410 })
  expect(await push.send(target, { payload: '{}', urgency: 'high', ttl: 60 })).toMatchObject({ ok: false, gone: true })
  reply = new Response('busy', { status: 503 })
  expect(await push.send(target, { payload: '{}', urgency: 'high', ttl: 60 })).toMatchObject({ ok: false, gone: false })

  requests.length = 0
  for (const endpoint of [
    'http://web.push.apple.com/a',
    'https://10.0.0.1/a',
    'https://push.apple.com.example.com/a',
    'https://evilpush.apple.com.example/a',
    'https://notpush.apple.com/a',
    'https://web.push.apple.com:8443/a',
    'https://a:b@web.push.apple.com/a',
    'nonsense',
  ]) {
    expect(isPushEndpoint(endpoint), endpoint).toBe(false)
    expect(await push.send({ ...target, endpoint }, { payload: '{}', urgency: 'high', ttl: 60 })).toMatchObject({ ok: false, gone: true })
  }
  expect(requests).toEqual([])
})

test('the key is made once and only its owner can read it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'web-push-'))
  try {
    const first = loadWebPushKey(dir).export({ format: 'jwk' })
    expect(loadWebPushKey(dir).export({ format: 'jwk' })).toEqual(first)
    expect(statSync(join(dir, 'web-push.json')).mode & 0o777).toBe(0o600)
  } finally {
    rmSync(dir, { recursive: true })
  }
})
