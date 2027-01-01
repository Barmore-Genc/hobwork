import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2, { type ClientChannel } from 'ssh2'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { FULL_ACCESS } from '../access.ts'
import { createAgentToken, ensureAgent, verifyAgentToken, type Agent } from '../agents.ts'
import { git } from '../git.ts'
import { repoPath } from '../host.ts'
import { createProject } from '../projects.ts'
import { createBranch } from '../repo.ts'
import { createTestHost } from '../test-host.ts'
import { seedMain } from '../test-project.ts'
import {
  createWorkspaceManager,
  SESSION_ENV,
  type InteractiveWorkspaceVm,
  type SpawnOptions,
  type WorkspaceManager,
} from '../workspaces.ts'
import { createSshGateway, parseGitCommand, parseTarget } from './gateway.ts'
import { addSshKey, generateEd25519KeyPair } from './keys.ts'

vi.setConfig({ testTimeout: 30_000 })

type Spawned = { command: string; options: SpawnOptions; resizes: [number, number][]; agent?: Agent; killed?: boolean }

let host: ReturnType<typeof createTestHost>
let workspaces: WorkspaceManager<InteractiveWorkspaceVm>
let gateway: ssh2.Server
let port: number
let spawned: Spawned[]
let agent: Agent
let key: { public: string; private: string }

// Stands in for a workspace VM: `exit N`, `echo X` and `whoami` run as commands,
// anything else is a shell that echoes its input until it reads "exit".
function fakeVm(): InteractiveWorkspaceVm {
  return {
    async stop() {},
    async exec() {
      throw new Error('not used')
    },
    spawn(command, options) {
      const record: Spawned = { command, options, resizes: [] }
      const token = options.env?.[SESSION_ENV] ?? ''
      record.agent = workspaces.sessionAgent('filament', 'spools', token)
      spawned.push(record)
      const out = (text: string) => options.onData('stdout', Buffer.from(text))
      let exit: (code: number) => void = () => {}
      const result = new Promise<{ exitCode: number }>((resolve) => {
        exit = (exitCode) => resolve({ exitCode })
      })
      const code = /^exit (\d+)$/.exec(command)
      if (code) exit(Number(code[1]))
      else if (command.startsWith('echo ')) {
        out(`${command.slice(5)}\n`)
        options.onData('stderr', Buffer.from('to stderr\n'))
        exit(0)
      } else if (command === 'whoami') {
        out(`${workspaces.sessionAgent('filament', 'spools', token)?.name}\n`)
        exit(0)
      }
      return {
        result,
        write(data) {
          const text = Buffer.from(data).toString()
          out(`echo: ${text}`)
          if (text.includes('exit')) exit(0)
        },
        end: () => exit(0),
        resize: (rows, cols) => void record.resizes.push([rows, cols]),
        kill: async () => {
          record.killed = true
          exit(137)
        },
      }
    },
  }
}

beforeEach(async () => {
  host = createTestHost()
  spawned = []
  await createProject(host, 'filament')
  await seedMain(host, 'filament')
  await createBranch(host, 'filament', 'spools')
  workspaces = createWorkspaceManager<InteractiveWorkspaceVm>(host, { startVm: async () => fakeVm() })
  agent = ensureAgent(host.db, 'laptop')
  key = generateEd25519KeyPair()
  addSshKey(host.db, agent.id, 'laptop', key.public, { via: 'host' })
  gateway = createSshGateway({ host, workspaces, hostKey: generateEd25519KeyPair().private })
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  port = (gateway.address() as AddressInfo).port
})

afterEach(async () => {
  await new Promise((resolve) => gateway.close(resolve))
  await workspaces.stopAll()
  host.dispose()
})

function connect(username: string, auth: Partial<ssh2.ConnectConfig> = { privateKey: key.private }): Promise<ssh2.Client> {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client()
    client.on('ready', () => resolve(client)).on('error', reject)
    client.connect({ host: '127.0.0.1', port, username, ...auth })
  })
}

type Outcome = { stdout: string; stderr: string; code: number | undefined }

function collect(channel: ClientChannel): Promise<Outcome> {
  const outcome: Outcome = { stdout: '', stderr: '', code: undefined }
  channel.on('data', (data: Buffer) => (outcome.stdout += data))
  channel.stderr.on('data', (data: Buffer) => (outcome.stderr += data))
  channel.on('exit', (code: number) => (outcome.code = code))
  return new Promise((resolve) => channel.on('close', () => resolve(outcome)))
}

// Output is collected from inside the callback: short-lived commands can exit
// before a promise continuation would attach listeners.
function exec(client: ssh2.Client, command: string): Promise<Outcome> {
  return new Promise((resolve, reject) =>
    client.exec(command, (err, channel) => (err ? reject(err) : resolve(collect(channel)))),
  )
}

async function run(username: string, command: string): Promise<Outcome> {
  const client = await connect(username)
  try {
    return await exec(client, command)
  } finally {
    client.end()
  }
}

describe('parseTarget', () => {
  test('splits at the first slash or plus', () => {
    expect(parseTarget('filament/spools')).toEqual({ project: 'filament', branch: 'spools' })
    expect(parseTarget('filament/feature/spools')).toEqual({ project: 'filament', branch: 'feature/spools' })
    expect(parseTarget('filament+feature/spools')).toEqual({ project: 'filament', branch: 'feature/spools' })
  })

  test('rejects anything else', () => {
    expect(() => parseTarget('filament')).toThrow('<hob>/<branch>')
    expect(() => parseTarget('Filament/spools')).toThrow('Invalid hob name')
    expect(() => parseTarget('filament/../x')).toThrow('Invalid branch name')
    expect(() => parseTarget('/spools')).toThrow('<hob>/<branch>')
  })
})

describe('parseGitCommand', () => {
  test('reads the service and hob from git service commands', () => {
    expect(parseGitCommand('git', "git-upload-pack '/filament.git'")).toEqual({
      project: 'filament',
      service: 'upload-pack',
    })
    expect(parseGitCommand('filament', 'git-receive-pack filament.git')).toEqual({
      project: 'filament',
      service: 'receive-pack',
    })
    expect(parseGitCommand('git', 'git-upload-pack "/git/filament.git"')).toEqual({
      project: 'filament',
      service: 'upload-pack',
    })
    expect(parseGitCommand('git', 'git-upload-pack /filament.git')).toEqual({
      project: 'filament',
      service: 'upload-pack',
    })
  })

  test('ignores commands that are not git services', () => {
    expect(parseGitCommand('git', 'echo hi')).toBeUndefined()
    expect(parseGitCommand('filament/spools', 'bash')).toBeUndefined()
  })

  test('refuses other repositories and user names', () => {
    expect(() => parseGitCommand('git', "git-upload-pack '/etc/passwd'")).toThrow('.git')
    expect(() => parseGitCommand('git', "git-upload-pack '/../filament.git'")).toThrow('Invalid hob name')
    expect(() => parseGitCommand('filament/spools', "git-upload-pack '/filament.git'")).toThrow('Connect for git as git')
    expect(() => parseGitCommand('garden', "git-upload-pack '/filament.git'")).toThrow('not the hob filament')
  })
})

test('a registered key runs a command in the branch workspace with its exit status', async () => {
  const echo = await run('filament/spools', 'echo hi there')
  expect(echo).toEqual({ stdout: 'hi there\n', stderr: 'to stderr\n', code: 0 })
  expect(spawned[0]).toMatchObject({ command: 'echo hi there', options: { cwd: '.' } })
  expect(spawned[0]?.options.pty).toBeUndefined()
  expect(workspaces.get('filament', 'spools')?.status).toBe('running')

  expect((await run('filament+spools', 'exit 3')).code).toBe(3)
})

test('commands run with a session for the key\'s agent, closed when they end', async () => {
  expect((await run('filament/spools', 'whoami')).stdout).toBe('laptop\n')
  const token = spawned[0]?.options.env?.[SESSION_ENV] ?? ''
  expect(spawned[0]?.agent).toEqual({ ...agent, access: FULL_ACCESS })
  expect(workspaces.sessionAgent('filament', 'spools', token)).toBeUndefined()
})

test('unknown keys and passwords are rejected', async () => {
  const other = generateEd25519KeyPair()
  await expect(connect('filament/spools', { privateKey: other.private })).rejects.toThrow('authentication methods failed')
  await expect(connect('filament/spools', { password: 'hunter2' })).rejects.toThrow('authentication methods failed')
  expect(spawned).toEqual([])
})

test('main, bad user names and missing branches are refused with a message', async () => {
  const main = await run('filament/main', 'echo hi')
  expect(main.code).toBe(1)
  expect(main.stderr).toContain('main is the deployed version')
  const bad = await run('filament', 'echo hi')
  expect(bad.code).toBe(1)
  expect(bad.stderr).toContain('Connect as <hob>/<branch>')
  const missing = await run('filament/nope', 'echo hi')
  expect(missing.code).toBe(1)
  expect(missing.stderr).toContain('Branch "nope" does not exist in filament')
  const project = await run('nope/spools', 'echo hi')
  expect(project.code).toBe(1)
  expect(project.stderr).toContain('nope')
  expect(spawned).toEqual([])
})

test('a key added with a token limited to other projects cannot open this one', async () => {
  host.db.prepare("INSERT INTO projects (name) VALUES ('garden')").run()
  const { token } = createAgentToken(host.db, 'gardener', { readOnly: false, projects: ['garden'] })
  const limited = generateEd25519KeyPair()
  const gardener = verifyAgentToken(host.db, token)!
  addSshKey(host.db, gardener.id, 'garden laptop', limited.public, { via: 'agent', credential: gardener.credential })
  const client = await connect('filament/spools', { privateKey: limited.private })
  try {
    const outcome = await exec(client, 'echo hi')
    expect(outcome).toMatchObject({ code: 1, stderr: 'This SSH key has no access to change filament\n' })
  } finally {
    client.end()
  }
  expect(spawned).toEqual([])
})

test('an interactive shell gets a PTY, follows window changes and ends with the shell', async () => {
  const client = await connect('filament/spools')
  try {
    const channel = await new Promise<ClientChannel>((resolve, reject) =>
      client.shell({ rows: 30, cols: 100, term: 'xterm-kitty' }, (err, ch) => (err ? reject(err) : resolve(ch))),
    )
    const outcome = collect(channel)
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(spawned[0]).toMatchObject({
      command: 'exec bash --login',
      options: { pty: { rows: 30, cols: 100 }, env: { TERM: 'xterm-kitty' } },
    })
    channel.setWindow(40, 120, 0, 0)
    await vi.waitFor(() => expect(spawned[0]?.resizes).toEqual([[40, 120]]))
    channel.write('ls\n')
    await vi.waitFor(() => expect(spawned[0]?.agent).toEqual({ ...agent, access: FULL_ACCESS }))
    channel.write('exit\n')
    const { stdout, stderr, code } = await outcome
    expect(stdout).toBe('echo: ls\necho: exit\n')
    expect(stderr).toContain('Starting the workspace for filament/spools...\r\n')
    expect(stderr).toContain('Workspace filament/spools as laptop.')
    expect(code).toBe(0)
  } finally {
    client.end()
  }
})

test('closing the connection kills the command', async () => {
  const client = await connect('filament/spools')
  void exec(client, 'cat')
  await vi.waitFor(() => expect(spawned).toHaveLength(1))
  client.end()
  await vi.waitFor(() => expect(spawned[0]?.killed).toBe(true))
})

const COMMIT_ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' }

function sshEnv(keyFile: string): Record<string, string> {
  return {
    GIT_SSH_COMMAND: `ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -i ${keyFile}`,
  }
}

function keyFileFor(privateKey: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'hobwork-ssh-git-')), 'id_ed25519')
  writeFileSync(file, `${privateKey}\n`, { mode: 0o600 })
  return file
}

test('git over SSH clones and pushes with a registered key', async () => {
  const env = sshEnv(keyFileFor(key.private))
  const url = `ssh://git@127.0.0.1:${port}/filament.git`
  const refs = await git(['-c', 'protocol.version=2', 'ls-remote', url], { env })
  expect(refs).toContain('refs/heads/spools')
  expect(refs).toContain('refs/heads/main')
  const byName = await git(['ls-remote', `ssh://filament@127.0.0.1:${port}/filament.git`], { env })
  expect(byName).toContain('refs/heads/spools')

  const clone = mkdtempSync(join(tmpdir(), 'hobwork-ssh-clone-'))
  await git(['clone', '--quiet', '--branch', 'spools', url, clone], { env })
  writeFileSync(join(clone, 'pushed.txt'), 'pushed\n')
  await git(['add', '.'], { cwd: clone })
  await git(['commit', '--quiet', '-m', 'Pushed over SSH'], { cwd: clone, env: COMMIT_ENV })
  await git(['push', '--quiet', 'origin', 'HEAD:refs/heads/spools'], { cwd: clone, env })
  const head = (await git(['rev-parse', 'HEAD'], { cwd: clone })).trim()
  expect((await git(['--git-dir', repoPath(host, 'filament'), 'rev-parse', 'spools'])).trim()).toBe(head)

  await expect(git(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: clone, env })).rejects.toThrow(/Pushing to main/)
  await expect(git(['push', 'origin', ':refs/heads/spools'], { cwd: clone, env })).rejects.toThrow(
    /Deleting a branch by a push is not allowed/,
  )
  await expect(git(['push', 'origin', 'HEAD:refs/tags/v1'], { cwd: clone, env })).rejects.toThrow(
    /Hobwork stores only branches/,
  )
  expect(spawned).toEqual([])
})

test('git over SSH refuses a read-only key push and hobs outside its access', async () => {
  const { token } = createAgentToken(host.db, 'reader', { readOnly: true, projects: null })
  const reader = verifyAgentToken(host.db, token)!
  const readerKey = generateEd25519KeyPair()
  addSshKey(host.db, reader.id, 'reader', readerKey.public, { via: 'agent', credential: reader.credential })
  const env = sshEnv(keyFileFor(readerKey.private))
  const url = `ssh://git@127.0.0.1:${port}/filament.git`
  expect(await git(['ls-remote', url], { env })).toContain('refs/heads/spools')

  const clone = mkdtempSync(join(tmpdir(), 'hobwork-ssh-reader-'))
  await git(['clone', '--quiet', '--branch', 'spools', url, clone], { env })
  writeFileSync(join(clone, 'nope.txt'), 'nope\n')
  await git(['add', '.'], { cwd: clone })
  await git(['commit', '--quiet', '-m', 'Nope'], { cwd: clone, env: COMMIT_ENV })
  await expect(git(['push', 'origin', 'HEAD:refs/heads/spools'], { cwd: clone, env })).rejects.toThrow(
    /can only read, so it cannot push/,
  )

  host.db.prepare("INSERT INTO projects (name) VALUES ('garden')").run()
  const limited = createAgentToken(host.db, 'gardener', { readOnly: false, projects: ['garden'] })
  const gardener = verifyAgentToken(host.db, limited.token)!
  const gardenKey = generateEd25519KeyPair()
  addSshKey(host.db, gardener.id, 'garden laptop', gardenKey.public, { via: 'agent', credential: gardener.credential })
  await expect(
    git(['ls-remote', url], { env: sshEnv(keyFileFor(gardenKey.private)) }),
  ).rejects.toThrow(/This key has no access to filament/)
})
