import { resolve } from 'node:path'
import { AiSettingsError, DEFAULT_MODELS, parseModel, type AiModels } from './ai/settings.ts'
import { loadBackupConfig, type BackupConfig } from './backup/config.ts'
import { parseTrustedProxies, type TrustedProxies } from './client-address.ts'
import { DEFAULT_RELAY_URL } from './devices/push/relay.ts'
import { loadGuestCpus, loadVmBudget, type VmBudget } from './sandbox/budget.ts'
import { parsePrivateEgress, PrivateEgressError, type PrivateEgressRule } from './sandbox/egress.ts'

export type HomeAssistantConnection = {
  url: string
  token: string
}

export type OidcConfig = {
  issuer: string
  clientId: string
  // Absent for a public client, which relies on PKCE alone.
  clientSecret?: string
  // Shown on the sign-in button.
  name: string
}

// Who may sign in: verified email addresses and OIDC subjects.
// `everyone` leaves the decision to the identity provider, e.g. a Pocket ID client limited to a group.
export type Allowlist = { emails: string[]; subjects: string[]; everyone?: boolean; devEmail?: string }

export type Config = {
  dataDir: string
  port: number
  host: string
  // Origin the browser uses to reach the host. Session cookies are Secure when
  // it is https, the OIDC redirect URI is built from it, and state-changing
  // requests must come from it.
  publicUrl: string
  // Origin under whose host every project UI gets its own origin:
  // <project>.<apps host> and <branch>--<project>.<apps host>.
  appsUrl: string
  oidc?: OidcConfig
  allowlist: Allowlist
  // When true, the host prints a temporary link that signs in a local developer
  // user from this computer, without OIDC or a passkey.
  devSession: boolean
  webDist: string
  homeAssistant?: HomeAssistantConnection
  workspaceIdleTimeoutMs: number
  // Memory and vCPUs that all VMs together may reserve.
  vmBudget: VmBudget
  // The most CPU all guests together may use, across runtimes, workspaces and builds.
  guestCpus: number
  // Undefined when the SSH gateway is off.
  sshPort?: number
  // Key for secrets at rest. Without it, <dataDir>/secret.key is used.
  secretKey?: string
  // Undefined when backups are off.
  backup?: BackupConfig
  // Team ID and bundle ID of the app that may open NFC tag URLs (universal links).
  appleAppId: string
  hobAppIdPrefix?: string
  // Each hob app's App Store Connect app ID, for its TestFlight link on the hob's page.
  hobAppTestflight: Record<string, string>
  // Reverse proxies whose X-Forwarded-For header names the client.
  trustedProxies: TrustedProxies
  // The AI models hobs get unless people or agents choose others.
  aiModels: AiModels
  // Undefined when push is off.
  push?: PushConfig
  // Private, LAN and tailnet targets hobs may reach when their egress lists them too.
  privateEgress: PrivateEgressRule[]
}

export type PushConfig = { relayUrl: string; keyDir: string }

const repoRoot = resolve(import.meta.dirname, '../..')

function httpUrl(name: string, value: string, example: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be a URL like ${example}, got "${value}"`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must start with http:// or https://, got "${value}"`)
  }
  return url
}

function loadHomeAssistant(env: NodeJS.ProcessEnv): HomeAssistantConnection | undefined {
  const url = env.HOBWORK_HA_URL
  const token = env.HOBWORK_HA_TOKEN
  if (!url && !token) return undefined
  if (!url || !token) throw new Error('HOBWORK_HA_URL and HOBWORK_HA_TOKEN must be set together')
  httpUrl('HOBWORK_HA_URL', url, 'http://homeassistant.local:8123')
  return { url, token }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]') return true
  return /^127(\.\d{1,3}){3}$/.test(host)
}

function requireHttpsUnlessLoopback(name: string, url: URL) {
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new Error(
      `${name} must use https unless it is a loopback address (localhost, *.localhost, 127.0.0.0/8 or [::1]), got "${url.origin}". Put a TLS-terminating reverse proxy in front of the host and use its https URL`,
    )
  }
}

function loadPublicUrl(env: NodeJS.ProcessEnv, port: number): string {
  const value = env.HOBWORK_PUBLIC_URL
  if (!value) return `http://localhost:${port}`
  const url = httpUrl('HOBWORK_PUBLIC_URL', value, 'https://hobwork.example.com')
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`HOBWORK_PUBLIC_URL must be an origin without a path, like https://hobwork.example.com, got "${value}"`)
  }
  requireHttpsUnlessLoopback('HOBWORK_PUBLIC_URL', url)
  return url.origin
}

// Project UIs live one level below the apps host, so the Hobwork host must
// share their registrable domain for SameSite=Lax cookies to work in the
// Hobwork UI's iframe.
export function defaultAppsUrl(publicUrl: string): string {
  const url = new URL(publicUrl)
  url.hostname = `apps.${url.hostname}`
  return url.origin
}

function loadAppsUrl(env: NodeJS.ProcessEnv, publicUrl: string): string {
  const value = env.HOBWORK_APPS_URL
  if (!value) return defaultAppsUrl(publicUrl)
  const url = httpUrl('HOBWORK_APPS_URL', value, 'https://apps.hobwork.example.com')
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`HOBWORK_APPS_URL must be an origin without a path, like https://apps.hobwork.example.com, got "${value}"`)
  }
  if (!url.hostname.includes('.') || /^[\d.]+$|^\[/.test(url.hostname)) {
    throw new Error(`HOBWORK_APPS_URL needs a domain name that hob names can go in front of, got "${value}"`)
  }
  requireHttpsUnlessLoopback('HOBWORK_APPS_URL', url)
  // Hob origins are subdomains of the apps host. Cookies ignore ports, and a
  // Hobwork host at or below the apps host would take every hob's requests and
  // let a hob name shadow it.
  const publicHost = new URL(publicUrl).hostname
  if (publicHost === url.hostname || publicHost.endsWith(`.${url.hostname}`)) {
    throw new Error(
      `HOBWORK_PUBLIC_URL (${publicUrl}) must not be at or below the apps host ${url.hostname}: hob apps are served from its subdomains. Put the apps host beside or below Hobwork, like https://apps.${publicHost}`,
    )
  }
  return url.origin
}

function loadOidc(env: NodeJS.ProcessEnv): OidcConfig | undefined {
  const issuer = env.HOBWORK_OIDC_ISSUER
  const clientId = env.HOBWORK_OIDC_CLIENT_ID
  if (!issuer && !clientId) return undefined
  if (!issuer || !clientId) throw new Error('HOBWORK_OIDC_ISSUER and HOBWORK_OIDC_CLIENT_ID must be set together')
  httpUrl('HOBWORK_OIDC_ISSUER', issuer, 'https://id.example.com')
  return {
    issuer,
    clientId,
    ...(env.HOBWORK_OIDC_CLIENT_SECRET ? { clientSecret: env.HOBWORK_OIDC_CLIENT_SECRET } : {}),
    name: env.HOBWORK_OIDC_NAME || 'Pocket ID',
  }
}

export const DEFAULT_APPLE_APP_ID = '63QQLP356Q.dev.bgenc.hobwork'

export const DEFAULT_HOB_APP_ID_PREFIX = '63QQLP356Q.dev.bgenc.hob.'

// Each hob's own iPhone app, built from `apple/HobApp` with the bundle ID
// <prefix after the team ID><hob>. Set it empty to turn hob apps off; with
// another HOBWORK_APPLE_APP_ID it is off unless set.
function loadHobAppIdPrefix(env: NodeJS.ProcessEnv, appleAppId: string): string | undefined {
  const value = env.HOBWORK_HOB_APP_ID_PREFIX ?? (appleAppId === DEFAULT_APPLE_APP_ID ? DEFAULT_HOB_APP_ID_PREFIX : '')
  if (value === '') return undefined
  if (!/^[A-Z0-9]{10}\.[A-Za-z0-9.-]+\.$/.test(value)) {
    throw new Error(`HOBWORK_HOB_APP_ID_PREFIX must be <team ID>.<bundle ID start>., like ${DEFAULT_HOB_APP_ID_PREFIX}, got "${value}"`)
  }
  return value
}

// HOBWORK_HOB_APP_TESTFLIGHT: the hobs whose own app is on TestFlight, as hob=App Store
// Connect app ID pairs separated by commas, like `spools=1234567890,burner=2345678901`.
// The hob's page links to the app in TestFlight, which opens it for invited testers.
function loadHobAppTestflight(env: NodeJS.ProcessEnv): Record<string, string> {
  const apps: Record<string, string> = {}
  for (const entry of (env.HOBWORK_HOB_APP_TESTFLIGHT ?? '').split(',')) {
    const pair = entry.trim()
    if (!pair) continue
    const match = /^([a-z0-9][a-z0-9-]*)=(\d{6,})$/.exec(pair)
    if (!match) throw new Error(`HOBWORK_HOB_APP_TESTFLIGHT must be hob=app ID pairs like spools=1234567890, got "${pair}"`)
    apps[match[1]!] = match[2]!
  }
  return apps
}

function loadAppleAppId(env: NodeJS.ProcessEnv): string {
  const value = env.HOBWORK_APPLE_APP_ID || DEFAULT_APPLE_APP_ID
  if (!/^[A-Z0-9]{10}\.[A-Za-z0-9.-]+$/.test(value)) {
    throw new Error(`HOBWORK_APPLE_APP_ID must be <team ID>.<bundle ID>, like 63QQLP356Q.dev.bgenc.hobwork, got "${value}"`)
  }
  return value
}

function loadAiModels(env: NodeJS.ProcessEnv): AiModels {
  const decision = env.HOBWORK_AI_DECISION_MODEL?.trim()
  try {
    return {
      model: parseModel(env.HOBWORK_AI_MODEL || null) ?? DEFAULT_MODELS.model,
      decisionModel: decision === 'off' ? null : (parseModel(decision || null) ?? DEFAULT_MODELS.decisionModel),
      embeddingModel: parseModel(env.HOBWORK_AI_EMBEDDING_MODEL || null) ?? DEFAULT_MODELS.embeddingModel,
      visionModel: parseModel(env.HOBWORK_AI_VISION_MODEL || null) ?? DEFAULT_MODELS.visionModel,
    }
  } catch (err) {
    if (err instanceof AiSettingsError) throw new Error(`HOBWORK_AI_MODEL, HOBWORK_AI_DECISION_MODEL, HOBWORK_AI_EMBEDDING_MODEL and HOBWORK_AI_VISION_MODEL: ${err.message}`, { cause: err })
    throw err
  }
}

function loadPrivateEgress(env: NodeJS.ProcessEnv): PrivateEgressRule[] {
  try {
    return parsePrivateEgress(env.HOBWORK_PRIVATE_EGRESS)
  } catch (err) {
    if (err instanceof PrivateEgressError) throw new Error(`HOBWORK_PRIVATE_EGRESS: ${err.message}`, { cause: err })
    throw err
  }
}

function loadDevSession(env: NodeJS.ProcessEnv, publicUrl: string): boolean {
  const value = (env.HOBWORK_DEV_SESSION ?? '').trim().toLowerCase()
  if (!value || value === '0' || value === 'false' || value === 'off') return false
  if (value !== '1' && value !== 'true' && value !== 'on') {
    throw new Error(`HOBWORK_DEV_SESSION must be 1/on or 0/off, got "${env.HOBWORK_DEV_SESSION}"`)
  }
  if (!isLoopbackHost(new URL(publicUrl).hostname)) {
    throw new Error(
      `HOBWORK_DEV_SESSION needs a loopback HOBWORK_PUBLIC_URL (localhost, *.localhost, 127.0.0.0/8 or [::1]), got "${publicUrl}"`,
    )
  }
  return true
}

function loadAllowlist(env: NodeJS.ProcessEnv): Allowlist {
  const entries = (env.HOBWORK_ALLOWED_USERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (entries.includes('*')) {
    if (entries.length > 1) throw new Error('HOBWORK_ALLOWED_USERS is either * or a list of emails and sub:<subject> entries')
    return { emails: [], subjects: [], everyone: true }
  }
  return {
    emails: entries.filter((e) => !e.startsWith('sub:')).map((e) => e.toLowerCase()),
    subjects: entries.filter((e) => e.startsWith('sub:')).map((e) => e.slice('sub:'.length)),
  }
}

function loadPort(name: string, value: string | undefined, fallback: number): number {
  const port = Number(value ?? fallback)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${name} must be an integer from 0 to 65535, got "${value}"`)
  }
  return port
}

function loadPush(env: NodeJS.ProcessEnv, dataDir: string): PushConfig | undefined {
  const value = env.HOBWORK_PUSH_RELAY_URL ?? DEFAULT_RELAY_URL
  if (value === 'off') return undefined
  const url = httpUrl('HOBWORK_PUSH_RELAY_URL', value, DEFAULT_RELAY_URL)
  if (url.pathname !== '/' || url.search || url.hash) throw new Error(`HOBWORK_PUSH_RELAY_URL must be an origin like ${DEFAULT_RELAY_URL}, got "${value}"`)
  // Outside the data dir, so backups never contain the keys.
  return { relayUrl: url.origin, keyDir: resolve(repoRoot, env.HOBWORK_PUSH_KEY_DIR ?? `${dataDir}-push-keys`) }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = loadPort('HOBWORK_PORT', env.HOBWORK_PORT, 7420)
  const appleAppId = loadAppleAppId(env)
  const hobAppIdPrefix = loadHobAppIdPrefix(env, appleAppId)
  const idleMinutes = Number(env.HOBWORK_WORKSPACE_IDLE_MINUTES ?? 30)
  if (!(idleMinutes > 0)) {
    throw new Error(
      `HOBWORK_WORKSPACE_IDLE_MINUTES must be a positive number, got "${env.HOBWORK_WORKSPACE_IDLE_MINUTES}"`,
    )
  }
  const publicUrl = loadPublicUrl(env, port)
  const dataDir = resolve(repoRoot, env.HOBWORK_DATA_DIR ?? 'data')
  return {
    dataDir,
    port,
    host: env.HOBWORK_HOST ?? '127.0.0.1',
    publicUrl,
    appsUrl: loadAppsUrl(env, publicUrl),
    oidc: loadOidc(env),
    allowlist: loadAllowlist(env),
    devSession: loadDevSession(env, publicUrl),
    webDist: resolve(repoRoot, 'web/dist'),
    homeAssistant: loadHomeAssistant(env),
    workspaceIdleTimeoutMs: idleMinutes * 60_000,
    vmBudget: loadVmBudget(env),
    guestCpus: loadGuestCpus(env),
    sshPort: env.HOBWORK_SSH_PORT === 'off' ? undefined : loadPort('HOBWORK_SSH_PORT', env.HOBWORK_SSH_PORT, 2222),
    ...(env.HOBWORK_SECRET_KEY ? { secretKey: env.HOBWORK_SECRET_KEY } : {}),
    backup: loadBackupConfig(env),
    appleAppId,
    ...(hobAppIdPrefix ? { hobAppIdPrefix } : {}),
    hobAppTestflight: loadHobAppTestflight(env),
    trustedProxies: parseTrustedProxies(env.HOBWORK_TRUSTED_PROXIES),
    aiModels: loadAiModels(env),
    push: loadPush(env, dataDir),
    privateEgress: loadPrivateEgress(env),
  }
}
