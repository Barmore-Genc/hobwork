import { createHash } from 'node:crypto'

const XML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => XML[char]!)
}

// The same every time for the same text, so that installing a profile again
// replaces the hob's icon instead of adding a second one. iOS deletes the old
// icon and makes a new one, so it leaves its folder and loses its sign-in.
function stableUuid(text: string): string {
  const bytes = createHash('sha256').update(text).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-').toUpperCase()
}

export type HomeScreenHob = { project: string; origin: string; icon?: Buffer }

// Where the icons open: in the Hobwork app, or each as an app of its own.
export const SHORTCUT_OPENS = ['hobwork', 'own'] as const
export type ShortcutOpens = (typeof SHORTCUT_OPENS)[number]

function identifier(origin: string): string {
  return `hobwork.home-screen.${escapeXml(new URL(origin).host.split('.').reverse().join('.'))}`
}

// iOS replaces a web clip only when the same profile brings it again, so the
// clip's identifiers are its profile's own.
function webClip(ids: { id: string; uuid: string }, { project, origin, icon }: HomeScreenHob, opens: ShortcutOpens = 'own'): string {
  const name = escapeXml(project)
  const iconKey = icon ? `\n      <key>Icon</key><data>${icon.toString('base64')}</data>` : ''
  // The same link as HobLink in the Hobwork app. Only a full-screen web clip
  // opens it directly: otherwise Safari first asks whether to open the app.
  const url = opens === 'hobwork' ? `hobwork://open?hob=${encodeURIComponent(project)}` : `${origin}/`
  // IgnoreManifestScope keeps the sign-in pages, which are on another origin, in the full-screen app.
  return `    <dict>
      <key>PayloadType</key><string>com.apple.webClip.managed</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadIdentifier</key><string>${ids.id}</string>
      <key>PayloadUUID</key><string>${ids.uuid}</string>
      <key>PayloadDisplayName</key><string>${name}</string>
      <key>Label</key><string>${name}</string>
      <key>URL</key><string>${escapeXml(url)}</string>
      <key>FullScreen</key><true/>
      <key>IgnoreManifestScope</key><true/>
      <key>IsRemovable</key><true/>
      <key>Precomposed</key><true/>${iconKey}
    </dict>
`
}

function profile(options: { id: string; uuid: string; name: string; description: string; clips: string[] }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>${options.id}</string>
  <key>PayloadUUID</key><string>${options.uuid}</string>
  <key>PayloadDisplayName</key><string>${options.name}</string>
  <key>PayloadDescription</key><string>${options.description}</string>
  <key>PayloadOrganization</key><string>Hobwork</string>
  <key>PayloadContent</key>
  <array>
${options.clips.join('')}  </array>
</dict>
</plist>
`
}

// The same for one hob, in a profile of its own, so it leaves other icons alone.
export function hobProfile(hob: HomeScreenHob, opens?: ShortcutOpens): string {
  const id = identifier(hob.origin)
  return profile({
    id,
    uuid: stableUuid(`hob ${hob.origin}`),
    name: escapeXml(hob.project),
    description: `Tap Install at the top right to put ${escapeXml(hob.project)} on your home screen. Not Signed is normal for this one.`,
    clips: [webClip({ id: `${id}.clip`, uuid: stableUuid(`hob clip ${hob.origin}`) }, hob, opens)],
  })
}

// An Apple configuration profile with the web clips of several hobs: each on the home screen
// with its name and icon as they are now, opened full screen. Installing it again takes the
// hobs and their icons as they are now, and removes the icons of other hobs.
export function allHobsProfile(options: { publicUrl: string; hobs: HomeScreenHob[]; opens?: ShortcutOpens }): string {
  const id = `${identifier(options.publicUrl)}.all-hobs`
  return profile({
    id,
    uuid: stableUuid(`all hobs ${options.publicUrl}`),
    name: 'Hobwork',
    description: 'Tap Install at the top right to put your apps on your home screen. Not Signed is normal for this one.',
    clips: options.hobs.map((hob) => webClip({ id: `${id}.${escapeXml(hob.project)}`, uuid: stableUuid(`all hobs clip ${hob.origin}`) }, hob, options.opens)),
  })
}
