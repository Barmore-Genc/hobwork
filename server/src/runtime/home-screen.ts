import { createHash } from 'node:crypto'

export const HOME_SCREEN_PATH = '/_hobwork/home-screen.mobileconfig'

const XML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => XML[char]!)
}

// The same every time for the same text, so that installing a profile again
// replaces the hob's icon instead of adding a second one.
function stableUuid(text: string): string {
  const bytes = createHash('sha256').update(text).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-').toUpperCase()
}

// An Apple configuration profile with one web clip: the hob's app on the home
// screen, opened full screen. A web page cannot add itself to an iPhone's home
// screen, and this takes the hob's name and icon as they are now.
export function homeScreenProfile(options: { project: string; origin: string; icon?: Buffer }): string {
  const { project, origin, icon } = options
  const name = escapeXml(project)
  const id = `hobwork.home-screen.${escapeXml(new URL(origin).host.split('.').reverse().join('.'))}`
  const iconKey = icon ? `\n      <key>Icon</key><data>${icon.toString('base64')}</data>` : ''
  // IgnoreManifestScope keeps the sign-in pages, which are on another origin, in the full-screen app.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>${id}</string>
  <key>PayloadUUID</key><string>${stableUuid(`profile ${origin}`)}</string>
  <key>PayloadDisplayName</key><string>${name}</string>
  <key>PayloadDescription</key><string>Puts ${name} on your home screen.</string>
  <key>PayloadOrganization</key><string>Hobwork</string>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadType</key><string>com.apple.webClip.managed</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadIdentifier</key><string>${id}.clip</string>
      <key>PayloadUUID</key><string>${stableUuid(`clip ${origin}`)}</string>
      <key>PayloadDisplayName</key><string>${name}</string>
      <key>Label</key><string>${name}</string>
      <key>URL</key><string>${escapeXml(origin)}/</string>
      <key>FullScreen</key><true/>
      <key>IgnoreManifestScope</key><true/>
      <key>IsRemovable</key><true/>
      <key>Precomposed</key><true/>${iconKey}
    </dict>
  </array>
</dict>
</plist>
`
}
