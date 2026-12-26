// Internal-API senders used by the Node runner (and workspace tooling). Calls
// in a workspace VM may go through the session helper in internal-fetch.ts.
import { internalPost } from './internal-fetch.ts'
import { postDbSender } from './db-client.ts'
import { postBrowserSender } from './browser-client.ts'
import { postDeviceSender } from './device-client.ts'
import { postHaSender } from './ha-client.ts'
import { postMailSender } from './mail-client.ts'

export function httpDbSender(baseUrl: string, invocation?: () => number | undefined) {
  return postDbSender(internalPost, baseUrl, invocation)
}

export function httpBrowserSender(baseUrl: string, invocation?: () => number | undefined) {
  return postBrowserSender(internalPost, baseUrl, invocation)
}

export function httpDeviceSender(baseUrl: string, invocation?: () => number | undefined) {
  return postDeviceSender(internalPost, baseUrl, invocation)
}

export function httpHaSender(baseUrl: string, invocation?: () => number | undefined) {
  return postHaSender(internalPost, baseUrl, invocation)
}

export function httpMailSender(baseUrl: string, invocation?: () => number | undefined) {
  return postMailSender(internalPost, baseUrl, invocation)
}
