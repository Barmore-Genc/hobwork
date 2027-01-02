import { resolve } from 'node:path'
import {
  categoriesOf,
  docsVersion,
  loadDocs,
  loadSkill,
  retrieveDoc,
  searchDocs,
  type Doc,
} from '../../packages/sdk/src/cli/docs.ts'

// The same guides the host mounts read-only into workspaces at /opt/hobwork/docs.
export const HOST_DOCS_DIR = resolve(import.meta.dirname, '../../docs/host')

export type HostDocs = ReturnType<typeof createHostDocs>

export function createHostDocs(dir = HOST_DOCS_DIR) {
  function docs(): Doc[] {
    return loadDocs(dir)
  }

  return {
    dir,
    docs,
    skill: () => loadSkill(dir),
    version: () => docsVersion(dir),
    categories: () => categoriesOf(docs()),
    retrieve: (ids: string[]) => {
      const all = docs()
      return ids.map((id) => ({ id, doc: retrieveDoc(all, id) }))
    },
    search: (query: string) => searchDocs(docs(), query),
    find: (id: string) => retrieveDoc(docs(), id),
  }
}
