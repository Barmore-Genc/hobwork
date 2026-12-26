// Offline host docs: read Markdown guides straight from the docs directory
// mounted read-only into workspace VMs (/opt/hobwork/docs). No host API or
// network is involved, so this works over bash and SSH as well.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'

export const DEFAULT_DOCS_DIR = '/opt/hobwork/docs'
export const DOCS_SKILL_NAME = 'SKILL.md'

export type Doc = {
  id: string
  title: string
  description: string
  category: string
  body: string
  headings: string[]
}

type Frontmatter = { title?: string; description?: string; category?: string; body: string }

function parseFrontmatter(text: string): Frontmatter {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return { body: text }
  const end = text.indexOf('\n---', 4)
  if (end === -1) return { body: text }
  const header = text.slice(text.indexOf('\n') + 1, end)
  const lineEnd = text.indexOf('\n', end + 1)
  const body = lineEnd === -1 ? '' : text.slice(lineEnd + 1).replace(/^\r?\n/, '')
  const fields: Record<string, string> = {}
  for (const line of header.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim())
    if (match) fields[match[1]!.toLowerCase()] = match[2]!.trim().replace(/^['"]|['"]$/g, '')
  }
  return { ...fields, body }
}

function firstHeading(body: string): { title?: string; headings: string[] } {
  const headings: string[] = []
  let title: string | undefined
  let fenced = false
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = /^(#{1,6})\s+(.*\S)\s*$/.exec(line)
    if (!match) continue
    const text = match[2]!
    headings.push(text)
    if (title === undefined && match[1]!.length === 1) title = text
  }
  if (title === undefined) title = headings[0]
  return { ...(title ? { title } : {}), headings }
}

function firstParagraph(body: string): string {
  const lines = body.split(/\r?\n/)
  const paragraph: string[] = []
  let started = false
  let fenced = false
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (started && paragraph.length) break
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const trimmed = line.trim()
    if (!trimmed) {
      if (started && paragraph.length) break
      continue
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('<!--')) continue
    started = true
    paragraph.push(trimmed)
  }
  return paragraph.join(' ').replace(/\s+/g, ' ').slice(0, 240)
}

function docIdFromPath(relativePath: string): string {
  const parts = relativePath.split(sep)
  const file = parts.pop() ?? ''
  let name = file.replace(/\.md$/i, '')
  if (name.toLowerCase() === 'readme') name = 'index'
  return [...parts, name].join('/')
}

function listMarkdown(dir: string, current = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(current)) {
    if (entry.startsWith('.')) continue
    const full = join(current, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) out.push(...listMarkdown(dir, full))
    else if (stat.isFile() && /\.md$/i.test(entry)) out.push(relative(dir, full))
  }
  return out.sort()
}

// SKILL.md is the mount's agent entry point, not part of the guide corpus.
function isSkillFile(relativePath: string): boolean {
  return relativePath.split(sep).join('/').toLowerCase() === DOCS_SKILL_NAME.toLowerCase()
}

function guideMarkdown(dir: string): string[] {
  return listMarkdown(dir).filter((path) => !isSkillFile(path))
}

function parseDoc(root: string, relativePath: string): Doc {
  const text = readFileSync(join(root, relativePath), 'utf8')
  const { title, description = '', category, body } = parseFrontmatter(text)
  const headingsInfo = firstHeading(body)
  const id = docIdFromPath(relativePath)
  const dir = posix.dirname(id)
  const fallbackCategory = dir === '.' ? 'general' : dir.split('/')[0]!
  return {
    id,
    title: title ?? headingsInfo.title ?? id,
    description: description || firstParagraph(body),
    category: category || fallbackCategory,
    body,
    headings: headingsInfo.headings,
  }
}

export function docsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOBWORK_DOCS_DIR || DEFAULT_DOCS_DIR
}

export function loadDocs(dir = DEFAULT_DOCS_DIR): Doc[] {
  if (!existsSync(dir)) {
    throw new Error(`No host docs at ${dir}. Expected the host docs mount (or set HOBWORK_DOCS_DIR)`)
  }
  return guideMarkdown(dir).map((path) => parseDoc(dir, path))
}

export function loadSkill(dir = DEFAULT_DOCS_DIR): string {
  const path = join(dir, DOCS_SKILL_NAME)
  if (!existsSync(path)) {
    throw new Error(`No host docs skill at ${path}. Expected the host docs mount (or set HOBWORK_DOCS_DIR)`)
  }
  return readFileSync(path, 'utf8')
}

// Deterministic hash of the mounted corpus (guides and SKILL.md), so an agent
// or test can tell which host docs build it read without any network call.
export function docsVersion(dir = DEFAULT_DOCS_DIR): { hash: string; guides: number } {
  if (!existsSync(dir)) {
    throw new Error(`No host docs at ${dir}. Expected the host docs mount (or set HOBWORK_DOCS_DIR)`)
  }
  const hash = createHash('sha256')
  const files = listMarkdown(dir)
  for (const path of files) {
    hash.update(path.split(sep).join('/'))
    hash.update('\0')
    hash.update(readFileSync(join(dir, path)))
    hash.update('\0')
  }
  return { hash: hash.digest('hex').slice(0, 12), guides: files.filter((path) => !isSkillFile(path)).length }
}

export function categoriesOf(docs: Doc[]): { category: string; ids: string[] }[] {
  const groups = new Map<string, string[]>()
  for (const doc of docs) {
    const ids = groups.get(doc.category) ?? []
    ids.push(doc.id)
    groups.set(doc.category, ids)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, ids]) => ({ category, ids: ids.sort() }))
}

function termsOf(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_.-]+/)
        .filter((term) => term.length > 1),
    ),
  ]
}

function countOf(haystack: string, term: string): number {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(term, index)) !== -1) {
    count++
    index += term.length
  }
  return count
}

export type SearchHit = { doc: Doc; score: number; snippet?: string }

export function searchDocs(docs: Doc[], query: string): SearchHit[] {
  const terms = termsOf(query)
  if (!terms.length) return []
  const hits: SearchHit[] = []
  for (const doc of docs) {
    const title = doc.title.toLowerCase()
    const description = doc.description.toLowerCase()
    const headings = doc.headings.join('\n').toLowerCase()
    const body = doc.body.toLowerCase()
    let score = 0
    let matched = 0
    for (const term of terms) {
      const termScore =
        countOf(title, term) * 6 +
        countOf(description, term) * 2 +
        countOf(headings, term) * 3 +
        Math.min(countOf(body, term), 5)
      if (termScore > 0) matched++
      score += termScore
    }
    // Reward docs that cover every term, but still return partial matches.
    if (matched === 0) continue
    score += matched === terms.length ? 5 : 0
    const line = doc.body
      .split(/\r?\n/)
      .find((candidate) => terms.some((term) => candidate.toLowerCase().includes(term)))
    const snippet = line?.trim().slice(0, 200)
    hits.push({ doc, score, ...(snippet ? { snippet } : {}) })
  }
  return hits.sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
}

export function retrieveDoc(docs: Doc[], id: string): Doc | undefined {
  const wanted = id.trim().replace(/^\/+/, '').replace(/\.md$/i, '').toLowerCase()
  return docs.find((doc) => doc.id.toLowerCase() === wanted) ?? docs.find((doc) => doc.id.toLowerCase() === `index` && wanted === 'readme')
}

function formatList(docs: Doc[]): string {
  if (!docs.length) return 'No host docs found'
  return docs
    .map((doc) => `${doc.id} [${doc.category}]${doc.title !== doc.id ? ` ${doc.title}` : ''}${doc.description ? ` - ${doc.description}` : ''}`)
    .join('\n')
}

const DOCS_USAGE = `Usage: hobwork docs <command>

  docs [list] [category]   list host guides, optionally only one category
  docs categories          list categories with their guide ids
  docs search <query>      search the offline host guides
  docs retrieve <id[,id]>  print one or more guides by id (from list or search)
  docs skill               print the host docs skill file
  docs version             print the mounted guide corpus hash and count`

export function runDocs(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; out?: (text: string) => void } = {},
): number {
  const env = options.env ?? process.env
  const out = options.out ?? ((text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`))
  const [command, ...rest] = args
  if (command === 'help' || command === '-h' || command === '--help') {
    out(DOCS_USAGE)
    return 0
  }
  try {
    const dir = docsDir(env)
    if (command === 'skill') {
      out(loadSkill(dir).trimEnd())
      return 0
    }
    if (command === 'version') {
      const version = docsVersion(dir)
      out(`host-docs ${version.hash} (${version.guides} guides)`)
      return 0
    }
    if (command === 'categories') {
      const docs = loadDocs(dir)
      if (!docs.length) {
        out('No host docs found')
        return 1
      }
      out(
        categoriesOf(docs)
          .map(({ category, ids }) => `${category} (${ids.length}): ${ids.join(', ')}`)
          .join('\n'),
      )
      return 0
    }
    if (command === 'retrieve') {
      const raw = rest.join(' ').trim()
      if (!raw) {
        out(`${DOCS_USAGE}\n\nGive a guide id`)
        return 2
      }
      const ids = raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
      const docs = loadDocs(dir)
      const missing: string[] = []
      const bodies: string[] = []
      for (const id of ids) {
        const doc = retrieveDoc(docs, id)
        if (!doc) missing.push(id)
        else bodies.push(doc.body.trimEnd())
      }
      if (missing.length) {
        out(`No guide "${missing.join(', ')}". Run "hobwork docs list" to see the available ids`)
        return 1
      }
      out(bodies.join('\n\n---\n\n'))
      return 0
    }
    if (command === 'search') {
      const query = rest.join(' ').trim()
      if (!query) {
        out(`${DOCS_USAGE}\n\nGive a search query`)
        return 2
      }
      const hits = searchDocs(loadDocs(dir), query).slice(0, 10)
      if (!hits.length) {
        out(`No guides matched "${query}". Run "hobwork docs list" to browse`)
        return 1
      }
      out(
        hits
          .map(
            ({ doc, snippet }) =>
              `${doc.id} [${doc.category}] ${doc.title}${snippet ? `\n  ${snippet}` : doc.description ? `\n  ${doc.description}` : ''}`,
          )
          .join('\n'),
      )
      return 0
    }
    if (command === undefined || command === 'list') {
      const category = rest.join(' ').trim().toLowerCase()
      const docs = loadDocs(dir).filter((doc) => !category || doc.category.toLowerCase() === category)
      out(formatList(docs))
      return docs.length ? 0 : 1
    }
    out(`${DOCS_USAGE}\n\nUnknown docs command "${command}"`)
    return 2
  } catch (err) {
    out(err instanceof Error ? err.message : String(err))
    return 1
  }
}
