import { call } from './bridge.ts'

export type NativeWidget = {
  // At most 60 characters.
  title: string
  // Up to 4 lines of a label and a value, each at most 60 characters.
  lines: { label?: string; value?: string }[]
  // A path on the hob's own origin that opens when the widget is tapped, such as '/#tonight'.
  url?: string
}

// The hob app's Home Screen and Lock Screen widget (not the Hobwork app, which shows hobs'
// widget routes itself). Check has('widgets') first. Call set again whenever the data changes.
export const widgets = {
  set: (widget: NativeWidget) => call<void>('widgets', 'set', widget),
  clear: () => call<void>('widgets', 'clear'),
}
