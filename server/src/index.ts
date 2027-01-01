import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openRouterCatalog } from './ai/catalog.ts'
import { createAiGateway } from './ai/gateway.ts'
import { createApp } from './app.ts'
import { DEV_SESSION_PATH } from './auth/routes.ts'
import { deleteDevSessions } from './auth/sessions.ts'
import { publishChange } from './changes.ts'
import { createBrowserService } from './browser/service.ts'
import { loadBrowserSettings } from './browser/settings.ts'
import { sweepStaleDisplays } from './browser/sweep.ts'
import { createAppOrigins } from './apps/origins.ts'
import { createBackups } from './backup/backups.ts'
import { loadConfig } from './config.ts'
import { openHostDb } from './db.ts'
import { migrationVmBackend } from './data/migration-vm.ts'
import { createProjectData } from './data/project-data.ts'
import { createWorkspaceEnvironment } from './data/workspace-environment.ts'
import { createDelivery } from './delivery.ts'
import { branchFileReader } from './files.ts'
import { createDevices } from './devices/devices.ts'
import { createWebPush, loadWebPushKey } from './devices/push/web-push.ts'
import { loadPushKeys } from './devices/push/keys.ts'
import { createRelayPush } from './devices/push/relay.ts'
import { listPeople } from './people.ts'
import { pipelineVmBackend, workspaceVmBackend, type GuestVmOptions } from './guest-vm.ts'
import { vmPipelineBackend } from './pipeline/vm-backend.ts'
import { combinePipelineBackends } from './pipeline/backend.ts'
import { createPodmanBuildBackend } from './pipeline/podman-backend.ts'
import { createContainerRuntimeBackend } from './container/runtime-backend.ts'
import { createWasmRuntimeBackend } from './runtime/wasm-backend.ts'
import { Podman } from './container/podman.ts'
import { createWorkspaceBuildService } from './workspace-build.ts'
import { createHomeAssistant } from './homeassistant/client.ts'
import { backfillHaEvents, backfillHaServices } from './homeassistant/services.ts'
import { createHomeAssistantSettings } from './homeassistant/settings.ts'
import { createTriggerRegistry } from './homeassistant/triggers.ts'
import { repoPath, type Host } from './host.ts'
import { startHousekeeping } from './housekeeping.ts'
import { recoverInterruptedMerges } from './merge-queue.ts'
import { failInterruptedRuns } from './pipeline/runner.ts'
import { installHooks, listProjects } from './projects.ts'
import { applyPlatformSetup } from './platform-setup.ts'
import { homeAssistantClientLogger, triggerRegistryLogger } from './runtime/homeassistant.ts'
import { callRoute, jsonBody } from './runtime/http.ts'
import { runUploadTriggers } from './runtime/uploads.ts'
import { createRuntime } from './runtime/runtime.ts'
import { budgetedSandboxFactory, loadMemoryOvercommit, overcommittedScheduler } from './sandbox/budget.ts'
import { configureGuestCpu, guestCpu } from './sandbox/cpu-quota.ts'
import { createGondolinSandbox } from './sandbox/gondolin.ts'
import { createVmScheduler } from './sandbox/scheduler.ts'
import { imageDir, imageExists } from './sandbox/image.ts'
import { checkIsolation } from './sandbox/isolation.ts'
import { memoryMergeNotice } from './sandbox/memory-merge.ts'
import { createOomKiller, hostAvailableMb, loadOomHeadroom } from './sandbox/oom.ts'
import { createSecretStore, loadSecretKey } from './secrets.ts'
import { exportLegacyLogs } from './runtime/logs.ts'
import { recordCrash } from './runtime/crash.ts'
import { createSshGateway, loadHostKey } from './ssh/gateway.ts'
import { createStorageUsage } from './storage.ts'
import { createWorkspaceApi } from './workspace-api.ts'
import { createWorkspaceManager, type InteractiveWorkspaceVm, type WorkspaceManager } from './workspaces.ts'

const config = loadConfig()
const devSession = config.devSession ? { token: randomBytes(32).toString('base64url') } : undefined
configureGuestCpu(config.guestCpus)
// A monitor only: Node still prints the error and exits as before.
process.on('uncaughtExceptionMonitor', (error) => recordCrash(config.dataDir, error))
const host: Host = { db: openHostDb(join(config.dataDir, 'hobwork.db')), dataDir: config.dataDir, publicUrl: config.publicUrl }
if (devSession) deleteDevSessions(host.db)
exportLegacyLogs(host)

// Keeps hooks and the platform package setup current in repos created by an older host version.
for (const project of listProjects(host)) {
  installHooks(repoPath(host, project.name))
  await applyPlatformSetup(host, project.name)
}

const secretKey = loadSecretKey(config.dataDir, config.secretKey)
const secrets = createSecretStore(host, secretKey)
const browserSettings = loadBrowserSettings(config.dataDir)
// Xvfb servers a killed host or a crashed browser left behind hold their
// display numbers for the life of the unit, so the browser would run out of
// them. This frees what this host started before it starts anything.
await sweepStaleDisplays({ log: (message) => console.log(message) })
const browser = createBrowserService({
  settings: browserSettings,
  log: (level, message) => (level === 'warn' ? console.warn(message) : console.log(message)),
  onChange: (project) => publishChange(host.db, { kind: 'browser', project }),
})
const homeAssistantSettings = createHomeAssistantSettings({ db: host.db, key: secretKey, env: config.homeAssistant })
const data = createProjectData(host)
const aiConfig = { models: config.aiModels, catalog: openRouterCatalog() }
const ai = createAiGateway(host, aiConfig)
const devices = createDevices({
  host,
  ...(config.push ? { relay: createRelayPush({ url: config.push.relayUrl, keys: loadPushKeys(config.push.keyDir) }) } : {}),
  ...(config.push ? { webPush: createWebPush({ key: loadWebPushKey(config.push.keyDir), subject: config.publicUrl }) } : {}),
  appOrigin: (project) => appOrigins.origin({ project }),
  allowlist: config.allowlist,
  publicUrl: config.publicUrl,
  triggers: async (project) => (await runtime.config(project)).config.triggers,
  invokeTrigger: (project, name, payload) => runtime.invoke(project, { kind: 'trigger', name, manual: false, payload }),
  invokeRoute: async (project, request, caller) => {
    const origin = appOrigins.origin({ project }) ?? config.publicUrl
    const outcome = await callRoute(runtime, project, { ...request, url: `${origin}/api${request.path}`, caller })
    if (!outcome.ok) throw new Error(`${outcome.error.name}: ${outcome.error.message} (invocation ${outcome.invocationId})`)
    return outcome.response.status
  },
  hasApp: async (project) => {
    const build = await runtime.storedBuild(project)
    return build !== undefined && existsSync(join(build, 'index.html'))
  },
  callRoute: async (project, request, caller) => {
    const origin = appOrigins.origin({ project }) ?? config.publicUrl
    const outcome = await callRoute(runtime, project, { ...request, url: `${origin}/api${request.path}`, caller })
    if (!outcome.ok) throw new Error(`${outcome.error.name}: ${outcome.error.message} (invocation ${outcome.invocationId})`)
    return { status: outcome.response.status, body: jsonBody(outcome.response) }
  },
  declarations: async (project) => (await runtime.config(project)).config,
  uploaded: (project, done, caller) => runUploadTriggers(runtime, project, undefined, done, caller),
})
const appOrigins = createAppOrigins(config.appsUrl)
const homeAssistant = createHomeAssistant({
  connection: () => homeAssistantSettings.connection(),
  logger: homeAssistantClientLogger(host, () =>
    listProjects(host).map((p) => p.name).filter((name) => triggers.active(name).length > 0)),
})

checkIsolation()
const image = imageDir()
const vmScheduler = createVmScheduler({
  ...config.vmBudget,
  lastUsedAt: ({ project, branch }) =>
    branch === undefined ? 0 : Date.parse(workspaces.get(project, branch)?.lastUsedAt ?? '') || 0,
  reclaim: async ({ kind, project, branch }) =>
    kind === 'workspace' ? branch !== undefined && (await workspaces.stopIfIdle(project, branch)) : runtime.retireIfIdle(project),
})
const memoryOvercommit = loadMemoryOvercommit()
const containerScheduler = overcommittedScheduler(vmScheduler, memoryOvercommit)
const memoryHeadroomMb = loadOomHeadroom()
const oomKiller = createOomKiller({
  availableMb: () => hostAvailableMb(),
  headroomMb: memoryHeadroomMb,
  log: (message) => console.warn(message),
  // A workspace VM comes back with its next command, but only the workspace
  // manager closes its branch DB and marks it stopped.
  stop: async (victim) => {
    try {
      if (victim.kind === 'workspace' && victim.branch !== undefined) await workspaces.stop(victim.project, victim.branch)
      else await victim.stop()
      return true
    } catch (err) {
      console.error(`Could not stop the ${victim.kind} VM of ${victim.project} to free memory`, err)
      return false
    }
  },
})
const vmOptions: GuestVmOptions | undefined = imageExists(image)
  ? {
      image,
      createSandbox: budgetedSandboxFactory(
        (options) => createGondolinSandbox({ ...options, privateEgress: config.privateEgress }),
        vmScheduler,
        memoryOvercommit,
        oomKiller,
      ),
      log: (message) => console.warn(message),
      readBranchFile: branchFileReader(host),
      workspaceEnvironment: createWorkspaceEnvironment(host, { data, secrets, homeAssistant, devices, ai }),
    }
  : undefined
if (vmOptions) {
  console.log(`guest image: ${image}`)
  const mergeNotice = memoryMergeNotice()
  if (mergeNotice) console.warn(mergeNotice)
  if (memoryHeadroomMb === 0) {
    console.log('Stopping VMs to free memory is off (HOBWORK_VM_MEMORY_HEADROOM_MB=0).')
  } else if (hostAvailableMb() === undefined) {
    console.log('This host cannot say how much memory it has free, so VMs are never stopped to free some. Only Linux can.')
  } else {
    console.log(`Stopping the least important VM when the host has less than ${memoryHeadroomMb}MB free.`)
    oomKiller.start()
  }
} else {
  console.warn(`No guest image at ${image}, so bash, merge and handlers are unavailable. Build it with images/build.sh or set HOBWORK_IMAGE_DIR.`)
}
const pipelineVms = vmOptions && pipelineVmBackend(vmOptions)
const podman = new Podman(undefined, { cgroup: { guest: guestCpu() } })
const podmanBackend = createPodmanBuildBackend({ podman, scheduler: containerScheduler })
const pipelineBackend = combinePipelineBackends({
  ...(pipelineVms ? { vm: vmPipelineBackend(pipelineVms.start) } : {}),
  container: podmanBackend,
  wasm: podmanBackend,
})
const containerBackend = createContainerRuntimeBackend({
  podman,
  privateEgress: config.privateEgress,
  scheduler: containerScheduler,
})
const wasmBackend = createWasmRuntimeBackend({ privateEgress: config.privateEgress, scheduler: containerScheduler })
void podman
  .ensureAvailable()
  .then((info) => console.log(`rootless Podman${info.version ? ` ${info.version}` : ''} is available for container and Wasm hobs`))
  .catch((err: unknown) => console.warn(`Container and Wasm hobs and builds need rootless Podman: ${(err as Error).message}`))
data.useMigrationVm(vmOptions && migrationVmBackend(vmOptions))

const workspaces: WorkspaceManager<InteractiveWorkspaceVm> = createWorkspaceManager<InteractiveWorkspaceVm>(host, {
  startVm:
    vmOptions &&
    workspaceVmBackend(
      vmOptions,
      (workspace) => workspaceApi(workspace),
      (workspace, token) => workspaces.sessionAgent(workspace.project, workspace.branch, token) !== undefined,
    ),
  idleTimeoutMs: config.workspaceIdleTimeoutMs,
})
workspaces.resetStatuses()
failInterruptedRuns(host)
recoverInterruptedMerges(host)

const triggers = createTriggerRegistry({
  ha: homeAssistant,
  invoke: async (project, name, variables) => {
    await runtime.invoke(project, { kind: 'trigger', name, manual: false, payload: variables })
  },
  logger: triggerRegistryLogger(host),
})
const runtime = createRuntime(host, {
  createSandbox: vmOptions?.createSandbox,
  image: vmOptions?.image,
  buildBackend: pipelineBackend,
  runtimeBackends: { container: containerBackend, wasm: wasmBackend },
  removeImage: (ref) => containerBackend.removeImage(ref),
  revert: (request) => delivery.restore(request),
  triggers,
  homeAssistant,
  devices,
  browser,
  people: () => listPeople(host.db, config.allowlist),
  data,
  secrets,
  ai,
})
const delivery = createDelivery(host, {
  workspaces,
  pipeline: { backend: pipelineBackend, migrationDryRun: data.migrationDryRun },
  deploy: runtime.deploy,
})
const workspaceBuild = createWorkspaceBuildService({ host, workspaces, backend: podmanBackend })
const workspaceApi = createWorkspaceApi({
  host,
  workspaces,
  delivery,
  runtime,
  appOrigin: appOrigins.origin,
  build: workspaceBuild,
})
await backfillHaServices(host)
await backfillHaEvents(host)
homeAssistant.start()
await runtime.start()
delivery.resume()
const housekeeping = startHousekeeping(host, { runtime, branches: { workspaces, delivery, runtime, data } })
const storage = createStorageUsage(host)
void storage.measureAll(listProjects(host))

if (!devSession && !config.allowlist.everyone && !config.allowlist.emails.length && !config.allowlist.subjects.length) {
  console.warn('HOBWORK_ALLOWED_USERS is empty, so nobody can sign in to the web UI.')
} else if (!devSession && !config.oidc) {
  console.warn(
    'HOBWORK_OIDC_ISSUER is not set, so people sign in with passkeys only. Enroll the first one with "pnpm --filter @hobwork/server sign-in-link <email>".',
  )
}

const backups = config.backup && createBackups(host, config.backup)
if (backups) backups.schedule()
else console.warn('HOBWORK_BACKUP_S3_BUCKET is not set, so nothing is backed up.')

if (new URL(config.publicUrl).hostname === 'localhost') {
  console.warn(
    `Hob apps at ${config.appsUrl} are a different site from ${config.publicUrl}, so they cannot sign in inside the Hobwork UI. Use HOBWORK_PUBLIC_URL=http://hobwork.localhost:${config.port} instead.`,
  )
}

const server = createApp(host, {
  workspaces,
  delivery,
  homeAssistant,
  homeAssistantSettings,
  browser,
  runtime,
  data,
  secrets,
  storage,
  backups,
  devices,
  ai: aiConfig,
  sshPort: config.sshPort,
  web: {
    publicUrl: config.publicUrl,
    appsUrl: config.appsUrl,
    allowlist: config.allowlist,
    oidc: config.oidc,
    ...(devSession ? { devSession } : {}),
    webDist: config.webDist,
    appleAppId: config.appleAppId,
    ...(config.hobAppIdPrefix ? { hobAppIdPrefix: config.hobAppIdPrefix } : {}),
    hobAppTestflight: config.hobAppTestflight,
    trustedProxies: config.trustedProxies,
    privateEgress: config.privateEgress,
  },
})

server.listen(config.port, config.host, () => {
  console.log(`hobwork host listening on http://${config.host}:${config.port}`)
  if (devSession) {
    console.log(`Local dev sign-in: ${config.publicUrl}${DEV_SESSION_PATH}?token=${devSession.token}`)
    console.log('Open that link in this computer\'s browser while the host is running to sign in as Local developer.')
  }
})

const sshPort = config.sshPort
const ssh = sshPort === undefined ? undefined : createSshGateway({ host, workspaces, hostKey: loadHostKey(config.dataDir) })
ssh?.listen(sshPort, config.host, () => {
  console.log(`SSH gateway listening on ${config.host}:${sshPort}`)
})

async function shutdown() {
  // Answer the agents waiting on a merge before their calls die with the host.
  delivery.interrupt()
  homeAssistant.stop()
  devices.close()
  backups?.stop()
  housekeeping.stop()
  ssh?.close()
  await Promise.all([
    workspaces.stopAll(),
    pipelineVms?.stopAll(),
    podmanBackend.stopAll(),
    containerBackend.stopAll(),
    wasmBackend.stopAll(),
    runtime.stop(),
    browser.close(),
  ])
  await data.stop()
  server.close(() => {
    host.db.close()
    process.exit(0)
  })
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
