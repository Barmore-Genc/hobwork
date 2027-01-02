// Loaded through NODE_OPTIONS=--import by the Wasm CLI. It routes node:http
// requests for http://hobwork.internal to the CLI's local internal API,
// without touching requests to any other host.
import http from 'node:http'

const target = process.env.HOBWORK_WASM_INTERNAL_URL

if (target) {
  const local = new URL(target)
  const original = http.request
  http.request = function (...args) {
    const first = args[0]
    if (first && typeof first === 'object' && !(first instanceof URL)) {
      const host = String(first.host ?? first.hostname ?? '').toLowerCase()
      if (host === 'hobwork.internal') {
        args[0] = {
          ...first,
          host: local.hostname,
          hostname: local.hostname,
          port: local.port || '80',
        }
      }
    } else if (typeof first === 'string' || first instanceof URL) {
      const url = new URL(String(first))
      if (url.hostname.toLowerCase() === 'hobwork.internal') {
        url.protocol = local.protocol
        url.hostname = local.hostname
        url.port = local.port
        args[0] = url
      }
    }
    return original.apply(this, args)
  }
}
