import { useRef, useState, type ReactNode } from 'react'
import { api, type SessionUser } from './api.ts'
import { signOutOf } from './appSignOut.ts'
import { useAttention } from './attention.ts'
import { NAV, PHONE_MORE, PHONE_TABS } from './nav.ts'
import { Link } from './router.tsx'
import { Logo } from './ui.tsx'

const phoneTab = (active: boolean) =>
  `relative flex min-h-11 items-center justify-center rounded-md px-1 text-center transition-colors ${
    active ? 'bg-bg font-semibold text-fg' : 'text-muted hover:bg-bg/60 hover:text-fg'
  }`

function ActiveLine() {
  return (
    <span
      aria-hidden="true"
      className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-accent md:inset-x-auto md:inset-y-2 md:left-0 md:h-auto md:w-0.5"
    />
  )
}

function AttentionBadge({ attention }: { attention: { count: number; more: boolean } }) {
  if (attention.count === 0) return null
  return (
    <span
      className="ml-2 rounded-full bg-danger px-1.5 text-[0.75rem] leading-5 font-semibold text-on-danger tabular"
      title="New problems since you last looked"
    >
      {attention.count}
      {attention.more && '+'}
      <span className="sr-only"> new problems</span>
    </span>
  )
}

export function Shell({
  user,
  pathname,
  onSignedOut,
  wide = false,
  children,
}: {
  user: SessionUser
  pathname: string
  onSignedOut: () => void
  // For pages that show a project's app, which needs the room.
  wide?: boolean
  children: ReactNode
}) {
  const [signingOut, setSigningOut] = useState(false)
  const attention = useAttention(pathname)
  const more = useRef<HTMLDetailsElement>(null)
  const moreActive = PHONE_MORE.some((item) => item.match(pathname))

  async function signOut() {
    setSigningOut(true)
    try {
      await signOutOf(api.signOut, onSignedOut)
    } finally {
      // The app may have asked and been told no.
      setSigningOut(false)
    }
  }

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_1fr]">
      {/* The header stretches to the full grid row, so its background reaches
          the bottom of long pages, while the inner column stays in view. */}
      <header className="border-b border-border bg-surface md:border-r md:border-b-0">
        <div className="md:sticky md:top-0 md:flex md:h-dvh md:flex-col">
          <div className="flex items-center gap-4 px-4 pt-4 pb-3 md:block md:px-6 md:pt-7 md:pb-8">
            <Link to="/" className="inline-flex items-center gap-2.5 rounded-sm">
              <Logo className="size-7" />
              <span className="font-display text-[1.45rem] font-bold tracking-[-0.02em]">Hobwork</span>
            </Link>
          </div>
          <nav aria-label="Main" className="relative px-2 pb-2 md:hidden">
            <ul className="grid grid-cols-4 gap-1">
              {PHONE_TABS.map((item) => {
                const active = item.match(pathname)
                return (
                  <li key={item.to}>
                    <Link to={item.to} aria-current={active ? 'page' : undefined} className={phoneTab(active)}>
                      {active && <ActiveLine />}
                      {item.label}
                      {item.to === '/activity' && <AttentionBadge attention={attention} />}
                    </Link>
                  </li>
                )
              })}
              <li>
                <details ref={more} className="group">
                  <summary
                    className={`${phoneTab(moreActive)} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}
                  >
                    {moreActive && <ActiveLine />}
                    More
                  </summary>
                  <div className="absolute inset-x-2 top-full z-10 mt-1 rounded-md border border-border bg-surface-raised p-1">
                    {PHONE_MORE.map((item) => (
                      <Link
                        key={item.to}
                        to={item.to}
                        aria-current={item.match(pathname) ? 'page' : undefined}
                        onClick={() => more.current?.removeAttribute('open')}
                        className="flex min-h-11 items-center rounded-md px-3 hover:bg-bg/60 aria-[current=page]:font-semibold"
                      >
                        {item.label}
                      </Link>
                    ))}
                    <button
                      type="button"
                      onClick={signOut}
                      disabled={signingOut}
                      className="flex min-h-11 w-full items-center rounded-md px-3 text-left hover:bg-bg/60"
                    >
                      Sign out
                    </button>
                  </div>
                </details>
              </li>
            </ul>
          </nav>
          <nav aria-label="Main" className="hidden px-2 pb-2 md:block md:flex-1 md:px-3">
            <ul className="flex gap-1 md:flex-col">
              {NAV.map((item) => {
                const active = item.match(pathname)
                return (
                  <li key={item.to}>
                    <Link
                      to={item.to}
                      aria-current={active ? 'page' : undefined}
                      className={`relative block rounded-md px-3 py-2 whitespace-nowrap transition-colors ${
                        active ? 'bg-bg font-semibold text-fg' : 'text-muted hover:bg-bg/60 hover:text-fg'
                      }`}
                    >
                      {active && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-accent md:inset-x-auto md:inset-y-2 md:left-0 md:h-auto md:w-0.5"
                        />
                      )}
                      {item.label}
                      {item.to === '/activity' && <AttentionBadge attention={attention} />}
                    </Link>
                  </li>
                )
              })}
            </ul>
          </nav>
          <div className="hidden border-t border-border px-6 py-5 md:block">
            <p className="truncate font-semibold">{user.name}</p>
            {user.email && <p className="truncate text-sm text-muted">{user.email}</p>}
            <button
              type="button"
              onClick={signOut}
              disabled={signingOut}
              className="mt-3 rounded-sm text-sm text-muted underline decoration-border underline-offset-4 hover:text-fg hover:decoration-muted"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="px-4 pt-8 pb-20 sm:px-8 md:px-12 md:pt-14">
        <div className={wide ? 'max-w-6xl' : 'max-w-3xl'}>{children}</div>
      </main>
    </div>
  )
}
