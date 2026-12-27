import type { Content } from '../devices/notifications.ts'
import { PUSH_PATH, PUSH_SCRIPT_PATH } from '../devices/web-notifications.ts'

// Runs on every hob page, and does something only in a home screen icon: asks
// to turn on the hob's notifications, and tells the host each time the icon
// opens. The ask is needed because iOS only lets a tap turn them on.
export const PUSH_SCRIPT = `(() => {
  const headers = { 'content-type': 'application/json', 'x-hobwork-csrf': '1' }
  for (const button of document.querySelectorAll('button[data-hobwork-action]')) {
    button.addEventListener('click', async () => {
      const buttons = [...document.querySelectorAll('button[data-hobwork-action]')]
      const status = document.getElementById('status')
      buttons.forEach((b) => { b.disabled = true })
      try {
        const res = await fetch(location.pathname, { method: 'POST', headers, body: JSON.stringify({ action: button.dataset.hobworkAction }) })
        if (!res.ok) throw new Error()
        location.replace(button.dataset.then)
      } catch {
        buttons.forEach((b) => { b.disabled = false })
        status.textContent = 'That did not work. Try again.'
      }
    })
  }

  if (navigator.standalone !== true || !window.pushManager || !window.Notification) return
  const LATER = 'hobwork.notifications.notNow'
  const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

  let bar
  function show(text, buttons) {
    bar?.remove()
    bar = document.createElement('div')
    const root = bar.attachShadow({ mode: 'open' })
    root.innerHTML = '<style>' +
      ':host{position:fixed;z-index:2147483647;left:12px;right:12px;bottom:calc(env(safe-area-inset-bottom) + 12px)}' +
      '.box{max-width:30rem;margin:0 auto;padding:16px;border-radius:16px;background:#1d2622;color:#f2f5f0;font:17px/1.35 system-ui,sans-serif;box-shadow:0 6px 30px #0008;border:1px solid #fff3}' +
      'p{margin:0 0 12px}.row{display:flex;flex-wrap:wrap;gap:10px}' +
      'button{flex:1;min-height:46px;padding:0 14px;border:0;border-radius:12px;font:600 16px system-ui,sans-serif;background:#fff2;color:inherit}' +
      'button.main{background:#e0aa3e;color:#1e1a10}button:disabled{opacity:.5}</style>' +
      '<div class="box" role="dialog" aria-label="Notifications"><p></p><div class="row"></div></div>'
    root.querySelector('p').textContent = text
    for (const { label, main, run } of buttons) {
      const button = document.createElement('button')
      button.textContent = label
      if (main) button.className = 'main'
      button.addEventListener('click', run)
      root.querySelector('.row').append(button)
    }
    document.body.append(bar)
  }
  const hide = () => bar?.remove()
  const failed = (message) => show(message || 'Notifications could not be turned on. Try again later.', [{ label: 'OK', main: true, run: hide }])

  async function save(subscription, quiet, device) {
    const res = await fetch('${PUSH_PATH}', { method: 'POST', headers, body: JSON.stringify({ subscription: subscription.toJSON(), device }) })
    const answer = await res.json()
    if (answer.choose) {
      show('Which one are you using now?', answer.choose.map((name) => ({ label: name, run: () => save(subscription, quiet, name).catch(() => failed()) })))
      return
    }
    if (res.ok) hide()
    else if (!quiet) failed(answer.error)
  }

  async function opened() {
    navigator.clearAppBadge?.().catch(() => {})
    if (Notification.permission !== 'granted') return
    const subscription = await window.pushManager.getSubscription()
    if (subscription) await save(subscription, true)
  }

  async function start() {
    await opened()
    if (Notification.permission === 'denied') return
    if (Notification.permission === 'granted' && (await window.pushManager.getSubscription())) return
    if (Date.now() - Number(localStorage.getItem(LATER)) < 7 * 24 * 60 * 60 * 1000) return
    const { key, ask, hob } = await (await fetch('${PUSH_PATH}')).json()
    if (!key || !ask) return
    show('Get notifications from ' + hob + '?', [
      { label: 'Not now', run: () => { localStorage.setItem(LATER, String(Date.now())); hide() } },
      {
        label: 'Turn on',
        main: true,
        // Nothing may come before subscribe(), or iOS does not count the tap.
        run: () => {
          window.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) })
            .then((subscription) => save(subscription, false))
            .catch(() => failed(Notification.permission === 'denied' ? 'Notifications are off for this app. You can turn them on in your iPhone\\u2019s Settings, under Notifications.' : ''))
        },
      },
    ])
  }
  start().catch(() => {})
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') opened().catch(() => {}) })
})()
`

export const PUSH_SCRIPT_TAG = `<script src="${PUSH_SCRIPT_PATH}" defer></script>`

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

// A notification with its buttons, for a tap on one that iOS showed without them.
// `senderOrigin` is set when another hob sent it: the paths in it are that hob's.
export function alertPage(options: { hob: string; origin: string; senderOrigin?: string | undefined; content: Content; done: boolean }): string {
  const { hob, origin, senderOrigin, content, done } = options
  const href = (path: string) => escapeHtml(`${senderOrigin ?? origin}${path}`)
  const home = senderOrigin === undefined ? href(content.open ?? '/') : escapeHtml(`${origin}/`)
  const buttons = done
    ? []
    : content.actions.map((action) =>
        action.route === undefined && action.open !== undefined
          ? `<a class="button" href="${href(action.open)}">${escapeHtml(action.title)}</a>`
          : `<button class="button${action.destructive ? ' danger' : ''}" data-hobwork-action="${escapeHtml(action.id)}" data-then="${action.open === undefined ? home : href(action.open)}">${escapeHtml(action.title)}</button>`,
      )
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${escapeHtml(hob)}</title>
<link rel="stylesheet" href="/theme/theme.css">
<style>
body { margin: 0 auto; max-width: 30rem; padding: calc(env(safe-area-inset-top) + 32px) 20px 40px; background: var(--hw-bg); color: var(--hw-fg); font: 18px/1.4 var(--hw-font-sans) }
h1 { font: 700 26px/1.2 var(--hw-font-display); margin: 0 0 8px }
p { margin: 0 0 16px; white-space: pre-line }
.button { display: flex; align-items: center; justify-content: center; width: 100%; box-sizing: border-box; min-height: 54px; margin-top: 12px; padding: 8px 16px; border: 1px solid var(--hw-border); border-radius: var(--hw-radius-md); background: var(--hw-surface); color: var(--hw-fg); font: 600 18px var(--hw-font-sans); text-decoration: none }
.danger { color: var(--hw-danger) }
.home { background: var(--hw-accent); color: var(--hw-on-accent); border-color: transparent }
</style>
</head>
<body>
<h1>${escapeHtml(content.title)}</h1>
${content.body === undefined ? '' : `<p>${escapeHtml(content.body)}</p>`}
${done ? '<p>This is already taken care of.</p>' : buttons.join('\n')}
<a class="button home" href="${home}">Open ${escapeHtml(hob)}</a>
<p id="status" role="status"></p>
${PUSH_SCRIPT_TAG}
</body>
</html>
`
}
