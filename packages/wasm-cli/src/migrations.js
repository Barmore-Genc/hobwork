// Migration parsing and application, matching packages/sdk/src/db/migrations.ts.
import { createHash } from 'node:crypto'

export const MIGRATIONS_TABLE = 'hobwork_migrations'
export const MIGRATIONS_DIR = 'migrations'

const FILE_NAME = /^(\d+)_[A-Za-z0-9_.-]+\.sql$/

export class MigrationError extends Error {}

function checksum(sql) {
  return createHash('sha256').update(sql).digest('hex')
}

export function parseMigrations(files) {
  const migrations = []
  const versions = new Map()
  for (const file of files) {
    if (!file.name.endsWith('.sql')) continue
    const match = FILE_NAME.exec(file.name)
    if (!match) throw new MigrationError(`${MIGRATIONS_DIR}/${file.name} must be named like 0001_add_spools.sql`)
    const version = Number(match[1])
    const other = versions.get(version)
    if (other) throw new MigrationError(`${MIGRATIONS_DIR}/${other} and ${file.name} have the same number ${version}`)
    versions.set(version, file.name)
    migrations.push({ ...file, version, checksum: checksum(file.sql) })
  }
  return migrations.sort((a, b) => a.version - b.version)
}

function appliedMigrations(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE)
  if (!exists) return new Map()
  return new Map(
    db
      .prepare(`SELECT version, name, checksum FROM ${MIGRATIONS_TABLE}`)
      .all()
      .map((row) => [Number(row.version), { version: Number(row.version), name: String(row.name), checksum: String(row.checksum) }]),
  )
}

function tables(db) {
  return new Map(
    db
      .prepare("SELECT name, type, strict FROM pragma_table_list WHERE schema = 'main'")
      .all()
      .map((row) => [String(row.name), { strict: row.strict === 1, type: String(row.type) }]),
  )
}

export function applyMigrations(db, migrations) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ) STRICT`)
  const applied = appliedMigrations(db)
  const outcome = { applied: [], changed: [], notStrict: [] }
  const before = tables(db)
  for (const migration of migrations) {
    const done = applied.get(migration.version)
    if (done) {
      if (done.checksum !== migration.checksum) outcome.changed.push(migration)
      continue
    }
    db.exec('BEGIN')
    try {
      db.exec(migration.sql)
      db.prepare(`INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES (?, ?, ?)`).run(
        migration.version,
        migration.name,
        migration.checksum,
      )
      db.exec('COMMIT')
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw new MigrationError(`${MIGRATIONS_DIR}/${migration.name} failed: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      })
    }
    outcome.applied.push(migration)
  }
  for (const [name, table] of tables(db)) {
    if (!before.has(name) && table.type === 'table' && !table.strict && !name.startsWith('sqlite_')) {
      outcome.notStrict.push(name)
    }
  }
  return outcome
}

export function notStrictMessage(tables) {
  return `Create tables as STRICT (CREATE TABLE ... ( ... ) STRICT) so SQLite enforces column types. Not STRICT: ${tables.join(', ')}`
}
