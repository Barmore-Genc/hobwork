import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import type { BrowserService } from '../browser/service.ts'
import { parseHobworkJson } from '../../../packages/sdk/src/hobwork-json.js'
import { allowsProject } from '../access.ts'
import type { AuthenticatedAgent } from '../agents.ts'
import { DEFAULT_MODELS, effectiveAiSettings, projectAiSettings, type AiConfig } from '../ai/settings.ts'
import { projectUsage } from '../ai/usage.ts'
import type { AppTarget } from '../apps/origins.ts'
import type { ProjectData } from '../data/project-data.ts'
import type { Delivery } from '../delivery.ts'
import type { Devices } from '../devices/devices.ts'
import { createFileTools } from '../files.ts'
import type { HomeAssistant } from '../homeassistant/client.ts'
import { getHaServices, haServicesNote } from '../homeassistant/services.ts'
import type { Host } from '../host.ts'
import { deployedConfig } from '../runtime/config.ts'
import type { Runtime } from '../runtime/runtime.ts'
import type { SecretStore } from '../secrets.ts'
import type { StorageUsage } from '../storage.ts'
import { changeTags, listHobs, MAX_TAG_LENGTH, MAX_TAGS, QUERY_HELP, setStarred } from '../project-list.ts'
import { createProject, DEFAULT_BRANCH, ProjectError, requireProject } from '../projects.ts'
import { relativePath } from '../committed-files.ts'
import { branchExists, createBranch, diffBranch, listBranches, log, readFileAtRef } from '../repo.ts'
import type { ExecWorkspaceVm, WorkspaceManager } from '../workspaces.ts'
import { limitTools } from './access.ts'
import { registerAiTools } from './ai.ts'
import { runBash } from './bash.ts'
import { registerBranchBrowserTools } from './branch-browser.ts'
import { registerBrowserTools } from './browser.ts'
import { registerBranchHaTools } from './branch-ha.ts'
import { registerDeliveryTools } from './delivery.ts'
import { registerDeviceTools } from './devices.ts'
import { registerDocsTools } from './docs.ts'
import { registerHobViewTools } from './hob-view.ts'
import { registerHomeAssistantTools } from './homeassistant.ts'
import { MAX_OUTPUT_CHARS, truncateMiddle } from './output.ts'
import { registerRuntimeTools } from './runtime.ts'
import { registerSecretTools } from './secrets.ts'
import { registerSshKeyTools, type SshAddress } from './ssh-keys.ts'
import { deleteBranch } from '../branch-deletion.ts'
import { MERGED_BRANCH_DAYS } from '../branch-merges.ts'

export type McpContext = {
  host: Host
  workspaces: WorkspaceManager<ExecWorkspaceVm>
  delivery: Delivery
  agent: AuthenticatedAgent
  // Origin of the web UI, for links agents show the user.
  publicUrl: string
  ssh?: SshAddress
  homeAssistant?: HomeAssistant
  runtime?: Runtime
  data?: ProjectData
  secrets?: SecretStore
  storage?: StorageUsage
  devices?: Devices
  ai?: AiConfig
  browser?: BrowserService
  appOrigin?: (target: AppTarget) => string | undefined
  // The apps host, which embedded views of hob apps must be allowed to frame.
  appsUrl?: string
}

export const INSTRUCTIONS = `Hobwork runs a household's automations: scripts, scheduled jobs, HTTP routes, webhooks and small dashboards. A hob is a project: a git repository with handlers, a DB and an optional UI. The main branch is the deployed version and changes only by merging another branch.

Before changing a hob, read its AGENTS.md (in the repository, or read_file on main). It explains the repo layout and workflow and points to the current host docs. Older hobs may still have stale platform notes copied into their AGENTS.md; the host docs win.

Work in a local checkout when you can. It is the fastest way to change a hob, and it is the expected way whenever you can run git yourself:
- Clone the hob: git clone <gitUrl> <dir>, where <gitUrl> is get_hob's gitUrl (<Hobwork host>/git/<hob>.git). The git password is an agent token (it starts with hw_): use your own if you have one, otherwise ask the user to create a key for you in Hobwork (Agent access) and give it to you. Or add an SSH key with add_ssh_key and clone get_hob's gitSshUrl (ssh://git@<host>:<port>/<hob>.git): git uses the key, no token is needed, and a read-only key can fetch but not push.
- Start every branch from the latest main: git fetch origin && git switch -c <branch> origin/main. Make the change and run the checks in your checkout: pnpm install, pnpm typecheck, pnpm lint, pnpm test. The repo's .npmrc points @hobwork packages at the host's package registry and package.json lists the platform dependencies at the image versions, so pnpm install works locally. For quick local checks of container and Wasm hobs, use Docker for the image and the installable hobwork-wasm CLI from the host registry to build, serve and invoke a Wasm component. For both, the canonical builder is hobwork build and hobwork test on Hobwork (see the host docs).
- Commit and push the branch: git push origin <branch>. Pushing a new branch creates it. main only changes by merging, so a push to main is refused; a push cannot delete a branch (use delete_branch) and only branches are stored. Then merge the branch with the merge tool. Merge squashes the branch and moves it to the new main, so for further work start a new branch from origin/main (git fetch origin && git switch -c <next> origin/main).

Remote tools are a last resort, for when you cannot check out the repository and run git (for example a chat client with no shell). They work on a workspace VM that holds a checkout of the branch, and every call is much slower than working locally:
- create_branch creates a branch on the host; a new branch pushed from a clone is the same thing.
- bash runs a shell command in the branch workspace VM, with the checkout at /workspace, Node, pnpm, python3 (with pip), git, Go, Rust, the platform packages and the hobwork CLI. In the workspace pnpm links the image's platform packages and downloads only extras; pnpm add and pnpm remove update package.json and pnpm-lock.yaml there. Each call is a fresh shell: cwd picks the working directory and timeout_seconds defaults to 120. For container and Wasm hobs the canonical builder (hobwork build, hobwork test) runs only on the host, so even from a local checkout run it through the workspace VM.
- If you can run commands but not check out the repository, add_ssh_key gives a persistent shell in the same workspace VM (ssh -p <port> <hob>/<branch>@<host>) and also lets git fetch and push over SSH (gitSshUrl).
- read_file, write_file, edit_file, delete_file, list_files and search act on the same workspace files, including uncommitted changes.
- The workspace checkout is a regular git clone with .git inside it and origin set to the branch remote, so git status, git commit, git pull and git push work in ssh or bash; commit, hobwork commit and the other remote tools still work as shortcuts. Inside the workspace, hobwork status, diff, commit, merge, build, test, logs, invocations, sql, ha and docs work over both bash and SSH.

Current host docs are mounted read-only at /opt/hobwork/docs in every workspace, with the agent skill at /opt/hobwork/docs/SKILL.md, and work offline through the hobwork CLI: hobwork docs list [category], categories, search "<query>", retrieve <id[,id]>, skill and version. The same guides are available here without a VM: the hobwork_docs tool (actions list, categories, search, retrieve, skill, version) and MCP resources at hobwork://docs/<id>. Read them before choosing or switching runtime (vm, container, wasm), app/handler mode, entrypoint/port/health/scripts, language manifests, builds, rootless Podman/Containerfile, Wasm components, secrets/egress, DB/files/migrations/app data, UI/CSP/native features, or when Hobwork's rules or errors seem unclear. They supersede stale platform docs copied into an old repo.

Workflow: create a branch, make the change, run the checks, commit and push it, then merge the branch with a summary: this runs the pipeline and deploys the change as a new version, or returns the failing step's output. File changes in a remote workspace stay there until you commit.

Rules:
- Handlers are like AWS Lambda functions. Nothing in memory survives between invocations. Store state in the hob DB through the SDK, and files such as uploads in ctx.files, which hobwork.json can serve under static without running a handler. Branch previews share production's files.
- There are no long-running processes. Use a cron for recurring work.
- Every change needs tests. Merging runs typecheck, lint, tests and build, and refuses on failure.
- Migrations are forward-only and additive: add tables and columns, never drop or rename them, so older versions keep working after a restore.
- Debug from logs and invocation records. Do not guess.
- When a hob uses Home Assistant, read data Home Assistant already has (states, history, device details) from it instead of copying it into the hob DB. Store a copy only when the user asks for one or the feature cannot work without it.
- A hob calls no Home Assistant service and fires no event until its list names it. Before a handler calls a service or fires an event, add its domain, service or "event:<type>" with update_ha_services and tell the user. get_hob shows the list.
- Only people can delete, rename or restore a hob, in the Hobwork web UI. There are no tools for it.
- Only the user creates secrets and sets their values, in the Hobwork UI. The one exception is a webhook token: rotate_webhook_token with secret puts a new token straight into a secret that is only sent to that hob's app address. When a hob needs one, look for it with list_secrets and assign it to the hob with assign_secret. If it does not exist, ask the user to create it in Hobwork, then assign it. A secret is only sent to its hosts: if it has none or lacks one, ask for them with request_secret_hosts and show the user the link it returns. Handlers read it as ctx.secrets.<env name>. Put it in the Authorization header, or in a header the secret lists (list_secrets shows headers); Hobwork fills it in nowhere else, and only over https. If the API needs another header, ask the user to add it to the secret in Hobwork.
- Prefer the platform packages (React, Tailwind, Vite, Vitest, TypeScript, oxlint, zod, date-fns, TanStack Query, TanStack Router, Zustand, zundo). Add another npm package only when none of them does the job: pnpm add in a local checkout or the workspace, then commit pnpm-lock.yaml. Merging installs extras from the lockfile and links the platform packages from the image. Do not change platform package versions or the @hobwork:registry line in .npmrc; other registry settings are refused. Versions published in the last 3 days are not installed, and packages run install scripts only when pnpm-workspace.yaml lists them under allowBuilds.
- Changes to egress in hobwork.json apply in the workspace from the next bash command or SSH session after you commit them.
- A handler drives a browser with ctx.browser, one the Hobwork host runs outside every VM, and so can you with browser_open, browser_act, browser_read, browser_evaluate and browser_screenshot: same tabs, same logins. It opens only the sites "browser.sites" in hobwork.json declares (https, never localhost), and a branch preview needs set_branch_browser, which the user sees on the hob page. Everything that comes back has secret values replaced with [redacted], and a screenshot covers the fields a handler typed a secret into.
- Hob UIs run under a strict Content-Security-Policy (no inline scripts, no scripts from other origins) and refuse requests from other hobs' apps. hobwork.json can add sources with csp and allow other hobs with crossAppRequests.
- Webhooks are called at <hob app address>/_hobwork/hooks/<name>/<token>. rotate_webhook_token shows the URL. A hob that calls another hob's webhook keeps the token in a Hobwork secret, never in source: rotate_webhook_token with secret creates or refills that secret (you never see the token), assign_secret gives it to the calling hob, and the hob sends "Authorization: Bearer \${ctx.secrets.<ENV>}" to <hob app address>/_hobwork/hooks/<name>.
- Large files (photos, 3MF) go through "uploads" in hobwork.json, not routes: the UI calls files.upload from @hobwork/sdk/browser, scripts use a token from rotate_upload_token.
- In the Hobwork app, hob UIs reach haptics, printing, the share sheet, the clipboard and local notifications through native from @hobwork/sdk/native, which feature-detects and rejects with code "unavailable" in a browser.
- To show the user a hob's UI, or a branch preview after committing, call show_hob. It embeds the app in the chat where the client can, and returns a link that also lets you open the app.`

const MAX_READ_LINES = 2000
const DEFAULT_BASH_TIMEOUT_SECONDS = 120
const MAX_BASH_TIMEOUT_SECONDS = 600

const hob = z.string().describe('Hob name, e.g. "filament-tracker"')
const branch = z
  .string()
  .describe(`Branch name. ${DEFAULT_BRANCH} can be read but not changed; make changes on another branch`)
const writableBranch = z
  .string()
  .describe(`Branch to change. Must not be ${DEFAULT_BRANCH}; create one in a local clone and push it, or with create_branch`)
const filePath = z.string().describe('File path relative to the hob root, e.g. "src/scan.ts"')

function text(value: string): CallToolResult {
  return { content: [{ type: 'text', text: value }] }
}

function json(value: unknown): CallToolResult {
  return text(JSON.stringify(value, null, 2))
}

function formatReadResult(content: string, offset: number, limit: number): string {
  if (!content) return '(empty file)'
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const start = offset - 1
  if (start >= lines.length) {
    throw new ProjectError(`offset ${offset} is past the end of the file (${lines.length} lines)`)
  }
  const shown = lines.slice(start, start + limit)
  let body = shown.join('\n')
  const end = start + shown.length
  const notes: string[] = []
  if (body.length > MAX_OUTPUT_CHARS) {
    body = body.slice(0, MAX_OUTPUT_CHARS)
    notes.push(`Output cut at ${MAX_OUTPUT_CHARS} characters. Read the rest with a smaller limit or a later offset.`)
  } else if (start > 0 || end < lines.length) {
    notes.push(
      `Showing lines ${start + 1}-${end} of ${lines.length}.${end < lines.length ? ` Continue with offset ${end + 1}.` : ''}`,
    )
  }
  return notes.length ? `${body}\n\n[${notes.join(' ')}]` : body
}

export function createMcpServer({
  host,
  workspaces,
  delivery,
  agent,
  publicUrl,
  ssh,
  homeAssistant,
  runtime,
  data,
  secrets,
  storage,
  devices,
  browser,
  ai = { models: DEFAULT_MODELS },
  appOrigin,
  appsUrl,
}: McpContext): McpServer {
  const server = new McpServer({ name: 'hobwork', version: '0.0.0' }, { instructions: INSTRUCTIONS })
  limitTools(server, agent.access)

  function withAppUrls<T extends { name: string }>(projectName: string, branches: T[]) {
    return branches.map((b) => ({
      ...b,
      appUrl: appOrigin?.({ project: projectName, branch: b.name }) ?? null,
    }))
  }

  const fileTools = createFileTools(host, workspaces)
  const access = { readOnly: agent.access.readOnly }

  async function requireWritableBranch(projectName: string, branchName: string): Promise<void> {
    fileTools.assertWritable(branchName)
    if (!(await branchExists(host, projectName, branchName))) {
      throw new ProjectError(`Branch "${branchName}" does not exist in ${projectName}`)
    }
  }

  // Public URL of the hob's git repository, for cloning and pushing.
  const gitUrl = (name: string) => new URL(`/git/${name}.git`, publicUrl).href
  // SSH URL of the hob's git repository, when the SSH gateway is on.
  const gitSshUrl = (name: string) => (ssh ? `ssh://git@${ssh.host}:${ssh.port}/${name}.git` : undefined)

  // hobwork.json's one line about a hob. A hob without a version, or with a
  // hobwork.json that does not read, has none.
  async function descriptionOf(project: string): Promise<string | null> {
    try {
      return (await deployedConfig(host, project, runtime))?.description ?? null
    } catch {
      return null
    }
  }

  server.registerTool(
    'list_hobs',
    {
      description:
        'List the hobs you have access to, starred ones first, in the order the user arranged them. Each has the one line it declares about itself (description, null when hobwork.json has none), its tags and the disk space it uses in bytes (storage), measured every few minutes. storage is null until the first measurement.',
      inputSchema: {
        query: z.string().optional().describe(`Only list hobs that match. ${QUERY_HELP} Example: "tag:kitchen -is:starred name:sleep-*"`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const hobs = listHobs(host, query).filter(({ name }) => allowsProject(agent.access, name))
      const descriptions = await Promise.all(hobs.map(({ name }) => descriptionOf(name)))
      return json(
        hobs.map((p, i) => ({
          name: p.name,
          description: descriptions[i] ?? null,
          starred: p.starred,
          tags: p.tags,
          defaultBranch: p.defaultBranch,
          createdAt: p.createdAt,
          ...(storage ? { storage: storage.get(p) } : {}),
        })),
      )
    },
  )

  server.registerTool(
    'star_hob',
    {
      description: 'Star a hob so it shows at the top of hob lists, or unstar it.',
      inputSchema: {
        hob,
        starred: z.boolean().describe('true to star the hob, false to unstar it'),
      },
    },
    ({ hob, starred }) => {
      setStarred(host, hob, starred)
      return json({ hob, starred })
    },
  )

  server.registerTool(
    'tag_hob',
    {
      description: `Add tags to a hob or remove them. Tags group hobs so people and agents can find them, e.g. "kitchen" or "notifications". Tags use lowercase letters, digits and single hyphens, at most ${MAX_TAG_LENGTH} characters, and a hob has at most ${MAX_TAGS}. Returns the hob's tags. Use list_hobs to see the tags other hobs use.`,
      inputSchema: {
        hob,
        add: z.array(z.string()).optional().describe('Tags to add'),
        remove: z.array(z.string()).optional().describe('Tags to remove'),
      },
    },
    ({ hob, add, remove }) => json({ hob, tags: changeTags(host, hob, { add, remove }) }),
  )

  server.registerTool(
    'create_hob',
    {
      description:
        'Create a hob from the Hobwork template (AGENTS.md, hobwork.json with the runtime/mode selector, an example route, cron and test). Returns gitUrl (git over HTTP with an agent token as password) and, when the host has SSH, gitSshUrl (git over SSH with a key added by add_ssh_key): clone one of them, create a branch and work locally. Current host docs are at /opt/hobwork/docs in the workspace (hobwork docs).',
      inputSchema: {
        name: z.string().describe('Hob name in kebab-case, e.g. "sleep-alarms"'),
      },
    },
    async ({ name }) => {
      const created = await createProject(host, name)
      await runtime?.load(created.name)
      return json({
        name: created.name,
        defaultBranch: created.defaultBranch,
        gitUrl: gitUrl(created.name),
        ...(ssh ? { gitSshUrl: gitSshUrl(created.name) } : {}),
      })
    },
  )

  function aiView(projectId: number) {
    const { models, limits } = effectiveAiSettings(host.db, projectId, ai.models)
    const own = projectAiSettings(host.db, projectId)
    const { lastMinute, lastHour, day, month } = projectUsage(host.db, projectId, Date.now())
    return {
      models,
      ownModels: { model: own.model, decisionModel: own.decisionModel, embeddingModel: own.embeddingModel, visionModel: own.visionModel },
      limits,
      usage: { requestsLastMinute: lastMinute, requestsLastHour: lastHour, last24Hours: day, last30Days: month },
    }
  }

  server.registerTool(
    'get_hob',
    {
      description: `Show a hob: its git repository URLs (gitUrl over HTTP with an agent token as password, and gitSshUrl over SSH with your SSH key when the host has SSH; clone one and work locally), its entry points and settings from hobwork.json on ${DEFAULT_BRANCH}, the URL of its dashboard, the hosts its handlers can reach, its secrets (names only), hob DB size and slow query warnings, the disk space it uses in bytes (hob DB, branch DB copies, workspace checkouts, repo, builds and log text; measured every few minutes), its branches with their preview URLs, the state of each branch workspace, the Home Assistant services its handlers may call (update_ha_services changes them), and its AI settings and spend: the OpenRouter models Hobwork uses for its requests (models; decisionModel null means check and pick run on model), the ones set for this hob alone (ownModels; null uses the host-wide one, set_ai_model changes them), request and spend limits, and usage in US dollars. Only people change the limits, in the Hobwork web UI.`,
      inputSchema: { hob },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: name }) => {
      const record = requireProject(host, name)
      const raw = await readFileAtRef(host, name, DEFAULT_BRANCH, 'hobwork.json')
      let config: Record<string, unknown> = {}
      let configError: string | undefined
      if (raw === undefined) configError = `hobwork.json is missing on ${DEFAULT_BRANCH}`
      else {
        try {
          config = parseHobworkJson(raw) as Record<string, unknown>
        } catch (err) {
          configError = `hobwork.json on ${DEFAULT_BRANCH} cannot be parsed: ${(err as Error).message}`
        }
      }
      const { crons = {}, webhooks = {}, routes = {}, triggers = {}, ...settings } = config
      const haServices = getHaServices(host.db, record.id)
      const configEgress = Array.isArray(settings.egress) ? settings.egress.map(String) : []
      return json({
        name: record.name,
        defaultBranch: record.defaultBranch,
        gitUrl: gitUrl(name),
        ...(ssh ? { gitSshUrl: gitSshUrl(name) } : {}),
        createdAt: record.createdAt,
        appUrl: appOrigin?.({ project: name }) ?? null,
        entryPoints: { routes, crons, webhooks, triggers },
        settings,
        ...(configError ? { configError } : {}),
        egress: [...new Set([...configEgress, ...(secrets?.hosts(name) ?? [])])],
        secrets: secrets?.assigned(name).map((secret) => secret.envName) ?? [],
        ...(data ? { database: data.status(name) } : {}),
        ...(storage ? { storage: storage.get(record) } : {}),
        branches: withAppUrls(name, await listBranches(host, name)),
        workspaces: workspaces
          .list(name)
          .map(({ branch: b, status, lastUsedAt }) => ({ branch: b, status, lastUsedAt })),
        ai: aiView(record.id),
        homeAssistant: { services: haServices, note: haServicesNote(haServices) },
      })
    },
  )

  server.registerTool(
    'create_branch',
    {
      description: `Create a branch. A new branch pushed from a local clone exists just like one made here, so you rarely need this: use it when you cannot run git locally, or to start from an older commit without a checkout. Changes are always made on a branch, never on ${DEFAULT_BRANCH}.`,
      inputSchema: {
        hob,
        branch: z.string().describe('New branch name, e.g. "add-spool-route". Letters, digits, ".", "_", "-" and "/"'),
        from: z.string().default(DEFAULT_BRANCH).describe('Branch or commit to start from'),
      },
    },
    async ({ hob: p, branch: b, from }) => json(await createBranch(host, p, b, from)),
  )

  server.registerTool(
    'delete_branch',
    {
      description: `Delete a branch with its workspace, its copy of the DB and its preview. Refuses while the branch has commits that ${DEFAULT_BRANCH} does not have or uncommitted changes, unless discard_changes is true. Merged branches are deleted automatically ${MERGED_BRANCH_DAYS} days after their last merge if nothing changed on them since.`,
      inputSchema: {
        hob,
        branch: writableBranch,
        discard_changes: z.boolean().default(false).describe('Delete the branch even if that throws away work that is not merged'),
      },
      annotations: { destructiveHint: true },
    },
    async ({ hob: p, branch: b, discard_changes }) => {
      await deleteBranch({ host, workspaces, delivery, runtime, data }, p, b, { discard: discard_changes })
      return text(`Deleted ${b}`)
    },
  )

  server.registerTool(
    'list_branches',
    {
      description: 'List the branches of a hob with their latest commit, workspace state and app URL (the dashboard and routes of that branch).',
      inputSchema: { hob },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p }) => {
      const statuses = new Map(workspaces.list(p).map((w) => [w.branch, w.status]))
      return json(
        withAppUrls(p, await listBranches(host, p)).map((b) => ({ ...b, workspace: statuses.get(b.name) ?? 'none' })),
      )
    },
  )

  server.registerTool(
    'read_file',
    {
      description:
        'Read a text file on a branch, including uncommitted changes in its workspace (read-only credentials see committed files only). Returns the exact file content, suitable for edit_file. For clients that cannot check out the repository: in a local clone, read the file from your checkout instead. Current host guides are in /opt/hobwork/docs in the workspace (skill: /opt/hobwork/docs/SKILL.md; CLI: hobwork docs list|categories|search|retrieve|skill|version), not in the hob repository; old repo notes may be stale.',
      inputSchema: {
        hob,
        branch,
        path: filePath,
        offset: z.number().int().min(1).default(1).describe('First line to return, starting at 1'),
        limit: z.number().int().min(1).default(MAX_READ_LINES).describe('Number of lines to return'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, branch: b, path, offset, limit }) => {
      const file = await fileTools.read(p, b, path, access)
      if (file.binary) return text(`"${path}" is a binary file (${file.size} bytes)`)
      return text(formatReadResult(file.content, offset, limit))
    },
  )

  server.registerTool(
    'write_file',
    {
      description:
        'Create or overwrite a file in the branch workspace. Runs in the workspace VM and is slow: when you can check out the repository, edit the file in your local clone and push the branch instead. Parent directories are created as needed. Prefer edit_file for changes to existing files.',
      inputSchema: {
        hob,
        branch: writableBranch,
        path: filePath,
        content: z.string().describe('The complete new file content'),
      },
    },
    async ({ hob: p, branch: b, path, content }) => {
      const { created } = await fileTools.write(p, b, path, content)
      return text(`${created ? 'Created' : 'Updated'} ${path}`)
    },
  )

  server.registerTool(
    'edit_file',
    {
      description:
        'Replace an exact string in a file in the branch workspace. Runs in the workspace VM and is slow: when you can check out the repository, edit the file in your local clone and push the branch instead. old_string must match the file exactly (whitespace and indentation included) and must occur once, unless replace_all is set.',
      inputSchema: {
        hob,
        branch: writableBranch,
        path: filePath,
        old_string: z.string().describe('Exact text to replace'),
        new_string: z.string().describe('Replacement text'),
        replace_all: z.boolean().default(false).describe('Replace every occurrence instead of exactly one'),
      },
    },
    async ({ hob: p, branch: b, path, old_string, new_string, replace_all }) => {
      const { replacements } = await fileTools.edit(p, b, path, old_string, new_string, replace_all)
      return text(`Edited ${path} (${replacements} ${replacements === 1 ? 'replacement' : 'replacements'})`)
    },
  )

  server.registerTool(
    'delete_file',
    {
      description:
        'Delete a file in the branch workspace. When you can check out the repository, delete the file in your local clone and push the branch instead. Directories cannot be deleted directly; delete the files in them.',
      inputSchema: { hob, branch: writableBranch, path: filePath },
      annotations: { destructiveHint: true },
    },
    async ({ hob: p, branch: b, path }) => {
      await fileTools.remove(p, b, path)
      return text(`Deleted ${path}`)
    },
  )

  server.registerTool(
    'list_files',
    {
      description:
        'List files on a branch. When you can check out the repository, list your local clone instead; this reads the branch workspace. Recursive listings return files only and skip .git and node_modules; non-recursive listings also show directories with a trailing "/".',
      inputSchema: {
        hob,
        branch,
        path: z.string().default('.').describe('Directory relative to the hob root'),
        recursive: z.boolean().default(true),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, branch: b, path, recursive }) => {
      const { entries, truncated } = await fileTools.list(p, b, path, recursive, access)
      if (!entries.length) return text('(no files)')
      return text(entries.join('\n') + (truncated ? `\n[Listing cut at ${entries.length} entries. List a subdirectory.]` : ''))
    },
  )

  server.registerTool(
    'search',
    {
      description:
        'Search file contents on a branch with a regular expression (JavaScript syntax), line by line. When you can check out the repository, search your local clone (git grep, rg) instead; this searches the branch workspace remotely. Returns "path:line: text" for each matching line. Skips .git, node_modules, binary files and files over 1 MB.',
      inputSchema: {
        hob,
        branch,
        pattern: z.string().describe('Regular expression, e.g. "export default" or "fetch\\\\("'),
        path: z.string().default('.').describe('Directory or file to search, relative to the hob root'),
        glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts" or "src/**/*.tsx"'),
        ignore_case: z.boolean().default(false),
        max_results: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, branch: b, pattern, path, glob, ignore_case, max_results }) => {
      const result = await fileTools.search(
        p,
        b,
        { path, pattern, glob, ignoreCase: ignore_case, maxMatches: max_results },
        access,
      )
      if (!result.matches.length) return text(`No matches in ${result.filesSearched} files`)
      return text(
        result.matches.join('\n') +
          (result.truncated ? `\n[Stopped at ${max_results} matches. Narrow the search or raise max_results.]` : ''),
      )
    },
  )

  server.registerTool(
    'bash',
    {
      description:
        'Last resort: run a shell command in the branch workspace VM, with the branch checkout at /workspace as the working tree. Prefer a local git clone and push the branch: every call here is slow. Use it only when you cannot check out the repository and run commands locally (for example a client with no shell), or for what only the host has: the canonical builder for container and Wasm hobs (hobwork build, hobwork test) and the host docs (hobwork docs). It is the same VM and checkout as SSH and the file tools. Otherwise it does shell work of any kind: creating and editing files, searching, running scripts, pnpm install, pnpm typecheck, pnpm lint, pnpm test, and the hobwork CLI (hobwork status, diff, commit, merge, build, test, logs, invocations, sql, ha, docs). Current host guides are at /opt/hobwork/docs in the VM (skill: /opt/hobwork/docs/SKILL.md); hobwork docs list|categories|search|retrieve|skill|version reads them offline. Each call is a fresh shell: cwd picks the working directory, timeout_seconds defaults to 120 and maxes at 600, and steps in a sequence go in one command with &&. The VM starts on first use. Returns the exit code, stdout and stderr (long output is cut in the middle). For a persistent shell, add an SSH key with add_ssh_key.',
      inputSchema: {
        hob,
        branch: writableBranch,
        command: z.string().describe('Shell command line, e.g. "pnpm test"'),
        cwd: z.string().default('.').describe('Working directory relative to the hob root'),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(MAX_BASH_TIMEOUT_SECONDS)
          .default(DEFAULT_BASH_TIMEOUT_SECONDS),
      },
    },
    async ({ hob: p, branch: b, command, cwd, timeout_seconds }, extra) => {
      if (!workspaces.canStartVms) {
        throw new ProjectError(
          'This Hobwork host cannot run commands: no workspace VM backend is configured. Reading committed files and log still work',
        )
      }
      fileTools.assertWritable(b)
      const dir = relativePath(cwd) || '.'
      const vm = await workspaces.start(p, b)
      const session = workspaces.openSession(p, b, agent)
      const outcome = await runBash(vm, command, {
        cwd: dir,
        timeoutMs: timeout_seconds * 1000,
        signal: extra.signal,
        env: session.env,
      }).finally(() => session.close())
      workspaces.touch(p, b)
      return { ...text(outcome.text), isError: outcome.failed }
    },
  )

  server.registerTool(
    'commit',
    {
      description:
        'Last resort: commit all changes in the branch workspace (new, changed and deleted files) and push them to the branch. When you can check out the repository, commit and push from your local clone instead. You are recorded as the author.',
      inputSchema: {
        hob,
        branch: writableBranch,
        message: z.string().describe('Commit message: a short summary line, optionally followed by a blank line and details'),
      },
    },
    async ({ hob: p, branch: b, message }) => {
      await requireWritableBranch(p, b)
      const sha = await workspaces.commit(p, b, message, agent)
      return text(sha ? `Committed ${sha}` : 'Nothing to commit')
    },
  )

  server.registerTool(
    'diff',
    {
      description: `Show a unified diff for a branch. scope "uncommitted" shows workspace changes not yet committed; scope "branch" shows everything committed on the branch since it diverged from ${DEFAULT_BRANCH}, which is what a merge would apply.`,
      inputSchema: {
        hob,
        branch: writableBranch,
        scope: z.enum(['uncommitted', 'branch']).default('uncommitted'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, branch: b, scope }) => {
      let diff: string
      if (scope === 'branch') diff = await diffBranch(host, p, b)
      else {
        if (access.readOnly) {
          throw new ProjectError(`Read-only credentials cannot see uncommitted changes. Use scope "branch" for the committed ones`)
        }
        await requireWritableBranch(p, b)
        diff = await workspaces.diff(p, b)
      }
      return text(diff ? truncateMiddle(diff) : 'No changes')
    },
  )

  server.registerTool(
    'log',
    {
      description: 'Show recent commits on a branch, newest first.',
      inputSchema: {
        hob,
        ref: z.string().default(DEFAULT_BRANCH).describe('Branch or commit'),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ hob: p, ref, limit }) => json(await log(host, p, ref, limit)),
  )

  registerDeliveryTools(server, { host, delivery, agent })
  registerDocsTools(server)
  if (homeAssistant) {
    registerHomeAssistantTools(server, homeAssistant)
    registerBranchHaTools(server, { host, agent })
  }
  registerBranchBrowserTools(server, { host, agent })
  registerBrowserTools(server, { host, browser, runtime, secrets })
  registerRuntimeTools(server, { host, runtime, appOrigin, secrets, agent })
  registerHobViewTools(server, { host, agent, appOrigin, appsUrl })
  registerSecretTools(server, { host, secrets, agent, publicUrl })
  registerAiTools(server, { host, agent, ai })
  registerSshKeyTools(server, { host, agent, ssh })
  if (devices) registerDeviceTools(server, devices)

  return server
}
