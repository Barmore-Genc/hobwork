import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, sep } from 'node:path'
import { FAVICON_SIZE, ICONS_DIR, iconFile, LARGE_ICON_SIZE } from '../../../packages/sdk/src/icons/icon.ts'
import { contentSecurityPolicy, type CspSources } from './csp.ts'
import { fileStats, sendFile, within } from '../static.ts'
import { ADD_PAGE_PATH, addPage } from './add-page.ts'
import { PUSH_SCRIPT_TAG } from '../apps/push-page.ts'
import { withStartFallback, withoutRetry } from './page-start.ts'

export function uiHeaders(frameAncestors: string, csp?: CspSources): Record<string, string> {
  return {
    'content-security-policy': contentSecurityPolicy(frameAncestors, csp),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
  }
}

// dist/ also holds the handler bundles, which are not part of the UI.
const PRIVATE_DIRS = ['handlers']

export function sendUiText(res: ServerResponse, frameAncestors: string, status: number, text: string, csp?: CspSources) {
  res.writeHead(status, { ...uiHeaders(frameAncestors, csp), 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`${text}\n`)
}

export const ICONS_PREFIX = `/${ICONS_DIR}/`
export const MANIFEST_PATH = '/_hobwork/manifest.webmanifest'

// The pipeline renders icons into the build (packages/sdk/src/icons/). Builds
// from before that, or of a branch whose icon is wrong, have none.
function hasIcons(build: string): boolean {
  return fileStats(join(build, ICONS_DIR, iconFile(FAVICON_SIZE))) !== undefined
}

// The largest home screen icon a build has: builds from before 1024px icons,
// and hobs whose icon image is smaller, stop at 512px.
export function largeIconSize(build: string): number {
  return fileStats(join(build, ICONS_DIR, iconFile(LARGE_ICON_SIZE))) ? LARGE_ICON_SIZE : 512
}

const iconLinks = (size: number) =>
  `<link rel="icon" type="image/png" sizes="${FAVICON_SIZE}x${FAVICON_SIZE}" href="${ICONS_PREFIX}${iconFile(FAVICON_SIZE)}">` +
  `<link rel="apple-touch-icon" href="${ICONS_PREFIX}${iconFile(size)}">` +
  `<link rel="manifest" href="${MANIFEST_PATH}">`

// The page is served for every client-side route, so relative URLs
// (./assets/..., api/...) must resolve against the app's root rather than the
// current path. Icon links go first, so the page's own links win.
function withHead(html: string, options: { base: string; icons: number | undefined; push: boolean }): string {
  const tags = (/<base[\s>]/i.test(html) ? '' : `<base href="${options.base}">`) + (options.icons ? iconLinks(options.icons) : '')
  const head = /<head(\s[^>]*)?>/i.exec(html)
  const page = head ? html.slice(0, head.index + head[0].length) + tags + html.slice(head.index + head[0].length) : tags + html
  if (!options.push) return page
  const end = page.search(/<\/head>/i)
  return end === -1 ? page + PUSH_SCRIPT_TAG : page.slice(0, end) + PUSH_SCRIPT_TAG + page.slice(end)
}

function sendIndex(req: IncomingMessage, res: ServerResponse, options: UiOptions) {
  const { build, project, frameAncestors, csp } = options
  const path = join(build, 'index.html')
  if (!fileStats(path)) return sendUiText(res, frameAncestors, 404, `${project} has no app to show.`, csp)
  const retried = withoutRetry(req.url ?? '/')
  if (retried !== undefined) {
    res.writeHead(303, { ...uiHeaders(frameAncestors, csp), location: retried, 'cache-control': 'no-store' }).end()
    return
  }
  const page = withHead(readFileSync(path, 'utf8'), { base: '/', icons: hasIcons(build) ? largeIconSize(build) : undefined, push: options.push ?? false })
  const html = Buffer.from(withStartFallback(page, req.url ?? '/'))
  res.writeHead(200, {
    ...uiHeaders(frameAncestors, csp),
    'content-type': 'text/html; charset=utf-8',
    'content-length': html.length,
    'cache-control': 'no-cache',
  })
  res.end(req.method === 'HEAD' ? undefined : html)
}

// The dark neon background of the hobs, shown while a home screen app starts.
const APP_BACKGROUND = '#050b14'

// `home-automation-health` is installed as "Home Automation Health".
const manifestName = (project: string) =>
  project
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')

// Serves the icons, web manifest and home screen instructions of a stored build.
// Browsers fetch the manifest without cookies, and the Hobwork app opens the
// instructions in Safari, which may not be signed in, so these need no app session. They show nothing
// but the project's name and icon.
export function serveAppIcons(
  req: IncomingMessage,
  res: ServerResponse,
  options: { project: string; build: string | undefined; pathname: string; frameAncestors: string },
) {
  const { build, pathname, frameAncestors } = options
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end()
    return
  }
  if (pathname === MANIFEST_PATH) {
    const sizes = build && hasIcons(build) ? [...new Set([192, 512, largeIconSize(build)])] : []
    const manifest = Buffer.from(
      JSON.stringify({
        name: manifestName(options.project),
        short_name: manifestName(options.project),
        background_color: APP_BACKGROUND,
        theme_color: APP_BACKGROUND,
        start_url: '/',
        scope: '/',
        display: 'standalone',
        icons: sizes.map((size) => ({ src: `${ICONS_PREFIX}${iconFile(size)}`, sizes: `${size}x${size}`, type: 'image/png' })),
      }),
    )
    res.writeHead(200, {
      ...uiHeaders(frameAncestors),
      'content-type': 'application/manifest+json',
      'content-length': manifest.length,
      'cache-control': 'no-cache',
    })
    res.end(req.method === 'HEAD' ? undefined : manifest)
    return
  }
  if (pathname === ADD_PAGE_PATH) {
    const html = Buffer.from(addPage(options.project, build !== undefined && hasIcons(build) ? largeIconSize(build) : undefined))
    res.writeHead(200, {
      ...uiHeaders(frameAncestors),
      'content-type': 'text/html; charset=utf-8',
      'content-length': html.length,
      'cache-control': 'no-cache',
    })
    res.end(req.method === 'HEAD' ? undefined : html)
    return
  }
  const path = build && within(join(build, ICONS_DIR), `/${pathname.slice(ICONS_PREFIX.length)}`)
  const stats = path ? fileStats(path) : undefined
  if (!path || !stats) return sendUiText(res, frameAncestors, 404, 'Not found')
  sendFile(req, res, path, stats, 'no-cache', uiHeaders(frameAncestors))
}

// push: the page can turn on notifications, when it is a home screen icon.
type UiOptions = { project: string; build: string; frameAncestors: string; csp?: CspSources; push?: boolean }

// Serves a build's UI at the root of its app origin. `rest` is the still
// encoded path without the leading slash.
export function serveProjectUi(req: IncomingMessage, res: ServerResponse, options: UiOptions & { rest: string }) {
  const { rest, build, frameAncestors, csp } = options
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' }).end()
    return
  }
  if (rest === '' || rest === 'index.html') return sendIndex(req, res, options)
  const path = within(build, `/${rest}`)
  const hidden = path && PRIVATE_DIRS.some((dir) => path === join(build, dir) || path.startsWith(join(build, dir) + sep))
  const stats = path && !hidden ? fileStats(path) : undefined
  if (path && stats) {
    // Vite puts a content hash in every file name under assets/.
    const immutable = rest.startsWith('assets/')
    sendFile(req, res, path, stats, immutable ? 'private, max-age=31536000, immutable' : 'no-cache', uiHeaders(frameAncestors, csp))
    return
  }
  if (!path || extname(rest) !== '') return sendUiText(res, frameAncestors, 404, 'Not found', csp)
  sendIndex(req, res, options)
}
