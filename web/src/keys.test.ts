import { describe, expect, it } from 'vitest'
import { isSubmitEnter } from './keys.ts'

const key = (key: string, keyCode: number, isComposing = false) => ({ key, keyCode, nativeEvent: { isComposing } })

describe('isSubmitEnter', () => {
  it('submits on a plain Enter', () => {
    expect(isSubmitEnter(key('Enter', 13))).toBe(true)
  })

  it('ignores the Enter that picks a word while composing', () => {
    expect(isSubmitEnter(key('Enter', 13, true))).toBe(false)
  })

  it('ignores the Safari Enter that ends composing (keyCode 229, isComposing false)', () => {
    expect(isSubmitEnter(key('Enter', 229))).toBe(false)
  })

  it('ignores other keys', () => {
    expect(isSubmitEnter(key('a', 65))).toBe(false)
  })
})
