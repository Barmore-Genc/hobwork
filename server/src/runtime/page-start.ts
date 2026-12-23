// A hob's page is an empty root until its script draws into it. When the script or
// the style sheet does not load, that is a blank page: in the apps and in home
// screen shortcuts there is not even a reload button. So the root starts out with a
// message, which the script replaces when it renders.

// Long enough that a page on a slow connection has drawn first. It can still be on its
// way after this, so the message does not say that it failed.
const SHOW_AFTER_SECONDS = 20

// Changes with every try. WebKit takes a form that lands on the address of the page,
// fragment included, for a jump to the fragment and loads nothing.
const RETRY = 'hobwork-retry'

const EMPTY_ROOT = /<div\s(?:[^>]*\s)?id=(["'])root\1[^>]*>(?=\s*<\/div>)/i

const ID = 'hobwork-not-started'

// Everything is inside the root, so it goes with the message. System colors keep it
// readable in light and dark without the hob's own style sheet.
const STYLE = `<style>
@keyframes ${ID} { to { visibility: visible } }
#${ID} { position: fixed; inset: 0; z-index: 2147483647; visibility: hidden; display: flex; overflow: auto; box-sizing: border-box; padding: 16px; color-scheme: light dark; background: Canvas; color: CanvasText; font: 1rem/1.5 system-ui, sans-serif; text-align: center; overflow-wrap: break-word }
#${ID} form { margin: auto; max-width: 100% }
#${ID} p { margin: 0 0 16px }
#${ID} button { min-width: 44px; min-height: 44px; max-width: 100%; padding: 8px 16px; border: 1px solid; border-radius: 0.5rem; background: transparent; color: inherit; font: inherit; cursor: pointer }
</style>`

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ENTITIES[c]!)

// The button submits a form: the policy blocks inline scripts, and an empty link
// would follow <base href="/"> to the start page. A form without an action goes to
// the page's own address, with its query replaced by the fields, so they repeat it.
function message(query: URLSearchParams): string {
  query.append(RETRY, String(Date.now()))
  const fields = [...query].map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join('')
  // Inline and important, so a hob's reduced motion rules cannot cancel the wait.
  return (
    `<div id="${ID}" style="animation: ${ID} 0s ${SHOW_AFTER_SECONDS}s forwards !important">${STYLE}` +
    `<form>${fields}<p>This page has not started yet.</p><button type="submit">Try again</button></form></div>`
  )
}

// The address a try landed on without its mark, for a redirect, so that a shared link
// does not carry it. Nothing for any other address.
export function withoutRetry(requestUrl: string): string | undefined {
  const query = requestUrl.indexOf('?')
  if (query === -1) return undefined
  const fields = requestUrl.slice(query + 1).split('&')
  const rest = fields.filter((field) => !field.startsWith(`${RETRY}=`))
  if (rest.length === fields.length) return undefined
  // One leading slash: two would name another site.
  const path = `/${requestUrl.slice(0, query).replace(/^[/\\]+/, '')}`
  return rest.length ? `${path}?${rest.join('&')}` : path
}

export function withStartFallback(html: string, requestUrl: string): string {
  const root = EMPTY_ROOT.exec(html)
  if (!root) return html
  const end = root.index + root[0].length
  const query = requestUrl.indexOf('?')
  return html.slice(0, end) + message(new URLSearchParams(query === -1 ? '' : requestUrl.slice(query))) + html.slice(end)
}
