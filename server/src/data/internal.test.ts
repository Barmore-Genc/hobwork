import { expect, test } from 'vitest'
import type { DbResponse } from '../../../packages/sdk/src/runner/protocol.ts'
import { dbResponse } from './internal.ts'

test('a query the host cannot run answers with JSON, not a gateway error', async () => {
  const execute = async (): Promise<DbResponse> => {
    throw new Error('The DB worker stopped')
  }
  const res = await dbResponse('{"statements": []}', execute)
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ ok: false, error: { message: 'The host could not run the query: The DB worker stopped', code: 'db_unavailable' } })
})

test('a SQL error keeps its code and statement index', async () => {
  const res = await dbResponse('{"statements": [{"sql": "SELECT * FROM nope"}]}', async () => ({
    ok: false,
    error: { message: 'no such table: nope', code: 'no such table: nope', statement: 0 },
  }))
  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ ok: false, error: { message: 'no such table: nope', code: 'no such table: nope', statement: 0 } })
})
