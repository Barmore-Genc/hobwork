import { createHttpHooks } from '@earendil-works/gondolin'
import { hostNetworksBlockList, isPublicAddress } from '../public-address.ts'
import { egressAllows, egressHosts, egressRules, privateEgressAllows, type EgressRule, type PrivateEgressRule } from './egress.ts'
import { requestHook, upstreamFetch } from './intercept.ts'
import { INTERNAL_HOST, type EgressBlocked, type InternalHandler, type Interceptor, type Secret, type SecretRefused } from './sandbox.ts'

// A guest that retries a refused request in a loop would otherwise fill the hob log.
const REFUSAL_REPORT_INTERVAL_MS = 60_000

export function refusalReporter(report: SandboxOptionsRefusal): (hostname: string, message: string) => void {
  const last = new Map<string, number>()
  return (hostname, message) => {
    if (!report) return
    const key = `${hostname}\0${message}`
    const now = Date.now()
    const before = last.get(key)
    if (before !== undefined && now - before < REFUSAL_REPORT_INTERVAL_MS) return
    if (last.size >= 100) last.clear()
    last.set(key, now)
    report({ hostname, message })
  }
}

type SandboxOptionsRefusal = ((event: SecretRefused) => void) | undefined

function basicCredentials(value: string): string {
  const match = /^Basic\s+(\S+)\s*$/i.exec(value)
  return match ? Buffer.from(match[1]!, 'base64').toString('utf8') : ''
}

// Secrets are only filled in over https, in the Authorization header and the
// headers a secret lists. Gondolin would fill them into any header, and a
// value sent in a header Hobwork does not know about can end up in places
// like a server's access log. Returns why a request must not go out.
export function secretGuard(
  secrets: Record<string, Secret>,
  placeholders: Record<string, string>,
): (request: Request) => string | undefined {
  return (request) => {
    const secure = new URL(request.url).protocol === 'https:'
    for (const [name, secret] of Object.entries(secrets)) {
      const placeholder = placeholders[name]
      if (!placeholder) continue
      const allowed = new Set(['authorization', ...(secret.headers ?? []).map((header) => header.toLowerCase())])
      for (const [header, value] of request.headers) {
        if (!value.includes(placeholder) && !basicCredentials(value).includes(placeholder)) continue
        if (!secure) return `Hobwork only sends ${name} over https. Use an https:// URL.`
        if (!allowed.has(header.toLowerCase())) {
          const names = ['Authorization', ...(secret.headers ?? [])]
          const where = names.length === 1 ? 'the Authorization header' : `the ${names.join(', ')} headers`
          return `Hobwork only sends ${name} in ${where}. Found it in the ${header} header. People can add headers to the secret in Hobwork.`
        }
      }
    }
    return undefined
  }
}

// Fills in secrets for requests the interceptor sends itself, which skip
// Gondolin's hooks. `placeholders` are the ones the guest got, by env name.
export function secretFiller(
  secrets: Record<string, Secret>,
  placeholders: Record<string, string>,
): (request: Request) => Promise<Request> {
  const hooks = createHttpHooks({
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, secret]) => [name, { ...secret, placeholder: placeholders[name] }]),
    ),
  })
  return async (request) => (await hooks.httpHooks.onRequest!(request)) as Request
}

export type SandboxPolicyOptions = {
  // Hosts the guest may reach over HTTP(S), as `host` (any port) or
  // `host:port`. Everything else gets a 403.
  egress?: string[]
  // Private targets the host's operator allows. Private addresses are blocked
  // unless both these and `egress` allow them.
  privateEgress?: PrivateEgressRule[]
  // Env var name -> secret. The guest only ever sees a placeholder.
  secrets?: Record<string, Secret>
  internal?: InternalHandler
  streamInternal?: (request: Request) => boolean
  intercept?: Interceptor
  onEgressBlocked?: (event: EgressBlocked) => void
  // Called at most once a minute per host and reason.
  onSecretRefused?: (event: SecretRefused) => void
}

export type SandboxPolicy = {
  // Secret placeholder env vars for the guest, plus Gondolin's HTTP hooks for
  // the VM backend.
  env: Record<string, string>
  httpHooks: ReturnType<typeof createHttpHooks>['httpHooks']
  rules: EgressRule[]
  privateEgress: PrivateEgressRule[]
  // Whether `hostname:port` is allowed, reporting a blocked request when not.
  // hobwork.internal is always allowed (it never leaves the host).
  allowsHost(hostname: string, port: number): boolean
  // Whether a resolved address for an already-allowed host is public or
  // explicitly allowed by the operator. Reports a private target when refused.
  allowsAddress(hostname: string, ip: string, port: number): boolean
  // Secret guard: returns why a request must not go out, and reports it.
  refuse(request: Request): string | undefined
  // Secret guard + internal/interceptor hook. A Response means the request is
  // finished (refused, handled by hobwork.internal, or intercepted); undefined
  // means forward it after checking host/address and filling secrets.
  beforeRequest(request: Request): Promise<Response | undefined>
  // Fills placeholders for a forwardable request, applying per-host secret rules.
  fillSecrets(request: Request): Promise<Request>
}

const hostNetworks = hostNetworksBlockList()

// One host-side network and secret policy shared by the Gondolin VM backend
// and the rootless Podman container backend.
export function createSandboxPolicy(options: SandboxPolicyOptions = {}): SandboxPolicy {
  const egress = options.egress ?? []
  const rules = egressRules(egress)
  const privateEgress = options.privateEgress ?? []
  const onBlocked = options.onEgressBlocked
  const reportRefusal = refusalReporter(options.onSecretRefused)

  const hooks = createHttpHooks({
    allowedHosts: egressHosts(rules),
    // isIpAllowed below refuses internal ranges itself, except for targets
    // the host's operator allows.
    blockInternalRanges: false,
    secrets: options.secrets,
    // Gondolin checks the allowlist only after resolving the name, so a host
    // that does not resolve would fail with a 502 and never reach the blocked
    // callback. Checking the name first answers 403 and reports it.
    isRequestAllowed: (request) => {
      const { hostname, port, protocol } = new URL(request.url)
      const target = Number(port) || (protocol === 'https:' ? 443 : 80)
      if (hostname === INTERNAL_HOST || egressAllows(rules, hostname, target)) return true
      onBlocked?.({ hostname, ip: '', port: target })
      return false
    },
    // Gondolin's own range check misses NAT64, 6to4 and IPv4-compatible
    // encodings of private IPv4 addresses and the LAN's global IPv6 prefixes,
    // so an allowed name could still lead to a LAN device. It also runs on
    // every connection, so a name that resolves differently later is checked again.
    isIpAllowed: (info) => {
      // isRequestAllowed already reported it.
      if (!egressAllows(rules, info.hostname, info.port)) return false
      if (isPublicAddress(info.ip, { extraBlocked: hostNetworks() }) || privateEgressAllows(privateEgress, info)) return true
      onBlocked?.({ hostname: info.hostname, ip: info.ip, port: info.port, private: true })
      return false
    },
    // Streamed bodies have no size limit, so only hobwork.internal handlers,
    // which bound what they read, can opt in.
    streamRequestBody: (request) =>
      new URL(request.url).hostname === INTERNAL_HOST && (options.streamInternal?.(request) ?? false),
    // Gondolin injects secrets after onRequest, so the internal handler and
    // the interceptor only see placeholders.
    onRequest: async (request) => {
      const blocked = new URL(request.url).hostname === INTERNAL_HOST ? undefined : refuse(request)
      if (blocked) return Response.json({ error: { code: 'hobwork_secret_not_allowed', message: blocked } }, { status: 403 })
      return hook?.(request)
    },
  })
  const misplacedSecret = secretGuard(options.secrets ?? {}, hooks.env)
  const refuse = (request: Request) => {
    const message = misplacedSecret(request)
    if (message) reportRefusal(new URL(request.url).hostname, message)
    return message
  }
  const fillSecrets = secretFiller(options.secrets ?? {}, hooks.env)
  const hook = requestHook({
    internal: options.internal,
    intercept: options.intercept,
    egress: rules,
    upstream: upstreamFetch((request) => {
      const blocked = refuse(request)
      if (blocked) throw new Error(blocked)
      return fillSecrets(request)
    }),
  })

  function allowsHost(hostname: string, port: number): boolean {
    if (hostname === INTERNAL_HOST || egressAllows(rules, hostname, port)) return true
    onBlocked?.({ hostname, ip: '', port })
    return false
  }

  function allowsAddress(hostname: string, ip: string, port: number): boolean {
    if (!egressAllows(rules, hostname, port)) return false
    if (isPublicAddress(ip, { extraBlocked: hostNetworks() }) || privateEgressAllows(privateEgress, { hostname, ip, port })) return true
    onBlocked?.({ hostname, ip, port, private: true })
    return false
  }

  async function beforeRequest(request: Request): Promise<Response | undefined> {
    const blocked = new URL(request.url).hostname === INTERNAL_HOST ? undefined : refuse(request)
    if (blocked) return Response.json({ error: { code: 'hobwork_secret_not_allowed', message: blocked } }, { status: 403 })
    return hook?.(request)
  }

  return {
    env: hooks.env,
    httpHooks: hooks.httpHooks,
    rules,
    privateEgress,
    allowsHost,
    allowsAddress,
    refuse,
    beforeRequest,
    fillSecrets,
  }
}
