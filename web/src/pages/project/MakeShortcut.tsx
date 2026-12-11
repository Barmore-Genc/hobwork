import { useState } from 'react'
import { inSafari, onIphoneOrIpad } from '../../iphone.ts'

// Puts the hob on an iPhone's home screen as its own app.
export function MakeShortcut({ appUrl }: { appUrl: string }) {
  const [started, setStarted] = useState(false)
  if (!onIphoneOrIpad()) return null
  const profile = new URL('/_hobwork/home-screen.mobileconfig', appUrl)
  return (
    <>
      <a
        href={inSafari(profile)}
        onClick={() => setStarted(true)}
        className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface"
      >
        Make shortcut
      </a>
      {started && (
        <p role="status" className="basis-full text-sm text-muted">
          In Safari, tap Allow. Then open Settings, tap Profile Downloaded, and tap Install. If the logo changes later, do this again to update it. The icon then leaves its folder and you sign in again.
        </p>
      )}
    </>
  )
}
