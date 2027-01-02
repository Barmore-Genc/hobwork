import { repoPath, type Host } from './host.ts'
import { planProject, readLanguageInput } from './language.ts'
import { checkInstallConfig, explainFrozenInstallFailure } from './pipeline/pnpm-settings.ts'
import { workspaceBuildCommands, type PodmanBuildBackend } from './pipeline/podman-backend.ts'
import { readBlob, readInstallConfig } from './pipeline/files.ts'
import { checkViteConfig, validateHobworkJson } from './pipeline/validate.ts'
import { hobworkRegistryUrl } from './platform-setup.ts'
import { branchHead } from './repo.ts'
import { parseProjectConfig } from './runtime/config.ts'
import type { WorkspaceManager, Workspace } from './workspaces.ts'

export type WorkspaceBuildServiceOptions = {
  host: Host
  workspaces: Pick<WorkspaceManager<never>, 'get' | 'open'>
  backend?: PodmanBuildBackend
  timeoutMs?: number
}

export type WorkspaceBuildScriptResult = { output: string; ok: boolean }

// Canonical build/test for uncommitted changes: the host plans commands from
// the committed branch head (never reading the checkout itself) and runs them
// in the same rootless Podman builder image as the pipeline, with the
// workspace checkout bind-mounted for this one command.
export function createWorkspaceBuildService(options: WorkspaceBuildServiceOptions) {
  const { host, workspaces, backend } = options

  async function run(project: string, branch: string, script: 'build' | 'test'): Promise<WorkspaceBuildScriptResult> {
    if (!backend) {
      return {
        ok: false,
        output:
          'This Hobwork host has no rootless Podman build service configured. Container and Wasm hobs need rootless Podman (or a running Podman machine on macOS)',
      }
    }
    let workspace: Workspace | undefined = workspaces.get(project, branch)
    if (!workspace) workspace = await workspaces.open(project, branch)
    const commit = await branchHead(host, project, branch)
    if (!commit) return { ok: false, output: `Branch "${branch}" does not exist in ${project}` }
    const raw = await readBlob(repoPath(host, project), commit, 'hobwork.json')
    let config
    try {
      config = raw === undefined ? undefined : parseProjectConfig(raw)
    } catch (err) {
      return { ok: false, output: `hobwork.json in ${project}/${branch} is invalid: ${(err as Error).message}` }
    }
    const runtime = config?.runtime ?? 'vm'
    if (runtime === 'vm') {
      return {
        ok: false,
        output: `VM hobs build and test inside the workspace VM (run the configured scripts there); hobwork ${script} uses the rootless Podman builder for container and wasm hobs`,
      }
    }
    // Apply the same validate-step and install protections as the pipeline,
    // reading only the committed tree the plan is based on.
    const repo = repoPath(host, project)
    const problems = validateHobworkJson(raw)
    if (problems.length) return { ok: false, output: `hobwork.json is invalid:\n${problems.join('\n')}` }
    const viteProblem = checkViteConfig(raw, await readBlob(repo, commit, 'vite.config.ts'))
    if (viteProblem) return { ok: false, output: viteProblem }
    const pnpmProblems = checkInstallConfig(await readInstallConfig(repo, commit), host.publicUrl ? { hobworkRegistry: hobworkRegistryUrl(host.publicUrl) } : {})
    if (pnpmProblems.length) return { ok: false, output: pnpmProblems.join('\n') }
    const plan = planProject(
      await readLanguageInput(repo, commit, config?.scripts, config?.mode, runtime),
    )
    const commands = workspaceBuildCommands(plan, script)
    if ('fail' in commands) return { ok: false, output: commands.fail }
    if (commands.commands.length === 0) {
      return { ok: true, output: `Nothing to ${script} for this project` }
    }
    const result = await backend.runWorkspaceCommand({
      dir: workspace.dir,
      project,
      branch,
      runtime,
      ...(plan.language ? { language: plan.language } : {}),
      commands: commands.commands,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    const hint = !result.ok ? explainFrozenInstallFailure(result.output) : undefined
    return { ok: result.ok, output: hint ? `${result.output}\n${hint}` : result.output }
  }

  return { run }
}

export type WorkspaceBuildService = ReturnType<typeof createWorkspaceBuildService>
