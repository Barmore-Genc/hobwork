import { useState } from 'react'
import { api } from '../../api.ts'
import { inSafari, onIphoneOrIpad } from '../../iphone.ts'

// Opens the steps for putting the hob on an iPhone's home screen as an app of its own, in Safari, which is
// where they work.
export function MakeApp({ hob }: { hob: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!onIphoneOrIpad()) return null

  async function make() {
    setError(null)
    setBusy(true)
    try {
      const { url } = await api.homeScreenLink({ hob })
      window.location.href = inSafari(new URL(url))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setBusy(false)
  }

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => void make()}
        className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface disabled:opacity-60"
      >
        Make app
      </button>
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
    </>
  )
}
