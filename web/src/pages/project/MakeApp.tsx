import { useState } from 'react'
import { api } from '../../api.ts'
import { inSafari, onIphoneOrIpad } from '../../iphone.ts'

// Opens the steps for putting the hob on an iPhone's home screen as an app of its own, in Safari, which is
// where they work. Only the Hobwork app can use NFC tags, so a hob with tags can have an icon that opens there.
// A hob with its own app in TestFlight (`ownApp`) offers that instead of a home screen icon of its own.
export function MakeApp({ hob, tags = false, ownApp = false }: { hob: string; tags?: boolean; ownApp?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!onIphoneOrIpad()) return null

  async function make(opens: 'own' | 'hobwork') {
    setError(null)
    setBusy(true)
    try {
      const { url } = await api.homeScreenLink({ hob, opens })
      window.location.assign(inSafari(new URL(url)))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusy(false)
  }

  const choices = [
    ...(ownApp ? [] : [{ opens: 'own', label: 'Make app' } as const]),
    ...(tags ? [{ opens: 'hobwork', label: 'Make app for tags' } as const] : []),
  ] as const
  return (
    <>
      {choices.map(({ opens, label }) => (
        <button
          key={opens}
          type="button"
          disabled={busy}
          onClick={() => void make(opens)}
          className="inline-flex min-h-10 min-w-28 items-center justify-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface disabled:opacity-60"
        >
          {label}
        </button>
      ))}
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
    </>
  )
}
