// Local hob DB executor for the Wasm CLI. It follows the host's rules in
// packages/sdk/src/db/execute.ts so local testing catches the same query and
// schema errors.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { applyMigrations, MIGRATIONS_DIR, MIGRATIONS_TABLE, notStrictMessage, parseMigrations } from './migrations.js'
import { firstKeyword, splitStatements } from './sql.js'
import { registerVectorFunctions } from './vector.js'

export const MAX_ROWS = 10_000
export const MAX_STATEMENTS = 1_000

const ALLOWED_PRAGMAS = new Set([
  'data_version',
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'integrity_check',
  'quick_check',
  'collation_list',
  'function_list',
  'pragma_list',
  'page_count',
  'page_size',
  'freelist_count',
])

const SCHEMA_CHANGES = new Set([
  constants.SQLITE_CREATE_INDEX,
  constants.SQLITE_CREATE_TABLE,
  constants.SQLITE_CREATE_TEMP_INDEX,
  constants.SQLITE_CREATE_TEMP_TABLE,
  constants.SQLITE_CREATE_TEMP_TRIGGER,
  constants.SQLITE_CREATE_TEMP_VIEW,
  constants.SQLITE_CREATE_TRIGGER,
  constants.SQLITE_CREATE_VIEW,
  constants.SQLITE_CREATE_VTABLE,
  constants.SQLITE_DROP_INDEX,
  constants.SQLITE_DROP_TABLE,
  constants.SQLITE_DROP_TEMP_INDEX,
  constants.SQLITE_DROP_TEMP_TABLE,
  constants.SQLITE_DROP_TEMP_TRIGGER,
  constants.SQLITE_DROP_TEMP_VIEW,
  constants.SQLITE_DROP_TRIGGER,
  constants.SQLITE_DROP_VIEW,
  constants.SQLITE_DROP_VTABLE,
  constants.SQLITE_ALTER_TABLE,
  constants.SQLITE_ANALYZE,
])

const WRITES = new Set([constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE])

const SCHEMA_MESSAGE = 'Statements cannot change the schema. Add a migration in migrations/ instead'
const TRANSACTION_MESSAGE =
  'Transactions cannot span several calls. Use ctx.db.batch([...]) to run statements in one transaction'

export class QueryError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'QueryError'
    this.code = code
  }
}

function decodeParam(value) {
  if (value !== null && typeof value === 'object') {
    if ('$blob' in value && typeof value.$blob === 'string') return new Uint8Array(Buffer.from(value.$blob, 'base64'))
    if ('$bigint' in value && typeof value.$bigint === 'string') return BigInt(value.$bigint)
    throw new QueryError('Parameters must be null, numbers, strings, booleans, bigints or Uint8Arrays')
  }
  if (value !== null && typeof value !== 'number' && typeof value !== 'string') {
    throw new QueryError('Parameters must be null, numbers, strings, booleans, bigints or Uint8Arrays')
  }
  return value
}

function encodeColumn(value) {
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString('base64') }
  if (typeof value === 'bigint') return { $bigint: value.toString() }
  return value
}

function sqliteErrorCode(err) {
  const errstr = err?.errstr
  return typeof errstr === 'string' ? errstr : undefined
}

export function createExecutor(db) {
  registerVectorFunctions(db)
  let host = false
  let denied
  let writes = false

  db.setAuthorizer((action, arg1, arg2) => {
    if (host) return constants.SQLITE_OK
    const deny = (reason) => {
      denied ??= reason
      return constants.SQLITE_DENY
    }
    if (SCHEMA_CHANGES.has(action)) return deny(SCHEMA_MESSAGE)
    if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT) return deny(TRANSACTION_MESSAGE)
    if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
      return deny('Statements can only use the hob DB (ATTACH and DETACH are not allowed)')
    }
    if (action === constants.SQLITE_PRAGMA && !ALLOWED_PRAGMAS.has(String(arg1).toLowerCase())) {
      return deny(`PRAGMA ${arg1} is not allowed. Only schema introspection PRAGMAs such as table_info work`)
    }
    if (action === constants.SQLITE_FUNCTION && String(arg2).toLowerCase() === 'load_extension') {
      return deny('Extensions cannot be loaded')
    }
    if (WRITES.has(action)) {
      if (arg1 === MIGRATIONS_TABLE) return deny(`${MIGRATIONS_TABLE} belongs to Hobwork and is read-only`)
      writes = true
    }
    return constants.SQLITE_OK
  })

  function asHost(fn) {
    host = true
    try {
      return fn()
    } finally {
      host = false
    }
  }

  function prepare(sql) {
    if (typeof sql !== 'string') throw new QueryError('SQL must be a string')
    const keyword = firstKeyword(sql)
    if (keyword === 'VACUUM') throw new QueryError('VACUUM is not allowed. Hobwork maintains the hob DB')
    if (['CREATE', 'DROP', 'ALTER'].includes(keyword)) throw new QueryError(SCHEMA_MESSAGE)
    if (['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'].includes(keyword)) {
      throw new QueryError(TRANSACTION_MESSAGE)
    }
    const count = splitStatements(sql).length
    if (count === 0) throw new QueryError('SQL is empty')
    if (count > 1) throw new QueryError('Each SQL string must hold one statement. Use ctx.db.batch([...]) for several')
    denied = undefined
    writes = false
    try {
      const stmt = db.prepare(sql)
      return { stmt, writes }
    } catch (err) {
      if (denied) throw new QueryError(denied, 'not authorized')
      throw new QueryError(err instanceof Error ? err.message : String(err), sqliteErrorCode(err))
    }
  }

  function run(statement) {
    const { stmt, writes: isWrite } = prepare(statement.sql)
    const raw = statement.params
    let args = []
    let named
    if (Array.isArray(raw)) args = raw.map(decodeParam)
    else if (raw !== undefined && raw !== null) {
      if (typeof raw !== 'object') throw new QueryError('Parameters must be an array or an object')
      named = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, decodeParam(v)]))
    }
    const params = named ? [named] : args
    try {
      if (stmt.columns().length === 0) {
        const result = stmt.run(...params)
        return { rows: [], changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }
      }
      const rows = []
      for (const row of stmt.iterate(...params)) {
        if (rows.length === MAX_ROWS) {
          throw new QueryError(`The query returned more than ${MAX_ROWS} rows. Add a LIMIT and page through the results`)
        }
        rows.push(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, encodeColumn(v)])))
      }
      if (!isWrite) return { rows, changes: 0, lastInsertRowid: 0 }
      const info = asHost(() => db.prepare('SELECT changes() AS c, last_insert_rowid() AS r').get())
      return { rows, changes: Number(info.c), lastInsertRowid: Number(info.r) }
    } catch (err) {
      if (err instanceof QueryError) throw err
      if (denied) throw new QueryError(denied, 'not authorized')
      throw new QueryError(err instanceof Error ? err.message : String(err), sqliteErrorCode(err))
    }
  }

  function execute(request) {
    const statements = request?.statements
    if (!Array.isArray(statements)) return { ok: false, error: { message: 'statements must be an array' } }
    if (statements.length > MAX_STATEMENTS) {
      return { ok: false, error: { message: `A batch holds at most ${MAX_STATEMENTS} statements` } }
    }
    const results = []
    let index = 0
    const transaction = request.transaction === true
    try {
      if (transaction) asHost(() => db.exec('BEGIN IMMEDIATE'))
      for (; index < statements.length; index++) {
        results.push(run(statements[index]))
      }
      if (transaction) asHost(() => db.exec('COMMIT'))
      return { ok: true, results }
    } catch (err) {
      if (transaction && db.isTransaction) asHost(() => db.exec('ROLLBACK'))
      const error = err instanceof QueryError ? err : new QueryError(err instanceof Error ? err.message : String(err), sqliteErrorCode(err))
      return {
        ok: false,
        error: {
          message: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(index < statements.length ? { statement: index } : {}),
        },
      }
    }
  }

  return { execute, asHost }
}

export function readMigrationFiles(migrationsDir) {
  if (!existsSync(migrationsDir)) return []
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), 'utf8') }))
}

// Opens the persistent local DB, applies new migrations from the repo and
// returns the executor the internal API answers /v1/db with.
export function openLocalDb(file, migrationsDir, log = () => {}) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  const migrations = parseMigrations(readMigrationFiles(migrationsDir))
  const outcome = applyMigrations(db, migrations)
  if (outcome.changed.length) {
    log(`Warning: ${MIGRATIONS_DIR}/${outcome.changed.map((m) => m.name).join(', ')} changed after being applied locally`)
  }
  if (outcome.notStrict.length) throw new Error(notStrictMessage(outcome.notStrict))
  for (const migration of outcome.applied) log(`Applied migration ${MIGRATIONS_DIR}/${migration.name}`)
  const executor = createExecutor(db)
  return {
    execute: (request) => executor.execute(request),
    close: () => db.close(),
  }
}
