import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import {
  categoriesOf,
  docsVersion,
  loadDocs,
  loadSkill,
  retrieveDoc,
  runDocs,
  searchDocs,
  DOCS_SKILL_NAME,
  type Doc,
} from '../src/cli/docs.ts'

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
  writeFileSync(
    join(dir, DOCS_SKILL_NAME),
    '---\nname: hobwork-host-docs\ndescription: |\n  Host docs skill.\n---\n\n# Host docs\n\nSearch, retrieve and verify before changing platform behavior.\n',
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
  expect(run(['retrieve', 'builds,runtime/app-mode']).text).toContain('HOBWORK_PORT')
  expect(run(['retrieve', 'builds, runtime/app-mode'])).toMatchObject({
    code: 0,
    text: expect.stringContaining('---'),
  })
  expect(run(['retrieve', 'builds,nope'])).toMatchObject({ code: 1, text: expect.stringContaining('No guide "nope"') })
  expect(run(['retrieve']).code).toBe(2)
  expect(run(['search']).code).toBe(2)
  expect(run(['retrieve', 'nope'])).toMatchObject({ code: 1, text: expect.stringContaining('No guide') })
  expect(run(['search', 'nothing-matches-this'])).toMatchObject({ code: 1 })
  expect(run(['bogus']).code).toBe(2)
  const missing = runDocs(['list'], { env: { HOBWORK_DOCS_DIR: join(dir, 'missing') }, out: () => {} })
  expect(missing).toBe(1)
})

test('lists categories and serves the skill and version commands', () => {
  const run = (args: string[]) => {
    const out: string[] = []
    const code = runDocs(args, { env: { HOBWORK_DOCS_DIR: dir }, out: (text) => out.push(text) })
    return { code, text: out.join('\n') }
  }
  expect(run(['categories'])).toMatchObject({
    code: 0,
    text: 'general (2): builds, index\nruntime (1): runtime/app-mode',
  })
  expect(run(['skill'])).toMatchObject({ code: 0, text: expect.stringContaining('name: hobwork-host-docs') })
  expect(run(['skill'])).toMatchObject({ code: 0, text: expect.stringContaining('verify before changing') })
  const version = docsVersion(dir)
  expect(version).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{12}$/), guides: 3 })
  expect(docsVersion(dir)).toEqual(version)
  expect(loadSkill(dir)).toContain('Host docs skill')
  expect(loadDocs(dir).some((doc) => doc.id.includes('SKILL'))).toBe(false)
  expect(run(['version'])).toMatchObject({ code: 0, text: `host-docs ${version.hash} (3 guides)` })
  writeFileSync(join(dir, 'builds.md'), '# Builds\n\nChanged.\n')
  const edited = docsVersion(dir)
  expect(edited.hash).not.toBe(version.hash)
  expect(edited.guides).toBe(3)
  rmSync(join(dir, DOCS_SKILL_NAME))
  expect(run(['skill'])).toMatchObject({ code: 1, text: expect.stringContaining('No host docs skill') })
  expect(docsVersion(dir).hash).not.toBe(edited.hash)
  expect(run(['version'])).toMatchObject({ code: 0, text: expect.stringContaining('(3 guides)') })
})

const hostDocsDir = fileURLToPath(new URL('../../../docs/host', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

function repoFile(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8')
}

test('host docs corpus has stable ids, categories, frontmatter, links and commands', () => {
  const docs = loadDocs(hostDocsDir)
  expect(docs.map((doc) => doc.id).sort()).toEqual(
    [
      'index',
      'builds',
      'workflow',
      'local-testing',
      'runtime',
      'modes',
      'entrypoints',
      'runtime-vm',
      'runtime-container',
      'runtime-wasm',
      'secrets-network',
      'data',
      'handlers',
      'tools',
      'ui',
      'ui-data',
      'troubleshooting',
    ].sort(),
  )
  expect(new Set(docs.map((doc) => doc.id)).size).toBe(docs.length)
  expect(categoriesOf(docs)).toEqual([
    { category: 'builds', ids: ['builds'] },
    { category: 'data', ids: ['data'] },
    { category: 'general', ids: ['index'] },
    { category: 'handlers', ids: ['handlers'] },
    { category: 'runtime', ids: ['entrypoints', 'modes', 'runtime', 'runtime-container', 'runtime-vm', 'runtime-wasm'] },
    { category: 'security', ids: ['secrets-network'] },
    { category: 'tools', ids: ['tools'] },
    { category: 'troubleshooting', ids: ['troubleshooting'] },
    { category: 'ui', ids: ['ui', 'ui-data'] },
    { category: 'workflow', ids: ['local-testing', 'workflow'] },
  ])

  const files = readdirSync(hostDocsDir)
    .filter((file) => file.endsWith('.md') && file !== DOCS_SKILL_NAME)
    .sort()
  expect(files.length).toBe(docs.length)
  const allowedCommands = new Set(['list', 'categories', 'search', 'retrieve', 'skill', 'version'])
  for (const file of files) {
    const text = readFileSync(join(hostDocsDir, file), 'utf8')
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
    expect(match, `${file} frontmatter`).not.toBeNull()
    const header = match![1]!
    for (const field of ['title', 'description', 'category'] as const) {
      const line = header.split(/\r?\n/).find((candidate) => candidate.startsWith(`${field}:`))
      expect(line, `${file} ${field}`).toMatch(new RegExp(`^${field}: \\S`))
      expect(line, `${file} ${field} must be single-line`).not.toMatch(new RegExp(`^${field}:\\s*[|>]`))
    }
    const doc = docs.find((candidate) => (file === 'README.md' ? candidate.id === 'index' : candidate.id === file.slice(0, -3)))
    expect(doc, `${file} loaded`).toBeDefined()
    expect(doc!.body.trim().length, `${file} body`).toBeGreaterThan(40)
    expect(doc!.headings.length, `${file} headings`).toBeGreaterThan(0)

    for (const [, target] of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const link = target!.trim()
      if (/^(https?:|mailto:|#)/.test(link)) continue
      expect(link, `${file} link ${link} must be markdown`).toMatch(/\.md(?:#.*)?$/)
      const path = link.split('#')[0]!
      expect(existsSync(resolve(hostDocsDir, path)), `${file} links to missing ${link}`).toBe(true)
    }
    for (const [, command] of text.matchAll(/\bhobwork docs ([a-z][a-z-]*)/g)) {
      expect(allowedCommands.has(command!), `${file} uses unknown docs command ${command}`).toBe(true)
    }
  }

  const skill = loadSkill(hostDocsDir)
  expect(skill).toContain('Trigger immediately for:')
  expect(skill).toContain('DO NOT trigger for:')
  for (const step of ['Search', 'Retrieve', 'Verify']) expect(skill).toContain(`**${step}**`)
  expect(skill).toContain('`hobwork docs version`')
  expect(skill).toContain('/opt/hobwork/docs')
  for (const { category, ids } of categoriesOf(docs)) {
    expect(skill).toContain(`**${category}**`)
    for (const id of ids) expect(skill).toContain(`\`${id}\``)
  }
  for (const [, command] of skill.matchAll(/\bhobwork docs ([a-z][a-z-]*)/g)) {
    expect(allowedCommands.has(command!), `SKILL.md uses unknown docs command ${command}`).toBe(true)
  }

  const agents = repoFile('templates/project/AGENTS.md')
  expect(agents).toContain('Hobwork project')
  expect(agents).toContain('/opt/hobwork/docs')
  expect(agents).toContain('hobwork docs')
  expect(agents).toContain('runtime')
  for (const [, command] of agents.matchAll(/\bhobwork docs ([a-z][a-z-]*)/g)) {
    expect(allowedCommands.has(command!), `template AGENTS.md uses unknown docs command ${command}`).toBe(true)
  }
  expect(agents).not.toMatch(/modern[- ]web[- ]guidance/i)
  for (const file of files) expect(readFileSync(join(hostDocsDir, file), 'utf8')).not.toMatch(/modern[- ]web[- ]guidance/i)
  expect(skill).not.toMatch(/modern[- ]web[- ]guidance/i)
  expect(repoFile('server/src/mcp/server.ts')).not.toMatch(/modern[- ]web[- ]guidance/i)
  expect(repoFile('server/src/mcp/delivery.ts')).not.toMatch(/modern[- ]web[- ]guidance/i)

  const retrieved: Doc | undefined = retrieveDoc(docs, 'runtime-container')
  expect(retrieved?.title).toContain('Container')
  expect(searchDocs(docs, 'rootless podman containerfile').map((hit) => hit.doc.id)).toContain('runtime-container')
  expect(searchDocs(docs, 'wasi preview 2 component').map((hit) => hit.doc.id)).toContain('runtime-wasm')
  expect(docsVersion(hostDocsDir).guides).toBe(docs.length)
})
