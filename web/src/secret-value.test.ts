import { describe, expect, it } from 'vitest'
import { loginProblem, loginValue, secretToEdit } from './secret-value.ts'

const decode = (value: string) => new TextDecoder().decode(Uint8Array.from(atob(value.slice('Basic '.length)), (c) => c.charCodeAt(0)))

describe('loginValue', () => {
  it('is the Basic header for the pair', () => {
    expect(loginValue('ada', 'secret')).toBe('Basic YWRhOnNlY3JldA==')
  })
  it('keeps colons, spaces and non-ASCII characters in the password', () => {
    expect(decode(loginValue('ada', 'a:b c£é'))).toBe('ada:a:b c£é')
  })
})

describe('loginProblem', () => {
  it('lets both boxes stay empty only when there is a value to keep', () => {
    expect(loginProblem('', '', true)).toBeNull()
    expect(loginProblem('', '', false)).not.toBeNull()
  })
  it('needs both halves', () => {
    expect(loginProblem('ada', '', true)).toContain('password')
    expect(loginProblem('', 'x', true)).toContain('username')
  })
  it('refuses a colon in the username', () => {
    expect(loginProblem('a:da', 'x', false)).toContain(':')
    expect(loginProblem('ada', 'x:y', false)).toBeNull()
  })
})

describe('secretToEdit', () => {
  it('opens the secret named in the address', () => {
    expect(secretToEdit('?key=12')).toBe(12)
  })

  it('opens nothing without a usable id', () => {
    for (const search of ['', '?key=', '?key=abc', '?key=-1', '?key=1.5']) expect(secretToEdit(search)).toBeNull()
  })
})
