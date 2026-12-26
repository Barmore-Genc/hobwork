import { randomBytes, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { rootCertificates } from 'node:tls'
import { mitmCa } from '../sandbox/gondolin-internals.ts'

// Gondolin's vendored dependency is the one the host already ships; resolving
// from it avoids adding a second copy of node-forge to the server package.
const forge = createRequire(createRequire(import.meta.url).resolve('@earendil-works/gondolin/package.json'))('node-forge') as {
  pki: {
    certificateFromPem(pem: string): ForgeCertificate
    privateKeyFromPem(pem: string): unknown
    createCertificate(): ForgeCertificate
    rsa: { generateKeyPair(bits: number): { publicKey: unknown; privateKey: unknown } }
    privateKeyToPem(key: unknown): string
    certificateToPem(cert: ForgeCertificate): string
  }
  md: { sha256: { create(): unknown } }
  util: { hexToBytes(hex: string): string }
}

type ForgeCertificate = {
  publicKey: unknown
  serialNumber: string
  validity: { notBefore: Date; notAfter: Date }
  subject: { attributes: unknown[] }
  setSubject(attributes: unknown[]): void
  setIssuer(attributes: unknown[]): void
  setExtensions(extensions: unknown[]): void
  getExtension(name: string): { subjectKeyIdentifier?: string } | null
  generateSubjectKeyIdentifier(): { getBytes(): string }
  sign(key: unknown, md: unknown): void
}

export type MitmCa = { keyPem: string; certPem: string }

export async function loadMitmCa(): Promise<MitmCa> {
  return mitmCa()
}

function subjectKeyIdentifier(caCertPem: string): string | undefined {
  const cert = forge.pki.certificateFromPem(caCertPem)
  const id = cert.getExtension('subjectKeyIdentifier')?.subjectKeyIdentifier
  if (typeof id !== 'string') return undefined
  const actual = forge.util.hexToBytes(id)
  const expected = cert.generateSubjectKeyIdentifier().getBytes()
  return actual === expected ? actual : undefined
}

function positiveSerial(): string {
  const bytes = randomBytes(16)
  bytes[0] = (bytes[0] ?? 0) & 0x7f
  if (bytes.every((value) => value === 0)) bytes[bytes.length - 1] = 1
  return bytes.toString('hex')
}

// Leaves are cached per host process: a runtime restart reuses the same
// certificate, and the CA key never leaves the host.
const leaves = new Map<string, { keyPem: string; certPem: string }>()

export async function leafCertificate(hostname: string): Promise<{ keyPem: string; certPem: string }> {
  const cached = leaves.get(hostname)
  if (cached) return cached
  const ca = await mitmCa()
  const caCert = forge.pki.certificateFromPem(ca.certPem)
  const caKey = forge.pki.privateKeyFromPem(ca.keyPem)
  const caSki = subjectKeyIdentifier(ca.certPem)
  if (caSki === undefined) throw new Error('the Hobwork MITM CA is missing its subject key identifier')
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = positiveSerial()
  const now = new Date(Date.now() - 5 * 60 * 1000)
  cert.validity.notBefore = now
  cert.validity.notAfter = new Date(now)
  cert.validity.notAfter.setDate(cert.validity.notBefore.getDate() + 825)
  const safeName = hostname.replace(/[\r\n]/g, '')
  const attrs = [{ name: 'commonName', value: safeName }]
  cert.setSubject(attrs)
  cert.setIssuer(caCert.subject.attributes)
  const altNames = /^[0-9.]+$/.test(safeName) || safeName.includes(':')
    ? [{ type: 7, ip: safeName }]
    : [{ type: 2, value: safeName }]
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: caSki },
  ])
  cert.sign(caKey, forge.md.sha256.create())
  const leaf = {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
  }
  if (leaves.size >= 256) {
    const oldest = leaves.keys().next().value
    if (oldest !== undefined) leaves.delete(oldest)
  }
  leaves.set(hostname, leaf)
  return leaf
}

// Node's bundled roots are always available, so a missing system bundle on a
// minimal host still gives guests a working trust store plus the MITM CA.
const SYSTEM_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/ssl/cert.pem',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
]

let cachedRoots: string | undefined

export function systemRoots(): string {
  if (cachedRoots !== undefined) return cachedRoots
  for (const path of SYSTEM_BUNDLES) {
    try {
      const text = readFileSync(path, 'utf8')
      if (text.includes('BEGIN CERTIFICATE')) {
        cachedRoots = text.endsWith('\n') ? text : `${text}\n`
        return cachedRoots
      }
    } catch {
      // Try the next location.
    }
  }
  cachedRoots = `${rootCertificates.join('\n')}\n`
  return cachedRoots
}

export async function caBundle(): Promise<{ caCert: string; bundle: string }> {
  const ca = await mitmCa()
  const caCert = ca.certPem.endsWith('\n') ? ca.certPem : `${ca.certPem}\n`
  return { caCert, bundle: `${systemRoots()}${caCert}` }
}

export function hostnameHash(hostname: string): string {
  return createHash('sha256').update(hostname).digest('hex').slice(0, 12)
}
