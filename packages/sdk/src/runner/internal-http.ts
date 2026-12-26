import type { InternalPost } from './internal-post.ts'

// Plain fetch path used by the browser/Wasm runner shim. The component's
// outgoing fetch goes through the sidecar and host policy, which routes
// hobwork.internal to the host's internal API.
export function fetchInternalPost(fetchImpl: typeof fetch = globalThis.fetch): InternalPost {
  return async (baseUrl, path, body) => {
    return fetchImpl(new URL(path, baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
  }
}
