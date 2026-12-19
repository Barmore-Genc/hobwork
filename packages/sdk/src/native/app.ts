import { call, has, on, type NativePlatform } from './bridge.ts'

export type AppInfo = {
  platform: NativePlatform
  appVersion: string
  bridgeVersion: number
  hob: string
  // The branch label on a branch preview, else null.
  branch: string | null
  // The name hobs use for this device, as in ctx.device(name).
  device: { name: string } | null
  // The device's owner, the same person as ctx.caller.person, or null when the
  // host cannot be reached.
  person: { id: number; name: string } | null
}

// A hob app's appearance. Dark is the default, since the hobs are designed dark.
export type AppearanceMode = 'system' | 'light' | 'dark'

export const app = {
  // Called when the person pulls the page down in the app. A page that
  // listens refreshes its own data (the app shows its spinner for a moment
  // and does not reload); a page that does not listen is reloaded. Returns a
  // function that stops listening.
  onRefresh: (listener: () => void) => on<null>('app.refresh', () => listener()),
  // Hobwork app only: opens the Keys screen. In a browser it opens the Hobwork
  // web Secrets page instead.
  openKeys: async (): Promise<void> => {
    if (has('app', 'openKeys')) return call<void>('app', 'openKeys')
    ;(globalThis as { location?: { assign(url: string): void } }).location?.assign('/secrets')
  },
  info: () => call<AppInfo>('app', 'info'),
  // Hob apps only: has('app', 'setAppearance') is false in the Hobwork app.
  appearance: () => call<{ mode: AppearanceMode }>('app', 'appearance'),
  setAppearance: (mode: AppearanceMode) => call<void>('app', 'setAppearance', { mode }),
}
