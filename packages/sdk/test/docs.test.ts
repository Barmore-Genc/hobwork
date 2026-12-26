import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { loadDocs, retrieveDoc, runDocs, searchDocs } from '../src/cli/docs.ts'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hobwork-docs-'))
  mkdirSync(join(dir, 'runtime'))
  writeFileSync(
    join(dir, 'README.md'),
    '# Host docs\n\nStart here. Use the offline CLI for runtime and build guides.\n',
  )
  writeFileSync(
    join(dir, 'runtime/app-mode.md'),
    `---\ntitle: App mode\ncategory: runtime\ndescription: Run an ordinary HTTP server and proxy the app origin.\n---\n\n# App mode\n\nSet "mode": "app" in hobwork.json and give an entrypoint. The host sets HOBWORK_PORT.\n`,
  )
  writeFileSync(
    join(dir, 'builds.md'),
    '# Builds\n\nInstall, test and build commands come from scripts overrides or the language manifest.\n',
  )
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('lists guides by id, category and frontmatter description', () => {
  const docs = loadDocs(dir)
  expect(docs.map((doc) => doc.id)).toEqual(['index', 'builds', 'runtime/app-mode'])
  expect(docs.find((doc) => doc.id === 'runtime/app-mode')).toMatchObject({
    title: 'App mode',
    category: 'runtime',
    description: 'Run an ordinary HTTP server and proxy the app origin.',
  })
  expect(docs.find((doc) => doc.id === 'builds')).toMatchObject({ title: 'Builds', category: 'general' })
})

test('searches titles, descriptions and bodies offline', () => {
  const docs = loadDocs(dir)
  expect(searchDocs(docs, 'HOBWORK_PORT').map((hit) => hit.doc.id)).toEqual(['runtime/app-mode'])
  expect(searchDocs(docs, 'language manifest').map((hit) => hit.doc.id)).toEqual(['builds'])
  expect(searchDocs(docs, '')).toEqual([])
  expect(retrieveDoc(docs, 'runtime/app-mode')?.body).toContain('HOBWORK_PORT')
  expect(retrieveDoc(docs, 'readme')?.id).toBe('index')
  expect(retrieveDoc(docs, 'nope')).toBeUndefined()
})

test('docs CLI list, search, retrieve and errors', () => {
  const run = (args: string[]) => {
    const out: string[] = []
    const code = runDocs(args, { env: { HOBWORK_DOCS_DIR: dir }, out: (text) => out.push(text) })
    return { code, text: out.join('\n') }
  }
  expect(run(['list'])).toMatchObject({ code: 0, text: expect.stringContaining('runtime/app-mode [runtime] App mode') })
  expect(run([]).text).toContain('builds [general] Builds')
  expect(run(['list', 'runtime']).text).not.toContain('builds')
  expect(run(['search', 'proxy', 'app'])).toMatchObject({ code: 0, text: expect.stringContaining('runtime/app-mode') })
  expect(run(['retrieve', 'builds'])).toMatchObject({ code: 0, text: expect.stringContaining('language manifest') })
  expect(run(['retrieve', 'nope'])).toMatchObject({ code: 1, text: expect.stringContaining('No guide') })
  expect(run(['search', 'nothing-matches-this'])).toMatchObject({ code: 1 })
  expect(run(['bogus']).code).toBe(2)
  const missing = runDocs(['list'], { env: { HOBWORK_DOCS_DIR: join(dir, 'missing') }, out: () => {} })
  expect(missing).toBe(1)
})
