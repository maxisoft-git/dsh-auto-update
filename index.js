/**
 * dsh-auto-update — Host half.
 *
 * At Host startup (and on demand through `/auto-update` or the local
 * `/api/auto-update/run` route) this plugin asks the plugin market which
 * installed packages have a newer compatible release and applies them, one
 * operation at a time, through the market's public Update API v1:
 *
 *   GET  /dsh-market/api/v1/capabilities        -> market present? can it update?
 *   GET  /dsh-market/api/v1/updates/summary     -> installed vs latest, updatable only
 *   POST /dsh-market/api/v1/updates             -> { packageName } -> operationId
 *   GET  /dsh-market/api/v1/operations?id=...   -> queued/running/succeeded/failed
 *
 * The market owns the package operation itself (pnpm through the Desktop
 * shell, recovery point, version verification, hot refresh). This plugin only
 * decides *which* packages and *when*, which is the part DSH does not do on
 * its own: the market checks in the background but never installs by itself.
 *
 * Nothing here is a package manager of its own: without the market the plugin
 * is inert, and it never edits the profile's package.json directly.
 *
 * State lives in `$DSH_HOME/auto-update/state.json` so a host restart, an HMR
 * recomposition (the market reloads plugins after an update) and the status
 * route all read the same answer.
 *
 *   GET  /api/auto-update/status -> { version, config, state }
 *   POST /api/auto-update/run    <- { dryRun?: boolean }
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Stable cordis plugin name. */
export const name = 'auto-update'

/**
 * `webServer` carries the local routes and gives this Host its own origin, so
 * the market is reached over the same loopback HTTP surface its clients use.
 * A composition without a web server has no market to talk to either.
 */
export const inject = ['webServer']

/** Route paths owned by this plugin. */
const STATUS_ROUTE = '/api/auto-update/status'
const RUN_ROUTE = '/api/auto-update/run'

/** Market API root, relative to this Host's own origin. */
const MARKET_API = '/dsh-market/api/v1'

/** The market's own status route: says whether an update already owns the lane. */
const MARKET_STATUS = '/dsh-market/status'

/** Defaults; the bundle patch row carries the effective values. */
const DEFAULTS = {
  enabled: true,
  dryRun: false,
  delayMs: 25000,
  policy: 'minor',
  include: [],
  exclude: [],
  maxPerStart: 10,
  minIntervalMinutes: 0,
  checkTimeoutMs: 60000,
  operationTimeoutMs: 300000,
  pollIntervalMs: 1500,
  busyRetryMs: 10000,
  busyRetries: 3,
  quietWaitMinutes: 30,
  quietPollSeconds: 20,
}

/** Terminal operation states reported by the market. */
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'rolled-back'])

/** Largest body accepted on the local run route. */
const MAX_BODY_BYTES = 8 * 1024

/** The one run in flight; a second caller joins it instead of racing. */
let inFlight

/** Normalize one config value that must be a non-negative number. */
function count(value, fallback, minimum = 0) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback
  return Math.floor(parsed)
}

/** Normalize one config value that must be a list of package names. */
function names(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim()))]
}

/** Read the row config into the options every run uses. */
function normalizeConfig(config) {
  const raw = config ?? {}
  const policy = raw.policy === 'patch' || raw.policy === 'minor' || raw.policy === 'any' ? raw.policy : DEFAULTS.policy
  return {
    enabled: raw.enabled !== false,
    dryRun: raw.dryRun === true,
    delayMs: count(raw.delayMs, DEFAULTS.delayMs),
    policy,
    include: names(raw.include),
    exclude: names(raw.exclude),
    maxPerStart: count(raw.maxPerStart, DEFAULTS.maxPerStart, 1),
    minIntervalMinutes: count(raw.minIntervalMinutes, DEFAULTS.minIntervalMinutes),
    checkTimeoutMs: count(raw.checkTimeoutMs, DEFAULTS.checkTimeoutMs, 1000),
    operationTimeoutMs: count(raw.operationTimeoutMs, DEFAULTS.operationTimeoutMs, 5000),
    pollIntervalMs: count(raw.pollIntervalMs, DEFAULTS.pollIntervalMs, 250),
    busyRetryMs: count(raw.busyRetryMs, DEFAULTS.busyRetryMs, 500),
    busyRetries: count(raw.busyRetries, DEFAULTS.busyRetries),
    quietWaitMinutes: count(raw.quietWaitMinutes, DEFAULTS.quietWaitMinutes),
    quietPollSeconds: Math.max(5, count(raw.quietPollSeconds, DEFAULTS.quietPollSeconds)),
  }
}

/** Directory that holds this plugin's own state. */
function stateDirectory() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'auto-update')
}

/** Absolute path of the status record. */
function stateFile() {
  return join(stateDirectory(), 'state.json')
}

/** Read the last recorded run, tolerating a missing or damaged file. */
function readState() {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Replace the status record atomically, so a reader never sees half of it. */
function writeState(next) {
  const file = stateFile()
  const temporary = `${file}.${String(process.pid)}.tmp`
  const payload = `${JSON.stringify(next, null, 2)}\n`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(temporary, payload, 'utf8')
  renameSync(temporary, file)
}

/** Report through the Host logger when one is composed. */
function report(ctx, message, level = 'info') {
  const logger = ctx.logger
  if (logger !== undefined && typeof logger[level] === 'function') {
    logger[level](`[auto-update] ${message}`)
    return
  }
  const line = `[dsh-auto-update] ${message}`
  if (level === 'warn' || level === 'error') console.warn(line)
  else console.log(line)
}

/** Wait without keeping the process alive on its own. */
function sleep(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

/** Parse `major.minor.patch[-prerelease][+build]`; undefined when it is not one. */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Compare two prerelease identifier lists per semver precedence. */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  // A release outranks any prerelease of the same version.
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference < 0 ? -1 : 1
      continue
    }
    if (aNumeric) return -1
    if (bNumeric) return 1
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

/** Full semver precedence comparison; unparseable versions sort equal. */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

/**
 * Whether `target` is a newer release the configured policy accepts.
 * `patch` keeps major.minor, `minor` keeps major, `any` takes whatever the
 * market offers as compatible with this DSH.
 */
function withinPolicy(installed, target, policy) {
  const current = parseVersion(installed)
  const next = parseVersion(target)
  if (current === undefined || next === undefined) return false
  if (compareVersions(target, installed) <= 0) return false
  if (policy === 'any') return true
  if (policy === 'patch') return next.major === current.major && next.minor === current.minor
  return next.major === current.major
}

// ---------------------------------------------------------------------------
// Market HTTP client
// ---------------------------------------------------------------------------

/** This Host's own origin, or undefined before the listener is bound. */
function originOf(ctx) {
  try {
    return ctx.webServer.getOrigin()
  } catch {
    return undefined
  }
}

/** One JSON request against the local market API. */
async function requestJson(url, options, timeoutMs) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options?.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let body
  try {
    body = text === '' ? undefined : JSON.parse(text)
  } catch {
    body = undefined
  }
  return { status: response.status, body, text }
}

/** Read market capabilities; undefined when the market is not composed here. */
async function capabilitiesOf(origin, options) {
  const answer = await requestJson(`${origin}${MARKET_API}/capabilities`, { method: 'GET' }, options.checkTimeoutMs)
  if (answer.status === 404) return { present: false, answer }
  if (answer.status !== 200) return { present: true, answer, error: answer.text.slice(0, 300) }
  return { present: true, answer, capabilities: answer.body }
}

/** Read the updatable list; retried once because the first boot check can be slow. */
async function summaryOf(origin, options) {
  let last
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await requestJson(`${origin}${MARKET_API}/updates/summary`, { method: 'GET' }, options.checkTimeoutMs)
    if (last.status === 200 && Array.isArray(last.body?.packages)) return last
    if (last.status < 500) return last
    await sleep(3000)
  }
  return last
}

/** Decide which offered packages this run may touch. */
function candidatesOf(packages, options) {
  const include = new Set(options.include)
  const exclude = new Set(options.exclude)
  const chosen = []
  for (const entry of packages) {
    if (entry === null || typeof entry !== 'object') continue
    const { name: packageName, source, installedVersion, latestVersion } = entry
    if (typeof packageName !== 'string' || packageName === '') continue
    if (source !== 'npm') continue
    if (exclude.has(packageName)) continue
    if (include.size > 0 && !include.has(packageName)) continue
    if (!withinPolicy(installedVersion, latestVersion, options.policy)) continue
    chosen.push({ packageName, installedVersion, latestVersion })
  }
  // The market updates itself last: it is the process performing the others,
  // and its own hot reload must not interrupt them.
  chosen.sort((left, right) => {
    const leftMarket = left.packageName === 'dshmarket' ? 1 : 0
    const rightMarket = right.packageName === 'dshmarket' ? 1 : 0
    if (leftMarket !== rightMarket) return leftMarket - rightMarket
    return left.packageName.localeCompare(right.packageName)
  })
  return chosen.slice(0, options.maxPerStart)
}

/** Short human line for one completed operation. */
function describeOperation(operation) {
  const installed = operation?.installedVersion ?? '?'
  const before = operation?.beforeVersion ?? '?'
  if (operation?.state === 'succeeded') {
    const notes = []
    if (operation?.outcome?.refreshRequired === true) notes.push('refresh required')
    if (operation?.outcome?.restartRequired === true) notes.push('restart required')
    return `${String(operation?.packageName)} ${String(before)} -> ${String(installed)}${notes.length === 0 ? '' : ` (${notes.join(', ')})`}`
  }
  const failure = operation?.failure
  const code = typeof failure?.code === 'string' ? failure.code : String(operation?.state ?? 'unknown')
  const message = typeof failure?.message === 'string' ? `: ${failure.message}` : ''
  return `${String(operation?.packageName)} ${String(before)} -> ${String(installed)} failed (${code}${message})`
}

/** Codes the market uses for "an agent is running a turn; nothing was changed". */
const BUSY_CODES = new Set(['AGENTS_RUNNING', 'AGENT_BARRIER_LOST', 'OPERATION_BUSY'])

/**
 * What the market says about the lane and the agents right now.
 * @param origin - Host origin.
 * @param options - Normalized options.
 */
async function marketState(origin, options) {
  const answer = await requestJson(`${origin}${MARKET_STATUS}`, { method: 'GET' }, options.checkTimeoutMs)
  if (answer.status !== 200 || answer.body === null || typeof answer.body !== 'object') return null
  const agents = Array.isArray(answer.body.runningAgents) ? answer.body.runningAgents : []
  return {
    agents,
    busy: answer.body.busy === true,
    drainActive: answer.body.drainActive === true,
  }
}

/**
 * Wait until no agent runs a turn and no market operation owns the lane.
 *
 * The market refuses an in-place update while an agent is mid-turn (plugin
 * files are swapped under it), and it reports a concurrent operation as a
 * failed `OPERATION_BUSY` rather than as an HTTP error. The same update a
 * second later is exactly what its own hot-refresh path does, so both cases
 * wait for a free market and retry.
 * @param origin - Host origin.
 * @param options - Normalized options.
 * @param deadline - Epoch ms after which the wait gives up.
 * @param ctx - Host context for logging (`null` from a route).
 */
async function waitForQuiet(origin, options, deadline, ctx) {
  let last = null
  for (;;) {
    await sleep(Math.min(options.quietPollSeconds * 1000, Math.max(0, deadline - Date.now())))
    const state = await marketState(origin, options)
    if (state === null) return false
    last = state
    if (state.agents.length === 0 && state.busy !== true && state.drainActive !== true) return true
    if (ctx !== null) {
      const agents = state.agents.length === 0 ? 'a package operation' : `${String(state.agents.length)} running agent(s)`
      report(ctx, `waiting for a quiet moment: ${agents}`)
    }
    if (Date.now() >= deadline) return false
  }
}

/** Start one market operation and wait for its terminal state. */
async function updateOne(origin, packageName, options, run, ctx) {
  const deadline = Date.now() + options.quietWaitMinutes * 60000
  let busy = 0
  for (;;) {
    const started = await requestJson(
      `${origin}${MARKET_API}/updates`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ packageName }) },
      options.checkTimeoutMs,
    )
    if (started.status === 202 || started.status === 200) {
      const operationId = started.body?.operation?.operationId ?? started.body?.operationId
      if (typeof operationId !== 'string' || operationId === '') {
        return { packageName, state: 'failed', failure: { code: 'NO_OPERATION', message: 'the market accepted the request without an operation id' } }
      }
      const operation = await awaitOperation(origin, operationId, options, run, ctx)
      const code = operation?.failure?.code
      if (operation?.state === 'failed' && BUSY_CODES.has(code)) {
        if (ctx !== null) report(ctx, `${String(packageName)}: the market is not free yet (${code}); waiting up to ${String(options.quietWaitMinutes)} min for a quiet moment`)
        if (Date.now() < deadline && await waitForQuiet(origin, options, deadline, ctx)) continue
        return { packageName, state: 'deferred', failure: operation.failure }
      }
      // The market holds a release until it has matured; the package stays
      // updatable, so this is a deferral rather than a failure.
      if (operation?.state === 'failed' && code === 'RELEASE_TOO_FRESH') {
        if (ctx !== null) report(ctx, `${String(packageName)}: the market still holds this release; kept for the next start`)
        return { packageName, state: 'deferred', failure: operation.failure }
      }
      return operation
    }
    const code = started.body?.failure?.code ?? started.body?.error
    const retryable = started.body?.failure?.retryable === true
    if ((started.status === 409 || started.status === 423) && retryable && busy < options.busyRetries) {
      busy += 1
      if (ctx !== null) report(ctx, `${packageName}: market busy (${String(code ?? started.status)}), retry ${String(busy)}/${String(options.busyRetries)}`)
      await sleep(options.busyRetryMs)
      continue
    }
    const failure = { code: typeof code === 'string' ? code : `HTTP_${String(started.status)}`, message: String(started.body?.error ?? started.text).slice(0, 300) }
    if (started.status === 409 || started.status === 423) {
      if (ctx !== null) report(ctx, `${packageName}: the market is busy; kept for the next start`)
      return { packageName, state: 'deferred', failure }
    }
    return { packageName, state: 'failed', failure }
  }
}

/** Poll one market operation until it settles or the deadline passes. */
async function awaitOperation(origin, operationId, options, run, ctx) {
  const deadline = Date.now() + options.operationTimeoutMs
  let lastState = 'queued'
  while (Date.now() < deadline) {
    await sleep(options.pollIntervalMs)
    const answer = await requestJson(
      `${origin}${MARKET_API}/operations?operationId=${encodeURIComponent(operationId)}`,
      { method: 'GET' },
      options.checkTimeoutMs,
    )
    const operation = answer.body?.operation
    if (operation === undefined) {
      if (answer.status === 404) return { operationId, state: 'failed', failure: { code: 'OPERATION_LOST', message: 'the market no longer holds this operation' } }
      continue
    }
    if (typeof operation.state === 'string' && operation.state !== lastState) {
      lastState = operation.state
      run.onProgress?.(operation)
    }
    if (TERMINAL_STATES.has(operation.state)) return operation
  }
  return { operationId, state: 'failed', failure: { code: 'TIMEOUT', message: `no terminal state within ${String(options.operationTimeoutMs)} ms` } }
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/**
 * Check and (unless told otherwise) apply updates.
 * @param ctx - Host context (`null` from an HTTP route is allowed for logging).
 * @param options - Normalized options.
 * @param input - Trigger, dry-run override and progress hooks.
 * @returns the recorded run summary.
 */
async function runOnce(ctx, options, input) {
  if (inFlight !== undefined) return inFlight
  const dryRun = input?.dryRun ?? options.dryRun
  const trigger = input?.trigger ?? 'startup'
  const startedAt = new Date().toISOString()
  const origin = ctx === null ? undefined : originOf(ctx)

  const record = {
    version: 1,
    startedAt,
    finishedAt: null,
    trigger,
    dryRun,
    profile: undefined,
    checked: 0,
    planned: [],
    results: [],
    status: 'running',
    message: '',
  }
  const publish = (message, level = 'info') => {
    if (ctx !== null) report(ctx, message, level)
  }

  const run = (async () => {
    if (origin === undefined) {
      record.status = 'skipped'
      record.message = 'no web server origin; the market cannot be reached'
      return record
    }
    let capabilities
    try {
      const answer = await capabilitiesOf(origin, options)
      if (!answer.present) {
        record.status = 'skipped'
        record.message = 'the plugin market (dshmarket) is not composed in this profile'
        return record
      }
      if (answer.capabilities === undefined) {
        record.status = 'failed'
        record.message = `market capabilities unavailable: ${String(answer.error ?? answer.answer?.text ?? '').slice(0, 300)}`
        return record
      }
      capabilities = answer.capabilities
    } catch (error) {
      record.status = 'failed'
      record.message = `market capabilities request failed: ${String(error?.message ?? error)}`
      return record
    }

    record.profile = capabilities.profile
    if (capabilities?.features?.update !== true) {
      record.status = 'skipped'
      record.message = 'this host does not offer the market update API'
      return record
    }

    let summary
    try {
      summary = await summaryOf(origin, options)
    } catch (error) {
      record.status = 'failed'
      record.message = `update check failed: ${String(error?.message ?? error)}`
      return record
    }
    if (summary.status !== 200 || !Array.isArray(summary.body?.packages)) {
      record.status = 'failed'
      record.message = `update check answered ${String(summary.status)}: ${String(summary.body?.error ?? summary.text ?? '').slice(0, 300)}`
      return record
    }
    record.checked = typeof summary.body.checked === 'number' ? summary.body.checked : summary.body.packages.length
    const planned = candidatesOf(summary.body.packages, options)
    record.planned = planned
    publish(`checked ${String(record.checked)} installed plugin(s), ${String(summary.body.packages.length)} updatable, ${String(planned.length)} selected by policy "${options.policy}"`)

    if (planned.length === 0) {
      record.status = 'nothing-to-do'
      record.message = 'no newer release matches the configured policy'
      return record
    }
    if (dryRun) {
      record.status = 'dry-run'
      record.message = planned.map(entry => `${entry.packageName} ${entry.installedVersion} -> ${entry.latestVersion}`).join(', ')
      publish(`dry run: would update ${record.message}`)
      return record
    }

    // Keep the planned run visible while it works: a run can spend quietWaitMinutes
    // waiting for the market, and an empty state file would look like nothing happened.
    writeState({ version: 1, last: { ...record, planned } })

    let updated = 0
    let failed = 0
    let deferred = 0
    for (const entry of planned) {
      publish(`updating ${entry.packageName} ${entry.installedVersion} -> ${entry.latestVersion}`)
      let operation
      try {
        operation = await updateOne(origin, entry.packageName, options, { onProgress: input?.onProgress }, ctx)
      } catch (error) {
        operation = { packageName: entry.packageName, state: 'failed', failure: { code: 'REQUEST_FAILED', message: String(error?.message ?? error) } }
      }
      const line = describeOperation(operation)
      if (operation.state === 'succeeded') {
        updated += 1
        publish(line)
        record.results.push({ packageName: entry.packageName, state: 'succeeded', beforeVersion: operation.beforeVersion ?? entry.installedVersion, installedVersion: operation.installedVersion ?? entry.latestVersion, refreshRequired: operation?.outcome?.refreshRequired === true, restartRequired: operation?.outcome?.restartRequired === true })
      } else if (operation.state === 'deferred') {
        deferred += 1
        publish(`${String(entry.packageName)}: deferred while the market is busy`, 'warn')
        record.results.push({ packageName: entry.packageName, state: 'deferred', beforeVersion: entry.installedVersion, installedVersion: entry.installedVersion, failure: operation.failure ?? { code: 'OPERATION_BUSY', message: 'the market is busy' } })
      } else {
        failed += 1
        publish(line, 'warn')
        record.results.push({ packageName: entry.packageName, state: operation.state ?? 'failed', beforeVersion: operation.beforeVersion ?? entry.installedVersion, installedVersion: operation.installedVersion ?? entry.installedVersion, failure: operation.failure ?? { code: 'UNKNOWN', message: 'no failure detail' } })
      }
    }
    record.status = failed > 0 ? (updated === 0 ? 'failed' : 'partial')
      : updated > 0 ? 'succeeded'
        : deferred > 0 ? 'skipped'
          : 'failed'
    record.message = `${String(updated)} updated, ${String(failed)} failed${deferred > 0 ? `, ${String(deferred)} deferred` : ''}`
    if (record.status === 'skipped') record.message = `nothing installed: ${String(deferred)} deferred (market busy or waiting for a quiet moment)`
    publish(`finished: ${record.message}`)
    return record
  })().catch(error => {
    record.status = 'failed'
    record.message = `unexpected failure: ${String(error?.stack ?? error)}`
    return record
  }).finally(() => {
    record.finishedAt = new Date().toISOString()
    writeState({ version: 1, last: record })
    inFlight = undefined
  })

  inFlight = run
  return run
}

/** Startup eligibility: enabled, due, and not already tried recently. */
function startupDue(options) {
  const state = readState()
  const last = state?.last
  if (last === undefined) return true
  // A run that ended because the market was busy is not a real attempt: it must
  // not silence the next start for minIntervalMinutes.
  if (last.status === 'skipped') return true
  const finished = Date.parse(String(last.finishedAt ?? last.startedAt ?? ''))
  if (!Number.isFinite(finished)) return true
  const elapsedMinutes = (Date.now() - finished) / 60000
  return elapsedMinutes >= options.minIntervalMinutes
}

// ---------------------------------------------------------------------------
// Local routes
// ---------------------------------------------------------------------------

/** Same-origin fence: loopback Host, absent Origin allowed, cross-site refused. */
function sameOrigin(request) {
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  if (origin === 'null') return false
  try {
    const parsed = new URL(origin)
    if (parsed.host === host) return true
    const hostUrl = new URL(`http://${host}`)
    return parsed.port === '' && parsed.hostname === hostUrl.hostname
  } catch {
    return false
  }
}

/** Answer one JSON response. */
function sendJson(response, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    vary: 'Origin',
  })
  response.end(body)
}

/** Read a small request body as UTF-8 text. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        request.destroy()
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/** Mount both routes; removing the plugin removes them again. */
function mountRoutes(ctx, options) {
  const register = (path, handler) => ctx.webServer.register({ kind: 'exact', path, handler })
  const disposers = []
  try {
    disposers.push(ctx.effect(
      () => register(STATUS_ROUTE, (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { allow: 'GET, HEAD' })
          response.end()
          return
        }
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'local same-origin request required' })
          return
        }
        sendJson(response, 200, {
          schema: 'dsh-auto-update/status/v1',
          running: inFlight !== undefined,
          config: {
            enabled: options.enabled,
            dryRun: options.dryRun,
            policy: options.policy,
            delayMs: options.delayMs,
            minIntervalMinutes: options.minIntervalMinutes,
            include: options.include,
            exclude: options.exclude,
            maxPerStart: options.maxPerStart,
          },
          state: readState(),
        })
      }),
      'auto-update: status route',
    ))
    disposers.push(ctx.effect(
      () => register(RUN_ROUTE, (request, response) => {
        void handleRun(ctx, options, request, response)
      }),
      'auto-update: run route',
    ))
  } catch (error) {
    report(ctx, `routes not registered: ${String(error?.message ?? error)}`, 'warn')
    for (const dispose of disposers) {
      try { dispose() } catch { /* already gone */ }
    }
  }
}

/** POST /api/auto-update/run: start a run now and answer its first summary. */
async function handleRun(ctx, options, request, response) {
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' })
    response.end()
    return
  }
  if (!sameOrigin(request)) {
    sendJson(response, 403, { error: 'local same-origin request required' })
    return
  }
  const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    sendJson(response, 415, { error: 'content-type must be application/json' })
    return
  }
  if (inFlight !== undefined) {
    sendJson(response, 409, { error: 'a run is already in flight', running: true })
    return
  }
  let body
  try {
    const text = await readBody(request)
    body = text === '' ? {} : JSON.parse(text)
  } catch (error) {
    sendJson(response, 400, { error: `body must be JSON: ${String(error?.message ?? error)}` })
    return
  }
  const record = await runOnce(ctx, options, { trigger: 'route', dryRun: typeof body?.dryRun === 'boolean' ? body.dryRun : undefined })
  sendJson(response, 200, { schema: 'dsh-auto-update/status/v1', run: record })
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

/**
 * Mount the startup run, the routes and the slash command.
 * @param ctx - Host context.
 * @param config - The bundle patch row's config.
 */
export function apply(ctx, config) {
  const options = normalizeConfig(config)
  mountRoutes(ctx, options)

  if (!options.enabled) {
    report(ctx, 'disabled by config; nothing is checked or installed')
    return
  }

  ctx.effect(() => {
    if (inFlight !== undefined) return () => {}
    if (!startupDue(options)) {
      report(ctx, `last run is newer than ${String(options.minIntervalMinutes)} min; skipping this start`)
      return () => {}
    }
    const timer = setTimeout(() => {
      void runOnce(ctx, options, { trigger: 'startup' })
    }, options.delayMs)
    timer.unref?.()
    return () => clearTimeout(timer)
  }, 'auto-update: startup run')

  ctx.inject(['commands'], commandsCtx => {
    commandsCtx.effect(() => commandsCtx.commands.register({
      name: 'auto-update',
      description: 'Check installed plugins and apply newer releases now',
      handler: async ({ rawInput }) => {
        const argument = String(rawInput ?? '').trim().toLowerCase()
        const dryRun = argument === 'dry' || argument === 'dry-run' ? true : argument === 'run' ? false : undefined
        try {
          const record = await runOnce(ctx, options, { trigger: 'command', dryRun })
          const lines = [
            `${record.status}: ${record.message}`,
            `checked ${String(record.checked)}, selected ${String(record.planned.length)}${record.dryRun ? ' (dry run)' : ''}`,
          ]
          for (const result of record.results) {
            const target = result.state === 'succeeded'
              ? `${result.beforeVersion} -> ${result.installedVersion}`
              : `failed ${String(result.failure?.code ?? '')}`
            lines.push(`- ${result.packageName} ${target}`)
          }
          return { kind: record.status === 'failed' ? 'error' : 'success', text: lines.join('\n') }
        } catch (error) {
          return { kind: 'error', text: `auto-update failed: ${String(error?.message ?? error)}` }
        }
      },
    }), 'auto-update: /auto-update command')
  })

  report(ctx, `armed: check in ${String(options.delayMs)} ms, policy "${options.policy}"${options.dryRun ? ', dry run' : ''}`)
}
