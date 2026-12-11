import { useState } from 'react'
import { api } from '../api.ts'
import { inSafari, onIphoneOrIpad } from '../iphone.ts'

// Puts every hob on an iPhone's home screen, or updates the icons it put there before.
export function MakeAllShortcuts() {
  const [state, setState] = useState<'idle' | 'busy' | 'started'>('idle')
  const [error, setError] = useState<string | null>(null)
  if (!onIphoneOrIpad()) return null

  async function open() {
    setState('busy')
    setError(null)
    try {
      const { url } = await api.homeScreenLink()
      setState('started')
      window.location.href = inSafari(new URL(url))
    } catch (err) {
      setState('idle')
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={state === 'busy'}
        onClick={() => void open()}
        className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface disabled:opacity-60"
      >
        Make all shortcuts
      </button>
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
      {state === 'started' && (
        <p role="status" className="basis-full text-sm text-muted">
          In Safari, tap Allow. Then open Settings, tap Profile Downloaded, and tap Install. Doing this again updates every logo and adds new hobs, but it
          also moves the icons out of their folder and you sign in to each hob again. A hob with a shortcut from its own page shows up twice, so delete
          one.
        </p>
      )}
    </>
  )
}
