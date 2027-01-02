import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAgentToken } from '../agents.ts'
import { createApp } from '../app.ts'
import { requireProject } from '../projects.ts'
import { createTestHost } from '../test-host.ts'
import { FAKE_PROJECT, seedMain } from '../test-project.ts'
import { recordVersion } from '../versions.ts'
import { hostWorkspaceVm } from '../test-workspace-vm.ts'
import {
  createWorkspaceManager,
  type ExecWorkspaceVm,
  type Workspace,
  type WorkspaceManager,
} from '../workspaces.ts'

// Several tests run git and the MCP client end to end, which is slow when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })

let host: ReturnType<typeof createTestHost>
let server: Server
let url: URL
let token: string
let client: Client
let vmStarts: Workspace[]
let workspaces: WorkspaceManager<ExecWorkspaceVm>

async function listen(withVms: boolean): Promise<void> {
  workspaces = createWorkspaceManager<ExecWorkspaceVm>(host, {
    startVm: withVms
      ? async (workspace) => {
          vmStarts.push(workspace)
          return hostWorkspaceVm(host, workspace)
        }
      : undefined,
  })
  server = createApp(host, { workspaces, sshPort: 2222 })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)
}

async function connect(authToken = token): Promise<Client> {
  const connected = new Client({ name: 'test', version: '0.0.0' })
  await connected.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${authToken}` } },
    }),
  )
  return connected
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult
}

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await call(name, args)
  expect(result.isError, textOf(result)).toBeFalsy()
  return textOf(result)
}

async function fails(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(name, args)
  expect(result.isError, textOf(result)).toBe(true)
  return textOf(result)
}

beforeEach(async () => {
  host = createTestHost()
  token = createAgentToken(host.db, 'claude').token
  vmStarts = []
  await listen(true)
  client = await connect()
})

afterEach(async () => {
  await client.close()
  await new Promise((resolve) => server.close(resolve))
  host.dispose()
})

test('rejects requests without a valid agent token', async () => {
  const noAuth = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  expect(noAuth.status).toBe(401)
  expect(noAuth.headers.get('www-authenticate')).toContain('Bearer')
  await expect(connect('hw_wrong')).rejects.toThrow()
})

test('lists tools and sends instructions pointing at AGENTS.md', async () => {
  const { tools } = await client.listTools()
  expect(tools.map((t) => t.name).sort()).toEqual(
    [
      'add_ssh_key',
      'browser_act',
      'browser_close',
      'browser_evaluate',
      'browser_open',
      'browser_read',
      'browser_screenshot',
      'browser_tabs',
      'assign_secret',
      'bash',
      'commit',
      'create_branch',
      'create_hob',
      'delete_branch',
      'delete_file',
      'diff',
      'edit_file',
      'get_logs',
      'get_hob',
      'hobwork_docs',
      'invoke',
      'list_branches',
      'list_devices',
      'list_files',
      'list_invocations',
      'list_hobs',
      'list_secrets',
      'list_ssh_keys',
      'list_versions',
      'log',
      'merge',
      'merge_status',
      'pipeline_status',
      'read_file',
      'request_secret_hosts',
      'restore_version',
      'revoke_ssh_key',
      'rotate_upload_token',
      'rotate_webhook_token',
      'search',
      'set_ai_model',
      'set_branch_browser',
      'show_hob',
      'star_hob',
      'tag_hob',
      'tail_logs',
      'unassign_secret',
      'write_file',
    ].sort(),
  )
  const instructions = client.getInstructions()
  expect(instructions).toContain('AGENTS.md')
  expect(instructions).toContain('/opt/hobwork/docs/SKILL.md')
  expect(instructions).toContain('hobwork docs')
  expect(instructions).toContain('hobwork build')
  expect(instructions).toContain('supersede stale platform docs')
  expect(instructions).not.toMatch(/modern[- ]web[- ]guidance/i)
  for (const tool of tools.filter((candidate) => ['bash', 'read_file', 'create_hob', 'merge'].includes(candidate.name))) {
    expect(tool.description, tool.name).toContain('/opt/hobwork/docs')
    expect(tool.description, tool.name).not.toMatch(/modern[- ]web[- ]guidance/i)
  }
})

test('serves the host docs as a tool and MCP resources', async () => {
  expect(await ok('hobwork_docs', { action: 'list' })).toContain('runtime-wasm')
  expect(await ok('hobwork_docs', { action: 'list', category: 'runtime' })).not.toContain('[workflow]')
  expect(await ok('hobwork_docs', { action: 'categories' })).toContain('runtime (')
  expect(await ok('hobwork_docs', { action: 'search', query: 'wasm runtime limits' })).toContain('runtime-wasm')
  expect(await ok('hobwork_docs', { action: 'retrieve', id: 'workflow' })).toContain('Branch previews')
  expect(await ok('hobwork_docs', { action: 'retrieve', id: 'workflow,builds' })).toContain('Pipeline steps')
  expect(await ok('hobwork_docs', { action: 'skill' })).toContain('hobwork-host-docs')
  expect(await ok('hobwork_docs', { action: 'version' })).toMatch(/^host-docs [0-9a-f]+ \(\d+ guides\)$/)
  expect(await fails('hobwork_docs', { action: 'retrieve', id: 'no-such-guide' })).toContain('No guide')

  const { resources } = await client.listResources()
  const uris = resources.map((resource) => resource.uri)
  expect(uris).toContain('hobwork://docs/skill')
  expect(uris).toContain('hobwork://docs/workflow')
  const guide = await client.readResource({ uri: 'hobwork://docs/workflow' })
  expect(JSON.stringify(guide)).toContain('Development workflow')
})

test('stars, tags and searches hobs', async () => {
  for (const name of ['alarms', 'bins']) await ok('create_hob', { name })
  expect(JSON.parse(await ok('star_hob', { hob: 'bins', starred: true }))).toEqual({ hob: 'bins', starred: true })
  expect(JSON.parse(await ok('tag_hob', { hob: 'alarms', add: ['Morning', 'bedroom'] }))).toEqual({
    hob: 'alarms',
    tags: ['bedroom', 'morning'],
  })
  expect(JSON.parse(await ok('tag_hob', { hob: 'alarms', remove: ['bedroom'] })).tags).toEqual(['morning'])
  expect(JSON.parse(await ok('list_hobs'))).toMatchObject([
    { name: 'bins', starred: true, tags: [] },
    { name: 'alarms', starred: false, tags: ['morning'] },
  ])
  expect(JSON.parse(await ok('list_hobs', { query: 'tag:morning' })).map((h: { name: string }) => h.name)).toEqual(['alarms'])
  expect(JSON.parse(await ok('list_hobs', { query: 'is:starred' })).map((h: { name: string }) => h.name)).toEqual(['bins'])
  expect(await fails('list_hobs', { query: 'color:red' })).toContain('Unknown filter')
  expect(await fails('tag_hob', { hob: 'alarms', add: ['two words'] })).toContain('Invalid tag')
  expect(await fails('star_hob', { hob: 'nope', starred: true })).toContain('does not exist')
})

test('list_hobs shows the one line each hob declares about itself', async () => {
  await ok('create_hob', { name: 'filament' })
  const project = requireProject(host, 'filament')
  const files = { ...FAKE_PROJECT, 'hobwork.json': '{ "description": "Tracks the spools on the shelf" }' }
  const commit = await seedMain(host, 'filament', files)
  recordVersion(host, { projectId: project.id, commit, summary: 'Say what it does' })

  expect(JSON.parse(await ok('list_hobs'))).toMatchObject([
    { name: 'filament', description: 'Tracks the spools on the shelf' },
  ])
})

test('creates a project, edits files on a branch and commits as the agent', async () => {
  expect(JSON.parse(await ok('create_hob', { name: 'filament' }))).toEqual({
    name: 'filament',
    defaultBranch: 'main',
    gitUrl: 'http://localhost/git/filament.git',
    gitSshUrl: 'ssh://git@localhost:2222/filament.git',
  })
  expect(JSON.parse(await ok('list_hobs'))).toMatchObject([{ name: 'filament' }])
  const project = JSON.parse(await ok('get_hob', { hob: 'filament' }))
  expect(project.entryPoints.routes).toHaveProperty(['GET /greeting'])
  expect(project.entryPoints.crons).toEqual({})
  expect(project.appUrl).toBe('http://filament.apps.localhost')
  expect(project.gitUrl).toBe('http://localhost/git/filament.git')
  expect(project.gitSshUrl).toBe('ssh://git@localhost:2222/filament.git')
  expect(project.ai).toMatchObject({
    models: { model: 'deepseek/deepseek-v4.1-flash', decisionModel: 'typesafe/jev-1.13', embeddingModel: 'openai/text-embedding-3-small' },
    ownModels: { model: null, decisionModel: null, embeddingModel: null },
    limits: { throttle: true, requestsPerMinute: 20 },
    usage: { requestsLastMinute: 0, last30Days: { requests: 0, cost: 0 } },
  })

  expect(await ok('read_file', { hob: 'filament', branch: 'main', path: 'AGENTS.md' })).toContain(
    'Hobwork project',
  )
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const branches = JSON.parse(await ok('list_branches', { hob: 'filament' }))
  expect(branches.map((b: { name: string; appUrl: string }) => [b.name, b.appUrl])).toEqual([
    ['main', 'http://filament.apps.localhost'],
    ['spools', 'http://spools--filament.apps.localhost'],
  ])

  const b = { hob: 'filament', branch: 'spools' }
  expect(await ok('write_file', { ...b, path: 'src/spools.ts', content: 'export const spools = []\n' })).toBe(
    'Created src/spools.ts',
  )
  await ok('edit_file', { ...b, path: 'src/spools.ts', old_string: '[]', new_string: "['pla']" })
  expect(await ok('read_file', { ...b, path: 'src/spools.ts' })).toBe("export const spools = ['pla']")
  expect(await ok('list_files', { ...b, path: 'src' })).toContain('src/spools.ts')
  expect(await ok('search', { ...b, pattern: "spools = \\['pla", glob: '*.ts' })).toBe(
    "src/spools.ts:1: export const spools = ['pla']",
  )
  await ok('delete_file', { ...b, path: 'src/greeting-route.ts' })
  expect(await ok('list_files', { ...b, path: 'src' })).not.toContain('greeting-route')

  const uncommitted = await ok('diff', b)
  expect(uncommitted).toContain("+export const spools = ['pla']")
  expect(uncommitted).toContain('deleted file mode')

  expect(await ok('commit', { ...b, message: 'Add spools' })).toMatch(/^Committed [0-9a-f]{40}$/)
  expect(await ok('commit', { ...b, message: 'Again' })).toBe('Nothing to commit')
  expect(await ok('diff', b)).toBe('No changes')
  expect(await ok('diff', { ...b, scope: 'branch' })).toContain('src/spools.ts')

  const commits = JSON.parse(await ok('log', { hob: 'filament', ref: 'spools' }))
  expect(commits[0]).toMatchObject({ subject: 'Add spools', author: 'claude' })

  // main is unchanged and still readable.
  await fails('read_file', { hob: 'filament', branch: 'main', path: 'src/spools.ts' })
})

test('refuses changes on main', async () => {
  await ok('create_hob', { name: 'filament' })
  const main = { hob: 'filament', branch: 'main' }
  expect(await fails('write_file', { ...main, path: 'x.ts', content: '' })).toContain('create_branch')
  await fails('edit_file', { ...main, path: 'AGENTS.md', old_string: 'Hobwork', new_string: 'X' })
  await fails('delete_file', { ...main, path: 'AGENTS.md' })
  await fails('commit', { ...main, message: 'x' })
  await fails('bash', { ...main, command: 'true' })
})

test('rejects paths outside the checkout', async () => {
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const b = { hob: 'filament', branch: 'spools' }
  expect(await fails('read_file', { ...b, path: '../../../hobwork.db' })).toContain('outside the hob')
  expect(await fails('write_file', { ...b, path: '../main/files/x', content: '' })).toContain(
    'outside the hob',
  )
  expect(await fails('read_file', { ...b, path: '/etc/passwd' })).toContain('relative')
  await fails('list_files', { ...b, path: '..' })
  await fails('search', { ...b, pattern: 'x', path: '../..' })
  await fails('bash', { ...b, command: 'true', cwd: '..' })
})

test('reports unknown projects and branches as tool errors', async () => {
  expect(await fails('get_hob', { hob: 'nope' })).toContain('does not exist')
  await ok('create_hob', { name: 'filament' })
  expect(await fails('read_file', { hob: 'filament', branch: 'nope', path: 'x' })).toContain(
    'does not exist',
  )
})

test('bash runs in the branch workspace VM', async () => {
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const b = { hob: 'filament', branch: 'spools' }

  const out = await ok('bash', { ...b, command: 'echo made > made.txt && ls && echo oops >&2' })
  expect(out).toMatch(/^exit code: 0/)
  expect(out).toContain('AGENTS.md')
  expect(out).toContain('--- stderr ---\noops')
  expect(await ok('read_file', { ...b, path: 'made.txt' })).toBe('made')
  expect(await ok('bash', { ...b, command: 'pwd', cwd: 'src' })).toMatch(/src\n?$/)
  expect(await ok('bash', { ...b, command: 'exit 3' })).toBe('exit code: 3')
  expect(vmStarts).toHaveLength(1)

  // The hobwork CLI in the VM acts as the agent that called bash, while the command runs.
  const session = (await ok('bash', { ...b, command: 'echo "$HOBWORK_SESSION"' })).trim().split('\n').at(-1) ?? ''
  expect(session).toMatch(/^[\w-]{43}$/)
  expect(workspaces.sessionAgent('filament', 'spools', session)).toBeUndefined()

  const long = await ok('bash', { ...b, command: 'head -c 100000 /dev/zero | tr "\\0" x' })
  expect(long).toContain('characters omitted')
  expect(long.length).toBeLessThan(40_000)
})

test('bash stops commands at the timeout', async () => {
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const out = await fails('bash', {
    hob: 'filament',
    branch: 'spools',
    command: 'echo started; sleep 10',
    timeout_seconds: 1,
  })
  expect(out).toContain('timed out after 1s')
  expect(out).toContain('started')
})

test('bash without a VM backend returns a tool error', async () => {
  await client.close()
  await new Promise((resolve) => server.close(resolve))
  await listen(false)
  client = await connect()
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  expect(await fails('bash', { hob: 'filament', branch: 'spools', command: 'ls' })).toContain(
    'no workspace VM backend',
  )
})

test('reads committed files without a VM backend, and refuses uncommitted work', async () => {
  await client.close()
  await new Promise((resolve) => server.close(resolve))
  await listen(false)
  client = await connect()
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const b = { hob: 'filament', branch: 'spools' }
  expect(await ok('read_file', { ...b, path: 'AGENTS.md' })).toContain('Hobwork project')
  expect(await ok('list_files', { ...b, path: '.', recursive: false })).toContain('src/')
  expect(await ok('search', { ...b, pattern: 'Hobwork project' })).toContain('AGENTS.md:')
  expect(await fails('write_file', { ...b, path: 'x.ts', content: '' })).toContain('not available')
  expect(vmStarts).toHaveLength(0)
})

test('reads from git while the workspace is clean and from the VM once it is not', async () => {
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const b = { hob: 'filament', branch: 'spools' }
  await ok('read_file', { ...b, path: 'AGENTS.md' })
  expect(vmStarts).toHaveLength(0)

  await ok('write_file', { ...b, path: 'x.ts', content: 'export const x = 1\n' })
  expect(vmStarts).toHaveLength(1)
  expect(await ok('read_file', { ...b, path: 'x.ts' })).toBe('export const x = 1')

  await ok('commit', { ...b, message: 'Add x' })
  expect(await ok('read_file', { ...b, path: 'x.ts' })).toBe('export const x = 1')
  expect(vmStarts).toHaveLength(1)
})

test('read-only credentials read committed files and never uncommitted work', async () => {
  await ok('create_hob', { name: 'filament' })
  await ok('create_branch', { hob: 'filament', branch: 'spools' })
  const b = { hob: 'filament', branch: 'spools' }
  await ok('write_file', { ...b, path: 'draft.ts', content: 'export const draft = 1\n' })

  const reader = await connect(createAgentToken(host.db, 'reader', { readOnly: true, projects: null }).token)
  const read = async (path: string) =>
    (await reader.callTool({ name: 'read_file', arguments: { ...b, path } })) as CallToolResult
  expect(textOf(await read('AGENTS.md'))).toContain('Hobwork project')
  expect((await read('draft.ts')).isError).toBe(true)
  const diff = (await reader.callTool({ name: 'diff', arguments: b })) as CallToolResult
  expect(diff.isError).toBe(true)
  expect(textOf(diff)).toContain('Read-only credentials')
  await reader.close()
})
