import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Web Push to home screen icons: RFC 8030 (delivery), 8291 (encryption) and
// 8292 (VAPID, the signature that says which host sends).

export const MAX_WEB_PUSH_BYTES = 3900
const RECORD_SIZE = 4096
const VAPID_TTL_S = 12 * 60 * 60
const REQUEST_TIMEOUT_MS = 10_000

export type WebPushTarget = { endpoint: string; p256dh: string; auth: string }
export type WebPushMessage = { payload: string; urgency: 'normal' | 'high'; ttl: number }
export type WebPushResult = { ok: true } | { ok: false; gone: boolean; reason: string }
export type WebPush = { publicKey: string; send: (target: WebPushTarget, message: WebPushMessage) => Promise<WebPushResult> }

// Apple's push service only: the browser names the address, and the host must
// not be made to send requests elsewhere.
export function isPushEndpoint(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && url.hostname.endsWith('.push.apple.com')
}

const FILE = 'web-push.json'

// Next to the relay's push keys, outside the data dir. With new keys, icons
// have to turn notifications on again.
export function loadWebPushKey(dir: string): KeyObject {
  const path = join(dir, FILE)
  try {
    return createPrivateKey({ key: JSON.parse(readFileSync(path, 'utf8')) as JsonWebKey, format: 'jwk' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`The web push key in ${path} cannot be read: ${(err as Error).message}`, { cause: err })
  }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  writeFileSync(`${path}.tmp`, JSON.stringify(privateKey.export({ format: 'jwk' })), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
  return privateKey
}

function rawPoint(key: KeyObject): Buffer {
  const { x, y } = createPublicKey(key).export({ format: 'jwk' })
  return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')])
}

const hkdf = (key: Buffer, salt: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync('sha256', key, salt, info, length))

// RFC 8291. `fixed` is for the test vector in its appendix.
export function encryptWebPush(
  target: { p256dh: string; auth: string },
  plaintext: string,
  fixed: { salt?: Buffer; privateKey?: Buffer } = {},
): Buffer {
  const receiver = Buffer.from(target.p256dh, 'base64url')
  const ecdh = createECDH('prime256v1')
  if (fixed.privateKey) ecdh.setPrivateKey(fixed.privateKey)
  else ecdh.generateKeys()
  const sender = ecdh.getPublicKey()
  const salt = fixed.salt ?? randomBytes(16)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, sender])
  const ikm = hkdf(ecdh.computeSecret(receiver), Buffer.from(target.auth, 'base64url'), info, 32)
  const key = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)
  const cipher = createCipheriv('aes-128-gcm', key, nonce)
  const header = Buffer.alloc(21)
  salt.copy(header)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header[20] = sender.length
  // 2 marks the last (and only) record.
  return Buffer.concat([header, sender, cipher.update(plaintext), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()])
}

export function createWebPush(options: { key: KeyObject; subject: string; now?: () => number; fetch?: typeof fetch }): WebPush {
  const now = options.now ?? Date.now
  const publicKey = rawPoint(options.key).toString('base64url')

  function vapid(audience: string): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: Math.floor(now() / 1000) + VAPID_TTL_S, sub: options.subject })}`
    const signature = sign('sha256', Buffer.from(unsigned), { key: options.key, dsaEncoding: 'ieee-p1363' })
    return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${publicKey}`
  }

  return {
    publicKey,
    async send(target, message) {
      if (!isPushEndpoint(target.endpoint)) return { ok: false, gone: true, reason: 'not a push address' }
      const res = await (options.fetch ?? fetch)(target.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          authorization: vapid(new URL(target.endpoint).origin),
          'content-type': 'application/octet-stream',
          'content-encoding': 'aes128gcm',
          ttl: String(message.ttl),
          urgency: message.urgency,
        },
        body: new Uint8Array(encryptWebPush(target, message.payload)),
      })
      const text = (await res.text().catch(() => '')).slice(0, 200)
      if (res.ok) return { ok: true }
      // Gone: the icon was deleted or its notifications turned off. 400 and
      // 403 also say this subscription will not work again with these keys.
      const gone = res.status === 404 || res.status === 410 || /BadDeviceToken|VapidPkHashMismatch|Unregistered|ExpiredSubscription/.test(text)
      return { ok: false, gone, reason: `${res.status} ${text}`.trim() }
    },
  }
}
