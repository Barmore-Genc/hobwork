import type { InvocationKind } from '../../api.ts'

export function projectPath(name: string, path = ''): string {
  return `/projects/${encodeURIComponent(name)}${path}`
}

export function previewPath(project: string, branch: string): string {
  return projectPath(project, `/preview/${encodeURIComponent(branch)}`)
}

export const KIND_LABELS: Record<InvocationKind, string> = {
  cron: 'Schedule',
  route: 'App request',
  webhook: 'Webhook',
  trigger: 'Home Assistant',
}

export const EVENT_LABELS: Record<string, string> = {
  start: 'Started',
  stop: 'Stopped',
  crash: 'Crashed',
  deploy: 'Update',
  'auto-revert': 'Rolled back',
  'egress-blocked': 'Blocked',
  trigger: 'Home Assistant',
  pipeline: 'Check',
  merge: 'Merge',
  migration: 'Data change',
  db: 'Data',
  secret: 'Secret',
  project: 'Hob',
  'ai-limit': 'AI limit',
  'home-assistant': 'Home Assistant services',
}

export const PROJECT_NAME_HINT = 'Lowercase letters, digits and single hyphens, up to 40 characters.'

export function validProjectName(name: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length <= 40
}

// Which versions a page shows: 'main' for the live one, '*' for all, or a
// branch name for its previews. The host shows only main when left out.
export const LIVE = 'main'
export const ALL_VERSIONS = '*'

export function hasPreviewChoice(branches: string[], value: string) {
  return branches.length > 0 || value !== LIVE
}
