import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import { createHostDocs, type HostDocs } from '../docs.ts'
import { ProjectError } from '../projects.ts'

const MAX_SEARCH_HITS = 10

const CATALOG = `Host docs guides. Actions:
- list: every guide (id, category, title, description); pass category for one category
- categories: categories with their guide ids
- search: ranked guides for query, with snippets
- retrieve: the full Markdown of guide id (comma-separated allowed)
- skill: the host docs skill file (when to read the guides)
- version: mounted corpus hash and guide count

The same guides are mounted at /opt/hobwork/docs in every workspace VM (hobwork docs) and served as MCP resources at hobwork://docs/<id>. Read the relevant guides before changing how a hob runs, builds, talks to the network or stores data.`

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) }
}

export function registerDocsTools(server: McpServer, docs: HostDocs = createHostDocs()) {
  server.registerTool(
    'hobwork_docs',
    {
      description: `${CATALOG}`,
      inputSchema: {
        action: z
          .enum(['list', 'categories', 'search', 'retrieve', 'skill', 'version'])
          .default('list')
          .describe('What to read: list, categories, search, retrieve, skill or version'),
        category: z.string().optional().describe('For list: only this category, e.g. "runtime"'),
        query: z.string().optional().describe('For search: a short, concrete query, e.g. "wasm runtime limits"'),
        id: z.string().optional().describe('For retrieve: guide id or ids from list or search, comma-separated'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ action, category, query, id }) => {
      try {
        if (action === 'skill') return text(docs.skill().trimEnd())
        if (action === 'version') {
          const version = docs.version()
          return text(`host-docs ${version.hash} (${version.guides} guides)`)
        }
        if (action === 'categories') {
          const categories = docs.categories()
          if (!categories.length) return text('No host docs found', true)
          return text(categories.map(({ category: name, ids }) => `${name} (${ids.length}): ${ids.join(', ')}`).join('\n'))
        }
        if (action === 'retrieve') {
          const ids = (id ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean)
          if (!ids.length) return text('Give a guide id, e.g. "workflow" or "runtime-wasm". Use action "list" to see them.', true)
          const found = docs.retrieve(ids)
          const missing = found.filter((entry) => entry.doc === undefined).map((entry) => entry.id)
          if (missing.length) {
            throw new ProjectError(`No guide "${missing.join(', ')}". Use action "list" to see the available ids`)
          }
          return text(found.map((entry) => entry.doc!.body.trimEnd()).join('\n\n---\n\n'))
        }
        if (action === 'search') {
          const trimmed = (query ?? '').trim()
          if (!trimmed) return text('Give a search query, e.g. "wasm runtime limits". Use action "list" to browse.', true)
          const hits = docs.search(trimmed).slice(0, MAX_SEARCH_HITS)
          if (!hits.length) return text(`No guides matched "${trimmed}". Use action "list" to browse`, true)
          return text(
            hits
              .map(
                ({ doc, snippet }) =>
                  `${doc.id} [${doc.category}] ${doc.title}${snippet ? `\n  ${snippet}` : doc.description ? `\n  ${doc.description}` : ''}`,
              )
              .join('\n'),
          )
        }
        const wanted = category?.trim().toLowerCase()
        const listed = docs.docs().filter((doc) => !wanted || doc.category.toLowerCase() === wanted)
        if (!listed.length) return text('No host docs found', true)
        return text(
          listed
            .map(
              (doc) =>
                `${doc.id} [${doc.category}]${doc.title !== doc.id ? ` ${doc.title}` : ''}${doc.description ? ` - ${doc.description}` : ''}`,
            )
            .join('\n'),
        )
      } catch (err) {
        return text(err instanceof Error ? err.message : String(err), true)
      }
    },
  )

  server.registerResource(
    'host-docs-skill',
    'hobwork://docs/skill',
    {
      title: 'Hobwork host docs skill',
      description: 'When and how to read the host docs guides (the SKILL.md mounted in workspaces)',
      mimeType: 'text/markdown',
    },
    () => ({
      contents: [{ uri: 'hobwork://docs/skill', mimeType: 'text/markdown', text: docs.skill() }],
    }),
  )

  for (const doc of docs.docs()) {
    const uri = `hobwork://docs/${doc.id}`
    server.registerResource(
      `host-docs-${doc.id}`,
      uri,
      { title: doc.title, description: doc.description.slice(0, 200) || `${doc.category} guide`, mimeType: 'text/markdown' },
      () => ({
        contents: [{ uri, mimeType: 'text/markdown', text: doc.body }],
      }),
    )
  }
}
