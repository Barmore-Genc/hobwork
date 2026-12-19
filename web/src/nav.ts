export type NavItem = { to: string; label: string; match: (pathname: string) => boolean }

export const NAV: NavItem[] = [
  { to: '/', label: 'Hobs', match: (p) => p === '/' || p === '/deleted' || p.startsWith('/projects/') },
  { to: '/activity', label: 'Activity', match: (p) => p === '/activity' },
  { to: '/queue', label: 'Merge queue', match: (p) => p === '/queue' },
  { to: '/secrets', label: 'Secrets', match: (p) => p.startsWith('/secrets') },
  { to: '/agents', label: 'Agent access', match: (p) => p.startsWith('/agents') },
  { to: '/settings', label: 'Settings', match: (p) => p.startsWith('/settings') },
]

const byPath = (...paths: string[]) => paths.map((to) => NAV.find((item) => item.to === to)!)

// On a phone four equal places fit; the rest wait behind More.
export const PHONE_TABS: NavItem[] = byPath('/', '/activity', '/settings')
export const PHONE_MORE: NavItem[] = byPath('/queue', '/secrets', '/agents')
