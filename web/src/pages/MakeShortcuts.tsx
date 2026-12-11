import { useState } from 'react'
import { api } from '../api.ts'
import { inSafari, onIphoneOrIpad } from '../iphone.ts'

type Opens = 'hobwork' | 'own'

const SAVED_KEY = 'hobwork.shortcuts'

// What this phone was given last time: hobs left out then stay unticked, and new hobs are ticked.
function saved(): { without: string[]; opens: Opens } {
  try {
    const stored = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '{}') as { without?: unknown; opens?: unknown }
    return {
      without: Array.isArray(stored.without) ? stored.without.filter((hob) => typeof hob === 'string') : [],
      opens: stored.opens === 'hobwork' ? 'hobwork' : 'own',
    }
  } catch {
    return { without: [], opens: 'own' }
  }
}

function save(choice: { without: string[]; opens: Opens }) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(choice))
  } catch {
    // Private browsing: it asks again next time.
  }
}

const OPENS: { value: Opens; label: string; hint: string }[] = [
  { value: 'own', label: 'As separate apps', hint: 'Each one has its own window and you sign in to each.' },
  { value: 'hobwork', label: 'In the Hobwork app', hint: 'The same place notifications and Live Activities open. No extra sign-in.' },
]

// Ways to put hobs on an iPhone's home screen: one by one with Safari's own button, or the hobs
// you pick in one profile, which also updates the icons it put there before.
export function MakeShortcuts() {
  const [hobs, setHobs] = useState<{ hob: string; addUrl: string }[] | null>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [opens, setOpens] = useState<Opens>('own')
  const [state, setState] = useState<'idle' | 'busy' | 'started'>('idle')
  const [error, setError] = useState<string | null>(null)
  if (!onIphoneOrIpad()) return null

  function failed(err: unknown) {
    setState('idle')
    setError(err instanceof Error ? err.message : String(err))
  }

  async function pick() {
    if (hobs) return setHobs(null)
    setError(null)
    setState('busy')
    try {
      const found = (await api.homeScreenHobs()).hobs
      const before = saved()
      setChosen(found.map(({ hob }) => hob).filter((hob) => !before.without.includes(hob)))
      setOpens(before.opens)
      setHobs(found)
      setState('idle')
    } catch (err) {
      failed(err)
    }
  }

  async function make() {
    setError(null)
    setState('busy')
    try {
      const { url } = await api.homeScreenLink({ hobs: chosen, opens })
      save({ without: (hobs ?? []).map(({ hob }) => hob).filter((hob) => !chosen.includes(hob)), opens })
      setHobs(null)
      setState('started')
      // The button is far down the list; what to do next shows at the top.
      window.scrollTo(0, 0)
      window.location.href = inSafari(new URL(url))
    } catch (err) {
      failed(err)
    }
  }

  function toggle(hob: string) {
    setChosen(chosen.includes(hob) ? chosen.filter((name) => name !== hob) : [...chosen, hob])
  }

  const all = hobs !== null && chosen.length === hobs.length
  return (
    <>
      <button
        type="button"
        disabled={state === 'busy'}
        aria-expanded={hobs !== null}
        onClick={() => void pick()}
        className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface disabled:opacity-60"
      >
        Make shortcuts
      </button>
      {hobs && (
        <div className="basis-full rounded-md border border-border p-4">
          <p className="text-sm text-muted">Tap a hob. Safari opens and shows you what to tap next.</p>
          <ul className="mt-2">
            {hobs.map(({ hob, addUrl }) => (
              <li key={hob}>
                <a href={inSafari(new URL(addUrl))} className="flex min-h-11 items-center justify-between gap-3 border-t border-border">
                  <span>{hob}</span>
                  <span className="text-sm font-semibold underline underline-offset-4">Make shortcut</span>
                </a>
              </li>
            ))}
          </ul>
          <details className="mt-4 border-t border-border pt-2">
            <summary className="min-h-10 cursor-pointer content-center text-sm text-muted">Make many at once (harder)</summary>
            <p className="mt-2 mb-4 text-sm text-muted">
              This takes your passcode. After the last button: tap Allow, then Close. Leave Safari, open the gray Settings app, and tap Profile Downloaded near the top. Tap Install. It says Not Signed, which is fine for a file from your own Hobwork.
            </p>
            <fieldset>
              <legend className="float-left font-semibold">Which hobs?</legend>
              <button type="button" onClick={() => setChosen(all ? [] : hobs.map(({ hob }) => hob))} className="float-right min-h-10 text-sm font-semibold text-muted underline underline-offset-4">
                {all ? 'Untick all' : 'Tick all'}
              </button>
              <ul className="clear-both">
                {hobs.map(({ hob }) => (
                  <li key={hob}>
                    <label className="flex min-h-10 cursor-pointer items-center gap-3">
                      <input type="checkbox" checked={chosen.includes(hob)} onChange={() => toggle(hob)} className="size-5 accent-accent" />
                      {hob}
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <fieldset className="mt-4">
              <legend className="font-semibold">Where should they open?</legend>
              {OPENS.map(({ value, label, hint }) => (
                <label key={value} className="flex cursor-pointer gap-3 py-2">
                  <input type="radio" name="shortcut-opens" checked={opens === value} onChange={() => setOpens(value)} className="mt-1 size-5 accent-accent" />
                  <span>
                    {label}
                    <span className="block text-sm text-muted">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <p className="mt-2 text-sm text-muted">
              This replaces the shortcuts you made here before. Hobs you leave out lose theirs, and the icons move out of their folder.
            </p>
            <button
              type="button"
              disabled={state === 'busy' || chosen.length === 0}
              onClick={() => void make()}
              className="mt-4 inline-flex min-h-10 items-center rounded-md bg-accent px-4 text-[0.95rem] font-semibold text-on-accent disabled:opacity-60"
            >
              {chosen.length === 1 ? 'Make 1 shortcut' : `Make ${chosen.length} shortcuts`}
            </button>
          </details>
        </div>
      )}
      {error && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error}
        </p>
      )}
      {state === 'started' && (
        <p role="status" className="basis-full text-sm text-muted">
          In Safari, tap Allow. Then open Settings, tap Profile Downloaded, and tap Install. A hob that already had an icon shows up twice, so delete one.
        </p>
      )}
    </>
  )
}
