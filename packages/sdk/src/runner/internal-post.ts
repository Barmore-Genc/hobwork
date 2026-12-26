// A host-internal call: POST JSON to hobwork.internal and read the answer.
// Senders in the browser/Wasm runner use plain fetch; the VM runner adds the
// workspace session helper in internal-fetch.ts.
export type InternalReply = { status: number; json(): Promise<unknown> }
export type InternalPost = (baseUrl: string, path: string, body: string) => Promise<InternalReply>
