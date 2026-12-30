import { ICONS_DIR, iconFile } from '../../../packages/sdk/src/icons/icon.ts'

export const ADD_PAGE_PATH = '/_hobwork/add'

const svg = (shapes: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${shapes}</svg>`

// The buttons as Safari draws them, so people can match what they see.
const MENU = svg('<path d="M4 7h16M4 12h16M4 17h10"/>')
const SHARE = svg('<path d="M12 15V3M8 7l4-4 4 4M8 10H6v11h12V10h-2"/>')
const MORE = svg('<path d="m6 9 6 6 6-6"/>')
const PLUS = svg('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/>')

// Numbered steps in large text, for this page and the profile's.
export const STEPS_STYLE = `:root { color-scheme: light dark; --line: color-mix(in srgb, CanvasText 20%, transparent); --accent: light-dark(#b45309, #fbbf24) }
* { box-sizing: border-box }
body { margin: 0 auto; max-width: 30rem; padding: 12px 20px 140px; font: 18px/1.3 system-ui, sans-serif }
header { display: flex; align-items: center; gap: 12px }
header img { width: 48px; height: 48px; border-radius: 11px }
h1 { font-size: 21px; line-height: 1.2; margin: 0 }
ol { list-style: none; counter-reset: step; margin: 10px 0; padding: 0 }
li { counter-increment: step; display: flex; align-items: center; gap: 12px; min-height: 54px; border-top: 1px solid var(--line) }
li::before { content: counter(step); flex: none; width: 28px; height: 28px; line-height: 28px; border-radius: 50%; text-align: center; font-weight: 700; color: Canvas; background: var(--accent) }
.text { flex: 1 }
svg { flex: none; width: 34px; height: 34px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round }
p { font-size: 16px; margin: 10px 0 }
`

export function step(icon: string, text: string): string {
  return `<li><span class="text">${text}</span>${icon}</li>`
}

// How to put a hob on an iPhone's home screen. Only a person can, from Safari's
// own menus. Safari adds the page it is on, and this page has the hob's
// manifest, so the icon opens the hob itself. The steps are at the top because
// Safari's menus cover the rest of the page.
export function addPage(project: string, iconSize: number | undefined): string {
  const name = project.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
  const icon = `/${ICONS_DIR}/${iconFile(iconSize ?? 512)}`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<link rel="manifest" href="/_hobwork/manifest.webmanifest">${iconSize !== undefined ? `\n<link rel="apple-touch-icon" href="${icon}">` : ''}
<style>
${STEPS_STYLE}.start { position: fixed; bottom: 10px; left: 26%; translate: -50%; text-align: center; font-weight: 700; color: var(--accent); animation: bob 1s ease-in-out infinite alternate }
.start svg { display: block; margin: 0 auto }
@keyframes bob { to { transform: translateY(8px) } }
@media (prefers-reduced-motion: reduce) { .start { animation: none } }
</style>
</head>
<body>
<header>${iconSize !== undefined ? `<img src="${icon}" alt="">` : ''}<h1>Put ${name} on your home screen</h1></header>
<ol>
${[
  step(MENU, 'Tap this at the <b>bottom left</b>, next to the web address'),
  step(SHARE, 'Tap <b>Share</b>'),
  step(MORE, 'Tap <b>View More</b>'),
  step(PLUS, 'Tap <b>Add to Home Screen</b>'),
  step('', 'Tap <b>Add</b> at the top right'),
].join('\n')}
</ol>
<p>The icon is then on your home screen. The first time you open it, it asks you to sign in.</p>
<p>No button at the bottom left? Look for the one in step 2, or three dots.</p>
<div class="start" aria-hidden="true">Start here${svg('<path d="M12 4v16M6 14l6 6 6-6"/>')}</div>
</body>
</html>
`
}
