import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { recordCrash, takeCrash } from './crash.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crash-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('keeps the first line of a crash until it is taken once', () => {
  expect(takeCrash(dir)).toBeUndefined()
  recordCrash(dir, new TypeError(`bad socket\nsecond line ${'x'.repeat(500)}`))
  expect(takeCrash(dir)).toBe('TypeError: bad socket')
  expect(takeCrash(dir)).toBeUndefined()
})

test('cuts a long message', () => {
  recordCrash(dir, 'y'.repeat(1000))
  expect(takeCrash(dir)).toHaveLength(300)
})
