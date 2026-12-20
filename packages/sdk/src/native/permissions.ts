import { call } from './bridge.ts'

export type PermissionName =
  | 'notifications'
  | 'timeSensitive'
  | 'camera'
  | 'photos'
  | 'microphone'
  | 'faceID'
  | 'location'
  | 'nfc'
  | 'liveActivities'
  | 'backgroundRefresh'
  | 'alarms'

// allowed: on. denied: said no or turned off in iPhone Settings. notAsked: the
// system never asked, so request() asks right there. unavailable: this device
// cannot (no reader or camera, or restricted).
export type PermissionState = 'allowed' | 'denied' | 'notAsked' | 'unavailable'

// What the system lets the app do, read live. Face ID has no "notAsked":
// iOS reports allowed when it is set up and usable.
export const permissions = {
  status: () => call<Record<PermissionName, PermissionState>>('permissions', 'status'),
  // Shows the system question when the state is notAsked and returns the state
  // after. Any other state comes back unchanged with no prompt: for denied,
  // send the person to native.openSettings().
  request: (name: PermissionName) => call<PermissionState>('permissions', 'request', { name }),
}

// Opens this app's page in iPhone Settings.
export const openSettings = () => call<void>('permissions', 'openSettings')
