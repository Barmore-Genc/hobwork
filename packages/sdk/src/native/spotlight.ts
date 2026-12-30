import { call } from './bridge.ts'

// One thing a hob page puts into iPhone search.
export type SpotlightItem = {
  // Stays the same between calls; 1 to 100 characters.
  id: string
  // At most 100 characters.
  title: string
  // The line under the title, at most 300 characters.
  description?: string
  // Up to 10 more words to find it by, each at most 60 characters.
  keywords?: string[]
  // A path on the hob that opens when the result is tapped, such as '/spool/4'.
  url: string
}

// The hob's own items in iPhone search (not on the Mac). Check has('spotlight') first.
// An item is dropped after 30 days unless it is set again, so call set when the page
// opens and whenever the items change. All of them go when the person signs out.
export const spotlight = {
  // Replaces the hob's items. Up to 500.
  set: (items: SpotlightItem[]) => call<void>('spotlight', 'set', { items }),
  remove: (ids: string[]) => call<void>('spotlight', 'remove', { ids }),
  clear: () => call<void>('spotlight', 'clear'),
}
