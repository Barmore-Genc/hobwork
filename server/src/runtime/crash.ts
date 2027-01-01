import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Why the host last died, kept in the data directory until the next start. The
// journal needs root to read, so this is how a crash reaches the invocations it
// interrupted.
const FILE = 'last-crash.txt'
const MAX_CHARS = 300

export function recordCrash(dataDir: string, error: unknown): void {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  try {
    writeFileSync(join(dataDir, FILE), text.split('\n')[0]!.slice(0, MAX_CHARS), { mode: 0o600 })
  } catch {
    // Nothing more can be done while the process is going down.
  }
}

export function takeCrash(dataDir: string): string | undefined {
  try {
    const text = readFileSync(join(dataDir, FILE), 'utf8')
    rmSync(join(dataDir, FILE), { force: true })
    return text || undefined
  } catch {
    return undefined
  }
}
