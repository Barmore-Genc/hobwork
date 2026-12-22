import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { chromium, type Browser, type Page } from 'patchright'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { serveProjectUi } from './project-ui.ts'

// Drives a real browser, so it only runs when asked: HOBWORK_BROWSER_TESTS=1
// pnpm -C server test. It uses the browser from pnpm -C server browser:install
// with PLAYWRIGHT_BROWSERS_PATH set, or an installed one, such as
// HOBWORK_BROWSER_CHANNEL=chrome.
const enabled = process.env.HOBWORK_BROWSER_TESTS === '1'

// React and Vite as the web UI has them, which hobs use too.
const webRequire = createRequire(join(import.meta.dirname, '../../../web/package.json'))

// A hob page as built from the project template. What React says on the console
// goes into the page, where the test can read it.
const MAIN = `
import { createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './main.css'

const complain = (...args) => (document.documentElement.dataset.complaints = args.join(' '))
console.warn = console.error = complain
// Where React reports a page it could not hydrate.
addEventListener('error', (event) => complain(event.message))
createRoot(document.getElementById('root')).render(
  createElement(StrictMode, null, createElement('h1', null, 'Spools')),
)
`

let dir = ''
let server: Server
let base = ''
let browser: Browser
let assets: 'served' | 'missing' | 'slow' = 'served'
// A slow connection or a large bundle: well short of the wait for the message.
const SLOW_MS = 12_000

async function build(): Promise<string> {
  const source = join(dir, 'source')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'index.html'), '<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head><body><div id="root"></div><script type="module" src="./main.js"></script></body></html>')
  writeFileSync(join(source, 'main.js'), MAIN)
  writeFileSync(join(source, 'main.css'), 'body { margin: 0 }')
  const vite = await import(webRequire.resolve('vite'))
  await vite.build({
    root: source,
    configFile: false,
    logLevel: 'silent',
    // The development build of React, which is the one that warns.
    define: { 'process.env.NODE_ENV': '"development"' },
    resolve: { alias: { react: dirname(webRequire.resolve('react/package.json')), 'react-dom': dirname(webRequire.resolve('react-dom/package.json')) } },
    build: { outDir: join(dir, 'dist'), minify: false },
  })
  return join(dir, 'dist')
}

beforeAll(async () => {
  if (!enabled) return
  dir = mkdtempSync(join(tmpdir(), 'hobwork-page-start-'))
  const dist = await build()
  expect(readdirSync(join(dist, 'assets')).length).toBeGreaterThan(1)
  server = createServer((req, res) => {
    const rest = new URL(req.url!, 'http://page').pathname.slice(1)
    const serve = () => serveProjectUi(req, res, { project: 'spools', build: dist, rest, frameAncestors: "'none'" })
    if (!rest.startsWith('assets/') || assets === 'served') return serve()
    if (assets === 'slow') return void setTimeout(serve, SLOW_MS)
    res.writeHead(404, { 'cache-control': 'no-store' }).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  browser = await chromium.launch({ channel: process.env.HOBWORK_BROWSER_CHANNEL })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  server?.closeAllConnections()
  server?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

const messageText = (page: Page) => page.getByText('This page has not started yet.')

describe.skipIf(!enabled)('a hob page in a real browser', () => {
  test('that loses its script and style sheet says so after a while, and starts when tried again', async () => {
    assets = 'missing'
    const page = await browser.newPage({ viewport: { width: 320, height: 568 }, reducedMotion: 'reduce' })
    try {
      await page.goto(`${base}/spools/3?tab=all`)
      expect(await page.evaluate('document.visibilityState')).toBe('visible')
      await page.waitForTimeout(12_000)
      expect(await messageText(page).isVisible()).toBe(false)

      await messageText(page).waitFor({ state: 'visible', timeout: 15_000 })
      const colors = () =>
        page.evaluate<string[]>("(({ backgroundColor, color }) => [backgroundColor, color])(getComputedStyle(document.getElementById('hobwork-not-started')))")
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
      const light = await colors()
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
      const dark = await colors()
      expect(light[0]).not.toBe(light[1])
      expect(dark[0]).not.toBe(dark[1])
      expect(dark[0]).not.toBe(light[0])

      // Text at 310%: nothing leaves the screen, no word is split and the button stays easy to hit.
      await page.evaluate("document.documentElement.style.fontSize = '310%'")
      // The number of lines each word of the message and the button is drawn on.
      const split = await page.evaluate<string[]>(`[...document.querySelectorAll('#hobwork-not-started p, #hobwork-not-started button')].flatMap((el) => {
        const text = el.firstChild
        return [...text.data.matchAll(/\\S+/g)].filter((word) => {
          const range = document.createRange()
          range.setStart(text, word.index)
          range.setEnd(text, word.index + word[0].length)
          return range.getClientRects().length > 1
        }).map((word) => word[0])
      })`)
      expect(split).toEqual([])
      const button = page.getByRole('button', { name: 'Try again' })
      const box = (await button.boundingBox())!
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.width).toBeGreaterThanOrEqual(44)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(320)
      expect(await page.locator('#hobwork-not-started').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)

      assets = 'served'
      await button.click()
      await page.getByRole('heading', { name: 'Spools' }).waitFor({ timeout: 10_000 })
      expect(await page.locator('#hobwork-not-started').count()).toBe(0)
      expect(new URL(page.url()).pathname).toBe('/spools/3')
      expect(new URL(page.url()).searchParams.get('tab')).toBe('all')
    } finally {
      await page.close()
    }
  }, 60_000)

  test('is loaded again by every try, with a fragment in its address', async () => {
    assets = 'missing'
    const page = await browser.newPage()
    try {
      await page.goto(`${base}/spools/3?tab=all#sec`)
      for (let attempt = 0; attempt < 3; attempt++) {
        await page.evaluate("window.mark = 1; document.querySelector('#hobwork-not-started button').click()")
        await page.waitForFunction('window.mark === undefined', undefined, { timeout: 10_000 })
        await page.waitForLoadState()
      }
      const url = new URL(page.url())
      expect([url.pathname, url.searchParams.get('tab'), url.hash, url.searchParams.getAll('hobwork-retry').length]).toEqual(['/spools/3', 'all', '#sec', 0])
    } finally {
      await page.close()
    }
  }, 60_000)

  test('that starts normally never shows the message, and React has nothing to say about it', async () => {
    assets = 'slow'
    const page = await browser.newPage()
    try {
      await page.goto(`${base}/`, { waitUntil: 'commit' })
      await messageText(page).waitFor({ state: 'attached' })
      // While the script is on its way.
      await page.waitForTimeout(SLOW_MS - 1500)
      expect(await messageText(page).isVisible()).toBe(false)
      await page.getByRole('heading', { name: 'Spools' }).waitFor({ timeout: 10_000 })
      expect(await page.locator('#hobwork-not-started').count()).toBe(0)
      expect(await page.locator('#root > *').count()).toBe(1)
      expect(await page.locator('html').getAttribute('data-complaints')).toBeNull()
    } finally {
      await page.close()
    }
  }, 60_000)
})
