// Synthetic Component Model binaries for tests that validate or store builds
// without compiling a full component. The parser only reads import/export names.
export function u32(value: number): number[] {
  const out: number[] = []
  let rest = value
  do {
    const byte = rest & 0x7f
    rest >>>= 7
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return out
}

function text(value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)]
  return [...u32(bytes.length), ...bytes]
}

function section(id: number, payload: number[]): number[] {
  return [id, ...u32(payload.length), ...payload]
}

function externName(value: string): number[] {
  return [0x00, ...text(value)]
}

export function testComponent(options: { imports?: string[]; exports?: string[]; version?: number[] } = {}): Uint8Array {
  const imports = options.imports ?? []
  const exports = options.exports ?? ['wasi:http/incoming-handler@0.2.12']
  const bytes = [0, 0x61, 0x73, 0x6d, ...(options.version ?? [0x0d, 0x00, 0x01, 0x00])]
  if (imports.length) {
    const payload = [...u32(imports.length)]
    for (const name of imports) payload.push(...externName(name), 0x01, 0x00)
    bytes.push(...section(10, payload))
  }
  const exportPayload = [...u32(exports.length)]
  for (const name of exports) exportPayload.push(...externName(name), 0x04, 0x00, 0x00)
  bytes.push(...section(11, exportPayload))
  return new Uint8Array(bytes)
}
