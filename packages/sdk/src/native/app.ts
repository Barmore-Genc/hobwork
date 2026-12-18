import { call, type NativePlatform } from './bridge.ts'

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
  info: () => call<AppInfo>('app', 'info'),
  // Hob apps only: has('app', 'setAppearance') is false in the Hobwork app.
  appearance: () => call<{ mode: AppearanceMode }>('app', 'appearance'),
  setAppearance: (mode: AppearanceMode) => call<void>('app', 'setAppearance', { mode }),
}
