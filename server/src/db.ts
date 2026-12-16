import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { migrate } from './migrate.ts'

export const migrationsDir = resolve(import.meta.dirname, '../migrations')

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

export function openHostDb(path: string): DatabaseSync {
  const db = openDb(path)
  migrate(db, migrationsDir)
  return db
}
