import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { registryPackages, registryPackageVersion } from './npm-registry.ts'

type PackageJson = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const platformPackageJson = resolve(import.meta.dirname, '../../images/platform/package.json')

// Not in the platform package.json because they are not on npm. The image
// build copies them from packages/sdk and packages/theme, and the host serves
// them from its package registry so local checkouts install the same versions.
const HOBWORK_PACKAGES = ['@hobwork/sdk', '@hobwork/theme']
export const HOBWORK_PACKAGE_VERSION = 'latest'

let hobworkVersions: Record<string, string> | undefined

// The exact versions the host registry serves for the two @hobwork packages.
// Repos pin these so pnpm install in a local checkout follows host updates.
function hobworkPackageVersions(): Record<string, string> {
  if (!hobworkVersions) {
    const packages = registryPackages()
    hobworkVersions = Object.fromEntries(
      HOBWORK_PACKAGES.map((name) => {
        const pkg = packages.find((entry) => entry.name === name)
        if (!pkg) throw new Error(`The host registry has no package ${name}`)
        return [name, registryPackageVersion(pkg)] as const
      }),
    )
  }
  return hobworkVersions
}

function dependencyNames(pkg: PackageJson): string[] {
  return [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
}

function platformManifest(): Required<PackageJson> {
  const pkg = JSON.parse(readFileSync(platformPackageJson, 'utf8')) as PackageJson
  return { dependencies: pkg.dependencies ?? {}, devDependencies: pkg.devDependencies ?? {} }
}

// The packages the guest image provides at /node_modules.
export function platformPackages(): Set<string> {
  return new Set([...dependencyNames(platformManifest()), ...HOBWORK_PACKAGES])
}

// What a hob's package.json lists in dependencies so a local checkout installs
// the same platform packages the guest image provides.
export function platformDependencies(): Record<string, string> {
  const { dependencies, devDependencies } = platformManifest()
  const all = { ...devDependencies, ...dependencies }
  const hobwork = hobworkPackageVersions()
  return Object.fromEntries(
    [...HOBWORK_PACKAGES.map((name) => [name, hobwork[name]!] as const), ...Object.entries(all)].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  )
}

export function extraDependencies(pkg: PackageJson, platform: Set<string> = platformPackages()): string[] {
  return dependencyNames(pkg).filter((name) => !platform.has(name))
}
