import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { migrate } from './migrate.ts'

export const migrationsDir = resolve(import.meta.dirname, '../migrations')

const AUTO_VACUUM_INCREMENTAL = 2
// About 4 MiB with 4 KiB pages: each call takes some tens of milliseconds, so
// the prune lets the event loop run between them.
const INCREMENTAL_VACUUM_PAGES = 1_024

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  // The busy timeout comes first: switching to WAL needs a lock, and another
  // connection may hold it for a moment, for example one that is closing and
  // checkpointing the WAL. Without the timeout the switch fails at once with
  // "database is locked".
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
  `)
  return db
}

function pragmaNumber(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get()
  return Number(row?.[name] ?? 0)
}

export function openHostDb(path: string): DatabaseSync {
  const db = openDb(path)
  migrate(db, migrationsDir)
  // SQLite never turns auto-vacuum on by itself, and a DB built without it
  // only changes mode through VACUUM, which rewrites the whole file. That
  // runs once per DB; after it the hourly prune returns freed pages itself.
  if (pragmaNumber(db, 'auto_vacuum') !== AUTO_VACUUM_INCREMENTAL) {
    const free = pragmaNumber(db, 'freelist_count')
    if (free > 0) console.log(`Compacting ${path} to switch it to incremental auto-vacuum (${free} free pages)`)
    db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    db.exec('VACUUM')
  }
  return db
}

// Space from deleted rows waits on the freelist until something asks for it
// back. Incremental mode hands out at most the pages it is told to, so the
// caller sets the pace.
export async function reclaimFreePages(db: DatabaseSync): Promise<void> {
  for (;;) {
    const free = pragmaNumber(db, 'freelist_count')
    if (free === 0) return
    db.exec(`PRAGMA incremental_vacuum(${Math.min(free, INCREMENTAL_VACUUM_PAGES)})`)
    // A DB in another auto-vacuum mode ignores the call; stop instead of spinning.
    if (pragmaNumber(db, 'freelist_count') >= free) return
    await new Promise((resolve) => setImmediate(resolve))
  }
}
