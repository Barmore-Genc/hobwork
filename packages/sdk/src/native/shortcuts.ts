import { call } from './bridge.ts'

// A quick action a page offers to Siri and the Shortcuts app.
export type NativeShortcut = {
  // Stays the same between calls; 1 to 40 characters.
  id: string
  // What Siri says and the Shortcuts app shows: "Open <title> in <app name>". 1 to 40 characters.
  title: string
  // A path on the hob's own origin, such as '/#light'.
  url: string
}

// Siri and Shortcuts in a hob's own app (not the Hobwork app, which lists hob
// actions itself). Check has('shortcuts') first.
export const shortcuts = {
  // Replaces the list. Up to 10; call it again whenever the actions change.
  set: (list: NativeShortcut[]) => call<void>('shortcuts', 'set', { shortcuts: list }),
}
