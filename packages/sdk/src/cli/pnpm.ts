// Runs in place of pnpm in Hobwork VMs and builder containers. The image
// already provides the platform packages at /node_modules, so the wrapper
// links those into the project's node_modules instead of downloading them,
// and installs only the hob's extra dependencies from its committed lockfile.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_PLATFORM_DIR = '/node_modules'

export type DepSection = 'dependencies' | 'devDependencies' | 'optionalDependencies'
export const DEP_SECTIONS: DepSection[] = ['dependencies', 'devDependencies', 'optionalDependencies']

export type DependencySections = Partial<Record<DepSection, Record<string, string>>>

export type Manifest = DependencySections & Record<string, unknown>

export function platformPackagesIn(platformDir: string): Set<string> {
  const names = new Set<string>()
  for (const entry of readdirSync(platformDir)) {
    if (entry.startsWith('.')) continue
    if (!entry.startsWith('@')) {
      names.add(entry)
      continue
    }
    const scope = join(platformDir, entry)
    const stat = lstatSync(scope, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) continue
    for (const child of readdirSync(scope)) {
      if (!child.startsWith('.')) names.add(`${entry}/${child}`)
    }
  }
  return names
}

// What this host's platform set names. The build images are built separately
// from the host release, so they can be older and lack some of these.
export const HOST_PLATFORM_PACKAGES: string[] = JSON.parse(readFileSync(new URL('./platform-packages.json', import.meta.url), 'utf8'))

// pnpm chmods a linked package's bin targets during install, even when they are
// already executable, which fails on the read-only platform directory. Packages
// with a bin still resolve from the platform directory above the project, since
// it and its .bin are on the image's PATH.
function canLink(platformDir: string, name: string): boolean {
  let manifest: { bin?: unknown }
  try {
    manifest = JSON.parse(readFileSync(join(platformDir, name, 'package.json'), 'utf8')) as { bin?: unknown }
  } catch {
    return true
  }
  if (manifest.bin === undefined || manifest.bin === null) return true
  if (typeof manifest.bin === 'string') return manifest.bin.trim() === ''
  if (typeof manifest.bin === 'object') return Object.keys(manifest.bin).length === 0
  return true
}

// Platform packages that are not linked into the project. The ones the image
// has still resolve from the platform directory above the project.
export function unlinkedPlatformPackages(platformDir: string, present: Set<string>): Set<string> {
  return new Set([
    ...HOST_PLATFORM_PACKAGES.filter((name) => !present.has(name)),
    ...[...present].filter((name) => !canLink(platformDir, name)),
  ])
}

export function platformOverrides(platformDir: string, platform: Iterable<string>): Record<string, string> {
  return Object.fromEntries(
    [...platform]
      .sort()
      .map((name) => [name, `link:${join(platformDir, name)}`] as const),
  )
}

function dependenciesOf(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [name, specifier] of Object.entries(value)) {
    if (typeof specifier === 'string') out[name] = specifier
  }
  return out
}

export function extrasOf(pkg: Manifest, platform: Set<string>): DependencySections {
  const out: DependencySections = {}
  for (const section of DEP_SECTIONS) {
    const dependencies = dependenciesOf(pkg[section])
    const extras: Record<string, string> = {}
    for (const [name, specifier] of Object.entries(dependencies)) {
      if (!platform.has(name)) extras[name] = specifier
    }
    if (Object.keys(extras).length > 0) out[section] = extras
  }
  return out
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

// Reads the root importer's dependency sections from a pnpm v9 lockfile.
export function parseLockfileImporter(raw: string): DependencySections | undefined {
  const lines = raw.split(/\r?\n/)
  let inImporters = false
  let importer: string | undefined
  let section: DepSection | undefined
  let dependency: string | undefined
  let foundRoot = false
  const result: DependencySections = {}
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const text = line.trim()
    if (indent === 0) {
      if (text === 'importers:') {
        inImporters = true
        continue
      }
      if (inImporters) break
      continue
    }
    if (!inImporters) continue
    if (indent === 2 && text.endsWith(':')) {
      importer = unquoteYaml(text.slice(0, -1))
      section = undefined
      dependency = undefined
      if (importer === '.') foundRoot = true
      continue
    }
    if (importer !== '.') continue
    if (indent === 4 && text.endsWith(':')) {
      const key = unquoteYaml(text.slice(0, -1))
      if ((DEP_SECTIONS as string[]).includes(key)) {
        section = key as DepSection
        dependency = undefined
        result[section] ??= {}
      } else {
        section = undefined
        dependency = undefined
      }
      continue
    }
    if (!section) continue
    if (indent === 6 && text.endsWith(':')) {
      dependency = unquoteYaml(text.slice(0, -1))
      result[section]![dependency] = ''
      continue
    }
    if (indent >= 8 && dependency !== undefined && text.startsWith('specifier:')) {
      result[section]![dependency] = unquoteYaml(text.slice('specifier:'.length))
    }
  }
  return foundRoot ? result : undefined
}

function filterSections(sections: DependencySections, platform: Set<string>): DependencySections {
  const out: DependencySections = {}
  for (const section of DEP_SECTIONS) {
    const entries = sections[section]
    if (!entries) continue
    const kept: Record<string, string> = {}
    for (const [name, specifier] of Object.entries(entries)) {
      if (!platform.has(name)) kept[name] = specifier
    }
    if (Object.keys(kept).length > 0) out[section] = kept
  }
  return out
}

export function compareExtras(
  manifest: DependencySections,
  locked: DependencySections | undefined,
  platform?: Set<string>,
): { ok: true } | { ok: false; details: string[] } {
  if (!locked) return { ok: false, details: ['pnpm-lock.yaml could not be read'] }
  const actualSections = platform ? filterSections(locked, platform) : locked
  const details: string[] = []
  for (const section of DEP_SECTIONS) {
    const expected = manifest[section] ?? {}
    const actual = actualSections[section] ?? {}
    for (const name of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
      if (!(name in actual)) details.push(`  - ${name}@${expected[name]} was added`)
      else if (!(name in expected)) details.push(`  - ${name}@${actual[name]} was removed`)
      else if (expected[name] !== actual[name]) {
        details.push(`  - ${name} (lockfile: ${actual[name]}, package.json: ${expected[name]})`)
      }
    }
  }
  return details.length === 0 ? { ok: true } : { ok: false, details }
}

function yamlMappingKey(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0]!
    let end = 1
    while (end < trimmed.length) {
      if (trimmed[end] === quote) {
        if (quote === "'" && trimmed[end + 1] === "'") {
          end += 2
          continue
        }
        break
      }
      end++
    }
    const after = trimmed.slice(end + 1).trimStart()
    return after.startsWith(':') ? unquoteYaml(trimmed.slice(0, end + 1)) : trimmed
  }
  const colon = trimmed.indexOf(':')
  return colon === -1 ? trimmed : trimmed.slice(0, colon).trim()
}

// Removes the temporary platform overrides and their link entries from a
// lockfile pnpm wrote with the wrapper's overrides. Other overrides stay.
export function cleanLockfile(raw: string, platform: Set<string>): string {
  const lines = raw.split(/\r?\n/)
  const out: string[] = []
  let inOverrides = false
  let overrideBlock: string[] = []
  let overrideHasKept = false
  let skippingOverrideEntry = false
  let inImporters = false
  let rootImporter = false
  let rootSection = false
  let sectionHeaderIndex: number | undefined
  let sectionHasEntries = false
  let skippingEntry = false

  function finishSection(): void {
    if (sectionHeaderIndex !== undefined && !sectionHasEntries) out.splice(sectionHeaderIndex, 1)
    sectionHeaderIndex = undefined
    sectionHasEntries = false
  }

  function finishOverrides(): void {
    if (inOverrides) {
      if (overrideHasKept) out.push(...overrideBlock)
      inOverrides = false
      overrideBlock = []
      overrideHasKept = false
      skippingOverrideEntry = false
    }
  }

  for (const line of lines) {
    const trimmed = line.trim()
    const indent = line.length - line.trimStart().length
    if (inOverrides) {
      if (trimmed === '') {
        finishOverrides()
        out.push(line)
        continue
      }
      if (indent === 0) {
        finishOverrides()
      } else {
        if (indent <= 2) {
          skippingOverrideEntry = false
          if (indent === 2) {
            const key = yamlMappingKey(trimmed)
            if (platform.has(key)) {
              skippingOverrideEntry = true
              continue
            }
          }
          overrideHasKept = true
          overrideBlock.push(line)
        } else if (!skippingOverrideEntry) {
          overrideHasKept = true
          overrideBlock.push(line)
        }
        continue
      }
    }
    if (trimmed === '') {
      skippingEntry = false
      out.push(line)
      continue
    }
    if (indent === 0) {
      finishSection()
      skippingEntry = false
      rootImporter = false
      inImporters = false
      if (trimmed === 'overrides:') {
        inOverrides = true
        overrideBlock = [line]
        overrideHasKept = false
        skippingOverrideEntry = false
        continue
      }
      if (trimmed === 'importers:') inImporters = true
      out.push(line)
      continue
    }
    if (!inImporters) {
      out.push(line)
      continue
    }
    if (indent === 2 && trimmed.endsWith(':')) {
      finishSection()
      rootImporter = unquoteYaml(trimmed.slice(0, -1)) === '.'
      rootSection = false
      skippingEntry = false
      out.push(line)
      continue
    }
    if (!rootImporter) {
      out.push(line)
      continue
    }
    if (indent === 4 && trimmed.endsWith(':')) {
      finishSection()
      skippingEntry = false
      const key = unquoteYaml(trimmed.slice(0, -1))
      rootSection = (DEP_SECTIONS as string[]).includes(key)
      if (rootSection) {
        sectionHeaderIndex = out.length
        sectionHasEntries = false
      }
      out.push(line)
      continue
    }
    if (rootSection && indent === 6 && trimmed.endsWith(':')) {
      const name = unquoteYaml(trimmed.slice(0, -1))
      if (platform.has(name)) {
        skippingEntry = true
        continue
      }
      skippingEntry = false
      sectionHasEntries = true
      out.push(line)
      continue
    }
    if (skippingEntry) {
      if (indent > 6) continue
      skippingEntry = false
      if (indent <= 4) {
        // Reprocess as a section line.
        if (indent === 4 && trimmed.endsWith(':')) {
          finishSection()
          const key = unquoteYaml(trimmed.slice(0, -1))
          rootSection = (DEP_SECTIONS as string[]).includes(key)
          if (rootSection) {
            sectionHeaderIndex = out.length
            sectionHasEntries = false
          }
          out.push(line)
          continue
        }
      }
    }
    if (rootSection) sectionHasEntries = true
    out.push(line)
  }
  finishSection()
  finishOverrides()
  const rootIndex = out.lastIndexOf('  .:')
  if (rootIndex !== -1) {
    const next = out.slice(rootIndex + 1).find((line) => line.trim() !== '')
    if (next === undefined || next.length - next.trimStart().length <= 2) out[rootIndex] = '  .: {}'
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '')}\n`
}

export type PnpmInvocation = {
  command: string
  prefixArgs: string[]
}

export function findRealPnpm(env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync): PnpmInvocation | undefined {
  const candidates = [
    env.HOBWORK_PNPM_REAL,
    '/usr/local/lib/node_modules/pnpm/pnpm',
    '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs',
    '/usr/local/lib/node_modules/pnpm/bin/pnpm.mjs',
    '/usr/local/bin/pnpm-real',
  ]
  for (const candidate of candidates) {
    if (!candidate || !exists(candidate)) continue
    if (candidate.endsWith('.cjs') || candidate.endsWith('.js')) {
      return { command: process.execPath, prefixArgs: ['--disable-warning=ExperimentalWarning', candidate] }
    }
    return { command: candidate, prefixArgs: [] }
  }
  return undefined
}

const OPTIONS_WITH_VALUE = new Set([
  '-C',
  '--dir',
  '--filter',
  '-F',
  '--config',
  '--store-dir',
  '--lockfile-dir',
  '--reporter',
])

function parseCommand(args: string[]): { commandIndex: number; projectDir?: string } {
  let projectDir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (OPTIONS_WITH_VALUE.has(arg)) {
      const value = args[i + 1]
      if (arg === '-C' || arg === '--dir') projectDir = value
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return { commandIndex: i, ...(projectDir === undefined ? {} : { projectDir }) }
  }
  return { commandIndex: -1, ...(projectDir === undefined ? {} : { projectDir }) }
}

function withoutDirOption(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-C' || arg === '--dir') {
      i++
      continue
    }
    out.push(arg)
  }
  return out
}

export function isInstallCommand(args: string[]): boolean {
  const { commandIndex } = parseCommand(args)
  if (commandIndex === -1) return false
  const command = args[commandIndex]
  return command === 'install' || command === 'i'
}

const MUTATING_COMMANDS = new Set(['add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade'])

export function isMutatingCommand(args: string[]): boolean {
  const { commandIndex } = parseCommand(args)
  if (commandIndex === -1) return false
  return MUTATING_COMMANDS.has(args[commandIndex]!)
}

export type PrepareResult =
  | { kind: 'pass' }
  | { kind: 'error'; message: string }
  | {
      kind: 'run'
      projectRoot: string
      args: string[]
      overrides: Record<string, string>
      frozen: boolean
      omit: string[]
    }

export function prepareInstall(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  platformDir: string,
): PrepareResult {
  const { commandIndex, projectDir } = parseCommand(args)
  if (commandIndex === -1) return { kind: 'pass' }
  const command = args[commandIndex]
  if (command !== 'install' && command !== 'i') return { kind: 'pass' }
  if (args.includes('--lockfile-only')) return { kind: 'pass' }
  const projectRoot = resolve(cwd, projectDir ?? '.')
  const manifestPath = join(projectRoot, 'package.json')
  if (!existsSync(manifestPath)) return { kind: 'pass' }
  let manifest: Manifest
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'pass' }
    manifest = parsed as Manifest
  } catch {
    return { kind: 'pass' }
  }
  const present = platformPackagesIn(platformDir)
  const unlinked = unlinkedPlatformPackages(platformDir, present)
  const platform = new Set([...present, ...unlinked])
  const extras = extrasOf(manifest, platform)
  const hasExtras = Object.keys(extras).length > 0
  const lockfilePath = join(projectRoot, 'pnpm-lock.yaml')
  const hasLockfile = existsSync(lockfilePath)
  const noFrozen = args.includes('--no-frozen-lockfile') || args.includes('--frozen-lockfile=false')
  const explicitFrozen = args.includes('--frozen-lockfile') || args.includes('--frozen-lockfile=true')
  const frozen = !noFrozen && (explicitFrozen || env.CI === 'true')

  if (hasExtras) {
    if (!hasLockfile) {
      return {
        kind: 'error',
        message:
          'ERR_PNPM_NO_LOCKFILE  Headless installation requires a pnpm-lock.yaml file, but none was found. Run pnpm install in a local checkout, then commit pnpm-lock.yaml',
      }
    }
    const locked = parseLockfileImporter(readFileSync(lockfilePath, 'utf8'))
    const comparison = compareExtras(extras, locked, platform)
    if (!comparison.ok) {
      return {
        kind: 'error',
        message: `ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json for the extra dependencies\n\n${comparison.details.join('\n')}\nRun pnpm install in a local checkout, then commit pnpm-lock.yaml`,
      }
    }
  }

  const transformed = withoutDirOption(args).filter(
    (arg) => arg !== '--frozen-lockfile' && arg !== '--frozen-lockfile=true' && arg !== '--ignore-manifest-check',
  )
  if (!transformed.includes('--no-frozen-lockfile')) transformed.push('--no-frozen-lockfile')
  const overrides = platformOverrides(platformDir, [...present].filter((name) => !unlinked.has(name)))
  return { kind: 'run', projectRoot, args: transformed, overrides, frozen, omit: [...unlinked] }
}

function linkProjectEntries(projectRoot: string, temp: string): void {
  const copied = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc'])
  for (const entry of readdirSync(projectRoot)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const source = join(projectRoot, entry)
    const target = join(temp, entry)
    if (copied.has(entry)) {
      if (existsSync(source)) copyFileSync(source, target)
      continue
    }
    symlinkSync(source, target)
  }
}

function tempProjectFor(projectRoot: string): string {
  const temp = mkdtempSync(join(tmpdir(), 'hobwork-pnpm-'))
  try {
    linkProjectEntries(projectRoot, temp)
    return temp
  } catch (err) {
    rmSync(temp, { recursive: true, force: true })
    throw err
  }
}

type StagedRun = {
  args: string[]
  overrides: Record<string, string>
  projectRoot: string
  platform: Set<string>
  copyBack: boolean
  // Dependencies left out of the staged package.json.
  omit?: string[]
}

function omitDependencies(manifestPath: string, names: string[]): void {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  for (const section of DEP_SECTIONS) for (const name of names) delete manifest[section]?.[name]
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
}

function restoreOmitted(staged: string, original: string, names: string[]): string {
  const updated = JSON.parse(staged) as Manifest
  const before = JSON.parse(original) as Manifest
  for (const section of DEP_SECTIONS) {
    for (const name of names) {
      const value = before[section]?.[name]
      if (value === undefined) continue
      updated[section] ??= {}
      if (updated[section][name] === undefined) updated[section][name] = value
    }
  }
  return `${JSON.stringify(updated, null, 2)}\n`
}

function runStaged(real: PnpmInvocation, run: StagedRun): number {
  let temp: string | undefined
  try {
    temp = tempProjectFor(run.projectRoot)
    if (run.omit?.length) omitDependencies(join(temp, 'package.json'), run.omit)
    const modulesDir = join(run.projectRoot, 'node_modules')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      pnpm_config_overrides: JSON.stringify(run.overrides),
      pnpm_config_modules_dir: modulesDir,
      pnpm_config_virtual_store_dir: join(modulesDir, '.pnpm'),
    }
    const result = spawnSync(real.command, [...real.prefixArgs, ...run.args], {
      cwd: temp,
      env,
      stdio: 'inherit',
    })
    if (result.error) {
      console.error(`Could not run pnpm: ${result.error.message}`)
      return 1
    }
    if (result.status === 0 && run.copyBack) {
      for (const file of ['package.json', 'pnpm-lock.yaml']) {
        const staged = join(temp, file)
        if (!existsSync(staged)) continue
        const target = join(run.projectRoot, file)
        let content = readFileSync(staged, 'utf8')
        if (file === 'pnpm-lock.yaml') content = cleanLockfile(content, run.platform)
        else if (run.omit?.length && existsSync(target)) content = restoreOmitted(content, readFileSync(target, 'utf8'), run.omit)
        if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writeFileSync(target, content)
      }
    }
    return result.status ?? 130
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true })
  }
}

function packageNameOf(spec: string): string {
  if (spec.startsWith('@')) {
    const at = spec.indexOf('@', 1)
    return at === -1 ? spec : spec.slice(0, at)
  }
  const at = spec.indexOf('@')
  return at === -1 ? spec : spec.slice(0, at)
}

function platformPackageArg(args: string[], commandIndex: number, platform: Set<string>): string | undefined {
  for (let i = commandIndex + 1; i < args.length; i++) {
    const arg = args[i]!
    if (OPTIONS_WITH_VALUE.has(arg)) {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    const name = packageNameOf(arg)
    if (platform.has(name)) return name
  }
  return undefined
}

type PreparedMutation =
  | { kind: 'run'; projectRoot: string; args: string[] }
  | { kind: 'error'; message: string }
  | { kind: 'pass' }

function prepareMutation(args: string[], cwd: string, platform: Set<string>): PreparedMutation {
  const { commandIndex, projectDir } = parseCommand(args)
  if (commandIndex === -1) return { kind: 'pass' }
  const command = args[commandIndex]
  const lockfileOnly = (command === 'install' || command === 'i') && args.includes('--lockfile-only')
  if (!lockfileOnly && !isMutatingCommand(args)) return { kind: 'pass' }
  const projectRoot = resolve(cwd, projectDir ?? '.')
  if (!existsSync(join(projectRoot, 'package.json'))) return { kind: 'pass' }
  if (!lockfileOnly) {
    const platformArg = platformPackageArg(args, commandIndex, platform)
    if (platformArg !== undefined) {
      return {
        kind: 'error',
        message: `${platformArg} is a platform package provided by Hobwork. Do not add, remove or update it; platform package versions come from the host`,
      }
    }
  }
  let transformed = withoutDirOption(args)
  if (lockfileOnly) {
    transformed = transformed.filter(
      (arg) => arg !== '--frozen-lockfile' && arg !== '--frozen-lockfile=true' && arg !== '--ignore-manifest-check',
    )
    if (!transformed.includes('--no-frozen-lockfile')) transformed.push('--no-frozen-lockfile')
  }
  return { kind: 'run', projectRoot, args: transformed }
}

function main(): number {
  const args = process.argv.slice(2)
  const platformDir = process.env.HOBWORK_PLATFORM_DIR ?? DEFAULT_PLATFORM_DIR
  let platformExists = false
  try {
    platformExists = statSync(platformDir).isDirectory()
  } catch {
    platformExists = false
  }
  const real = findRealPnpm(process.env)
  if (!real) {
    console.error('Could not find pnpm itself in this environment')
    return 1
  }
  const passThrough = (): number => {
    const result = spawnSync(real.command, [...real.prefixArgs, ...args], { stdio: 'inherit' })
    return result.status ?? (result.error ? 1 : 130)
  }
  if (!platformExists) return passThrough()
  const platform = platformPackagesIn(platformDir)
  const unlinked = unlinkedPlatformPackages(platformDir, platform)
  const runMutation = (projectRoot: string, mutationArgs: string[]): number =>
    runStaged(real, {
      args: mutationArgs,
      overrides: platformOverrides(platformDir, [...platform].filter((name) => !unlinked.has(name))),
      omit: [...unlinked],
      projectRoot,
      platform: new Set([...platform, ...unlinked]),
      copyBack: true,
    })
  if (isInstallCommand(args)) {
    const prepared = prepareInstall(args, process.cwd(), process.env, platformDir)
    if (prepared.kind === 'pass') {
      const mutation = prepareMutation(args, process.cwd(), platform)
      if (mutation.kind === 'pass') return passThrough()
      if (mutation.kind === 'error') {
        console.error(mutation.message)
        return 1
      }
      return runMutation(mutation.projectRoot, mutation.args)
    }
    if (prepared.kind === 'error') {
      console.error(prepared.message)
      return 1
    }
    return runStaged(real, {
      args: prepared.args,
      overrides: prepared.overrides,
      omit: prepared.omit,
      projectRoot: prepared.projectRoot,
      platform,
      copyBack: false,
    })
  }
  const mutation = prepareMutation(args, process.cwd(), platform)
  if (mutation.kind === 'pass') return passThrough()
  if (mutation.kind === 'error') {
    console.error(mutation.message)
    return 1
  }
  return runMutation(mutation.projectRoot, mutation.args)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
