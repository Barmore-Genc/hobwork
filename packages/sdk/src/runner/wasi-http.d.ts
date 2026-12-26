// Minimal guest-side types for the WASI HTTP 0.2.12 bindings that ComponentizeJS
// supplies to the bundled Wasm entry.
declare module 'wasi:http/types@0.2.12' {
  export type Method =
    | { tag: 'get' }
    | { tag: 'head' }
    | { tag: 'post' }
    | { tag: 'put' }
    | { tag: 'delete' }
    | { tag: 'connect' }
    | { tag: 'options' }
    | { tag: 'trace' }
    | { tag: 'patch' }
    | { tag: 'other'; val: string }

  export type Scheme = { tag: 'HTTP' } | { tag: 'HTTPS' } | { tag: 'other'; val: string }

  export class Fields {
    constructor()
    static fromList(entries: [string, Uint8Array][]): Fields
    get(name: string): Uint8Array[]
    has(name: string): boolean
    set(name: string, value: Uint8Array[]): void
    delete(name: string): void
    append(name: string, value: Uint8Array): void
    entries(): [string, Uint8Array][]
    clone(): Fields
    [Symbol.dispose](): void
  }

  export class InputStream {
    read(len: bigint): Uint8Array
    blockingRead(len: bigint): Uint8Array
    subscribe(): { block(): void; ready(): boolean }
    [Symbol.dispose](): void
  }

  export class OutputStream {
    checkWrite(): bigint
    write(contents: Uint8Array): void
    blockingWriteAndFlush(contents: Uint8Array): void
    flush(): void
    blockingFlush(): void
    [Symbol.dispose](): void
  }

  export class IncomingBody {
    stream(): InputStream
    static finish(this_: IncomingBody): unknown
    [Symbol.dispose](): void
  }

  export class IncomingRequest {
    method(): Method
    pathWithQuery(): string | undefined
    scheme(): Scheme | undefined
    authority(): string | undefined
    headers(): Fields
    consume(): IncomingBody
    [Symbol.dispose](): void
  }

  export class OutgoingBody {
    write(): OutputStream
    static finish(this_: OutgoingBody, trailers: Fields | undefined): void
    [Symbol.dispose](): void
  }

  export class OutgoingResponse {
    constructor(headers: Fields)
    statusCode(): number
    setStatusCode(statusCode: number): void
    headers(): Fields
    body(): OutgoingBody
    [Symbol.dispose](): void
  }

  export class ResponseOutparam {
    static set(param: ResponseOutparam, response: { tag: 'ok'; val: OutgoingResponse } | { tag: 'err'; val: unknown }): void
    [Symbol.dispose](): void
  }
}
