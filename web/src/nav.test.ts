import { expect, test } from 'vitest'
import { NAV, PHONE_MORE, PHONE_TABS } from './nav.ts'

const owner = (pathname: string) =>
  [...PHONE_TABS.map((i) => ['tab', i] as const), ...PHONE_MORE.map((i) => ['more', i] as const)]
    .filter(([, item]) => item.match(pathname))
    .map(([where, item]) => `${where}:${item.label}`)

test('three tabs and three more entries cover every path once', () => {
  expect(PHONE_TABS).toHaveLength(3)
  const all = [...PHONE_TABS, ...PHONE_MORE].map((i) => i.to).sort()
  expect(all).toEqual(NAV.map((i) => i.to).sort())
})

test('a hob page belongs to Hobs, agents to More and to no tab', () => {
  expect(owner('/projects/x')).toEqual(['tab:Hobs'])
  expect(owner('/agents')).toEqual(['more:Agent access'])
  expect(owner('/agents/new')).toEqual(['more:Agent access'])
  expect(owner('/settings/home')).toEqual(['tab:Settings'])
})
