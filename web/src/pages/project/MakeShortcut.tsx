import { useState } from 'react'

// An iPad's browser says it is a Mac, which has no touch screen.
function onIphoneOrIpad(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
}

// Puts the hob on an iPhone's home screen as its own app. Only Safari installs
// the profile with the icon, so the x-safari- link opens it there from the
// Hobwork app and other browsers too.
export function MakeShortcut({ appUrl }: { appUrl: string }) {
  const [started, setStarted] = useState(false)
  if (!onIphoneOrIpad()) return null
  const profile = new URL('/_hobwork/home-screen.mobileconfig', appUrl)
  return (
    <>
      <a
        href={profile.protocol === 'https:' ? `x-safari-${profile.href}` : profile.href}
        onClick={() => setStarted(true)}
        className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface"
      >
        Make shortcut
      </a>
      {started && (
        <p role="status" className="basis-full text-sm text-muted">
          In Safari, tap Allow. Then open Settings, tap Profile Downloaded, and tap Install. If the logo changes later, do this again to update it.
        </p>
      )}
    </>
  )
}
