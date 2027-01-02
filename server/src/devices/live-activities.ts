import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LiveActivityDelivery } from '../../../packages/sdk/src/live-activities.ts'
import type { Caller } from '../../../packages/sdk/src/people.ts'
import type { Host } from '../host.ts'
import { personOf } from '../people.ts'
import { getProject } from '../projects.ts'
import { liveActivitySize, MAX_PAYLOAD_BYTES, PayloadTooLarge, PushMayHaveArrived, type LiveActivityEvent, type PushSender } from './push/relay.ts'
import { DeviceError, type DeviceRegistry } from './registry.ts'
import { appPush, appStartToken, getDevice, hobAppName as appName, hobApps, setAppPush, setAppStartToken, setLiveActivityStartToken, type Device, type Push } from './store.ts'

export const CAPABILITY = 'liveActivities'
// iOS ends an activity 8 hours after it started. Restarting a quarter of an
// hour before leaves room for a push that is late or fails once.
export const LIMIT_MS = 8 * 60 * 60 * 1000
export const RESTART_AFTER_MS = LIMIT_MS - 15 * 60 * 1000
// Progress-only changes go by push at most this often, unless they moved by
// PROGRESS_STEP, to stay inside iOS's budget for Live Activity pushes.
export const PUSH_INTERVAL_MS = 5 * 60 * 1000
export const PROGRESS_STEP = 0.02
// Changes of numbers and times alone go at priority 10 at most this often, and
// at priority 5 in between. A countdown that is corrected every few seconds
// would otherwise use up the budget, and iOS then holds everything back.
export const URGENT_INTERVAL_MS = 60 * 1000
export const SOCKET_WAIT_MS = 10_000
// A press older than this is not run: what it was meant for is over.
const PRESS_KEPT_MS = 12 * 60 * 60 * 1000
// An app coming to the front asks for its cards' content again, at most this often.
export const REFRESH_INTERVAL_MS = 10_000
const ENDED_RETENTION_MS = 24 * 60 * 60 * 1000
const MAX_DATA_BYTES = 4096
// Base64 characters, about 1.8 KB of picture: a push holds 4 KB in all.
const MAX_IMAGE_CHARS = 2400
// How a JPEG and a PNG start in base64.
const IMAGE = /^(?:\/9j\/|iVBORw0KGgo)[A-Za-z0-9+/]*={0,2}$/
const MAX_PATH = 512
const KEY = /^[A-Za-z0-9_.:-]{1,64}$/
const PATH = /^\/[^\s#]*$/
const COLOR = /^#[0-9A-Fa-f]{6}$/
const SYMBOL = /^[a-z0-9.]{1,64}$/
const TOKEN = /^[A-Za-z0-9_-]{1,64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const PAST_LIMIT = ['restart', 'stillRunning'] as const
const CONTENT_FIELDS = [
  'title',
  'subtitle',
  'swatches',
  'icon',
  'image',
  'tint',
  'endsAt',
  'startedAt',
  'progress',
  'value',
  'valueLabel',
  'button',
  'secondButton',
  'countsUp',
  'open',
  'data',
  'staleAt',
  'relevance',
] as const
// Transport failures that push can make up for.
const TRANSPORT_ERRORS = new Set(['not_connected', 'disconnected', 'timeout'])
const SAMPLE_ID = '00000000-0000-0000-0000-000000000000'

type PastLimit = (typeof PAST_LIMIT)[number]

export type Button = { title: string; route: string; method?: string; body?: unknown; opensApp?: boolean }

// As the hob sent it, dates as ISO strings.
export type Content = {
  // When the hob asked for the card to leave the screen, kept while the end is owed.
  endDismissAt?: number
  title: string
  subtitle?: string
  swatches?: string[]
  icon?: string
  image?: string
  tint?: string
  endsAt?: string
  startedAt?: string
  progress?: number
  value?: string
  valueLabel?: string
  button?: Button
  secondButton?: Button
  countsUp?: boolean
  open?: string
  data?: unknown
  staleAt?: string
  relevance?: number
}

// What devices get: HobworkActivityAttributes.ContentState in the app.
export type DeviceState = {
  title: string
  subtitle?: string
  swatches?: string[]
  icon?: string
  image?: string
  tint?: string
  endsAt?: number
  startedAt?: number
  progress?: number
  value?: string
  valueLabel?: string
  button?: { title: string; opensApp?: true; id: string }
  secondButton?: { title: string; opensApp?: true; id: string }
  countsUp?: true
  open?: string
  stillRunning?: true
}

export type Scope = 'all' | { person: number } | { device: number }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bad(message: string): never {
  throw new DeviceError('bad_request', message)
}

function text(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > max) bad(`${name} must be a non-empty string of at most ${max} characters`)
  return value
}

function path(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > MAX_PATH || !PATH.test(value)) bad(`${name} must be a path starting with "/", at most ${MAX_PATH} characters`)
  return value
}

function date(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  if (Number.isNaN(ms)) bad(`${name} must be an ISO date-time, e.g. new Date(...).toISOString()`)
  return new Date(ms).toISOString()
}

function colors(value: unknown, name: string, max: number): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > max || !value.every((c) => typeof c === 'string' && COLOR.test(c))) {
    bad(`${name} must be a list of at most ${max} colors like "#3A7BD5"`)
  }
  return value as string[]
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '')
}

function parseButton(value: unknown): Button | undefined {
  if (value === undefined) return undefined
  if (!isObject(value)) bad('button must be an object with a title and a route')
  for (const name of Object.keys(value)) {
    if (!['title', 'route', 'method', 'body', 'opensApp'].includes(name)) bad(`button has no field ${name}`)
  }
  const { method, body, opensApp } = value
  if (method !== undefined && (typeof method !== 'string' || !METHODS.includes(method))) bad(`button.method must be one of ${METHODS.join(', ')}`)
  if (body !== undefined && method === 'GET') bad('A GET route takes no body')
  if (body !== undefined && jsonBytes(body) > MAX_DATA_BYTES) bad(`button.body must be at most ${MAX_DATA_BYTES} bytes as JSON`)
  if (opensApp !== undefined && typeof opensApp !== 'boolean') bad('button.opensApp must be true or false')
  const route = path(value.route, 'button.route')
  if (route === undefined) bad('button needs a route')
  return {
    title: text(value.title, 'button.title', 24) ?? bad('button needs a title'),
    route,
    ...(method !== undefined ? { method } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(opensApp ? { opensApp } : {}),
  }
}

function flag(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') bad(`${name} must be true or false`)
  return value
}

export function parseContent(input: Record<string, unknown>): Content {
  const { progress, relevance, data } = input
  if (progress !== undefined && (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1)) {
    bad('progress must be a number from 0 to 1')
  }
  if (relevance !== undefined && (typeof relevance !== 'number' || !Number.isFinite(relevance) || relevance < 0)) {
    bad('relevance must be a number of 0 or more')
  }
  if (data !== undefined && jsonBytes(data) > MAX_DATA_BYTES) bad(`data must be at most ${MAX_DATA_BYTES} bytes as JSON`)
  if (input.icon !== undefined && (typeof input.icon !== 'string' || !SYMBOL.test(input.icon))) bad('icon must be an SF Symbols name, e.g. "flame"')
  if (input.image !== undefined && (typeof input.image !== 'string' || input.image.length > MAX_IMAGE_CHARS || !IMAGE.test(input.image))) {
    bad(`image must be a JPEG or PNG as base64, at most ${MAX_IMAGE_CHARS} characters`)
  }
  if (input.tint !== undefined && (typeof input.tint !== 'string' || !COLOR.test(input.tint))) bad('tint must be a color like "#3A7BD5"')
  const fields: Content = {
    title: text(input.title, 'title', 64) ?? bad('title must be a non-empty string of at most 64 characters'),
    subtitle: text(input.subtitle, 'subtitle', 120),
    swatches: colors(input.swatches, 'swatches', 4),
    icon: input.icon as string | undefined,
    image: input.image as string | undefined,
    tint: input.tint as string | undefined,
    endsAt: date(input.endsAt, 'endsAt'),
    startedAt: date(input.startedAt, 'startedAt'),
    progress: progress as number | undefined,
    value: text(input.value, 'value', 16),
    valueLabel: text(input.valueLabel, 'valueLabel', 32),
    button: parseButton(input.button),
    secondButton: parseButton(input.secondButton),
    countsUp: flag(input.countsUp, 'countsUp'),
    open: path(input.open, 'open'),
    data,
    staleAt: date(input.staleAt, 'staleAt'),
    relevance: relevance as number | undefined,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Content
}

function onlyContent(input: Record<string, unknown>, extra: string[]) {
  for (const name of Object.keys(input)) {
    if (!(CONTENT_FIELDS as readonly string[]).includes(name) && !extra.includes(name)) bad(`A Live Activity has no field ${name}`)
  }
}

export type ParsedStart = { key: string; content: Content; pastLimit: PastLimit; devices: 'all' | 'lastActive' }

export function parseStart(args: unknown, options: { person?: boolean } = {}): ParsedStart {
  if (!isObject(args)) bad('The Live Activity must be an object with an id and a title')
  onlyContent(args, ['id', 'pastLimit', 'devices'])
  const { id, pastLimit, devices, ...content } = args
  if (typeof id !== 'string' || !KEY.test(id)) bad('id must be letters, digits and "-_.:", at most 64')
  if (pastLimit !== undefined && !(PAST_LIMIT as readonly unknown[]).includes(pastLimit)) bad('pastLimit must be "restart" or "stillRunning"')
  if (devices !== undefined && (!options.person || (devices !== 'all' && devices !== 'lastActive'))) {
    bad(options.person ? 'devices must be "all" or "lastActive"' : 'devices only works with ctx.person(id).liveActivities')
  }
  return {
    key: id,
    content: parseContent(content),
    pastLimit: (pastLimit as PastLimit | undefined) ?? 'restart',
    devices: (devices as 'all' | 'lastActive' | undefined) ?? 'all',
  }
}

// Changes merge into the content; null removes a field.
export function applyChanges(content: Content, changes: unknown): Content {
  if (!isObject(changes)) bad('The changes must be an object')
  onlyContent(changes, [])
  const merged: Record<string, unknown> = { ...content }
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete merged[name]
    else if (value !== undefined) merged[name] = value
  }
  return parseContent(merged)
}

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000)

// What a press of the button would do. A device sends this back with a press,
// so one made offline does not run what the button has become since.
function buttonId(button: Button, content: Content): string {
  const sent = button.method === 'GET' ? undefined : (button.body ?? content.data)
  return createHash('sha256')
    .update(JSON.stringify([button.title, button.method ?? 'POST', button.route, sent ?? null]))
    .digest('base64url')
    .slice(0, 12)
}

function shownButton(button: Button, content: Content) {
  return { title: button.title, ...(button.opensApp ? { opensApp: true as const } : {}), id: buttonId(button, content) }
}

export function deviceState(content: Content, stillRunning: boolean): DeviceState {
  const { title, subtitle, swatches, icon, image, tint, endsAt, startedAt, progress, value, valueLabel, button, secondButton, countsUp, open } = content
  return {
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(swatches?.length ? { swatches } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(tint !== undefined ? { tint } : {}),
    ...(endsAt !== undefined ? { endsAt: seconds(endsAt) } : {}),
    ...(startedAt !== undefined ? { startedAt: seconds(startedAt) } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(valueLabel !== undefined ? { valueLabel } : {}),
    ...(button ? { button: shownButton(button, content) } : {}),
    ...(secondButton ? { secondButton: shownButton(secondButton, content) } : {}),
    ...(countsUp ? { countsUp: true as const } : {}),
    ...(open !== undefined ? { open } : {}),
    ...(stillRunning ? { stillRunning: true as const } : {}),
  }
}

// A push that starts an activity carries its content twice, which leaves no
// room for the picture: it follows as an update.
function withoutImage({ image: _, ...state }: DeviceState): DeviceState {
  return state
}

// A change of anything but progress shows at once; progress can wait.
function onlyProgressChanged(before: DeviceState, after: DeviceState): boolean {
  const { progress: _a, ...restBefore } = before
  const { progress: _b, ...restAfter } = after
  return JSON.stringify(restBefore) === JSON.stringify(restAfter)
}

// Only progress, the times, or the digits in the second line or the value
// differ: the card says the same thing with newer numbers.
function onlyNumbersChanged(before: DeviceState, after: DeviceState): boolean {
  const words = ({ progress: _p, startedAt: _s, endsAt: _e, subtitle, value, ...rest }: DeviceState) =>
    JSON.stringify({ ...rest, subtitle: subtitle?.replace(/\d+/g, '0'), value: value?.replace(/\d+/g, '0') })
  return words(before) === words(after)
}

// Store

const iso = (ms: number) => new Date(ms).toISOString()

export type ActivityRow = {
  id: string
  projectId: number
  project: string
  key: string
  content: Content
  pastLimit: PastLimit
  revision: number
  endedAt: string | null
}

// ending: the hob ended it and the device has not been told yet, so the end is
// still owed and is sent again.
export type DeviceRowState = 'starting' | 'active' | 'ending' | 'dismissed' | 'ended'

export type DeviceRow = {
  activityId: string
  deviceId: number
  state: DeviceRowState
  activity: string | null
  token: string | null
  startedAt: number
  sentRevision: number
  sentAt: number | null
  sentState: DeviceState | null
  stillRunning: boolean
  // The hob whose own app runs the card, null for the Hobwork app.
  app: string | null
}

const SELECT_ACTIVITY = 'SELECT a.*, p.name AS project FROM live_activities a JOIN projects p ON p.id = a.project_id'

function toActivity(row: Record<string, unknown>): ActivityRow {
  return {
    id: String(row.id),
    projectId: Number(row.project_id),
    project: String(row.project),
    key: String(row.key),
    content: JSON.parse(String(row.content)) as Content,
    pastLimit: String(row.past_limit) as PastLimit,
    revision: Number(row.revision),
    endedAt: row.ended_at === null ? null : String(row.ended_at),
  }
}

function toDeviceRow(row: Record<string, unknown>): DeviceRow {
  return {
    activityId: String(row.activity_id),
    deviceId: Number(row.device_id),
    state: String(row.state) as DeviceRowState,
    activity: row.activity === null ? null : String(row.activity),
    token: row.token === null ? null : String(row.token),
    startedAt: Date.parse(String(row.started_at)),
    sentRevision: Number(row.sent_revision),
    sentAt: row.sent_at === null ? null : Date.parse(String(row.sent_at)),
    sentState: row.sent_state === null ? null : (JSON.parse(String(row.sent_state)) as DeviceState),
    stillRunning: Number(row.still_running) === 1,
    app: row.app == null ? null : String(row.app),
  }
}

export function getActivity(db: DatabaseSync, id: string): ActivityRow | undefined {
  const row = db.prepare(`${SELECT_ACTIVITY} WHERE a.id = ?`).get(id)
  return row ? toActivity(row) : undefined
}

export function activityByKey(db: DatabaseSync, projectId: number, key: string): ActivityRow | undefined {
  const row = db.prepare(`${SELECT_ACTIVITY} WHERE a.project_id = ? AND a.key = ?`).get(projectId, key)
  return row ? toActivity(row) : undefined
}

// A start with a key that runs replaces its content; one whose activity ended
// is a new run, with a new ID, so reports about the old one cannot touch it.
function saveStart(db: DatabaseSync, projectId: number, parsed: ParsedStart, now: number): ActivityRow {
  const current = activityByKey(db, projectId, parsed.key)
  if (current && current.endedAt === null) {
    db.prepare('UPDATE live_activities SET content = ?, past_limit = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(
      JSON.stringify(parsed.content),
      parsed.pastLimit,
      iso(now),
      current.id,
    )
    return getActivity(db, current.id)!
  }
  if (current) db.prepare('DELETE FROM live_activities WHERE id = ?').run(current.id)
  const id = randomUUID()
  db.prepare(
    `INSERT INTO live_activities (id, project_id, key, content, past_limit, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, projectId, parsed.key, JSON.stringify(parsed.content), parsed.pastLimit, iso(now), iso(now))
  return getActivity(db, id)!
}

function saveContent(db: DatabaseSync, id: string, content: Content, now: number): ActivityRow {
  db.prepare('UPDATE live_activities SET content = ?, revision = revision + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(content), iso(now), id)
  return getActivity(db, id)!
}

export function deviceRows(db: DatabaseSync, activityId: string): DeviceRow[] {
  return db.prepare('SELECT * FROM live_activity_devices WHERE activity_id = ? ORDER BY device_id').all(activityId).map(toDeviceRow)
}

function deviceRow(db: DatabaseSync, activityId: string, deviceId: number): DeviceRow | undefined {
  const row = db.prepare('SELECT * FROM live_activity_devices WHERE activity_id = ? AND device_id = ?').get(activityId, deviceId)
  return row ? toDeviceRow(row) : undefined
}

// The device was sent a start: the activity there is new.
function recordStart(db: DatabaseSync, row: ActivityRow, deviceId: number, app: string | null, state: DeviceState, activity: string | null, now: number) {
  db.prepare(
    `INSERT INTO live_activity_devices (activity_id, device_id, state, activity, token, started_at, sent_revision, sent_at, sent_state, still_running, app)
     VALUES (?1, ?2, 'starting', ?3, NULL, ?4, ?5, ?4, ?6, 0, ?7)
     ON CONFLICT (activity_id, device_id) DO UPDATE SET state = 'starting', activity = excluded.activity, token = NULL,
       started_at = excluded.started_at, sent_revision = excluded.sent_revision, sent_at = excluded.sent_at,
       sent_state = excluded.sent_state, still_running = 0, app = excluded.app`,
  ).run(row.id, deviceId, activity, iso(now), row.revision, JSON.stringify(state), app)
}

// Puts a device's row back as it was before a start that failed.
function restoreRow(db: DatabaseSync, row: DeviceRow) {
  db.prepare(
    `UPDATE live_activity_devices SET state = ?, activity = ?, token = ?, started_at = ?, sent_revision = ?, sent_at = ?, sent_state = ?,
       still_running = ?, app = ? WHERE activity_id = ? AND device_id = ?`,
  ).run(
    row.state,
    row.activity,
    row.token,
    iso(row.startedAt),
    row.sentRevision,
    row.sentAt === null ? null : iso(row.sentAt),
    row.sentState === null ? null : JSON.stringify(row.sentState),
    row.stillRunning ? 1 : 0,
    row.app,
    row.activityId,
    row.deviceId,
  )
}

function recordSent(db: DatabaseSync, activityId: string, deviceId: number, revision: number, state: DeviceState, now: number) {
  db.prepare('UPDATE live_activity_devices SET sent_revision = ?, sent_at = ?, sent_state = ? WHERE activity_id = ? AND device_id = ?').run(
    revision,
    iso(now),
    JSON.stringify(state),
    activityId,
    deviceId,
  )
}

function setDeviceState(db: DatabaseSync, activityId: string, deviceId: number, state: DeviceRowState) {
  db.prepare('UPDATE live_activity_devices SET state = ? WHERE activity_id = ? AND device_id = ?').run(state, activityId, deviceId)
}

function forgetDeviceRow(db: DatabaseSync, activityId: string, deviceId: number) {
  db.prepare('DELETE FROM live_activity_devices WHERE activity_id = ? AND device_id = ?').run(activityId, deviceId)
}

const LIVE: DeviceRowState[] = ['starting', 'active']
// The states a card may still be on screen in.
const SHOWN: DeviceRowState[] = [...LIVE, 'ending']
// iOS has removed a card this long after its start, so an end still owed is dropped.
const END_GIVE_UP_MS = 12 * 60 * 60 * 1000
// How long Apple keeps trying to deliver a start push.
const START_TTL_S = 60 * 60

// Sending

// A push that may have arrived. Sending the card another way could show it twice.
class MayHaveArrived extends DeviceError {}

// How a card reached a device, and the hob app when it was not the Hobwork app.
type Sent = { delivery: 'app' | 'push' | 'queued'; app?: string }

export type LiveActivitiesDeps = {
  host: Host
  registry: DeviceRegistry
  relay?: PushSender
  now: () => number
  findReachable: (name: string) => Device
  personDevices: (id: number) => Device[] | undefined
  reachable: (device: Device | undefined) => device is Device
  projectLog: (project: string, level: 'info' | 'warn', message: string) => void
  invokeRoute?: (project: string, request: { method: string; path: string; body?: unknown }, caller: Caller) => Promise<number>
  socketWaitMs?: number
}

export type LiveActivities = ReturnType<typeof createLiveActivities>

export function createLiveActivities(deps: LiveActivitiesDeps) {
  const { host, registry, relay, now } = deps
  const db = host.db
  const socketWaitMs = deps.socketWaitMs ?? SOCKET_WAIT_MS
  // ActivityKit ignores a push whose timestamp is not newer than the last one
  // it applied, and an update and an end can leave within the same second.
  let lastTimestamp = 0

  function timestamp(): number {
    lastTimestamp = Math.max(Math.floor(now() / 1000), lastTimestamp + 1)
    return lastTimestamp
  }

  function projectId(project: string): number {
    const row = getProject(host, project)
    if (!row) bad(`Hob "${project}" does not exist`)
    return row.id
  }

  // The hob's own app can show its cards, with the relay's ID of its start token.
  function hobAppStarter(device: Device, hob: string): { push: Push; token: string } | undefined {
    if (!relay) return undefined
    const push = appPush(db, device.id, hob)
    const token = appStartToken(db, device.id, hob)
    return push && token ? { push, token } : undefined
  }

  const hobwork = (device: Device) => device.capabilities.includes(CAPABILITY)

  // hob left out means any of its apps will do.
  function allows(device: Device, hob?: string): boolean {
    if (device.platform !== 'ios') return false
    return hobwork(device) || (hob === undefined ? hobApps(db, device.id) : [hob]).some((app) => hobAppStarter(device, app))
  }

  function requireAllowed(device: Device, hob?: string): Device {
    if (!allows(device, hob)) {
      throw new DeviceError(
        'unsupported',
        `${device.name} does not allow Live Activities. Live Activities need the Hobwork app on an iPhone or iPad, with Live Activities turned on for Hobwork in its settings`,
      )
    }
    return device
  }

  function personTargets(person: number, which: 'all' | 'lastActive', hob: string): Device[] {
    const owned = deps.personDevices(person)
    if (!owned) throw new DeviceError('unknown_person', `No person with ID ${JSON.stringify(person)}. ctx.people() lists them`)
    const usable = owned.filter((d) => allows(d, hob))
    if (!usable.length) throw new DeviceError('unreachable', `Person ${person} has no device that allows Live Activities`)
    return which === 'lastActive' ? usable.slice(0, 1) : usable
  }

  function inScope(scope: Scope, deviceId: number): boolean {
    if (scope === 'all') return true
    const device = getDevice(db, deviceId)
    if (!deps.reachable(device)) return false
    return 'device' in scope ? device.id === scope.device : device.userId === scope.person
  }

  // Checked before anything is sent, so every activity that is accepted can
  // also go by push.
  function checkSize(project: string, content: Content) {
    const state = deviceState(content, true)
    const size = (event: LiveActivityEvent, sent: DeviceState) =>
      liveActivitySize({
        activity: 'A'.repeat(22),
        event,
        priority: 10,
        timestamp: Math.floor(now() / 1000),
        staleDate: content.staleAt === undefined ? undefined : seconds(content.staleAt),
        dismissalDate: Math.floor(now() / 1000),
        relevanceScore: content.relevance,
        expiresAt: 0,
        payload: { hob: project, id: SAMPLE_ID, state: sent },
      })
    const bytes = Math.max(size('start', withoutImage(state)), size('update', state))
    if (bytes > MAX_PAYLOAD_BYTES) {
      throw new DeviceError('too_large', `The Live Activity is ${bytes} bytes as a push, and Apple allows ${MAX_PAYLOAD_BYTES}. Shorten its text`)
    }
  }

  function socketArgs(row: ActivityRow, state: DeviceState) {
    return {
      id: row.id,
      state,
      ...(row.content.staleAt !== undefined ? { staleAt: seconds(row.content.staleAt) } : {}),
      ...(row.content.relevance !== undefined ? { relevance: row.content.relevance } : {}),
    }
  }

  async function overSocket(device: Device, method: string, args: unknown): Promise<{ sent: true; value: unknown } | { sent: false; reason?: string }> {
    if (!registry.connected(device.id)) return { sent: false }
    try {
      return { sent: true, value: await registry.call(device.id, CAPABILITY, method, args, socketWaitMs) }
    } catch (err) {
      if (err instanceof DeviceError && TRANSPORT_ERRORS.has(err.code)) return { sent: false, reason: err.message }
      throw err
    }
  }

  // Sends one Live Activity push with the grant of the app it is for: a hob's
  // own app (app), or the Hobwork app (null).
  async function push(
    device: Device,
    row: ActivityRow,
    app: string | null,
    options: { event: LiveActivityEvent; token: string; state: DeviceState; priority: 5 | 10; dismissalDate?: number; ttlS: number },
  ): Promise<void> {
    const who = app === null ? device.name : `the ${appName(app)} on ${device.name}`
    if (!relay) throw new DeviceError('unreachable', `${device.name} is not connected, and this Hobwork host does not send push notifications`)
    const grant = app === null ? device.push : appPush(db, device.id, app)
    if (!grant) throw new DeviceError('unreachable', `${who} is not connected, and it has not registered for push notifications`)
    let result
    try {
      result = await relay.sendLiveActivity(grant, {
        activity: options.token,
        event: options.event,
        priority: options.priority,
        timestamp: timestamp(),
        ...(row.content.staleAt !== undefined ? { staleDate: seconds(row.content.staleAt) } : {}),
        ...(options.dismissalDate !== undefined ? { dismissalDate: options.dismissalDate } : {}),
        ...(row.content.relevance !== undefined ? { relevanceScore: row.content.relevance } : {}),
        expiresAt: Math.floor(now() / 1000) + options.ttlS,
        payload: { hob: row.project, id: row.id, state: options.state },
      })
    } catch (err) {
      if (err instanceof PayloadTooLarge) throw new DeviceError('too_large', err.message)
      if (err instanceof PushMayHaveArrived) throw new MayHaveArrived('push_failed', `No answer from the push relay for ${who}, so the push may or may not have arrived: ${err.message}`)
      throw new DeviceError('push_failed', `Could not reach the push relay for ${who}: ${(err as Error).message}`)
    }
    if (result.ok) return
    if (result.unknown) throw new MayHaveArrived('push_failed', `The Live Activity push for ${who} may or may not have arrived: ${result.reason}`)
    if (result.gone) {
      if (app === null) {
        db.prepare('UPDATE devices SET push_grant = NULL, push_key = NULL WHERE id = ?').run(device.id)
        setLiveActivityStartToken(db, device.id, null)
      } else setAppPush(db, device.id, app, null)
    } else if (result.activityGone) {
      if (options.event !== 'start') {
        db.prepare('UPDATE live_activity_devices SET token = NULL WHERE activity_id = ? AND device_id = ? AND token = ?').run(row.id, device.id, options.token)
      } else if (app === null) setLiveActivityStartToken(db, device.id, null)
      else setAppStartToken(db, device.id, app, null)
    }
    throw new DeviceError('push_failed', `The push relay refused the Live Activity push for ${who}: ${result.reason}`)
  }

  // Ends the card another app on the device still shows, before a new one of
  // the same activity starts elsewhere, so there are never two.
  async function retire(device: Device, row: ActivityRow, previous: DeviceRow): Promise<void> {
    const state = deviceState(row.content, previous.stillRunning)
    const at = Math.floor(now() / 1000)
    try {
      if (previous.app === null && (await overSocket(device, 'end', { id: row.id, state, dismissAt: at })).sent) return
      if (previous.token) await push(device, row, previous.app, { event: 'end', token: previous.token, state, priority: 10, dismissalDate: at, ttlS: 12 * 60 * 60 })
    } catch (err) {
      deps.projectLog(row.project, 'warn', `Ending the old Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`)
    }
  }

  // A push that starts the card: recorded first, since the app may report the
  // activity before the call returns, and recorded as behind when there is a
  // picture, so the app's token report sends it.
  async function startByPush(device: Device, row: ActivityRow, app: string | null, token: string, state: DeviceState): Promise<void> {
    const started = withoutImage(state)
    recordStart(db, row, device.id, app, started, null, now())
    if (state.image !== undefined) recordSent(db, row.id, device.id, row.revision - 1, started, now())
    await push(device, row, app, { event: 'start', token, state: started, priority: 10, ttlS: START_TTL_S })
  }

  // A new activity on the device. It starts in the hob's own app when that can
  // take it (app null asks for the Hobwork app), else in the Hobwork app: by
  // its socket when it is open, else by a push-to-start push.
  async function startOn(device: Device, row: ActivityRow, app: string | null = row.project): Promise<Sent> {
    const previous = deviceRow(db, row.id, device.id)
    const state = deviceState(row.content, false)
    try {
      const hobApp = app === null ? undefined : hobAppStarter(device, app)
      if (app !== null && hobApp) {
        try {
          await startByPush(device, row, app, hobApp.token, state)
          return { delivery: 'push', app }
        } catch (err) {
          if (!hobwork(device) || err instanceof MayHaveArrived || (err instanceof DeviceError && err.code === 'too_large')) throw err
          deps.projectLog(
            row.project,
            'warn',
            `Live Activity ${JSON.stringify(row.key)} did not start in the ${appName(app)} on ${device.name}, so the Hobwork app gets it: ${(err as Error).message}`,
          )
        }
      }
      recordStart(db, row, device.id, null, state, null, now())
      const socket = await overSocket(device, 'start', { hob: row.project, ...socketArgs(row, state) })
      if (socket.sent) {
        const activity = isObject(socket.value) && typeof socket.value.activity === 'string' ? socket.value.activity : null
        if (activity) db.prepare('UPDATE live_activity_devices SET activity = ? WHERE activity_id = ? AND device_id = ? AND activity IS NULL').run(activity, row.id, device.id)
        return { delivery: 'app' }
      }
      const offline = socket.reason ? `${device.name} did not answer (${socket.reason})` : `${device.name} is not connected`
      const startToken = getDevice(db, device.id)?.liveActivityStartToken
      if (!startToken) {
        throw new DeviceError('unreachable', `${offline}, and its app has not allowed starting Live Activities while it is closed. Opening the Hobwork app on it once fixes that`)
      }
      await startByPush(device, row, null, startToken, state)
      return { delivery: 'push' }
    } catch (err) {
      // A card that may be there stays 'starting', so it is not sent again, and
      // the app's report of its token makes it active.
      if (err instanceof MayHaveArrived) {
        // No sent time marks a start nothing answered for, see startExpired.
        db.prepare('UPDATE live_activity_devices SET sent_at = NULL WHERE activity_id = ? AND device_id = ?').run(row.id, device.id)
        throw err
      }
      if (previous) restoreRow(db, previous)
      else forgetDeviceRow(db, row.id, device.id)
      throw err
    }
  }

  // When each card on each device last got a priority 10 update.
  const urgentAt = new Map<string, number>()

  // The latest content to a device that shows the activity. force skips the
  // wait for progress-only changes. again resends what was sent before, which
  // goes at once. A hob app has no socket.
  async function updateOn(device: Device, row: ActivityRow, current: DeviceRow, force = false, again = false): Promise<Sent> {
    const state = deviceState(row.content, current.stillRunning)
    const app = current.app ?? undefined
    if (current.app === null) {
      const socket = await overSocket(device, 'update', socketArgs(row, state))
      if (socket.sent) {
        const missing = isObject(socket.value) && socket.value.updated === false
        // With no such card after an unclear start, nothing was sent, and no sent
        // time is what lets it start again (see startExpired).
        if (!missing || current.sentAt !== null) recordSent(db, row.id, device.id, row.revision, state, now())
        if (missing && current.state === 'active') setDeviceState(db, row.id, device.id, 'ended')
        return { delivery: 'app' }
      }
    }
    if (!current.token) return { delivery: 'queued', app }
    const minor = !again && current.sentState !== null && onlyProgressChanged(current.sentState, state)
    if (minor && !force && current.sentAt !== null && now() - current.sentAt < PUSH_INTERVAL_MS) {
      if (Math.abs((state.progress ?? 0) - (current.sentState?.progress ?? 0)) < PROGRESS_STEP) return { delivery: 'queued', app }
    }
    const card = `${row.id}:${device.id}`
    const routine = !again && current.sentState !== null && onlyNumbersChanged(current.sentState, state) && now() - (urgentAt.get(card) ?? -Infinity) < URGENT_INTERVAL_MS
    const priority = minor || routine ? 5 : 10
    await push(device, row, current.app, { event: 'update', token: current.token, state, priority, ttlS: 60 * 60 })
    if (priority === 10) urgentAt.set(card, now())
    recordSent(db, row.id, device.id, row.revision, state, now())
    return { delivery: 'push', app }
  }

  // Marked ended only once the end went out. A failure leaves it ending.
  async function endOn(device: Device, row: ActivityRow, current: DeviceRow, dismissAt: number | undefined): Promise<Sent> {
    const state = deviceState(row.content, current.stillRunning)
    const app = current.app ?? undefined
    setDeviceState(db, row.id, device.id, 'ending')
    // Only if the app has not reported it dismissed or ended meanwhile.
    const done = () => db.prepare("UPDATE live_activity_devices SET state = 'ended' WHERE activity_id = ? AND device_id = ? AND state = 'ending'").run(row.id, device.id)
    if (current.app === null) {
      const socket = await overSocket(device, 'end', { id: row.id, state, ...(dismissAt !== undefined ? { dismissAt } : {}) })
      if (socket.sent) {
        recordSent(db, row.id, device.id, row.revision, state, now())
        done()
        return { delivery: 'app' }
      }
    }
    // Ended once the app reports the token (stateEvent).
    if (!current.token) {
      done()
      return { delivery: 'queued', app }
    }
    await push(device, row, current.app, { event: 'end', token: current.token, state, priority: 10, dismissalDate: dismissAt, ttlS: 12 * 60 * 60 })
    recordSent(db, row.id, device.id, row.revision, state, now())
    done()
    return { delivery: 'push', app }
  }

  async function each(rows: { device: Device; run: () => Promise<Sent> }[]): Promise<LiveActivityDelivery[]> {
    return Promise.all(
      rows.map(async ({ device, run }): Promise<LiveActivityDelivery> => {
        try {
          const { delivery, app } = await run()
          return { device: device.name, delivery, ...(app !== undefined ? { hobApp: app } : {}) }
        } catch (err) {
          const error = err instanceof DeviceError ? err : new DeviceError('device_error', (err as Error).message)
          return { device: device.name, error: { code: error.code, message: error.message } }
        }
      }),
    )
  }

  // A start with no clear answer, still not heard of after Apple has dropped the
  // push, so there is no card and there will be none. An accepted start stays:
  // its card may be on screen with an app that never woke to report it.
  function startExpired(row: DeviceRow): boolean {
    return row.state === 'starting' && row.sentAt === null && !row.token && !row.activity && now() - row.startedAt > START_TTL_S * 1000
  }

  async function startFor(project: string, parsed: ParsedStart, targets: Device[]): Promise<{ id: string; devices: LiveActivityDelivery[] }> {
    const id = projectId(project)
    checkSize(project, parsed.content)
    const row = saveStart(db, id, parsed, now())
    const results = await each(
      targets.map((device) => {
        const current = deviceRow(db, row.id, device.id)
        if (current?.state === 'dismissed') {
          return {
            device,
            run: () => Promise.reject(new DeviceError('dismissed', `${device.name} dismissed this Live Activity, so it is not shown there again until it ends`)),
          }
        }
        if (current?.state === 'ending') return { device, run: () => startOver(device, row, current) }
        if (current && LIVE.includes(current.state) && !startExpired(current)) return { device, run: () => updateOn(device, row, current, true) }
        return { device, run: () => startOn(device, row) }
      }),
    )
    return { id: row.key, devices: results }
  }

  // A new start where an end is still owed: a new card, and the old one ended
  // when a push made the new one (the app does it itself otherwise).
  async function startOver(device: Device, row: ActivityRow, old: DeviceRow): Promise<Sent> {
    const sent = await startOn(device, row)
    if (sent.delivery === 'push' && old.token) {
      const state = deviceState(row.content, false)
      await push(device, row, old.app, { event: 'end', token: old.token, state, priority: 10, dismissalDate: Math.floor(now() / 1000), ttlS: 12 * 60 * 60 }).catch(
        (err: unknown) => deps.projectLog(row.project, 'warn', `Ending the old Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`),
      )
    }
    return sent
  }

  // The activity is over once no device may still show it.
  function finishIfDone(activityId: string) {
    if (deviceRows(db, activityId).some((d) => SHOWN.includes(d.state))) return
    db.prepare('UPDATE live_activities SET ended_at = ?, updated_at = ? WHERE id = ? AND ended_at IS NULL').run(iso(now()), iso(now()), activityId)
  }

  function byKey(project: string, key: unknown): ActivityRow | undefined {
    if (typeof key !== 'string' || !KEY.test(key)) bad('The Live Activity ID must be letters, digits and "-_.:", at most 64')
    const row = activityByKey(db, projectId(project), key)
    return row && row.endedAt === null ? row : undefined
  }

  function liveRows(row: ActivityRow, scope: Scope, states = LIVE): { device: Device; current: DeviceRow }[] {
    return deviceRows(db, row.id)
      .filter((d) => states.includes(d.state) && inScope(scope, d.deviceId))
      .map((d) => ({ device: getDevice(db, d.deviceId), current: d }))
      .filter((d): d is { device: Device; current: DeviceRow } => deps.reachable(d.device))
  }

  async function update(project: string, key: unknown, changes: unknown, scope: Scope) {
    const current = byKey(project, key)
    if (!current) return { updated: false, devices: [] }
    const content = applyChanges(current.content, changes)
    checkSize(project, content)
    const targets = liveRows(current, scope)
    if (!targets.length) return { updated: false, devices: [] }
    const row = saveContent(db, current.id, content, now())
    // A hob told a start is on its way only updates, so an expired one starts here.
    const devices = await each(targets.map(({ device, current }) => ({ device, run: () => (startExpired(current) ? startOn(device, row) : updateOn(device, row, current)) })))
    return { updated: true, devices }
  }

  function parseEnd(options: unknown): { changes?: unknown; dismissAt?: number } {
    if (options === undefined || options === null) return {}
    if (!isObject(options)) bad('The options must be an object')
    for (const name of Object.keys(options)) if (!['content', 'dismissAt'].includes(name)) bad(`end takes content and dismissAt, not ${name}`)
    let dismissAt: number | undefined
    if (options.dismissAt !== undefined) {
      if (options.dismissAt === 'now') dismissAt = Math.floor(now() / 1000)
      else {
        const at = typeof options.dismissAt === 'string' ? Date.parse(options.dismissAt) : NaN
        if (Number.isNaN(at)) bad('dismissAt must be "now" or an ISO date-time')
        if (at > now() + 4 * 60 * 60 * 1000) bad('dismissAt must be within 4 hours: iOS removes ended Live Activities after that')
        dismissAt = Math.floor(Math.max(at, now()) / 1000)
      }
    }
    return { ...(options.content !== undefined ? { changes: options.content } : {}), ...(dismissAt !== undefined ? { dismissAt } : {}) }
  }

  async function end(project: string, key: unknown, options: unknown, scope: Scope) {
    let row = byKey(project, key)
    if (!row) return { ended: false, devices: [] }
    const { changes, dismissAt } = parseEnd(options)
    if (changes !== undefined) {
      const content = applyChanges(row.content, changes)
      checkSize(project, content)
      row = saveContent(db, row.id, content, now())
    }
    // Kept for an end that has to be sent again.
    if (dismissAt !== undefined) row = saveContent(db, row.id, { ...row.content, endDismissAt: dismissAt }, now())
    const targets = liveRows(row, scope, SHOWN)
    const ended = row
    const devices = await each(targets.map(({ device, current }) => ({ device, run: () => endOn(device, ended, current, dismissAt ?? ended.content.endDismissAt) })))
    finishIfDone(row.id)
    return { ended: targets.length > 0, devices }
  }

  // The bridge's start from a page in the app: the app starts the activity
  // itself, so this only records it and answers what to show.
  // from is the hob app the page is in, undefined for the Hobwork app.
  function startHere(project: string, device: Device, args: unknown, from?: string) {
    if (from === undefined) requireAllowed(device)
    const parsed = parseStart(args)
    checkSize(project, parsed.content)
    const row = saveStart(db, projectId(project), parsed, now())
    const state = deviceState(row.content, false)
    const app = from ?? null
    const previous = deviceRow(db, row.id, device.id)
    recordStart(db, row, device.id, app, state, null, now())
    if (previous && SHOWN.includes(previous.state) && previous.app !== app) void retire(device, row, previous)
    return { id: row.key, activity: { hob: project, ...socketArgs(row, state) } }
  }

  // Events from the app

  function callerOf(device: Device): Caller {
    return {
      person: personOf(db, { id: device.userId, name: device.owner, email: device.ownerEmail }),
      device: { name: device.name, platform: device.platform },
    }
  }

  // The app reports activities it runs, their push tokens, and when the
  // person dismissed one or iOS ended it.
  async function stateEvent(device: Device, data: Record<string, unknown>, from?: string): Promise<void> {
    const { id, activity, state, token } = data
    if (typeof id !== 'string' || !UUID.test(id) || typeof activity !== 'string' || !activity || activity.length > 128) return
    if (token !== undefined && (typeof token !== 'string' || !TOKEN.test(token))) return
    const current = deviceRow(db, id, device.id)
    const row = getActivity(db, id)
    // Only the app that runs the card says what happens to it.
    if (!current || !row || current.app !== (from ?? null)) return
    if (state === 'active') {
      if (current.activity !== null && current.activity !== activity) return
      db.prepare('UPDATE live_activity_devices SET activity = ?, token = coalesce(?, token) WHERE activity_id = ? AND device_id = ?').run(
        activity,
        token ?? null,
        id,
        device.id,
      )
      const next = deviceRow(db, id, device.id)!
      if ((current.state === 'ended' || current.state === 'ending') && next.token) {
        await endOn(device, row, next, row.content.endDismissAt).catch((err: unknown) =>
          deps.projectLog(row.project, 'warn', `Ending Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`),
        )
        finishIfDone(id)
        return
      }
      if (current.state === 'starting') setDeviceState(db, id, device.id, 'active')
      // The app came to the front: iOS may have dropped an update Apple accepted.
      const again = data.refresh === true && current.state === 'active' && (next.sentAt === null || now() - next.sentAt >= REFRESH_INTERVAL_MS)
      if ((row.revision > next.sentRevision || again) && next.token) {
        await updateOn(device, row, { ...next, state: 'active' }, true, again).catch((err: unknown) =>
          deps.projectLog(row.project, 'warn', `Updating Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`),
        )
      }
      return
    }
    if (state !== 'dismissed' && state !== 'ended') return
    if (current.activity !== activity) return
    if (current.state === 'dismissed') return
    setDeviceState(db, id, device.id, state)
    if (current.state === 'ending') finishIfDone(id)
  }

  function startTokenEvent(device: Device, data: Record<string, unknown>, from?: string) {
    const { token } = data
    if (token !== null && (typeof token !== 'string' || !TOKEN.test(token))) return
    if (from === undefined) setLiveActivityStartToken(db, device.id, token)
    else setAppStartToken(db, device.id, from, token)
  }

  // False for a press this device already sent.
  function takePress(deviceId: number, press: string): boolean {
    db.prepare('DELETE FROM live_activity_presses WHERE seen_at < ?').run(now() - 2 * PRESS_KEPT_MS)
    return db.prepare('INSERT OR IGNORE INTO live_activity_presses (device_id, press, seen_at) VALUES (?, ?, ?)').run(deviceId, press, now()).changes > 0
  }

  // The button: runs its route like a notification action. Resolves once the
  // route started, since iOS gives the intent a few seconds.
  function actionEvent(device: Device, data: Record<string, unknown>) {
    const { id, which } = data
    if (typeof id !== 'string' || !UUID.test(id)) return
    const current = deviceRow(db, id, device.id)
    const row = getActivity(db, id)
    const second = which === 'second'
    const button = second ? row?.content.secondButton : row?.content.button
    if (!current || !row || !button) return
    // A press waits on a device that is offline and can arrive more than once.
    const { press, at, button: pressed } = data
    if (typeof pressed === 'string' && pressed !== buttonId(button, row.content)) {
      deps.projectLog(row.project, 'info', `${device.name}: a press on Live Activity ${JSON.stringify(row.key)} was dropped, since the button has changed`)
      return
    }
    if (typeof at === 'number' && now() - at * 1000 > PRESS_KEPT_MS) return
    if (typeof press === 'string' && UUID.test(press) && !takePress(device.id, press)) return
    const request = {
      method: button.method ?? 'POST',
      path: button.route,
      ...(button.method === 'GET'
        ? {}
        : { body: button.body ?? { activityId: row.key, ...(row.content.data !== undefined ? { data: row.content.data } : {}) } }),
    }
    const what = `${device.name}: button "${button.title}" on Live Activity ${JSON.stringify(row.key)}: ${request.method} ${request.path}`
    if (!deps.invokeRoute) {
      deps.projectLog(row.project, 'warn', `${what} could not run, since this Hobwork host runs no handlers`)
      return
    }
    deps
      .invokeRoute(row.project, request, callerOf(device))
      .then((status) => {
        if (status >= 400) deps.projectLog(row.project, 'warn', `${what} answered ${status}`)
      })
      .catch((err: unknown) => deps.projectLog(row.project, 'warn', `${what} failed: ${(err as Error).message}`))
  }

  // An end that did not go out: again on the next tick, then every few minutes.
  const endRetried = new Map<string, number>()
  async function retryEnds(at: number): Promise<void> {
    const rows = db.prepare("SELECT * FROM live_activity_devices WHERE state = 'ending'").all().map(toDeviceRow)
    for (const current of rows) {
      const row = getActivity(db, current.activityId)
      const device = getDevice(db, current.deviceId)
      if (!row) continue
      const key = `${current.activityId}:${current.deviceId}`
      if (at - current.startedAt >= END_GIVE_UP_MS) {
        setDeviceState(db, row.id, current.deviceId, 'ended')
        endRetried.delete(key)
        finishIfDone(row.id)
        continue
      }
      if (!deps.reachable(device) || at - (endRetried.get(key) ?? -PUSH_INTERVAL_MS) < PUSH_INTERVAL_MS) continue
      endRetried.set(key, at)
      try {
        await endOn(device, row, current, row.content.endDismissAt)
        endRetried.delete(key)
        finishIfDone(row.id)
      } catch (err) {
        deps.projectLog(row.project, 'warn', `Ending Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`)
      }
    }
  }

  // Every minute: activities near iOS's 8 hour limit restart or switch to
  // "Still running", and progress held back for the push budget goes out.
  async function tick(): Promise<void> {
    const at = now()
    db.prepare('DELETE FROM live_activities WHERE ended_at IS NOT NULL AND ended_at <= ?').run(iso(at - ENDED_RETENTION_MS))
    await retryEnds(at)
    const rows = db
      .prepare(
        `SELECT d.* FROM live_activity_devices d JOIN live_activities a ON a.id = d.activity_id
         WHERE a.ended_at IS NULL AND d.state IN ('starting', 'active')`,
      )
      .all()
      .map(toDeviceRow)
    for (const current of rows) {
      const row = getActivity(db, current.activityId)
      const device = getDevice(db, current.deviceId)
      if (!row || !deps.reachable(device)) continue
      try {
        if (!current.stillRunning && at - current.startedAt >= RESTART_AFTER_MS) await pastLimit(device, row, current)
        else if (row.revision > current.sentRevision && current.token && (current.sentAt === null || at - current.sentAt >= PUSH_INTERVAL_MS)) {
          await updateOn(device, row, current, true)
        }
      } catch (err) {
        deps.projectLog(row.project, 'warn', `Live Activity ${JSON.stringify(row.key)} on ${device.name}: ${(err as Error).message}`)
      }
    }
  }

  async function pastLimit(device: Device, row: ActivityRow, current: DeviceRow): Promise<void> {
    // It restarts in the app that runs it.
    const canRestart =
      registry.connected(device.id) || Boolean(relay && device.push && device.liveActivityStartToken) || Boolean(current.app && hobAppStarter(device, current.app))
    // The new activity starts before the old one ends, so a failed start
    // leaves the old one to show "Still running". The app ends an activity
    // with the same ID itself when it starts one.
    if (row.pastLimit === 'restart' && canRestart) {
      const endOld = async () => {
        if (!current.token) return
        const state = deviceState(row.content, false)
        await push(device, row, current.app, { event: 'end', token: current.token, state, priority: 10, dismissalDate: Math.floor(now() / 1000), ttlS: 12 * 60 * 60 }).catch(
          (err: unknown) => deps.projectLog(row.project, 'warn', `Ending the old Live Activity ${JSON.stringify(row.key)} on ${device.name} failed: ${(err as Error).message}`),
        )
      }
      let started: Sent | undefined
      try {
        started = await startOn(device, row, current.app)
      } catch (err) {
        if (err instanceof MayHaveArrived) {
          deps.projectLog(row.project, 'warn', `Restarting Live Activity ${JSON.stringify(row.key)} on ${device.name} before iOS's 8 hour limit: ${err.message}. No other start is sent, so there are not two new cards`)
          // The new card's start has replaced the old one's token here, so this
          // is the last chance to end it.
          await endOld()
          return
        }
        deps.projectLog(row.project, 'warn', `Restarting Live Activity ${JSON.stringify(row.key)} on ${device.name} before iOS's 8 hour limit failed: ${(err as Error).message}. It shows "Still running" instead`)
      }
      if (started) {
        if (started.delivery === 'push') await endOld()
        return
      }
    }
    db.prepare('UPDATE live_activity_devices SET still_running = 1 WHERE activity_id = ? AND device_id = ?').run(row.id, device.id)
    await updateOn(device, row, { ...current, stillRunning: true }, true)
  }

  function forDevice(deviceName: string): Scope {
    return { device: requireAllowed(deps.findReachable(deviceName)).id }
  }

  return {
    async startOnDevice(project: string, deviceName: string, args: unknown) {
      const device = requireAllowed(deps.findReachable(deviceName), project)
      return startFor(project, parseStart(args), [device])
    },
    async startForPerson(project: string, person: number, args: unknown) {
      const parsed = parseStart(args, { person: true })
      return startFor(project, parsed, personTargets(person, parsed.devices, project))
    },
    update: (project: string, key: unknown, changes: unknown, scope: Scope) => update(project, key, changes, scope),
    end: (project: string, key: unknown, options: unknown, scope: Scope) => end(project, key, options, scope),
    forDevice,
    forPerson(person: number): Scope {
      if (!deps.personDevices(person)) throw new DeviceError('unknown_person', `No person with ID ${JSON.stringify(person)}. ctx.people() lists them`)
      return { person }
    },
    startHere,
    stateEvent,
    startTokenEvent,
    actionEvent,
    tick,
  }
}
