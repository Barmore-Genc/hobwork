import { STEPS_STYLE, step } from './add-page.ts'

// Downloads the profile and says what to do with it. iOS's own messages only
// say "Profile Downloaded", so this page stays behind them. The download
// starts with a tap and not by itself, so coming back from Settings does not
// start it again.
export function profilePage(profileUrl: string, hob?: string): string {
  const what = hob === undefined ? 'your apps' : hob.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Put ${what} on your home screen</title>
<style>
${STEPS_STYLE}.download { display: block; padding: 14px; border-radius: 14px; background: var(--accent); color: Canvas; font-weight: 700; text-align: center; text-decoration: none }
</style>
</head>
<body>
<header><h1>Put ${what} on your home screen</h1></header>
<ol>
${[
  `<li><a class="download text" href="${profileUrl}">Tap here to download</a></li>`,
  step('', 'Tap <b>Allow</b>, then <b>Close</b>'),
  step('', 'Go to your home screen and open the gray <b>Settings</b> app'),
  step('', 'Tap <b>Profile Downloaded</b>, near the top'),
  step('', 'Tap <b>Install</b> at the top right and type your passcode. It says Not Signed. That is fine.'),
  step('', 'Tap <b>Install</b> again until it says <b>Done</b>'),
].join('\n')}
</ol>
<p>That is all. If you now have two of the same icon, delete the old one.</p>
<p>No Profile Downloaded? In Settings, tap <b>General</b>, then <b>VPN &amp; Device Management</b>.</p>
</body>
</html>
`
}
