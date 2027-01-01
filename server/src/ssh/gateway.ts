import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ssh2, { type ServerChannel, type Session } from 'ssh2'
import { allowsProject } from '../access.ts'
import type { AuthenticatedAgent } from '../agents.ts'
import { publishChange } from '../changes.ts'
import { gitEnv } from '../git.ts'
import { PUSH_CONFIG_ENV } from '../git-http.ts'
import { repoPath, type Host } from '../host.ts'
import { DEFAULT_BRANCH, getProject, ProjectError, renamedProject, validateProjectName } from '../projects.ts'
import { validateBranchName } from '../repo.ts'
import type { InteractiveWorkspaceVm, WorkspaceManager, WorkspaceProcess } from '../workspaces.ts'
import { findSshKey, generateEd25519KeyPair, markSshKeyUsed } from './keys.ts'

export const HOST_KEY_FILE = 'ssh_host_ed25519_key'
const SHELL = 'exec bash --login'
const DEFAULT_TERM = 'xterm-256color'

export type SshTarget = { project: string; branch: string }

// `<project>/<branch>`, or `<project>+<branch>` for clients that do not accept a
// slash in the user name. Project names contain neither, so the first one splits.
export function parseTarget(username: string): SshTarget {
  const match = /^([^/+]+)[/+](.+)$/.exec(username)
  if (!match) {
    throw new ProjectError(`Connect as <hob>/<branch>, e.g. ssh filament/add-spools@<host>. Got "${username}"`)
  }
  const [, project = '', branch = ''] = match
  validateProjectName(project)
  validateBranchName(branch)
  return { project, branch }
}

export type GitTarget = { project: string; service: 'upload-pack' | 'receive-pack' }

const GIT_COMMAND = /^git-(upload-pack|receive-pack) (?:'([^']*)'|"([^"]*)"|(\S+))$/

// Git clients run `git-upload-pack <path>` or `git-receive-pack <path>` as the
// remote command. The user is `git` or the hob name, and the path names the hob
// repository, either as /<hob>.git or <hob>.git. Anything else is not git.
export function parseGitCommand(username: string, command: string): GitTarget | undefined {
  const match = GIT_COMMAND.exec(command.trim())
  if (!match) return undefined
  const [, name = '', single, double, bare] = match
  const raw = single ?? double ?? bare ?? ''
  let path = raw.replace(/^\/+/, '')
  if (path.startsWith('git/')) path = path.slice(4)
  if (!path.endsWith('.git')) {
    throw new ProjectError(`Git connects to a hob's repository, e.g. /<hob>.git. Got "${raw}"`)
  }
  const project = path.slice(0, -4)
  validateProjectName(project)
  if (username !== 'git') {
    try {
      validateProjectName(username)
    } catch {
      throw new ProjectError(`Connect for git as git or as the hob name, e.g. git@<host>:${project}.git`)
    }
    if (username !== project) {
      throw new ProjectError(`The user name ${username} is not the hob ${project} in the URL`)
    }
  }
  return { project, service: name === 'upload-pack' ? 'upload-pack' : 'receive-pack' }
}

export function loadHostKey(dataDir: string): Buffer {
  const path = join(dataDir, HOST_KEY_FILE)
  if (!existsSync(path)) {
    const { private: key } = generateEd25519KeyPair()
    writeFileSync(path, key, { mode: 0o600, flag: 'wx' })
  }
  return readFileSync(path)
}

export type SshGatewayOptions = {
  host: Host
  workspaces: WorkspaceManager<InteractiveWorkspaceVm>
  hostKey: Buffer | string
}

export function createSshGateway({ host, workspaces, hostKey }: SshGatewayOptions): ssh2.Server {
  return new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    let agent: AuthenticatedAgent | undefined
    let username = ''

    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey') return ctx.reject(['publickey'])
      const found = findSshKey(host.db, ctx.key.data)
      if (!found) return ctx.reject(['publickey'])
      // Without a signature the client only asks whether the key would be accepted.
      if (ctx.signature) {
        if (!ctx.blob || found.key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) {
          return ctx.reject(['publickey'])
        }
        markSshKeyUsed(host.db, found.id)
        agent = found.agent
        username = ctx.username
      }
      ctx.accept()
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        if (agent) handleSession(accept(), agent, username)
      })
    })

    // Connection resets and protocol errors end only this client.
    client.on('error', () => {})
  })

  function handleSession(session: Session, agent: AuthenticatedAgent, username: string): void {
    let pty: { rows: number; cols: number; term: string } | undefined
    let proc: WorkspaceProcess | undefined
    const env: Record<string, string> = {}

    session.on('pty', (accept, _reject, info) => {
      pty = { rows: info.rows, cols: info.cols, term: info.term }
      accept?.()
    })
    session.on('window-change', (accept, _reject, info) => {
      if (pty) Object.assign(pty, { rows: info.rows, cols: info.cols })
      proc?.resize(info.rows, info.cols)
      accept?.()
    })
    session.on('env', (accept, reject, info) => {
      if (info.key === 'GIT_PROTOCOL' && /^[A-Za-z0-9=:._,-]{1,64}$/.test(info.val)) {
        env.GIT_PROTOCOL = info.val
        accept?.()
      } else reject?.()
    })
    session.on('shell', (accept) => {
      void run(accept(), undefined)
    })
    session.on('exec', (accept, _reject, info) => {
      void run(accept(), info.command)
    })
    session.on('subsystem', (_accept, reject) => reject())

    async function run(channel: ServerChannel, command: string | undefined): Promise<void> {
      const newline = pty ? '\r\n' : '\n'
      const message = (text: string) => channel.stderr.write(`${text.replaceAll('\n', newline)}${newline}`)
      const fail = (text: string) => {
        message(text)
        channel.exit(1)
        channel.end()
      }
      let closed = false
      let exited = false
      let stop: (() => void) | undefined
      channel.on('close', () => {
        closed = true
        if (!exited) stop?.()
      })

      if (command !== undefined) {
        let git: GitTarget | undefined
        try {
          git = parseGitCommand(username, command)
        } catch (err) {
          return fail((err as Error).message)
        }
        if (git) return runGit(git)
      }

      async function runGit(git: GitTarget): Promise<void> {
        const { project, service } = git
        const push = service === 'receive-pack'
        if (!getProject(host, project)) {
          const renamed = renamedProject(host, project)
          return fail(
            renamed && allowsProject(agent.access, renamed.name)
              ? `Hob "${project}" was renamed to "${renamed.name}". Use ${renamed.name}.git instead`
              : `Hob "${project}" does not exist`,
          )
        }
        if (!allowsProject(agent.access, project)) return fail(`This key has no access to ${project}`)
        if (push && agent.access.readOnly) return fail('This key can only read, so it cannot push')
        const child = spawn('git', [service, repoPath(host, project)], {
          env: gitEnv({ ...PUSH_CONFIG_ENV, ...(env.GIT_PROTOCOL ? { GIT_PROTOCOL: env.GIT_PROTOCOL } : {}) }),
        })
        stop = () => child.kill()
        child.stdin.on('error', () => {})
        child.stdout.on('data', (data: Buffer) => {
          if (!closed) channel.write(data)
        })
        child.stderr.on('data', (data: Buffer) => {
          if (!closed) channel.stderr.write(data)
        })
        channel.on('data', (data: Buffer) => {
          try {
            child.stdin.write(data)
          } catch {}
        })
        channel.on('end', () => {
          try {
            child.stdin.end()
          } catch {}
        })
        child.on('error', (err) => {
          if (exited) return
          exited = true
          console.error(`SSH: git ${service} for ${project} failed to start`, err)
          if (!closed) fail(`Git could not start: ${err.message}`)
        })
        child.on('close', (code) => {
          if (exited) return
          exited = true
          if (push) publishChange(host.db, { kind: 'branches', project })
          if (!closed) {
            channel.exit(code ?? 1)
            channel.end()
          }
        })
      }

      let target: SshTarget
      try {
        target = parseTarget(username)
      } catch (err) {
        return fail((err as Error).message)
      }
      const { project, branch } = target
      if (agent.access.readOnly || !allowsProject(agent.access, project)) {
        return fail(`This SSH key has no access to change ${project}`)
      }
      if (branch === DEFAULT_BRANCH) {
        return fail(
          `${DEFAULT_BRANCH} is the deployed version and changes only by merging a branch. Connect to a branch instead: ssh ${project}/<branch>@<host>`,
        )
      }
      if (!workspaces.canStartVms) {
        return fail('This Hobwork host cannot run commands: no workspace VM backend is configured')
      }

      let vm: InteractiveWorkspaceVm
      try {
        if (command === undefined && workspaces.get(project, branch)?.status !== 'running') {
          message(`Starting the workspace for ${project}/${branch}...`)
        }
        vm = await workspaces.start(project, branch)
      } catch (err) {
        if (!(err instanceof ProjectError)) console.error(`SSH: starting workspace ${project}/${branch} failed`, err)
        return fail(err instanceof ProjectError ? err.message : `Could not start the workspace: ${(err as Error).message}`)
      }
      if (closed) return

      workspaces.touch(project, branch)
      const workspaceSession = workspaces.openSession(project, branch, agent)
      if (command === undefined && pty) {
        message(`Workspace ${project}/${branch} as ${agent.name}. Run hobwork for status, commit and merge.`)
      }
      try {
        proc = vm.spawn(command ?? SHELL, {
          cwd: '.',
          env: { ...workspaceSession.env, ...(pty ? { TERM: pty.term || DEFAULT_TERM } : {}) },
          pty: pty && { rows: pty.rows, cols: pty.cols },
          onData: (stream, data) => {
            if (!closed) (stream === 'stderr' ? channel.stderr : channel).write(data)
          },
        })
        const running = proc
        stop = () => {
          running.kill().catch((err: unknown) => console.error('SSH: killing a command after disconnect failed', err))
        }
        // Input that arrives after the process exited is dropped.
        channel.on('data', (data: Buffer) => {
          try {
            running.write(data)
          } catch {}
        })
        channel.on('end', () => {
          try {
            running.end()
          } catch {}
        })
        const { exitCode } = await running.result
        exited = true
        if (!closed) {
          channel.exit(exitCode)
          channel.end()
        }
      } catch (err) {
        exited = true
        console.error(`SSH: command in workspace ${project}/${branch} failed`, err)
        if (!closed) fail(`The command could not run: ${(err as Error).message}`)
      } finally {
        workspaceSession.close()
        workspaces.touch(project, branch)
      }
    }
  }
}
