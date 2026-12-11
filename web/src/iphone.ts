// An iPad's browser says it is a Mac, which has no touch screen.
export function onIphoneOrIpad(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
}

// Only Safari adds to the home screen and installs profiles, so this opens there from the Hobwork app and
// other browsers too.
export function inSafari(url: URL): string {
  return url.protocol === 'https:' ? `x-safari-${url.href}` : url.href
}
