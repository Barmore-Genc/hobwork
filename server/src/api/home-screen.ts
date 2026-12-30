import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { ICONS_DIR, iconFile } from '../../../packages/sdk/src/icons/icon.ts'
import { largeIconSize } from '../runtime/project-ui.ts'
import type { Host } from '../host.ts'
import { HttpError, json, readJson } from '../http.ts'
import { listHobs } from '../project-list.ts'
import { allHobsProfile, hobProfile, SHORTCUT_OPENS, type HomeScreenHob, type ShortcutOpens } from '../runtime/home-screen.ts'
import { ADD_PAGE_PATH } from '../runtime/add-page.ts'
import { profilePage } from '../runtime/profile-page.ts'
import type { Runtime } from '../runtime/runtime.ts'
import type { ApiRoute } from './router.ts'

// Long enough for Safari to ask whether to download the profile.
export const LINK_TTL_MS = 10 * 60 * 1000

// The page that says what to do, and the profile it downloads.
const LINK_PATH = /^\/api\/home-screen\/([\w-]+)(\.mobileconfig)?$/

// Which icons a link's profile has: every hob with an app when hobs is not set.
// With hob, only that one, in a profile of its own.
type Choice = { hob?: string; hobs?: string[]; opens: ShortcutOpens }

function parseChoice(body: unknown): Choice {
  const { hob, hobs, opens = 'own' } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  if (hob !== undefined && (typeof hob !== 'string' || hobs !== undefined)) throw new HttpError(400, 'hob must be the name of one hob')
  if (hobs !== undefined && !(Array.isArray(hobs) && hobs.length > 0 && hobs.every((hob) => typeof hob === 'string'))) {
    throw new HttpError(400, 'Choose at least one hob')
  }
  if (!SHORTCUT_OPENS.includes(opens as ShortcutOpens)) throw new HttpError(400, `opens must be one of ${SHORTCUT_OPENS.join(', ')}`)
  return { ...(hob !== undefined ? { hob } : {}), ...(hobs !== undefined ? { hobs: hobs as string[] } : {}), opens: opens as ShortcutOpens }
}

function expired(res: ServerResponse): true {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end('This link has expired. Go back to Hobwork and tap Make app again.\n')
  return true
}

// One profile with the home screen icons of the hobs someone chose. Hob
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
  const links = new Map<string, Choice & { expires: number }>()

  async function hobs(only?: string[]): Promise<HomeScreenHob[]> {
    const found: HomeScreenHob[] = []
    for (const { name } of listHobs(host)) {
      if (only && !only.includes(name)) continue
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
      const icon = build && join(build, ICONS_DIR, iconFile(largeIconSize(build)))
      found.push({ project: name, origin, ...(icon && existsSync(icon) ? { icon: readFileSync(icon) } : {}) })
    }
    return found
  }

  const routes: ApiRoute[] = [
    {
      method: 'GET',
      pattern: /^\/api\/home-screen$/,
      handle: async ({ res }) => json(res, 200, { hobs: (await hobs()).map(({ project, origin }) => ({ hob: project, addUrl: `${origin}${ADD_PAGE_PATH}` })) }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/home-screen$/,
      handle: async ({ req, res }) => {
        const choice = parseChoice(await readJson(req))
        if (choice.hob !== undefined && (await hobs([choice.hob])).length === 0) throw new HttpError(404, `${choice.hob} has no app`)
        for (const [token, { expires }] of links) if (expires <= now()) links.delete(token)
        const token = randomBytes(32).toString('base64url')
        links.set(token, { ...choice, expires: now() + LINK_TTL_MS })
        json(res, 200, { url: `${publicUrl}/api/home-screen/${token}` })
      },
    },
  ]

  return {
    routes,
    // GET of a link made above, without a session. iOS may load it more than once.
    async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
      const [, token, file] = LINK_PATH.exec(pathname) ?? []
      if (token === undefined || (req.method !== 'GET' && req.method !== 'HEAD')) return false
      const link = links.get(token)
      if (!link || link.expires <= now()) {
        return expired(res)
      }
      if (!file) {
        const page = Buffer.from(profilePage(`/api/home-screen/${token}.mobileconfig`, link.hob))
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': page.length,
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        })
        res.end(req.method === 'HEAD' ? undefined : page)
        return true
      }
      const chosen = await hobs(link.hob === undefined ? link.hobs : [link.hob])
      // Deleted since: an empty profile would remove icons.
      if (chosen.length === 0) return expired(res)
      const profile = Buffer.from(link.hob === undefined ? allHobsProfile({ publicUrl, hobs: chosen, opens: link.opens }) : hobProfile(chosen[0]!, link.opens))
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
