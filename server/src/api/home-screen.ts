import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { ICONS_DIR, iconFile } from '../../../packages/sdk/src/icons/icon.ts'
import type { Host } from '../host.ts'
import { json } from '../http.ts'
import { listHobs } from '../project-list.ts'
import { allHobsProfile, type HomeScreenHob } from '../runtime/home-screen.ts'
import type { Runtime } from '../runtime/runtime.ts'
import type { ApiRoute } from './router.ts'

// Long enough for Safari to ask whether to download the profile.
export const LINK_TTL_MS = 10 * 60 * 1000

const PROFILE_PATH = /^\/api\/home-screen\/([\w-]+)\.mobileconfig$/

// One profile with the home screen icons of every hob that has an app. Hob
// names are for signed-in people, but the Hobwork app hands the profile to
// Safari, which may not be signed in, so a signed-in page first makes a link
// that works for a few minutes. Links are kept in memory: after a restart,
// the button makes another.
export function createHomeScreen(options: {
  host: Host
  publicUrl: string
  appOrigin: (target: { project: string }) => string | undefined
  runtime?: Runtime
  now?: () => number
}) {
  const { host, publicUrl, runtime } = options
  const now = options.now ?? (() => Date.now())
  const links = new Map<string, number>()

  async function hobs(): Promise<HomeScreenHob[]> {
    const found: HomeScreenHob[] = []
    for (const { name } of listHobs(host)) {
      const origin = options.appOrigin({ project: name })
      if (!origin || !runtime) continue
      let build: string | undefined
      try {
        build = await runtime.storedBuild(name)
      } catch {
        // A version that cannot be read has no app to open.
        continue
      }
      // A version that is not built yet counts as an app, as on the hob's page.
      if (build && !existsSync(join(build, 'index.html'))) continue
      const icon = build && join(build, ICONS_DIR, iconFile(180))
      found.push({ project: name, origin, ...(icon && existsSync(icon) ? { icon: readFileSync(icon) } : {}) })
    }
    return found
  }

  const routes: ApiRoute[] = [
    {
      method: 'POST',
      pattern: /^\/api\/home-screen$/,
      handle: ({ res }) => {
        for (const [token, expires] of links) if (expires <= now()) links.delete(token)
        const token = randomBytes(32).toString('base64url')
        links.set(token, now() + LINK_TTL_MS)
        json(res, 200, { url: `${publicUrl}/api/home-screen/${token}.mobileconfig` })
      },
    },
  ]

  return {
    routes,
    // GET of a link made above, without a session. iOS may load it more than once.
    async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
      const token = PROFILE_PATH.exec(pathname)?.[1]
      if (token === undefined || (req.method !== 'GET' && req.method !== 'HEAD')) return false
      if ((links.get(token) ?? 0) <= now()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('This link has expired. Tap Make all shortcuts in Hobwork again.\n')
        return true
      }
      const profile = Buffer.from(allHobsProfile({ publicUrl, hobs: await hobs() }))
      res.writeHead(200, {
        'content-type': 'application/x-apple-aspen-config',
        'content-length': profile.length,
        'cache-control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : profile)
      return true
    },
  }
}
