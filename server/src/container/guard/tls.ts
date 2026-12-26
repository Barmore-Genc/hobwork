// Minimal TLS ClientHello parser for the guard's transparent redirect path.
// Returns the SNI hostname when present. No crypto or external modules, so the
// guard can run from a read-only mount in the smallest possible image.
export function parseClientHelloSni(data: Buffer): string | undefined {
  // TLS record: type (0x16 handshake), version (2), length (2).
  if (data.length < 5 || data[0] !== 0x16) return undefined
  const recordLength = data.readUInt16BE(3)
  const end = Math.min(data.length, 5 + recordLength)
  let offset = 5
  // Handshake header: type (0x01 ClientHello), length (3).
  if (end < offset + 4 || data[offset] !== 0x01) return undefined
  offset += 4
  if (end < offset + 2 + 32) return undefined
  // client_version (2) + random (32).
  offset += 2 + 32
  // session_id
  if (end < offset + 1) return undefined
  offset += 1 + data[offset]!
  // cipher_suites
  if (end < offset + 2) return undefined
  offset += 2 + data.readUInt16BE(offset)
  // compression_methods
  if (end < offset + 1) return undefined
  offset += 1 + data[offset]!
  // extensions
  if (end < offset + 2) return undefined
  const extLength = data.readUInt16BE(offset)
  offset += 2
  const extEnd = Math.min(end, offset + extLength)
  while (offset + 4 <= extEnd) {
    const type = data.readUInt16BE(offset)
    const length = data.readUInt16BE(offset + 2)
    offset += 4
    if (offset + length > extEnd) break
    if (type === 0) {
      // server_name extension: list length (2), then entries of type (1),
      // length (2), name. Type 0 is host_name.
      let p = offset
      if (p + 2 > offset + length) break
      p += 2
      while (p + 3 <= offset + length) {
        const nameType = data[p]!
        const nameLength = data.readUInt16BE(p + 1)
        p += 3
        if (p + nameLength > offset + length) break
        if (nameType === 0) return data.subarray(p, p + nameLength).toString('ascii')
        p += nameLength
      }
    }
    offset += length
  }
  return undefined
}

export function looksLikeTls(data: Buffer): boolean {
  return data.length >= 3 && data[0] === 0x16 && data[1] === 0x03
}
