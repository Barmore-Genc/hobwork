import { expect, test } from 'vitest'
import { signOutOf } from './appSignOut.ts'

async function run(handler?: () => Promise<unknown>) {
  const calls: string[] = []
  await signOutOf(
    async () => void calls.push('signOut'),
    () => calls.push('signedOut'),
    handler ? { webkit: { messageHandlers: { hobworkSignOut: { postMessage: handler } } } } : {},
  )
  return calls
}

test('a browser, or an app without the handler, signs the page out', async () => {
  expect(await run()).toEqual(['signOut', 'signedOut'])
})

test('the app taking over leaves the page signed in', async () => {
  expect(await run(async () => true)).toEqual([])
})

test('an app that declines, or fails, leaves signing out to the page', async () => {
  expect(await run(async () => false)).toEqual(['signOut', 'signedOut'])
  expect(await run(async () => Promise.reject(new Error('no')))).toEqual(['signOut', 'signedOut'])
})
