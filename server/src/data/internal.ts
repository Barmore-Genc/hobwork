import type { DbRequest, DbResponse } from '../../../packages/sdk/src/runner/protocol.ts'

// Answers POST http://hobwork.internal/v1/db with the executor's result: 200
// with rows, or 400 with the SQL error.
export async function dbResponse(body: string, execute: (request: DbRequest) => Promise<DbResponse>): Promise<Response> {
  let request: DbRequest
  try {
    request = JSON.parse(body) as DbRequest
  } catch {
    return Response.json({ error: 'Body must be JSON' }, { status: 400 })
  }
  if (typeof request !== 'object' || request === null) return Response.json({ error: 'Body must be an object' }, { status: 400 })
  let response: DbResponse
  try {
    response = await execute(request)
  } catch (err) {
    // The sandbox turns a throw into a plain text 502, which the runner cannot
    // report with a message or a code.
    const message = `The host could not run the query: ${(err as Error).message}`
    response = { ok: false, error: { message, code: 'db_unavailable' } }
  }
  return Response.json(response, { status: response.ok ? 200 : 400 })
}
