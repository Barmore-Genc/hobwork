// Internal-API senders for the browser/Wasm runner shim. They only use the
// Web-standard fetch global.
import { fetchInternalPost } from './internal-http.ts'
import { postDbSender } from './db-client.ts'
import { postBrowserSender } from './browser-client.ts'
import { postDeviceSender } from './device-client.ts'
import { postHaSender } from './ha-client.ts'
import { postMailSender } from './mail-client.ts'

export function createFetchSenders(internalUrl: string, fetchImpl: typeof fetch, invocation: () => number | undefined) {
  const post = fetchInternalPost(fetchImpl)
  return {
    db: postDbSender(post, internalUrl, invocation),
    browser: postBrowserSender(post, internalUrl, invocation),
    device: postDeviceSender(post, internalUrl, invocation),
    ha: postHaSender(post, internalUrl, invocation),
    mail: postMailSender(post, internalUrl, invocation),
  }
}
