// Inside the Hobwork app, Sign out signs out of the whole app: the app asks first and then
// does it. Signing out of the page alone would not last, since the app signs it in again.
// `apple/Hobwork/Web/AppMessages.swift` is the other end. A browser, and an app too old to
// have the handler, has none, and the page signs out itself.

type AppWindow = {
  webkit?: { messageHandlers?: { hobworkSignOut?: { postMessage(body: unknown): Promise<unknown> } } }
}

/** True when the app around the page has taken over signing out. */
export async function appTakesSignOut(win: AppWindow = globalThis as AppWindow): Promise<boolean> {
  const handler = win.webkit?.messageHandlers?.hobworkSignOut
  if (!handler) return false
  try {
    return (await handler.postMessage({})) === true
  } catch {
    return false
  }
}

/** The Sign out buttons: `signOut` ends the web session, `signedOut` shows the sign-in page. */
export async function signOutOf(
  signOut: () => Promise<void>,
  signedOut: () => void,
  win?: AppWindow,
): Promise<void> {
  if (await appTakesSignOut(win)) return
  try {
    await signOut()
  } finally {
    signedOut()
  }
}
