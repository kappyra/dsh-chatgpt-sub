// dsh-chatgpt-sub — host half (static bundle form)
// Business: Sign in with ChatGPT (official SIWC) authorization + token watching + chatgpt-siwc route registration.
// Standalone plugin: binding/token/route; dsh-bottom-info-bar only reads the session record to show account and quota status.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { LOCALES } from './locales.js'
import { classifyRestart, createSelfUpdater } from './self-update.js'
import { describeInstallOwner } from './install-owner.js'
import { PACKAGE_DIR, PACKAGE_NAME, UPDATE_REGISTRY_URL, compareSemver, isForkBuild, packageVersion } from './version.js'
import {
  API_ORIGIN, APP_NAME_HINT, CALLBACK_PATH, DYNAMIC_CLIENT_ID,
  accountFromIdToken, buildAuthorizeUrl, createPkcePair, exchangeAuthorizationCode,
  hasPlanUsage, maskEmail, newState, parseCallbackParams, parseModelList, sanitizeInputModalities,
  refreshTokens, revokeRefreshToken, scopesFromAccessToken, verifyIdToken,
} from './siwc.js'
import { classifyHttpFailure, classifyNetworkError } from './network.js'
import { readRequestBody } from './http-body.js'
import { startResponsesProxy } from './proxy.js'
import { keepCodexQuota } from './codex-quota.js'
import { createRedactingLogger, redactError, redactText } from './redact.js'
import { constantTimeEqual, isCrossSiteRequest, isTrustedAuthorizeUrl, oauthPageSecurityHeaders, quoteShellArgument } from './security.js'
import { createOutboundProxy } from './outbound-proxy.js'

// Every host log line goes through these two sinks, so a token pasted into an
// error message by any layer is masked before it reaches the terminal or a log
// file. Redaction is centralised here on purpose: per-call-site care decays.
const logWarn = createRedactingLogger(function (message) { console.warn(message) }, '[dsh-chatgpt-sub] ')
const logInfo = createRedactingLogger(function (message) { console.log(message) }, '[dsh-chatgpt-sub] ')

// ---------- outbound failure → user-visible error code ----------
//
// Error codes are the contract between the host and the 13-language strings: the dictionary looks up a sentence by 'error.' + code,
// and only falls back to the host's own fallback sentence when it cannot find one. Error codes must therefore live in the host;
// src/network.js is only responsible for classifying a failure into a reason (region-blocked / timeout / dns / refused / unreachable / proxy-reset / tls / http).
// For the same failure reason, the binding path and the model path are named separately, so the user knows which step is stuck.

function exchangeFailure(failure) {
  const reason = failure && typeof failure.reason === 'string' ? failure.reason : 'unknown'
  if (reason === 'region-blocked') return { code: 'oauth.exchange-region-blocked', params: null }
  if (reason === 'timeout') return { code: 'oauth.exchange-timeout', params: null }
  if (reason === 'dns') return { code: 'oauth.exchange-dns', params: null }
  if (reason === 'refused') return { code: 'oauth.exchange-refused', params: null }
  if (reason === 'unreachable') return { code: 'oauth.exchange-unreachable', params: null }
  if (reason === 'proxy-reset') return { code: 'oauth.exchange-proxy-reset', params: null }
  if (reason === 'tls') return { code: 'oauth.exchange-tls', params: null }
  if (reason === 'http') return { code: 'oauth.exchange-http', params: { status: failure.status } }
  return { code: 'oauth.exchange-network', params: null }
}

function modelsFailure(failure) {
  const reason = failure && typeof failure.reason === 'string' ? failure.reason : 'unknown'
  if (reason === 'region-blocked') return { code: 'models.region-blocked', params: null }
  if (reason === 'timeout') return { code: 'models.timeout', params: null }
  if (reason === 'dns') return { code: 'models.dns', params: null }
  if (reason === 'refused') return { code: 'models.refused', params: null }
  if (reason === 'unreachable') return { code: 'models.unreachable', params: null }
  if (reason === 'proxy-reset') return { code: 'models.proxy-reset', params: null }
  if (reason === 'tls') return { code: 'models.tls', params: null }
  if (reason === 'http') return { code: 'models.http', params: { status: failure.status } }
  // "Read it but the list is empty" and "never read it at all" are two different things: the former means the account has no usable models,
  // the latter means this request did not succeed (and the reason is still unrecognized). Merging them into one sentence sends the user in the wrong direction when debugging.
  if (reason === 'empty') return { code: 'models.empty', params: null }
  return { code: 'models.network', params: null }
}

// Failed to verify the ID token: being unable to reach OpenAI is a network problem; a bad signature/expiry is a problem with the token itself.
// The network category is split by reason (DNS / refused / unreachable / HTTP): these need completely different handling
// (change DNS, start a local proxy, fix the network, wait for the server), and merging them into one "cannot connect" makes the user guess.
function idTokenFailure(failure) {
  const reason = failure && typeof failure.reason === 'string' ? failure.reason : null
  if (reason === 'timeout') return { code: 'oauth.id-token-timeout', params: null }
  if (reason === 'dns') return { code: 'oauth.id-token-dns', params: null }
  if (reason === 'refused') return { code: 'oauth.id-token-refused', params: null }
  if (reason === 'unreachable') return { code: 'oauth.id-token-unreachable', params: null }
  if (reason === 'proxy-reset') return { code: 'oauth.id-token-proxy-reset', params: null }
  if (reason === 'tls') return { code: 'oauth.id-token-tls', params: null }
  if (reason === 'http' && typeof failure.status === 'number') return { code: 'oauth.id-token-http', params: { status: failure.status } }
  if (reason !== null) return { code: 'oauth.id-token-network', params: null }
  return { code: 'oauth.id-token-invalid', params: null }
}

// Automatic refresh failed: the server saying "login has expired" is one category (terminal, requires re-binding),
// the network being down is another (retry automatically later). The network category is split by reason, so the UI can tell
// whether the proxy is not running, DNS is failing, or the server returned an error status code.
function refreshFailure(failure) {
  const reason = failure && typeof failure.reason === 'string' ? failure.reason : null
  if (reason === 'timeout') return { code: 'token.refresh-timeout', params: null }
  if (reason === 'dns') return { code: 'token.refresh-dns', params: null }
  if (reason === 'refused') return { code: 'token.refresh-refused', params: null }
  if (reason === 'unreachable') return { code: 'token.refresh-unreachable', params: null }
  if (reason === 'proxy-reset') return { code: 'token.refresh-proxy-reset', params: null }
  if (reason === 'tls') return { code: 'token.refresh-tls', params: null }
  if (reason === 'http' && typeof failure.status === 'number') return { code: 'token.refresh-http', params: { status: failure.status } }
  return null
}

const UPDATE_CHECK_TIMEOUT_MS = 5000
const UPDATE_LATEST_TTL_MS = 15 * 60 * 1000
const UPDATE_LATEST_RETRY_MS = 60 * 1000

function updateLatestTtlMs() {
  const raw = Number(process.env.DSH_CHATGPT_UPDATE_TTL_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : UPDATE_LATEST_TTL_MS
}

const updateLatestCache = { value: null, expiresAt: 0, pending: null }

function fetchLatestVersion(fetchImpl) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, UPDATE_CHECK_TIMEOUT_MS)
  return doFetch(UPDATE_REGISTRY_URL, {
    headers: { accept: 'application/json' },
    signal: controller.signal,
  }).then(function (response) { return response.ok ? response.json() : null })
    .then(function (body) { return body && typeof body.version === 'string' ? body.version : null })
    .catch(function () { return null })
    .finally(function () { clearTimeout(timer) })
}

function latestVersion(fetchImpl) {
  const now = Date.now()
  if (now < updateLatestCache.expiresAt) return Promise.resolve(updateLatestCache.value)
  if (updateLatestCache.pending) return updateLatestCache.pending
  const pending = fetchLatestVersion(fetchImpl).then(function (value) {
    if (value !== null) updateLatestCache.value = value
    updateLatestCache.expiresAt = Date.now() + (value !== null ? updateLatestTtlMs() : UPDATE_LATEST_RETRY_MS)
    return updateLatestCache.value
  }).finally(function () { updateLatestCache.pending = null })
  updateLatestCache.pending = pending
  return pending
}

function dshHomeDir() { return process.env.DSH_HOME || join(homedir(), '.dsh') }

function isLoadedAsProfilePlugin() {
  try {
    const real = realpathSync(PACKAGE_DIR)
    const profilesRoot = realpathSync(join(dshHomeDir(), 'profiles')) + sep
    if (process.platform === 'win32' || process.platform === 'darwin') {
      return real.toLowerCase().startsWith(profilesRoot.toLowerCase())
    }
    return real.startsWith(profilesRoot)
  } catch { return false }
}

const DATA_DIR = process.env.DSH_CHATGPT_DATA_DIR || join(homedir(), '.dsh', 'dsh-chatgpt-sub')
const UPDATE_DATA_DIR = process.env.DSH_CHATGPT_DATA_DIR || join(dshHomeDir(), 'dsh-chatgpt-sub')
const LEGACY_DATA_DIR = join(homedir(), '.dsh', 'dsh-chatgpt-subscription')
if (!process.env.DSH_CHATGPT_DATA_DIR && existsSync(LEGACY_DATA_DIR) && !existsSync(DATA_DIR)) {
  try { renameSync(LEGACY_DATA_DIR, DATA_DIR) } catch (err) {}
}

const BIND_FILE = process.env.DSH_CHATGPT_BIND_FILE || join(DATA_DIR, 'siwc-bind.json')
const OLD_BIND_FILE = process.env.DSH_CHATGPT_OLD_BIND_FILE || join(DATA_DIR, 'codex-bind.json')
const HOST_ID_FILE = join(DATA_DIR, 'host-id')
const CODEX_AUTH_FILE = process.env.DSH_CHATGPT_AUTH || join(homedir(), '.codex', 'auth.json')
const SESSION_FILE = join(DATA_DIR, 'siwc-session.json')
const PREFERENCES_FILE = join(DATA_DIR, 'preferences.json')

const PROVIDER_ID = 'chatgpt-siwc'
const PROVIDER_DISPLAY = 'ChatGPT'
const TOKEN_REF = 'CHATGPT_SIWC_TOKEN'
const SESSION_KEY = 'chatgpt-sub/session'
const OLD_TOKEN_REF = 'OPENAI_CODEX_API_KEY'
const OLD_PROVIDER_ID = 'openai-codex'

const OAUTH_CALLBACK_TIMEOUT_MS = Number(process.env.DSH_CHATGPT_OAUTH_TIMEOUT_MS) > 0
  ? Number(process.env.DSH_CHATGPT_OAUTH_TIMEOUT_MS)
  : 5 * 60 * 1000
// The old binding file only cached model ids and names, without effort capabilities. When the version number does not match,
// the next sync fetches the catalog again to fill them in; if that fails, the old cache is kept and nothing is upgraded this round.
// v3: the catalog started recording input_modalities, so old bindings must be re-fetched once to fill in modalities.
const MODEL_CATALOG_VERSION = 3
const SYNC_INTERVAL_MS = 10 * 60 * 1000
const REFRESH_AHEAD_MS = 10 * 60 * 1000
const DEFAULT_CONTEXT_WINDOW = 128000
const DEFAULT_MAX_TOKENS = 128000

const MSG_ROUTE_CONFLICT = 'DSH 里已经有一条同名的 ChatGPT 通道，那是你自己配置的，本插件不会改动它。\n如果想交给本插件管理，请先删除那一条，再点「重新绑定」。'

function readSettingsSection(settings, ns) {
  if (!settings || typeof settings !== 'object') return undefined
  if (typeof settings.describe === 'function') {
    try {
      const described = settings.describe()
      if (Array.isArray(described)) {
        for (const entry of described) {
          if (entry && entry.ns === ns) return entry.value
        }
      }
    } catch (err) {}
  }
  if (typeof settings.get === 'function') {
    try { return settings.get(ns) } catch (err) { return undefined }
  }
  return undefined
}

function settingsServiceReady(settings) {
  if (!settings || typeof settings.mutate !== 'function') return false
  return typeof settings.describe === 'function' || typeof settings.get === 'function'
}

// Credential-adjacent files must be owner-only on disk. A file that was copied
// in (or created by an older build) with looser modes is tightened on first
// read rather than trusted as-is. Windows has no POSIX mode bits to enforce.
function tightenPrivateFile(file) {
  if (process.platform === 'win32') return
  try {
    const info = statSync(file)
    // Only regular files: chmod on a directory (or a device) would be a
    // permission change the caller never asked for.
    if (!info.isFile()) return
    if ((info.mode & 0o077) !== 0) chmodSync(file, 0o600)
  } catch (err) { /* missing file or no permission: the caller reports the real failure */ }
}

function readBindFlag() {
  tightenPrivateFile(BIND_FILE)
  let raw = null
  try { raw = readFileSync(BIND_FILE, 'utf8') } catch (err) { return { ok: false, bound: false } }
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, bound: false }
    return {
      ok: true,
      bound: data.bound === true,
      boundAt: typeof data.boundAt === 'string' ? data.boundAt : null,
      routeOwned: data.routeOwned === true,
      defaultModelManaged: data.defaultModelManaged === true,
      previousDefaultModel: data.previousDefaultModel && typeof data.previousDefaultModel === 'object' ? data.previousDefaultModel : null,
      credentialManaged: data.credentialManaged === true,
      clientId: typeof data.clientId === 'string' && data.clientId.length > 0 ? data.clientId : null,
      hostId: typeof data.hostId === 'string' && data.hostId.length > 0 ? data.hostId : null,
      email: typeof data.email === 'string' && data.email.length > 0 ? data.email : null,
      plan: typeof data.plan === 'string' && data.plan.length > 0 ? data.plan : null,
      modelCatalogVersion: data.modelCatalogVersion,
      models: Array.isArray(data.models) ? data.models.filter(function (m) { return m && typeof m.id === 'string' }) : [],
    }
  } catch (err) {
    return { ok: false, bound: false }
  }
}

function writeBindFlag(data) {
  const payload = Object.assign({ version: 2, bound: true, boundAt: new Date().toISOString() }, data || {})
  const tmp = BIND_FILE + '.tmp'
  mkdirSync(dirname(BIND_FILE), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, BIND_FILE)
  chmodSync(BIND_FILE, 0o600)
  return payload
}


function ensureHostId() {
  try {
    const existing = readFileSync(HOST_ID_FILE, 'utf8').trim()
    if (/^urn:uuid:[0-9a-f-]{36}$/i.test(existing)) return existing
  } catch (err) {}
  const hostId = 'urn:uuid:' + randomUUID()
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    const tmp = HOST_ID_FILE + '.tmp'
    writeFileSync(tmp, hostId + '\n', { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, HOST_ID_FILE)
    chmodSync(HOST_ID_FILE, 0o600)
  } catch (err) {}
  return hostId
}

function parseSession(record) {
  const payload = record && record.kind === 'grant' ? record.payload : undefined
  if (!payload || typeof payload !== 'object' || payload.version !== 1) return null
  if (typeof payload.clientId !== 'string' || typeof payload.accessToken !== 'string') return null
  if (typeof payload.expiresAt !== 'number' || !isFinite(payload.expiresAt)) return null
  const storedScopes = Array.isArray(payload.scopes)
    ? payload.scopes.filter(function (s) { return typeof s === 'string' })
    : []
  return {
    version: 1,
    clientId: payload.clientId,
    hostId: typeof payload.hostId === 'string' ? payload.hostId : null,
    subject: typeof payload.subject === 'string' ? payload.subject : null,
    email: typeof payload.email === 'string' ? payload.email : null,
    plan: typeof payload.plan === 'string' ? payload.plan : null,
    idToken: typeof payload.idToken === 'string' ? payload.idToken : null,
    accessToken: payload.accessToken,
    refreshToken: typeof payload.refreshToken === 'string' && payload.refreshToken.length > 0 ? payload.refreshToken : null,
    expiresAt: payload.expiresAt,
    planExpiresAt: typeof payload.planExpiresAt === 'number' ? payload.planExpiresAt : null,
    earliestRefreshAt: typeof payload.earliestRefreshAt === 'number' ? payload.earliestRefreshAt : null,
    // Old records may not have stored scopes (empty array). Treating that as "no plan permission" would make sync
    // return early at hasPlanUsage from then on and never write the route again: the account shows connected, yet every request fails.
    // The token's own scope claims are the current truth; fill in from them when the stored value is empty.
    scopes: storedScopes.length > 0 ? storedScopes : scopesFromAccessToken(payload.accessToken),
    savedAt: typeof payload.savedAt === 'string' ? payload.savedAt : null,
  }
}

function sessionToRecord(session) {
  return { kind: 'grant', payload: JSON.parse(JSON.stringify(session)) }
}

function readSessionFile() {
  tightenPrivateFile(SESSION_FILE)
  try { return parseSession({ kind: 'grant', payload: JSON.parse(readFileSync(SESSION_FILE, 'utf8')) }) } catch (err) { return null }
}

function writeSessionFile(session) {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  const tmp = SESSION_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, SESSION_FILE)
  chmodSync(SESSION_FILE, 0o600)
}

function deleteSessionFile() {
  try { unlinkSync(SESSION_FILE) } catch (err) { if (!err || err.code !== 'ENOENT') throw err }
}

function planDisplayName(plan) {
  if (typeof plan !== 'string' || plan.length === 0) return null
  const map = { free: 'Free', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' }
  return map[plan.toLowerCase()] || plan
}

function needsRefresh(session, now) {
  const at = typeof now === 'number' ? now : Date.now()
  if (session.expiresAt - REFRESH_AHEAD_MS > at) return false
  if (session.expiresAt <= at) return true
  return session.earliestRefreshAt == null || session.earliestRefreshAt <= at
}

function terminalRefreshError(error) {
  return typeof error === 'string' && [
    'invalid_grant', 'invalid_refresh_token', 'token_expired',
    'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused',
  ].includes(error)
}

function pickDefaultModel(models, previous) {
  const ids = (Array.isArray(models) ? models : []).map(function (m) { return m.id })
  if (previous && ids.includes(previous)) return previous
  const preferred = ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4']
  for (const id of preferred) if (ids.includes(id)) return id
  return ids.length > 0 ? ids[0] : null
}

// ---------- reasoning effort ----------
//
// OpenAI's Responses API expresses "how long to think" with top-level reasoning.effort. The values listed in the official docs are
// none / minimal / low / medium / high / xhigh / max, but "which levels each model supports" is decided by the model itself:
// unsupported levels return 400 directly instead of degrading automatically. SIWC's /v1/models returns only slug and display name,
// without effort capabilities, so the table here groups by model name family; reasoning models outside a family conservatively get low/medium/high.
//
// DSH's pi-ai adapter does not guess levels: every model in the provider config must explicitly declare reasoningEfforts
// for the level selector to appear in the model menu (off means "sending no reasoning" is allowed). This plugin is responsible for writing this
// mapping into the route config and remembering the user's preferred default level.

const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// The family table comes from OpenAI's official model pages (2026-11); only levels the docs explicitly support are listed.
// Order matters: match the more specific family first, fall through to generic gpt-5 last.
const EFFORT_BY_FAMILY = [
  // gpt-6.2 only states "rejects none" and does not list the other levels: conservatively give the generic three; a wrong choice only costs one 400.
  { pattern: /^gpt-6\.2/, levels: ['low', 'medium', 'high'] },
  // gpt-6.1-terra / gpt-6-sol / gpt-6-luna / gpt-5.6 whole family: none through max are all supported.
  { pattern: /^gpt-6\.1-terra/, levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: /^gpt-6-(sol|luna)/, levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: /^gpt-5\.6/, levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
  // gpt-6.1-sol / gpt-6-astra: no none or minimal.
  { pattern: /^gpt-6\.1/, levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { pattern: /^gpt-6-astra/, levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  // gpt-5.5 / gpt-5.2: max is not listed.
  { pattern: /^gpt-5\.(5|2)/, levels: ['none', 'low', 'medium', 'high', 'xhigh'] },
  // gpt-5.3-codex: low through xhigh.
  { pattern: /^gpt-5\.3-codex/, levels: ['low', 'medium', 'high', 'xhigh'] },
  // gpt-5 / gpt-5-codex / gpt-5.1: minimal plus low through high.
  { pattern: /^gpt-5/, levels: ['minimal', 'low', 'medium', 'high'] },
  // o series: low / medium / high.
  { pattern: /^o[1-9](-|$)/, levels: ['low', 'medium', 'high'] },
]

// Explicitly not reasoning models: declaring levels would only add a field OpenAI does not recognize to the request.
const NON_REASONING_MODEL = /^(gpt-4|gpt-3\.5|gpt-3|chatgpt-4|dall-e|whisper|tts|text-embedding|omni-moderation)/

function effortLevelsForModel(modelId) {
  const id = String(modelId || '').toLowerCase()
  if (id.length === 0 || NON_REASONING_MODEL.test(id)) return null
  for (const family of EFFORT_BY_FAMILY) if (family.pattern.test(id)) return family.levels
  // An unrecognized reasoning model (a future gpt-x / oN) gets the generic three levels: most models accept them,
  // and a failure on a high level only affects that one request, not the whole route.
  return /^(gpt-|o\d)/.test(id) ? ['low', 'medium', 'high'] : null
}

/**
 * A model's reasoningEfforts in the route config; null means it is not a reasoning model.
 * @param {string} modelId - model slug (from /v1/models).
 * @returns {Record<string, string|null>|null}
 */
function reasoningEffortsForModel(modelId) {
  const levels = effortLevelsForModel(modelId)
  if (levels === null) return null
  // off: null = "sending no reasoning" is allowed; pi-ai reads an absent off as "supported, send empty".
  const map = { off: null }
  for (const level of levels) map[level] = level
  return map
}

function readPreferences() {
  let data = null
  try { data = JSON.parse(readFileSync(PREFERENCES_FILE, 'utf8')) } catch (err) { data = null }
  const value = data && typeof data === 'object' && typeof data.defaultEffort === 'string' ? data.defaultEffort : 'auto'
  return { defaultEffort: value === 'auto' || EFFORT_LEVELS.includes(value) ? value : 'auto' }
}

function writePreferences(patch) {
  const next = Object.assign({}, readPreferences(), patch || {}, { version: 1 })
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  const tmp = PREFERENCES_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, PREFERENCES_FILE)
  chmodSync(PREFERENCES_FILE, 0o600)
  return next
}

/**
 * Whether the user's chosen default level is usable for the current batch of models.
 * The reasoning on a route is a default shared by the whole route; if even one model does not support it, pi-ai throws
 * UNSUPPORTED_REASONING_EFFORT at request time — so it is better not to write it and let each model's own default level apply.
 * @param {string} preference - 'auto' or one of EFFORT_LEVELS.
 * @param {Array<{id: string}>} models - models in the current catalog.
 * @returns {string|null} a level that can be written into the route.
 */
function applicableDefaultEffort(preference, models) {
  if (preference === 'auto' || !EFFORT_LEVELS.includes(preference)) return null
  const list = (Array.isArray(models) ? models : [])
  const lists = list
    .map(function (model) { return model && reasoningEffortsForModel(model.id) })
    .filter(Boolean)
  if (lists.length === 0) return null
  const supported = lists.every(function (map) { return Object.hasOwn(map, preference) })
  // The family table is a fallback: when the account catalog declares its own
  // levels, a default the catalog does not list must not be written to the
  // route, or every request with that model fails with a 400.
  const catalogSupported = list.every(function (model) {
    if (!model || model.reasoningEfforts === false) return true
    const catalog = validEffortMap(model.reasoningEfforts)
    return catalog === null || Object.hasOwn(catalog, preference)
  })
  return supported && catalogSupported ? preference : null
}

/**
 * Validate whether an existing reasoningEfforts (possibly hand-edited on the settings page) can be reused as-is.
 * Only level names and non-empty string values are accepted; off can only be null; at least one thinking level must remain.
 * @param {unknown} value - the value stored in settings.
 * @returns {Record<string, string|null>|null} a valid mapping, otherwise null.
 */
function validEffortMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const keys = Object.keys(value)
  if (keys.length === 0) return null
  const map = {}
  for (const key of keys) {
    const wire = value[key]
    if (key === 'off') {
      if (wire !== null) return null
      map.off = null
      continue
    }
    if (!EFFORT_LEVELS.includes(key)) return null
    if (typeof wire !== 'string' || wire.length === 0) return null
    map[key] = wire
  }
  return Object.keys(map).some(function (key) { return key !== 'off' }) ? map : null
}

/**
 * The levels supported by all of this batch of models (intersection). Only the intersection is safe — the default level is one shared choice,
 * it cannot switch per model; the concrete level for a single session is offered per model by DSH's model menu.
 * @param {Array<{id: string}>} models - models in the current catalog.
 * @returns {string[]} level ids.
 */
function offeredEffortLevels(models) {
  const lists = (Array.isArray(models) ? models : [])
    .map(function (model) { return model && reasoningEffortsForModel(model.id) })
    .filter(Boolean)
  if (lists.length === 0) return []
  return EFFORT_LEVELS.filter(function (level) {
    return lists.every(function (map) { return Object.hasOwn(map, level) })
  })
}

// One model in the catalog → the model entry written into the route config.
// input works like reasoningEfforts: values the user edited by hand are kept; only "never written" or
// "still the value generated by the previous catalog sync" follows the catalog.
export function routeModel(model, configured, previous) {
  const entry = { ...configured, id: model.id }
  if (entry.name === undefined || entry.name === previous?.name) entry.name = model.name
  // Converge all three sources first: the catalog cache may be polluted by an old version/hand edits, and the user config may contain
  // values DSH does not recognize. Treat invalid values as "not declared" instead of writing them into the route as-is and letting the host guess.
  const configuredInput = sanitizeInputModalities(configured?.input)
  const catalogInput = sanitizeInputModalities(model.input)
  const previousInput = sanitizeInputModalities(previous?.input)
  // DSH treats an empty input list as "not declared" (falling back to the route's defaultInput),
  // while the settings layer fills in input: [] for models that did not specify one when persisting. Such an empty list must not be taken as
  // the user's choice, or an old binding would never get the catalog's image input after upgrading.
  if (catalogInput) {
    if (!configuredInput || isDeepStrictEqual(configuredInput, previousInput)) {
      entry.input = catalogInput
    } else {
      entry.input = configuredInput
    }
  } else if (configuredInput) {
    entry.input = configuredInput
  } else {
    delete entry.input
  }
  // The catalog gave no modalities this time (old cache, fetch failed): do not write input; keep the existing config or
  // the route's defaultInput. Never clear the user's declared image input here.
  if (!Array.isArray(model.supportedWireEfforts)) return entry

  const configuredEfforts = configured?.reasoningEfforts
  if (configuredEfforts === undefined || isDeepStrictEqual(configuredEfforts, previous?.reasoningEfforts)) {
    entry.reasoningEfforts = model.reasoningEfforts
  } else if (configuredEfforts && Object.hasOwn(configuredEfforts, 'off') && model.supportedWireEfforts.length) {
    // In openai-responses, DSH's off:null is sent as "none". When the catalog does not list
    // this value, replace off with a supported off level, or drop it entirely, so the model picks
    // its own default strength instead of the client getting a 400 for an unsupported level.
    const wire = configuredEfforts.off ?? 'none'
    if (!model.supportedWireEfforts.includes(wire)) {
      const efforts = { ...configuredEfforts }
      if (model.reasoningEfforts?.off !== undefined) efforts.off = model.reasoningEfforts.off
      else delete efforts.off
      entry.reasoningEfforts = Object.keys(efforts).length ? efforts : model.reasoningEfforts
    }
  }
  return entry
}

export function routeValue(baseUrl, models, existingModels, previousModels) {
  const value = {
    displayName: PROVIDER_DISPLAY,
    api: 'openai-responses',
    baseURL: baseUrl,
    apiKeyEnv: TOKEN_REF,
    models: models.map(function (model) {
      const configured = existingModels.find(entry => entry.id === model.id)
      const previous = previousModels.find(entry => entry.id === model.id)
      return routeModel(model, configured, previous)
    }),
    defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
    defaultMaxTokens: DEFAULT_MAX_TOKENS,
    // Conservative fallback when the catalog gives no modalities; models that declare their own input win.
    defaultInput: ['text'],
    transport: 'sse',
  }
  // The fork's default-effort preference is applied on top of the
  // catalog-derived per-model efforts.
  const preference = readPreferences().defaultEffort
  const defaultEffort = applicableDefaultEffort(preference, models)
  if (defaultEffort !== null) value.reasoning = defaultEffort
  return value
}

export { readSettingsSection, settingsServiceReady, parseSession, pickDefaultModel, planDisplayName, needsRefresh, terminalRefreshError }
export { EFFORT_LEVELS, validEffortMap, effortLevelsForModel, reasoningEffortsForModel, readPreferences, writePreferences, applicableDefaultEffort, offeredEffortLevels }
export { exchangeFailure, modelsFailure, idTokenFailure, refreshFailure }
// ============================================================================
// apply: SIWC authorization + token watching + chatgpt-siwc route + local normalization proxy
// ============================================================================
export default {
  inject: ['credentials', 'settings', 'timer', 'shell'],
  apply(ctx) {
    // Fork builds default to self-update off (an upstream npm release would replace the fork's files); set =on explicitly to enable it.
    const SELF_UPDATE_ENABLED = (isForkBuild()
      ? process.env.DSH_CHATGPT_SELF_UPDATE === 'on'
      : process.env.DSH_CHATGPT_SELF_UPDATE !== 'off') && isLoadedAsProfilePlugin()
    // Codex quota renewal is on by default; DSH_CHATGPT_CODEX_QUOTA_KEEP=off turns it off completely.
    const CODEX_QUOTA_KEEP_ENABLED = process.env.DSH_CHATGPT_CODEX_QUOTA_KEEP !== 'off'
    let profileContext = null
    try { profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : null } catch (err) { profileContext = null }
    const proxyRuntime = createOutboundProxy({
      dataDir: DATA_DIR,
      profileContext: profileContext,
      log: function (message) { try { console.warn('[dsh-chatgpt-sub] ' + message) } catch (err) {} },
    })
    const proxyFetch = proxyRuntime.fetch
    const SELF_UPDATE_DELAY_MS = 8000
    let updatePageVisited = false
    let selfUpdater = null
    if (SELF_UPDATE_ENABLED) {
      // Version ownership: when the profile's spec pins the source or an exact version, self-update only reports and does not apply (see install-owner.js).
      // DSH_CHATGPT_SELF_UPDATE=force is the explicit escape hatch for "I know it will be reverted, but I want to update now".
      const installOwner = describeInstallOwner(PACKAGE_DIR, PACKAGE_NAME)
      if (process.env.DSH_CHATGPT_SELF_UPDATE === 'force') {
        installOwner.selfUpdateAllowed = true
        installOwner.reason = 'forced'
      }
      selfUpdater = createSelfUpdater({
        packageDir: PACKAGE_DIR,
        dataDir: UPDATE_DATA_DIR,
        runningVersion: packageVersion(),
        installOwner: installOwner,
        fetch: proxyFetch,
        autoInstallAllowed: function () { return !updatePageVisited },
        log: logWarn,
      })
      selfUpdater.loadState()
      const scheduleSelfUpdate = function () {
        const timer = setTimeout(function () {
          if (updatePageVisited) return
          selfUpdater.run().catch(function () {})
        }, SELF_UPDATE_DELAY_MS)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return function () { clearTimeout(timer) }
      }
      try {
        if (typeof ctx.effect === 'function') ctx.effect(scheduleSelfUpdate, 'dsh-chatgpt-sub: self update')
        else scheduleSelfUpdate()
      } catch (err) {
        try { scheduleSelfUpdate() } catch (err2) {}
      }
    }

    function selfUpdateState() {
      if (selfUpdater) return selfUpdater.getState()
      const current = packageVersion()
      return {
        autoUpdate: false, pendingVersion: null, updatedAt: null, lastError: null, lastCheckAt: null,
        runningVersion: current, diskVersion: current, updated: false, disabled: true, lastErrorKind: null,
        forkBuild: isForkBuild(),
        installOwner: null,
      }
    }

    async function updateStatePayload() {
      const latest = await latestVersion(proxyFetch)
      const current = packageVersion()
      const update = selfUpdateState()
      const delta = compareSemver(current, update.runningVersion)
      const restartKind = classifyRestart({
        diskVersion: current,
        runningVersion: update.runningVersion,
        holdVersion: update.holdVersion,
      })
      return Object.assign({}, update, {
        latest: latest,
        diskVersion: current,
        available: !!latest && compareSemver(latest, current) > 0,
        pendingRestart: delta !== 0,
        restartDirection: delta > 0 ? 'update' : (delta < 0 ? 'rollback' : null),
        restartKind: restartKind,
      })
    }

    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    chmodSync(DATA_DIR, 0o700)

    const state = { ok: false, lastSyncAt: null, expiresAt: null, error: null, routeConfigured: false }
    let oauthInFlight = false
    let oauthLastError = null
    let migrationNotice = null
    let defaultModelWarning = null
    let syncInFlight = null
    let tokenInjected = null
    let modelsCache = []
    const tokenRef = { value: null, previous: null, previousAt: 0 }
    let proxy = null
    let proxyStarting = null
    let quotaKeepInFlight = null

    const credentials = function () { return ctx.credentials || ctx.get('credentials') }
    const settings = function () { return ctx.settings || ctx.get('settings') }

    function hasRecordApi() {
      const service = credentials()
      return !!service && typeof service.readRecord === 'function' && typeof service.modifyRecord === 'function'
    }

    async function readSession() {
      const service = credentials()
      if (hasRecordApi()) {
        try { return parseSession(await service.readRecord(SESSION_KEY)) } catch (err) { return null }
      }
      return readSessionFile()
    }

    async function saveSession(session) {
      if (hasRecordApi()) {
        await credentials().modifyRecord(SESSION_KEY, function () { return sessionToRecord(session) })
      } else {
        writeSessionFile(session)
      }
    }

    async function deleteSession() {
      if (hasRecordApi()) {
        try { await credentials().deleteRecord(SESSION_KEY) } catch (err) {}
      }
      deleteSessionFile()
    }

    // The port already written in the route. Reuse it after a restart so DSH can connect without waiting for a settings write;
    // this is also the direct remedy for the failure "the proxy switched to a random port, the route still points at the
    // previous process's port, and every request gets ECONNREFUSED".
    function preferredProxyPort() {
      try {
        const service = settings()
        if (!settingsServiceReady(service)) return 0
        const current = readSettingsSection(service, 'llm-pi-ai')
        const route = current && current.providers ? current.providers[PROVIDER_ID] : undefined
        if (!route || route.apiKeyEnv !== TOKEN_REF || typeof route.baseURL !== 'string') return 0
        const port = Number(new URL(route.baseURL).port)
        return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
      } catch (err) {
        return 0
      }
    }

    function ensureProxy() {
      if (proxy) return Promise.resolve(proxy)
      if (proxyStarting) return proxyStarting
      proxyStarting = startResponsesProxy({
        port: preferredProxyPort(),
        // Drop the handle on server close so the next sync can rebuild it.
        onClose: function (port) { if (proxy && proxy.port === port) proxy = null },
        // Keep the old token usable for 2 minutes for in-flight requests.
        getAccessToken: function () {
          const accepted = tokenRef.value ? [tokenRef.value] : []
          if (tokenRef.previous && Date.now() - tokenRef.previousAt < 2 * 60 * 1000) accepted.push(tokenRef.previous)
          return accepted
        },
        fetch: proxyFetch,
        log: logInfo,
      }).then(function (handle) {
        proxy = handle
        return handle
      }).catch(function (err) {
        state.error = { kind: 'proxy', code: 'proxy.start-failed', message: '本地 ChatGPT 通道没起来，请重启 DSH 再试' }
        return null
      }).finally(function () { proxyStarting = null })
      return proxyStarting
    }

    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return function () { if (proxy) { try { proxy.close() } catch (err) {} } }
        }, 'dsh-chatgpt-sub: local proxy')
        ctx.effect(function () {
          return function () { try { proxyRuntime.dispose() } catch (err) {} }
        }, 'dsh-chatgpt-sub: outbound proxy')
      }
    } catch (err) {}

    async function ensureRoute(flag, models) {
      const service = settings()
      if (!settingsServiceReady(service)) {
        return { ok: false, owned: false, code: 'route.dsh-not-ready', message: 'DSH 还没准备好，稍后会自动再试一次' }
      }
      if (!proxy) return { ok: false, owned: false, code: 'route.proxy', message: '本地 ChatGPT 通道没起来，请重启 DSH 再试' }
      try {
        const current = readSettingsSection(service, 'llm-pi-ai')
        const providers = current && typeof current === 'object' && current.providers && typeof current.providers === 'object' ? current.providers : {}
        const existing = providers[PROVIDER_ID]
        if (existing && existing.apiKeyEnv !== TOKEN_REF) {
          return { ok: false, owned: false, code: 'route.occupied', message: MSG_ROUTE_CONFLICT }
        }
        const value = routeValue(proxy.baseUrl, models, existing?.models || [], flag.models || [])
        // pi-ai writes the strict flag into tool definitions sent to the subscription line only when the provider
        // declares supportsStrictMode. When it is not declared the flag is omitted, and tools with optional parameters
        // get extra empty-string arguments injected by upstream. Declare support by default; values the user wrote in
        // settings take precedence. When compat is not an object, treat it as never written: a corrupted
        // setting must not break the whole route.
        const existingCompat = existing && existing.compat && typeof existing.compat === 'object' && !Array.isArray(existing.compat)
          ? existing.compat
          : {}
        value.compat = { supportsStrictMode: true, ...existingCompat }
        if (!existing || JSON.stringify(existing) !== JSON.stringify(value)) {
          await service.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', PROVIDER_ID], value: value }])
        }
        return { ok: true, owned: true }
      } catch (err) {
        // Include the real reason: when only "could not create" is reported, host logs cannot tell a validation failure from an unwritable file.
        return { ok: false, owned: false, code: 'route.create-failed', message: 'ChatGPT 通道没建起来，稍后会自动再试一次', detail: redactError(err) }
      }
    }

    async function removeOwnedRoute(flag) {
      // Clear leftover routes even when unbound: the previous binding may have crashed before writing the bind flag.
      if (flag && flag.bound === true && flag.routeOwned !== true) return
      const service = settings()
      if (!settingsServiceReady(service)) return
      const current = readSettingsSection(service, 'llm-pi-ai')
      const route = current && current.providers && current.providers[PROVIDER_ID]
      if (route && route.apiKeyEnv === TOKEN_REF) {
        await service.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', PROVIDER_ID] }])
      }
    }

    async function removeLegacyRoute() {
      const service = settings()
      if (!settingsServiceReady(service)) return
      try {
        const current = readSettingsSection(service, 'llm-pi-ai')
        const route = current && current.providers && current.providers[OLD_PROVIDER_ID]
        if (route && route.apiKeyEnv === OLD_TOKEN_REF) {
          await service.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', OLD_PROVIDER_ID] }])
        }
      } catch (err) {}
    }

    async function injectToken(token) {
      if (!token) return false
      try {
        await credentials().set(TOKEN_REF, token)
        tokenInjected = token
        if (tokenRef.value && tokenRef.value !== token) {
          tokenRef.previous = tokenRef.value
          tokenRef.previousAt = Date.now()
        }
        tokenRef.value = token
        return true
      } catch (err) {
        return false
      }
    }

    async function clearToken() {
      tokenRef.value = null
      tokenRef.previous = null
      tokenRef.previousAt = 0
      if (!tokenInjected && readBindFlag().credentialManaged !== true) return true
      try {
        await credentials().unset(TOKEN_REF)
        tokenInjected = null
        return true
      } catch (err) {
        tokenInjected = null
        return false
      }
    }

    async function configureDefaultModel(model) {
      const service = ctx.get('agentDefaultModel')
      if (!service || typeof service.currentSelection !== 'function' || typeof service.saveSelection !== 'function') {
        return { ok: false, previous: null, code: 'default-model.dsh-not-ready', message: 'DSH 还没准备好，暂时没法把默认模型切成 ChatGPT' }
      }
      const current = service.currentSelection()
      if (!current || current.provider === PROVIDER_ID) return { ok: true, previous: null }
      // The previous channel's level may not be supported by the new model (pi-ai throws UNSUPPORTED_REASONING_EFFORT at request time),
      // so only carry over a level the new model actually offers; leave the rest to the model's own default.
      const previousEffort = current && typeof current.reasoningEffort === 'string' ? current.reasoningEffort : undefined
      const levels = effortLevelsForModel(model) || []
      const effort = previousEffort === undefined || (previousEffort !== 'off' && !levels.includes(previousEffort))
        ? undefined
        : previousEffort
      await service.saveSelection(effort === undefined
        ? { provider: PROVIDER_ID, model: model }
        : { provider: PROVIDER_ID, model: model, reasoningEffort: effort })
      return { ok: true, previous: current }
    }

    async function restoreDefaultModel(flag) {
      if (!flag || !flag.defaultModelManaged || !flag.previousDefaultModel) return
      const service = ctx.get('agentDefaultModel')
      if (!service || typeof service.currentSelection !== 'function' || typeof service.saveSelection !== 'function') return
      const current = service.currentSelection()
      if (current && current.provider === PROVIDER_ID) await service.saveSelection(flag.previousDefaultModel)
    }

    // The return shape is fixed as { models, failure }.
    // This used to swallow every failure into null, so the plugin page could only show "no models read",
    // and the user could not tell region blocking, timeout, DNS or a proxy port that never started apart.
    async function fetchModels(accessToken) {
      let response
      try {
        response = await proxyFetch(API_ORIGIN + '/models', {
          headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
          signal: AbortSignal.timeout(20000),
        })
      } catch (err) {
        return { models: null, failure: classifyNetworkError(err) }
      }
      let body = null
      try { body = await response.json() } catch (err) { body = null }
      if (!response.ok) return { models: null, failure: classifyHttpFailure(response.status, body) }
      const models = parseModelList(body)
      return { models: models.length > 0 ? models : null, failure: models.length > 0 ? null : { reason: 'empty', status: response.status } }
    }

    async function refreshSession() {
      const service = credentials()
      const now = Date.now()
      let outcome = null
      if (hasRecordApi()) {
        try {
          await service.modifyRecord(SESSION_KEY, async function (record) {
            const current = parseSession(record)
            if (!current) { outcome = { ok: false, code: 'no-session' }; return undefined }
            if (!needsRefresh(current, now)) { outcome = { ok: true, session: current, unchanged: true }; return undefined }
            if (!current.refreshToken) { outcome = { ok: false, code: 'no-refresh', terminal: true }; return undefined }
            const result = await refreshTokens({ clientId: current.clientId, refreshToken: current.refreshToken }, AbortSignal.timeout(20000), proxyFetch)
            if (!result.ok) {
              outcome = { ok: false, code: result.error || ('http-' + result.status), terminal: terminalRefreshError(result.error), failure: result.failure || null }
              return undefined
            }
            const next = Object.assign({}, current, {
              accessToken: result.tokens.accessToken,
              refreshToken: result.tokens.refreshToken || current.refreshToken,
              idToken: result.tokens.idToken || current.idToken,
              expiresAt: now + result.tokens.expiresIn * 1000,
              earliestRefreshAt: result.tokens.earliestRefreshAt,
              scopes: result.tokens.scopes.length > 0 ? result.tokens.scopes : current.scopes,
              savedAt: new Date(now).toISOString(),
            })
            if (result.tokens.idToken) {
              const account = accountFromIdToken(result.tokens.idToken)
              // A refreshed ID token must describe the same ChatGPT account.
              // A different subject means the response was mixed up or
              // tampered with; overwriting the stored identity would silently
              // move this installation onto another account.
              if (current.subject && account.subject && account.subject !== current.subject) {
                outcome = { ok: false, code: 'subject-mismatch', terminal: true }
                return undefined
              }
              if (account.subject) next.subject = account.subject
              if (account.email) next.email = account.email
              if (account.plan) next.plan = account.plan
              if (account.planExpiresAt) next.planExpiresAt = account.planExpiresAt
            }
            outcome = { ok: true, session: next }
            return sessionToRecord(next)
          })
        } catch (err) {
          outcome = { ok: false, code: 'exception', terminal: false }
        }
        return outcome
      }

      const current = readSessionFile()
      if (!current) return { ok: false, code: 'no-session' }
      if (!needsRefresh(current, now)) return { ok: true, session: current, unchanged: true }
      if (!current.refreshToken) return { ok: false, code: 'no-refresh', terminal: true }
      const result = await refreshTokens({ clientId: current.clientId, refreshToken: current.refreshToken }, AbortSignal.timeout(20000), proxyFetch)
      if (!result.ok) return { ok: false, code: result.error || ('http-' + result.status), terminal: terminalRefreshError(result.error), failure: result.failure || null }
      const next = Object.assign({}, current, {
        accessToken: result.tokens.accessToken,
        refreshToken: result.tokens.refreshToken || current.refreshToken,
        idToken: result.tokens.idToken || current.idToken,
        expiresAt: now + result.tokens.expiresIn * 1000,
        earliestRefreshAt: result.tokens.earliestRefreshAt,
        scopes: result.tokens.scopes.length > 0 ? result.tokens.scopes : current.scopes,
        savedAt: new Date(now).toISOString(),
      })
      if (result.tokens.idToken) {
        const account = accountFromIdToken(result.tokens.idToken)
        if (current.subject && account.subject && account.subject !== current.subject) {
          return { ok: false, code: 'subject-mismatch', terminal: true }
        }
      }
      writeSessionFile(next)
      return { ok: true, session: next }
    }

    // Re-read the account's model catalog and rewrite the route on demand.
    // OpenAI adds models over time; without this the list cached at sign-in is
    // all the picker ever shows.
    async function refreshModelsRpc() {
      const flag = readBindFlag()
      if (!flag.bound) {
        return { ok: false, error: { kind: 'unbound', code: 'state.unbound', message: '还没有绑定 ChatGPT 账号' } }
      }
      const refreshed = await refreshSession()
      if (!refreshed.ok || !refreshed.session) {
        const mapped = refreshFailure(refreshed.failure)
        return {
          ok: false,
          error: {
            kind: 'auth',
            code: mapped ? mapped.code : 'token.refresh-failed',
            params: mapped ? mapped.params : null,
            message: '自动续期失败，稍后会自动再试一次',
          },
        }
      }
      const active = refreshed.session
      if (!hasPlanUsage(active.scopes)) {
        return { ok: false, error: { kind: 'plan', code: 'token.plan-usage-missing', message: '这次登录没有允许使用 ChatGPT 套餐额度，请在插件页重新绑定并允许' } }
      }
      const fetched = await fetchModels(active.accessToken)
      if (!fetched.models) {
        const mapped = modelsFailure(fetched.failure)
        return { ok: false, error: { kind: 'models', code: mapped.code, params: mapped.params, message: '没读到这个账号可用的模型，请检查网络或代理设置后重试' } }
      }
      if (!(await injectToken(active.accessToken))) {
        return { ok: false, error: { kind: 'credentials', code: 'credentials.sync-failed', message: '登录信息同步到 DSH 失败，请重试或重新绑定' } }
      }
      modelsCache = fetched.models
      try { writeBindFlag(Object.assign({}, flag, { models: fetched.models })) } catch (err) {}
      const route = await ensureRoute(flag, fetched.models)
      if (!route.ok) {
        return { ok: false, error: { kind: 'route', code: route.code || 'route.unknown', message: route.message } }
      }
      state.ok = true
      state.lastSyncAt = Date.now()
      state.expiresAt = active.planExpiresAt
      state.routeConfigured = true
      state.error = null
      return Object.assign({ ok: true }, getStatusRpc())
    }

    async function syncOnce() {
      const now = Date.now()
      const flag = readBindFlag()
      if (!flag.bound) {
        await clearToken()
        try { await removeOwnedRoute(flag) } catch (err) {}
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = null
        state.routeConfigured = false
        state.error = migrationNotice || { kind: 'unbound', code: 'state.unbound', message: '还没有绑定 ChatGPT 账号' }
        return
      }

      const session = await readSession()
      if (!session) {
        await clearToken()
        try { await removeOwnedRoute(flag) } catch (err) {}
        writeBindFlag(Object.assign({}, flag, { bound: false, routeOwned: false }))
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = null
        state.routeConfigured = false
        state.error = { kind: 'no-login', code: 'state.no-login', message: '找不到登录信息了，请重新绑定' }
        return
      }

      const refreshed = await refreshSession()
      if (!refreshed.ok) {
        if (refreshed.terminal) {
          await deleteSession()
          await clearToken()
          try { await removeOwnedRoute(flag) } catch (err) {}
          writeBindFlag(Object.assign({}, flag, { bound: false, routeOwned: false }))
          state.ok = false
          state.lastSyncAt = now
          state.expiresAt = null
          state.routeConfigured = false
          state.error = { kind: 'auth', code: 'token.refresh-terminal', message: '登录已失效（可能已在 ChatGPT 里断开），请重新绑定' }
          return
        }
        // Non-terminal failure (usually network jitter): the old access token is still usable as long as it has not expired.
        // This used to return directly, so if the first sync after a host restart hit jitter, there would be no token at all
        // in credentials or the proxy, and a perfectly usable login would 401 across the board until the next sync 10 minutes later.
        // Injecting the old token back does not change the failure report (the UI still shows refresh failed and will retry),
        // it just prevents "refresh did not succeed" from also killing "a login that still works".
        if (session.expiresAt > now) {
          try { await injectToken(session.accessToken) } catch (err) {}
        }
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = session.planExpiresAt
        // Network reasons for a refresh failure (DNS / refused / unreachable / timeout / HTTP) carry the concrete error code,
        // so the UI can say whether the proxy is down or the domain cannot be resolved; only an unrecognized one falls back to the generic sentence.
        const refreshDetail = refreshFailure(refreshed.failure)
        state.error = {
          kind: 'auth',
          code: refreshDetail ? refreshDetail.code : 'token.refresh-failed',
          params: refreshDetail ? refreshDetail.params : null,
          message: '自动续期失败，稍后会自动再试一次',
        }
        return
      }

      const active = refreshed.session
      if (!hasPlanUsage(active.scopes)) {
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = active.planExpiresAt
        state.error = { kind: 'plan', code: 'token.plan-usage-missing', message: '这次登录没有允许使用 ChatGPT 套餐额度，请在插件页重新绑定并允许' }
        return
      }

      if (!(await injectToken(active.accessToken))) {
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = active.planExpiresAt
        state.error = { kind: 'credentials', code: 'credentials.sync-failed', message: '登录信息同步到 DSH 失败，请重试或重新绑定' }
        return
      }

      if (modelsCache.length === 0) modelsCache = Array.isArray(flag.models) ? flag.models : []
      let modelsFetchFailure = null
      let fetchedModels = null
      if (modelsCache.length === 0 || flag.modelCatalogVersion !== MODEL_CATALOG_VERSION) {
        const fetched = await fetchModels(active.accessToken)
        if (fetched.models) {
          const current = readBindFlag()
          if (!current.bound || current.boundAt !== flag.boundAt) return
          fetchedModels = fetched.models
        } else {
          modelsFetchFailure = fetched.failure
        }
      }
      const models = fetchedModels || modelsCache
      if (models.length === 0) {
        // Without models, sync must not count as successful: this used to write the route with an empty array and set ok anyway,
        // so the UI showed "connected" while no model was actually usable, and the user had no way to know where it was stuck.
        // Report the matching models.* error code by failure reason, skip the route this round, and retry next round.
        const mapped = modelsFailure(modelsFetchFailure)
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = active.planExpiresAt
        state.routeConfigured = false
        state.error = {
          kind: 'models',
          code: mapped.code,
          params: mapped.params,
          message: '没读到这个账号可用的模型，请检查网络或代理设置后重试',
        }
        return
      }

      const route = await ensureRoute(flag, models)
      if (!route.ok) {
        state.ok = false
        state.lastSyncAt = now
        state.expiresAt = active.planExpiresAt
        state.routeConfigured = false
        state.error = { kind: 'route', code: route.code || 'route.unknown', message: route.message, ...(route.detail ? { detail: route.detail } : {}) }
        return
      }

      if (fetchedModels) {
        const current = readBindFlag()
        if (!current.bound || current.boundAt !== flag.boundAt) return
        modelsCache = fetchedModels
        try { writeBindFlag({ ...current, models: fetchedModels, modelCatalogVersion: MODEL_CATALOG_VERSION }) } catch (err) {}
      }

      state.ok = true
      state.lastSyncAt = now
      state.expiresAt = active.planExpiresAt
      state.routeConfigured = true
      state.error = null

      // Optional quota channel: only renews the Codex login file already on this machine; it never creates one and takes no part in inference.
      // The info bar uses it to query /backend-api/wham/usage; when the file does not exist the module returns immediately.
      if (!quotaKeepInFlight) {
        quotaKeepInFlight = keepCodexQuota(CODEX_AUTH_FILE, {
          enabled: CODEX_QUOTA_KEEP_ENABLED,
          fetchImpl: proxyFetch,
          log: logWarn,
        }).catch(function () { return null }).finally(function () { quotaKeepInFlight = null })
      }
    }

    function sync() {
      // Skip this round while authorization is in progress: authorization saves a new session, and in file mode a sync's
      // refresh write-back could sneak in and overwrite the just-saved new session with the old one.
      // Skipping loses no state — the next sync within 10 minutes after authorization finishes picks it up.
      if (oauthInFlight) return Promise.resolve()
      if (syncInFlight) return syncInFlight
      syncInFlight = syncOnce().catch(function () {
        state.ok = false
        state.lastSyncAt = Date.now()
        state.error = { kind: 'exception', code: 'sync.exception', message: '同步时出了点问题，稍后会自动再试一次' }
      }).finally(function () { syncInFlight = null })
      return syncInFlight
    }

    function deferred() {
      let resolve = null
      const promise = new Promise(function (res) { resolve = res })
      return { promise: promise, resolve: resolve }
    }

    async function openOAuthBrowser(authorizeUrl) {
      const shell = (ctx && ctx.shell) || ctx.get('shell')
      if (!shell || typeof shell.run !== 'function') return false
      // Defence in depth: only the official endpoint is ever handed to a shell,
      // even though buildAuthorizeUrl already fixed the origin.
      if (!isTrustedAuthorizeUrl(authorizeUrl)) return false
      const platform = typeof process !== 'undefined' && process.platform ? process.platform : ''
      const openCmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd /c start ""' : 'xdg-open'
      const quoted = quoteShellArgument(authorizeUrl, platform)
      if (quoted === null) return false
      const request = { command: openCmd + ' ' + quoted }
      try {
        const result = await shell.run(typeof shell.resolve === 'function' ? shell.resolve(request) : request)
        return !result || result.exitCode === 0 || result.exitCode === undefined
      } catch (err) {
        return false
      }
    }

    function startCallbackServer(expectedState, language) {
      return new Promise(function (resolve, reject) {
        const gate = deferred()
        let accepted = false
        const server = createServer(function (req, res) {
          // DNS-rebinding defence: the listener is bound to 127.0.0.1, so a
          // browser tricked into resolving an attacker name to loopback would
          // still send that name in Host. Only the exact loopback authority is
          // accepted.
          const address = server.address()
          const expectedHost = address && typeof address === 'object' ? '127.0.0.1:' + address.port : null
          if (expectedHost !== null && req.headers.host !== expectedHost) {
            respondOAuthPage(res, 400, 'oauth.invalidAddress', language)
            return
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            respondOAuthPage(res, 405, 'oauth.notFound', language)
            return
          }
          let url = null
          try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch (err) {
            respondOAuthPage(res, 400, 'oauth.invalidAddress', language)
            return
          }
          if (url.pathname !== CALLBACK_PATH) {
            respondOAuthPage(res, 404, 'oauth.notFound', language)
            return
          }
          const returnedState = url.searchParams.get('state') || ''
          if (typeof expectedState !== 'string' || expectedState.length === 0 || !constantTimeEqual(returnedState, expectedState)) {
            respondOAuthPage(res, 400, 'oauth.invalidState', language)
            return
          }
          if (accepted) {
            respondOAuthPage(res, 409, 'oauth.invalidState', language)
            return
          }
          accepted = true
          const parsed = parseCallbackParams({
            error: url.searchParams.get('error'),
            code: url.searchParams.get('code'),
            state: url.searchParams.get('state'),
            client_id: url.searchParams.get('client_id'),
            scope: url.searchParams.get('scope'),
          })
          if (parsed.error) {
            respondOAuthPage(res, 400, 'error.oauth.declined', language)
            gate.resolve({ error: parsed.error })
            return
          }
          if (!parsed.code) {
            respondOAuthPage(res, 400, 'oauth.missingCode', language)
            gate.resolve({ error: 'missing_code' })
            return
          }
          respondOAuthPage(res, 200, 'oauth.complete', language)
          gate.resolve({ code: parsed.code, clientId: parsed.clientId })
        })
        server.on('error', reject)
        server.listen(0, '127.0.0.1', function () {
          const address = server.address()
          const port = address && typeof address === 'object' ? address.port : 0
          resolve({
            server: server,
            redirectUri: 'http://127.0.0.1:' + port + CALLBACK_PATH,
            result: gate.promise,
            close: function () {
              try { server.close() } catch (err) {}
              try { server.closeAllConnections && server.closeAllConnections() } catch (err) {}
            },
          })
        })
      })
    }

    async function runOAuthFlow(input) {
      let callbackTimer = null
      try {
        const callback = await Promise.race([
          input.listener.result,
          new Promise(function (resolve) {
            callbackTimer = setTimeout(function () { resolve({ timeout: true }) }, OAUTH_CALLBACK_TIMEOUT_MS)
          }),
        ])
        if (callbackTimer) { clearTimeout(callbackTimer); callbackTimer = null }
        if (!callback || callback.timeout) {
          oauthLastError = { kind: 'timeout', code: 'oauth.timeout', message: '等了 5 分钟没等到授权结果，已取消。请再点一次「绑定 ChatGPT 账号」' }
          return
        }
        if (callback.error) {
          oauthLastError = { kind: 'declined', code: 'oauth.declined', message: '授权在浏览器里被取消了。想继续用就再点一次绑定，并在页面上允许使用套餐额度' }
          return
        }

        const issuedClientId = callback.clientId || input.clientId
        if (!issuedClientId || issuedClientId === DYNAMIC_CLIENT_ID) {
          oauthLastError = { kind: 'registration', code: 'oauth.registration-incomplete', message: '授权回调里没有拿到本应用的注册信息，请重新绑定' }
          return
        }
        if (input.clientId !== DYNAMIC_CLIENT_ID && callback.clientId && callback.clientId !== input.clientId) {
          oauthLastError = { kind: 'registration', code: 'oauth.registration-mismatch', message: '这次授权返回的账号与之前保存的不一致，请重新绑定' }
          return
        }

        const exchanged = await exchangeAuthorizationCode({
          clientId: issuedClientId,
          code: callback.code,
          verifier: input.verifier,
          redirectUri: input.listener.redirectUri,
        }, undefined, proxyFetch)
        if (!exchanged.ok) {
          const mapped = exchangeFailure(exchanged.failure)
          oauthLastError = {
            kind: 'exchange',
            code: mapped.code,
            params: mapped.params,
            message: '授权完成了，但没取到登录信息。请检查网络或代理设置后重试',
          }
          return
        }
        if (!exchanged.tokens.idToken) {
          oauthLastError = { kind: 'id-token', code: 'oauth.id-token-invalid', message: '登录信息不完整（缺少身份令牌），请重新绑定' }
          return
        }

        let claims = null
        try {
          claims = await verifyIdToken(exchanged.tokens.idToken, { clientId: issuedClientId, nonce: input.nonce }, { fetch: proxyFetch })
        } catch (err) {
          const mapped = idTokenFailure(err && err.failure ? err.failure : null)
          oauthLastError = {
            kind: 'id-token',
            code: mapped.code,
            params: mapped.params,
            message: mapped.code === 'oauth.id-token-invalid'
              ? '登录信息校验失败，请检查系统时间后重试'
              : '校验登录信息时连不上 OpenAI，请检查网络或代理设置后重试',
          }
          return
        }

        if (!hasPlanUsage(exchanged.tokens.scopes)) {
          oauthLastError = { kind: 'plan', code: 'oauth.plan-usage-missing', message: '登录成功了，但没有允许本应用使用 ChatGPT 套餐额度。请重新绑定，并在授权页允许「使用套餐额度」' }
          return
        }

        const now = Date.now()
        const account = accountFromIdToken(exchanged.tokens.idToken)
        // A rebind must not silently replace one ChatGPT account with another.
        // OpenAI's SIWC guidance is to confirm that the verified identity
        // matches the selected account before replacing credentials; switching
        // accounts stays an explicit Unbind -> Bind action.
        const previousSession = await readSession()
        const nextSubject = account.subject || claims.sub
        if (previousSession && previousSession.subject && nextSubject && previousSession.subject !== nextSubject) {
          oauthLastError = {
            kind: 'account',
            code: 'oauth.registration-mismatch',
            message: 'This sign-in belongs to a different ChatGPT account. Unbind first if you want to switch accounts.',
          }
          return
        }
        const session = {
          version: 1,
          clientId: issuedClientId,
          hostId: input.hostId,
          subject: account.subject || claims.sub,
          email: account.email,
          plan: account.plan,
          planExpiresAt: account.planExpiresAt,
          idToken: exchanged.tokens.idToken,
          accessToken: exchanged.tokens.accessToken,
          refreshToken: exchanged.tokens.refreshToken,
          expiresAt: now + exchanged.tokens.expiresIn * 1000,
          earliestRefreshAt: exchanged.tokens.earliestRefreshAt,
          scopes: exchanged.tokens.scopes,
          savedAt: new Date(now).toISOString(),
        }
        // Keep the old session before overwriting it: if any step fails after saving, the user's
        // previously working login must not be buried with it. If a rebind fails midway (network jitter, host not ready),
        // restore the old session, so the worst case is "this bind did not happen" rather than "the old one is gone too".
        await saveSession(session)
        const abandonNewSession = async function () {
          if (previousSession) {
            try { await saveSession(previousSession) } catch (err) {}
          } else {
            await deleteSession()
          }
        }

        const fetched = await fetchModels(session.accessToken)
        const models = fetched.models || modelsCache
        if (!models || models.length === 0) {
          await abandonNewSession()
          const mapped = modelsFailure(fetched.failure)
          oauthLastError = {
            kind: 'models',
            code: mapped.code,
            params: mapped.params,
            message: '登录成功了，但没读到这个账号可用的模型。请检查网络或代理设置后重试',
          }
          return
        }
        modelsCache = models

        const previousFlag = readBindFlag()
        const routeResult = await ensureRoute(previousFlag, models)
        if (!routeResult.ok) {
          await abandonNewSession()
          oauthLastError = { kind: 'route', code: routeResult.code || 'route.unknown', message: routeResult.message }
          return
        }

        const chosen = pickDefaultModel(models, input.previousModel)
        let defaultModel = { ok: false, previous: null }
        try {
          defaultModel = await configureDefaultModel(chosen)
          // The new route was just written to settings, so the host's model catalog may not be refreshed yet; retry once briefly.
          if (!defaultModel.ok) {
            await new Promise(function (resolve) { setTimeout(resolve, 800) })
            defaultModel = await configureDefaultModel(chosen)
          }
        } catch (err) {
          defaultModel = { ok: false, previous: null }
        }
        defaultModelWarning = defaultModel.ok ? null : { kind: 'default-model', code: 'oauth.default-model-manual', message: '绑定成功，但没设为默认模型。请到「模型」设置里选一次 ChatGPT' }

        if (!(await injectToken(session.accessToken))) {
          await removeOwnedRoute({ routeOwned: true })
          await abandonNewSession()
          oauthLastError = { kind: 'credentials', code: 'oauth.credentials-failed', message: '绑定失败：登录信息没能交给 DSH。请重试' }
          return
        }

        writeBindFlag({
          bound: true,
          clientId: issuedClientId,
          hostId: input.hostId,
          email: session.email,
          plan: session.plan,
          models: models,
          modelCatalogVersion: fetched.models ? MODEL_CATALOG_VERSION : previousFlag.modelCatalogVersion,
          routeOwned: true,
          defaultModelManaged: Boolean(defaultModel.previous),
          previousDefaultModel: defaultModel.previous,
          credentialManaged: true,
        })
        state.ok = true
        state.lastSyncAt = Date.now()
        state.expiresAt = session.planExpiresAt
        state.routeConfigured = true
        state.error = defaultModelWarning
        oauthLastError = null
        migrationNotice = null
      } catch (err) {
        oauthLastError = { kind: 'exception', code: 'oauth.exception', message: '绑定时出了点问题，请重试' }
      } finally {
        oauthInFlight = false
      }
    }

    async function startOAuthRpc(args) {
      if (oauthInFlight) return { ok: false, oauthInFlight: true, error: { kind: 'in-flight', code: 'oauth.in-flight', message: '正在等你在浏览器里完成授权，请稍候' } }
      oauthInFlight = true
      oauthLastError = null
      // Let the in-flight sync settle first, so its refresh write-back does not interleave with saving the new session next.
      if (syncInFlight) { try { await syncInFlight } catch (err) {} }
      await ensureProxy()
      if (!proxy) {
        oauthInFlight = false
        return { ok: false, error: { kind: 'proxy', code: 'proxy.start-failed', message: '本地 ChatGPT 通道没起来，请重启 DSH 再试' } }
      }
      const flag = readBindFlag()
      const hostId = flag.hostId || ensureHostId()
      const pkce = createPkcePair(randomBytes, createHash)
      const stateValue = newState(randomBytes)
      const nonce = randomBytes(24).toString('base64url')
      let listener = null
      try {
        listener = await startCallbackServer(stateValue, args && args.language)
      } catch (err) {
        oauthInFlight = false
        return { ok: false, error: { kind: 'port-busy', code: 'oauth.port-busy', params: { port: 0 }, message: '本机回调端口没起来，请重试' } }
      }
      const clientId = flag.clientId || DYNAMIC_CLIENT_ID
      const authorizeUrl = buildAuthorizeUrl({
        clientId: clientId,
        hostId: hostId,
        redirectUri: listener.redirectUri,
        state: stateValue,
        nonce: nonce,
        codeChallenge: pkce.challenge,
        agentNameHint: APP_NAME_HINT,
      })
      openOAuthBrowser(authorizeUrl).catch(function () {})
      runOAuthFlow({
        listener: listener,
        verifier: pkce.verifier,
        nonce: nonce,
        clientId: clientId,
        hostId: hostId,
        previousModel: flag.models && flag.models.length > 0 ? pickDefaultModel(flag.models, null) : null,
      }).catch(function () {
        oauthLastError = { kind: 'exception', code: 'oauth.exception', message: '绑定时出了点问题，请重试' }
        oauthInFlight = false
      }).finally(function () {
        try { listener.close() } catch (err) {}
      })
      return { ok: true, authorizeUrl: authorizeUrl, oauthInFlight: true }
    }

    async function unbindRpc() {
      if (oauthInFlight) return { ok: false, error: { kind: 'in-flight', code: 'unbind.in-flight', message: '授权还在进行中，请先完成或等它超时' } }
      try {
        const flag = readBindFlag()
        const session = await readSession()
        let revocation = null
        if (session && session.refreshToken && session.clientId) {
          const revoked = await revokeRefreshToken({ clientId: session.clientId, refreshToken: session.refreshToken }, AbortSignal.timeout(10000), proxyFetch)
          // Local cleanup always proceeds; an unconfirmed remote revocation is
          // reported so the user can disconnect the app in ChatGPT Settings.
          if (!revoked || !revoked.ok) revocation = 'unconfirmed'
        }
        await removeOwnedRoute(flag)
        await restoreDefaultModel(flag)
        await clearToken()
        await deleteSession()
        writeBindFlag({
          bound: false,
          clientId: flag.clientId,
          hostId: flag.hostId,
          email: flag.email,
          plan: flag.plan,
          routeOwned: false,
          credentialManaged: false,
        })
        state.ok = false
        state.lastSyncAt = Date.now()
        state.expiresAt = null
        state.routeConfigured = false
        migrationNotice = null
        defaultModelWarning = null
        if (revocation === 'unconfirmed') logWarn('remote token revocation was not confirmed; the local sign-in was removed')
        state.error = { kind: 'unbound', code: 'unbind.done', message: '已经解除绑定' }
        tokenInjected = null
        // The model cache belongs to the binding just removed: if it is not cleared, the next binding would fall back
        // to the previous account's model list when fetching models fails, mixing up accounts.
        modelsCache = []
        return { ok: true, bound: false, revocation: revocation }
      } catch (err) {
        return { ok: false, error: { kind: 'exception', code: 'unbind.exception', message: '解绑失败，请重试' } }
      }
    }

    function getStatusRpc() {
      const flag = readBindFlag()
      const account = flag.bound && (flag.email || flag.plan)
        ? { email: maskEmail(flag.email), plan: planDisplayName(flag.plan) }
        : null
      const preference = readPreferences().defaultEffort
      const levels = offeredEffortLevels(modelsCache)
      return {
        ok: state.ok,
        bound: flag.bound,
        oauthInFlight: oauthInFlight,
        expiresAt: state.expiresAt,
        lastSyncAt: state.lastSyncAt,
        error: oauthLastError || state.error,
        routeConfigured: state.routeConfigured,
        account: account,
        effort: {
          preference: preference,
          // Empty array = no usable models yet; the settings page hides the effort card based on it.
          levels: levels,
          // null and preference is not auto: this level does not apply to the current models, so the route does not write it.
          applied: preference === 'auto' ? 'auto' : (applicableDefaultEffort(preference, modelsCache) === null ? null : preference),
        },
      }
    }

    function migrateLegacy() {
      if (existsSync(BIND_FILE)) return
      if (!existsSync(OLD_BIND_FILE)) return
      let old = null
      try { old = JSON.parse(readFileSync(OLD_BIND_FILE, 'utf8')) } catch (err) { old = null }
      if (old && old.bound === true) {
        migrationNotice = { kind: 'migrated', code: 'state.migrated', message: '旧版 Codex 登录已停用。请点「绑定 ChatGPT 账号」，用官方 Sign in with ChatGPT 重新绑定一次' }
        try { writeBindFlag({ bound: false }) } catch (err) {}
      }
      try { unlinkSync(OLD_BIND_FILE) } catch (err) {}
      removeLegacyRoute().catch(function () {})
      const service = credentials()
      if (old && old.credentialManaged === true && service && typeof service.unset === 'function') {
        service.unset(OLD_TOKEN_REF).catch(function () {})
      }
    }

    const ROUTE_PREFIX = '/_dsh/dsh-chatgpt-sub'
    const ROUTES = {
      getUpdateState: async function () { return updateStatePayload() },
      checkUpdate: async function () {
        if (selfUpdater) {
          const update = await selfUpdater.run({ mode: 'check', manual: true })
          if (update && typeof update.latest === 'string') {
            updateLatestCache.value = update.latest
            updateLatestCache.expiresAt = Date.now() + updateLatestTtlMs()
          }
        }
        return updateStatePayload()
      },
      enterUpdatePage: async function () { updatePageVisited = true; return { deferredUntilRestart: true } },
      installUpdate: async function (args) {
        if (selfUpdater) {
          const force = !!(args && typeof args === 'object' && args.force === true)
          const update = await selfUpdater.run({ mode: 'install', manual: true, force: force })
          if (update && typeof update.latest === 'string') {
            updateLatestCache.value = update.latest
            updateLatestCache.expiresAt = Date.now() + updateLatestTtlMs()
          }
        }
        return updateStatePayload()
      },
      runUpdateCheck: async function (args) { return ROUTES.checkUpdate(args) },
      setUpdateAuto: async function (args) {
        if (selfUpdater) selfUpdater.setAutoUpdate(!(args && args.enabled === false))
        return updateStatePayload()
      },
      rollbackUpdate: async function () {
        const result = selfUpdater ? selfUpdater.rollback() : { restored: false, reason: 'disabled' }
        return Object.assign({}, await updateStatePayload(), { rollback: result })
      },
      getCodexBridgeStatus: function () { return getStatusRpc() },
      setDefaultEffort: async function (args) {
        const value = args && typeof args.effort === 'string' ? args.effort : ''
        if (value !== 'auto' && !EFFORT_LEVELS.includes(value)) {
          return { ok: false, error: { code: 'effort.invalid', message: '不认识的推理档位：' + value } }
        }
        try { writePreferences({ defaultEffort: value }) } catch (err) {
          return { ok: false, error: { code: 'effort.save-failed', message: '档位没保存下来，请重试' } }
        }
        // The reasoning in the route must follow: just run sync again (ensureRoute rebuilds it from the new preference).
        try { await sync() } catch (err) {}
        return Object.assign({ ok: true }, getStatusRpc())
      },
      startCodexOAuth: function (args) { return startOAuthRpc(args) },
      refreshModels: function () { return refreshModelsRpc() },
      unbindCodex: function () { return unbindRpc() },
      getProxyState: function () { return proxyRuntime.getState({ refresh: true }) },
      setProxyConfig: function (args) { return proxyRuntime.setConfig(args) },
    }
    const MUTATING = { startCodexOAuth: true, refreshModels: true, unbindCodex: true, setDefaultEffort: true, checkUpdate: true, enterUpdatePage: true, installUpdate: true, runUpdateCheck: true, setUpdateAuto: true, rollbackUpdate: true, setProxyConfig: true }

    // Read contract: see src/http-body.js — over-limit only rejects without destroying the connection, so a 413 can be sent.
    const readBody = readRequestBody

    function respond(res, status, payload) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }

    ctx.inject(['connection', 'webServer'], function (webCtx) {
      webCtx.effect(function () {
        try {
          const dispose = webCtx.webServer.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            handler: async function (req, res) {
              try {
                // Since DSH 0.2.3 the Connection refactor removed requestRejection: routes are now admitted by the auth declaration
                // made at registration (required by default; unauthenticated requests are stopped at the framework layer), so this manual
                // check in the plugin is redundant on new hosts. Calling a nonexistent method without a guard throws a TypeError,
                // which the catch below turns into a 500, and every route on the settings page stops working (the same root cause as
                // dsh-bottom-info-bar Issue #313, which was fixed in v1.27.3 with the same guard). Therefore: when the host still
                // provides requestRejection, call it as before; when it does not exist, skip the manual check and leave admission to the framework's default policy.
                const rejection = typeof webCtx.connection.requestRejection === 'function'
                  ? webCtx.connection.requestRejection(req)
                  : undefined
                if (rejection !== undefined) {
                  respond(res, rejection, { error: rejection === 401 ? 'authentication required' : 'request rejected' })
                  return
                }
                const url = new URL(req.url || '/', 'http://localhost')
                const path = url.pathname
                if (!path.startsWith(ROUTE_PREFIX + '/')) { respond(res, 404, { error: 'not found' }); return }
                const method = decodeURIComponent(path.slice(ROUTE_PREFIX.length + 1))
                if (!Object.hasOwn(ROUTES, method)) { respond(res, 404, { error: 'unknown method: ' + method }); return }
                if (Object.hasOwn(MUTATING, method)) {
                  if (req.method !== 'POST') { respond(res, 405, { error: 'mutating methods require POST' }); return }
                  // CSRF defence: a cross-origin page can send a simple POST but
                  // cannot set a custom header without a CORS preflight, which
                  // this route never approves. A JSON content type is required
                  // for the same reason: HTML forms cannot send it.
                  if (req.headers['x-dsh-chatgpt-sub'] !== '1') { respond(res, 403, { error: 'missing plugin request header' }); return }
                  if (isCrossSiteRequest(req.headers)) { respond(res, 403, { error: 'cross-site request rejected' }); return }
                }
                let args = null
                if (req.method === 'POST') {
                  const contentType = String(req.headers['content-type'] || '').toLowerCase()
                  if (!contentType.startsWith('application/json')) { respond(res, 415, { error: 'content-type must be application/json' }); return }
                  const raw = await readBody(req, 64 * 1024)
                  if (raw.length > 0) { try { args = JSON.parse(raw) } catch (e) { respond(res, 400, { error: 'invalid JSON body' }); return } }
                }
                const result = await ROUTES[method](args)
                respond(res, 200, result)
              } catch (err) {
                const status = (err && err.status) || 500
                // On 413 the request body has not been fully read: declare connection close, and the server finishes after the response is delivered.
                if (status === 413) { try { res.setHeader('connection', 'close') } catch (headerErr) {} }
                respond(res, status, { error: status === 500 ? 'internal error' : redactError(err) })
              }
            },
          })
          return function () { dispose() }
        } catch (err) {
          logWarn('webServer route registration failed: ' + redactError(err))
        }
      }, 'dsh-chatgpt-sub: Web routes')
    }, 'dsh-chatgpt-sub: Web routes')

    migrateLegacy()
    ensureProxy().then(function () { return sync() })
    // Ensure the proxy is still alive before each sync round: rebuild it here when the local channel was shut down,
    // instead of letting the route keep pointing at a port nobody is listening on.
    ctx.interval(function () { return ensureProxy().then(sync) }, SYNC_INTERVAL_MS)
  },
}

function respondOAuthPage(res, status, key, language) {
  const tag = typeof language === 'string' ? language.toLowerCase().replace(/_/g, '-') : 'en'
  const selected = /^zh-(hant|tw|hk|mo)(-|$)/.test(tag) ? 'zh-hant' : tag
  const id = Object.hasOwn(LOCALES, selected) ? selected : Object.hasOwn(LOCALES, selected.split('-')[0]) ? selected.split('-')[0] : 'en'
  const dictionary = LOCALES[id]
  const message = dictionary[key] || LOCALES.en[key] || dictionary['error.oauth.exception']
  const escapeHtml = function (value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  const html = '<!DOCTYPE html><html lang="' + escapeHtml(id) + '"><head><meta charset="utf-8"><title>ChatGPT</title></head>' +
    '<body style="font-family:system-ui,sans-serif;padding:3rem 2rem;text-align:center;background:#f7f7f8">' +
    '<h2 style="color:#0d0d0d">' + escapeHtml(message) + '</h2>' +
    '<p style="color:#555">' + escapeHtml(dictionary['oauth.hint']) + '</p></body></html>'
  res.statusCode = status
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  // The page is static HTML with inline styles and no scripts: lock it down so
  // a future change cannot turn it into an injection sink.
  const headers = oauthPageSecurityHeaders()
  for (const name of Object.keys(headers)) res.setHeader(name, headers[name])
  res.end(html)
}

export { respondOAuthPage }
