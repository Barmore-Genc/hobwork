import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, HOBWORK_IDENTITY } from './git.ts'
import { repoPath, type Host } from './host.ts'
import { platformDependencies } from './platform.ts'

export const PLATFORM_SETUP_COMMIT = 'Add platform dependencies and the host package registry'

export function hobworkRegistryUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/npm/`
}

export function addPlatformDependencies(raw: string): { content: string; changed: boolean } {
  const pkg = JSON.parse(raw) as Record<string, unknown>
  if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) throw new Error('package.json must contain an object')
  const existing = pkg.dependencies
  if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) {
    throw new Error('package.json dependencies must be an object')
  }
  const dependencies: Record<string, unknown> = { ...(existing as Record<string, unknown> | undefined) }
  for (const [name, version] of Object.entries(platformDependencies())) dependencies[name] = version
  const sorted = Object.fromEntries(
    Object.entries(dependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  const content = `${JSON.stringify({ ...pkg, dependencies: sorted }, null, 2)}\n`
  return { content, changed: content !== raw }
}

export function setHobworkRegistry(raw: string | undefined, registryUrl: string): { content: string; changed: boolean } {
  const line = `@hobwork:registry=${registryUrl}`
  const lines = raw === undefined || raw.trim() === '' ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/)
  const kept: string[] = []
  let replaced = false
  for (const current of lines) {
    const trimmed = current.trim()
    const eq = trimmed.indexOf('=')
    const key = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase()
    if (key === '@hobwork:registry') {
      if (!replaced) kept.push(line)
      replaced = true
      continue
    }
    kept.push(current)
  }
  if (!replaced) kept.push(line)
  const content = `${kept.filter((entry, index, all) => !(entry === '' && index === all.length - 1)).join('\n')}\n`
  return { content, changed: content !== raw }
}

async function readBlob(repo: string, ref: string, path: string): Promise<string | undefined> {
  try {
    return await git(['--git-dir', repo, 'show', `${ref}:${path}`])
  } catch {
    return undefined
  }
}

// Applies the host's platform setup to main in a new commit without touching
// any checkout. The setup files are not an app version, so main's history gains
// a commit while the deployed version stays what it was.
export async function applyPlatformSetup(host: Host, project: string): Promise<boolean> {
  if (!host.publicUrl) return false
  const repo = repoPath(host, project)
  let main: string
  try {
    main = (await git(['--git-dir', repo, 'rev-parse', '--verify', 'refs/heads/main'])).trim()
  } catch {
    return false
  }
  const packageJson = await readBlob(repo, main, 'package.json')
  if (packageJson === undefined) return false
  const changes: Array<{ path: string; content: string }> = []
  try {
    const updated = addPlatformDependencies(packageJson)
    if (updated.changed) changes.push({ path: 'package.json', content: updated.content })
  } catch (err) {
    console.warn(`${project}: could not update package.json for the platform packages: ${(err as Error).message}`)
  }
  if (host.publicUrl) {
    const npmrc = await readBlob(repo, main, '.npmrc')
    const updated = setHobworkRegistry(npmrc, hobworkRegistryUrl(host.publicUrl))
    if (updated.changed) changes.push({ path: '.npmrc', content: updated.content })
  }
  if (changes.length === 0) return false

  const tmp = mkdtempSync(join(tmpdir(), 'hobwork-platform-setup-'))
  const env = { ...HOBWORK_IDENTITY, GIT_INDEX_FILE: join(tmp, 'index') }
  try {
    await git(['--git-dir', repo, 'read-tree', main], { env })
    for (const change of changes) {
      const blob = (await git(['--git-dir', repo, 'hash-object', '-w', '--stdin'], { input: change.content })).trim()
      const existing = await git(['--git-dir', repo, 'ls-tree', main, '--', change.path])
      const mode = existing.trim().split(' ')[0] ?? '100644'
      const fileMode = mode === '100755' ? '100755' : '100644'
      await git(['--git-dir', repo, 'update-index', '--add', '--cacheinfo', `${fileMode},${blob},${change.path}`], { env })
    }
    const tree = (await git(['--git-dir', repo, 'write-tree'], { env })).trim()
    const commit = (
      await git(['--git-dir', repo, 'commit-tree', tree, '-p', main, '-m', PLATFORM_SETUP_COMMIT], { env })
    ).trim()
    await git(['--git-dir', repo, 'update-ref', 'refs/heads/main', commit, main])
    return true
  } catch (err) {
    console.warn(`${project}: could not commit the platform setup: ${(err as Error).message}`)
    return false
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
