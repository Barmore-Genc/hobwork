import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { git, GitError } from '../git.ts'
import type { InstallConfig } from './pnpm-settings.ts'

// Reads a file from the candidate commit in git, never from the checkout so a
// symlink or edited file cannot make the host read something else.
export async function readBlob(gitDir: string, commit: string, path: string): Promise<string | undefined> {
  try {
    return await git(['--git-dir', gitDir, 'show', `${commit}:${path}`])
  } catch (err) {
    if (err instanceof GitError) return undefined
    throw err
  }
}

export async function readInstallConfig(gitDir: string, commit: string): Promise<InstallConfig> {
  const [workspace, npmrc, cjs, mjs] = await Promise.all([
    readBlob(gitDir, commit, 'pnpm-workspace.yaml'),
    readBlob(gitDir, commit, '.npmrc'),
    readBlob(gitDir, commit, '.pnpmfile.cjs'),
    readBlob(gitDir, commit, '.pnpmfile.mjs'),
  ])
  return { workspace, npmrc, hasPnpmfile: cjs !== undefined || mjs !== undefined }
}

export async function checkout(gitDir: string, commit: string, tmp: string): Promise<string> {
  const dir = join(tmp, 'files')
  mkdirSync(dir)
  const env = { GIT_INDEX_FILE: join(tmp, 'index') }
  await git(['--git-dir', gitDir, '--work-tree', dir, 'read-tree', commit], { env })
  await git(['--git-dir', gitDir, '--work-tree', dir, 'checkout-index', '--all', '--force'], { env })
  return dir
}
