// Package self-updates: verified archive, package-only writes, backup and rollback.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

import { describeInstallOwner } from './install-owner.js'
import { PACKAGE_NAME, UPDATE_REGISTRY_ORIGIN, compareSemver, parseSemver } from './version.js'
import { redactValue } from './redact.js'
// Downstream (tests) take the version API from this module: the names stay the same, forwarded to version.js (the single definition site).
export { PACKAGE_NAME, compareSemver, parseSemver }

// Paths the self-update is allowed to replace: exactly the distribution content declared by the files field of package.json.
// A whitelist, not a blacklist -- a new kind of distribution content must be added explicitly; writing "somewhere else on the side" is not allowed.
const PAYLOAD_ROOTS = ['lib/', 'locale/', 'docs/']
const PAYLOAD_FILES = ['package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.zh-CN.md']

export function isAllowedPayloadPath(relative) {
  if (typeof relative !== 'string' || relative.length === 0) return false
  return PAYLOAD_FILES.includes(relative) || PAYLOAD_ROOTS.some((root) => relative.startsWith(root))
}

// Safely join a relative path under a base directory: reject absolute paths, drive letters, empty segments, '.', '..' and NUL,
// then assert again that the resolved result really is inside the base directory (belt and braces, guarding against normalisation edge cases).
export function resolveSafePath(baseDir, relative) {
  if (typeof relative !== 'string' || relative.length === 0) return null
  const normalized = relative.split('\\').join('/')
  if (normalized.startsWith('/') || isAbsolute(relative)) return null
  if (/^[A-Za-z]:/.test(normalized)) return null
  if (normalized.includes('\0')) return null
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  const base = resolve(baseDir)
  const full = resolve(base, normalized)
  // When the base directory itself ends with a separator (most typically the root directory '/'), sep cannot be appended directly, otherwise '//x' never matches
  // and a legitimate path is misjudged as an escape -- caught on 2026-09-25 when tests/test-self-update.mjs first reached this branch.
  const boundary = base.endsWith(sep) ? base : base + sep
  if (full !== base && !full.startsWith(boundary)) return null
  return full
}

// A lexical path inside the package directory is not enough: if an existing intermediate directory is a symbolic link, `lib/x.js` can still be written outside the package.
// Self-update supports real-directory installations only; when a link is found its target is not guessed, and the whole update is refused. When the leaf file itself is a link,
// rename replaces the link instead of following it, so checking only the directory chain is sufficient.
function resolveSafePayloadTarget(baseDir, relative) {
  const full = resolveSafePath(baseDir, relative)
  if (!full || !isAllowedPayloadPath(relative)) return null
  const base = resolve(baseDir)
  try {
    if (lstatSync(base).isSymbolicLink()) return null
    let cursor = dirname(full)
    while (cursor !== base) {
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) return null
      const parent = dirname(cursor)
      if (parent === cursor) return null
      cursor = parent
    }
  } catch {
    return null
  }
  return full
}

// Normalising failure reasons (added in the third round on 2026-09-25): state.lastError used to hold the raw technical error (e.g.
// "unexpected end of file"), and the UI could only dump it at the user as-is -- the user saw a line of English error text, neither understanding it
// nor knowing whether they were at risk. Here errors are mapped to stable codes that the UI turns into plain language; the raw error is still written to update-log.jsonl
// for diagnosis (see the catch in runOnce).
// The mapping recognizes both "codes" and "raw errors", so old values stored in historical state files are translated correctly too.
// Order is priority: a more specific pattern must come before a broader one, otherwise the broad one matches first
// ("download failed: too large" was once taken by download-failed; caught on 2026-09-25 by the new normalisation unit test).
const UPDATE_ERROR_PATTERNS = [
  ['incomplete-download', /unexpected end of file|invalid tar|incorrect header check|invalid distance|invalid checksum|too short|not in gzip/i],
  ['integrity-mismatch', /integrity mismatch/i],
  ['too-large', /too large/i],
  ['download-failed', /download failed|empty body|fetch failed|abort/i],
  ['payload-mismatch', /package name mismatch|version mismatch|has no package\.json|not valid JSON|not semver/i],
  ['payload-unsafe', /path not allowed|path escapes|refusing to write outside/i],
  ['check-failed', /check-failed/i],
]
export const UPDATE_ERROR_KINDS = ['incomplete-download', 'integrity-mismatch', 'download-failed', 'too-large', 'payload-mismatch', 'payload-unsafe', 'check-failed', 'unknown']

export function describeUpdateError(value) {
  const text = typeof value === 'string' ? value : (value && value.message) || ''
  if (text.length === 0) return 'unknown'
  if (UPDATE_ERROR_KINDS.includes(text)) return text
  for (const [kind, pattern] of UPDATE_ERROR_PATTERNS) {
    if (pattern.test(text)) return kind
  }
  return 'unknown'
}

// Three-way classification of the restart direction (2026-10-13, kept in sync with dsh-bottom-info-bar): 'update' = the disk already has the new version;
// 'rollback' = the user clicked "roll back to the previous version" and the version will go back after restart; 'downgrade' = the disk is older than the running version,
// but the engine has no rollback record for this user -- i.e. the disk was swapped to an older version by something outside the plugin
// (typically: DSH's own plugin installation reinstalled the package as an older version, or an old package was installed manually).
//
// Why they must be separated: the only thing the three have in common is "takes effect after restart"; "who moved the version this way" is completely different. The host used to
// conclude "the user rolled back" from "disk version < running version" alone, so a user who had never clicked rollback saw "Rolled back to the previous version X."
// while the fact row's "running version" still showed the new one -- the UI contradicting itself.
//
// The criterion is holdVersion: rollback() writes "the version that was rolled back" into it. When rolling back after restarting into the new version,
// holdVersion equals the running version exactly, and that is the only proof that "this restart will move the version back, and the user did it themselves".
// Without that proof we can only state it neutrally (the version on disk is older than the running one), and never invent an action for the user that they did not take.
export function classifyRestart(payload) {
  const disk = payload && payload.diskVersion
  const running = payload && payload.runningVersion
  const held = payload && payload.holdVersion
  const delta = compareSemver(disk, running)
  if (delta > 0) return 'update'
  if (delta === 0) return null
  const proven = typeof held === 'string' && held.length > 0 && held === running
  return proven ? 'rollback' : 'downgrade'
}

// parseSemver / compareSemver are in version.js (the single definition site, forwarded at the top of this module).

// ---------- tar parsing ----------
// npm's tarball is gzip + ustar (long paths use pax extended headers). This exists only to unpack our own package,
// so it accepts only regular files and directories and ignores symlinks and the other types (our distribution content has none).

function readTarText(header, start, length) {
  const slice = header.subarray(start, start + length)
  let end = slice.length
  while (end > 0 && (slice[end - 1] === 0 || slice[end - 1] === 0x20)) end--
  return slice.subarray(0, end).toString('utf8')
}

// The content of a pax extended header is a series of "total-length key=value\n" records; we only care about path.
function readPaxPath(chunk) {
  const text = chunk.toString('utf8')
  let cursor = 0
  let path = null
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor)
    if (space < 0) break
    const length = Number(text.slice(cursor, space))
    if (!Number.isFinite(length) || length <= 0 || cursor + length > text.length) break
    const record = text.slice(space + 1, cursor + length)
    const eq = record.indexOf('=')
    if (eq > 0 && record.slice(0, eq) === 'path') path = record.slice(eq + 1).replace(/\n$/, '')
    cursor += length
  }
  return path
}

export function parseTar(buffer) {
  const entries = []
  let offset = 0
  let paxPath = null
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    // Consecutive all-zero blocks mark the end of the archive
    let allZero = true
    for (let i = 0; i < header.length; i++) {
      if (header[i] !== 0) { allZero = false; break }
    }
    if (allZero) break
    const rawName = readTarText(header, 0, 100)
    const size = parseInt(readTarText(header, 124, 12).replace(/[^0-7]/g, ''), 8)
    if (!Number.isFinite(size) || size < 0) break
    const typeflag = String.fromCharCode(header[156] || 0x30)
    const prefix = readTarText(header, 345, 155)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const next = dataStart + Math.ceil(size / 512) * 512
    if (dataEnd > buffer.length) break
    if (typeflag === 'x') {
      paxPath = readPaxPath(buffer.subarray(dataStart, dataEnd))
      offset = next
      continue
    }
    const name = paxPath || (prefix.length > 0 ? prefix + '/' + rawName : rawName)
    paxPath = null
    if (typeflag === '0' || typeflag === '\0') {
      entries.push({ path: name, data: buffer.subarray(dataStart, dataEnd) })
    }
    offset = next > dataStart ? next : dataStart + 512
  }
  return entries
}

// After gunzip, take only entries under the package/ prefix and strip that prefix. Any other prefix in the tarball (there are none) is ignored.
export function extractPackageFiles(tarballBuffer) {
  const entries = parseTar(gunzipSync(tarballBuffer))
  const files = []
  for (const entry of entries) {
    const normalized = entry.path.split('\\').join('/')
    if (!normalized.startsWith('package/')) continue
    const relative = normalized.slice('package/'.length)
    if (relative.length === 0) continue
    files.push({ path: relative, data: entry.data })
  }
  return files
}

// Verification: integrity (the sha512 from the registry) → package identity (name / version) → path whitelist.
// Any failing check throws, and the caller gives up the whole update accordingly (nothing is ever written to disk).
export function verifyPayload(files, options) {
  const { integrity, version } = options || {}
  if (!Array.isArray(files)) throw new Error('payload files are invalid')
  const seenPaths = new Set()
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || seenPaths.has(file.path)) {
      throw new Error('payload has duplicate or invalid path: ' + String(file && file.path))
    }
    seenPaths.add(file.path)
  }
  const manifestFile = files.find((file) => file.path === 'package.json')
  if (!manifestFile) throw new Error('payload has no package.json')
  let manifest
  try {
    manifest = JSON.parse(manifestFile.data.toString('utf8'))
  } catch {
    throw new Error('payload package.json is not valid JSON')
  }
  if (manifest.name !== PACKAGE_NAME) throw new Error('payload package name mismatch: ' + String(manifest.name))
  if (version && manifest.version !== version) throw new Error('payload version mismatch: ' + String(manifest.version) + ' != ' + version)
  if (parseSemver(manifest.version) === null) throw new Error('payload version is not semver: ' + String(manifest.version))
  if (typeof integrity === 'string' && integrity.length > 0) {
    const [algorithm, expected] = integrity.split('-')
    // When a checksum is supplied it must be verifiable: any algorithm other than sha512 is rejected; never "skip verification because we do not understand it".
    if (algorithm !== 'sha512' || !expected) throw new Error('payload integrity uses an unsupported algorithm: ' + String(algorithm))
    const digest = createHash('sha512').update(options.tarball).digest('base64')
    if (digest !== expected) throw new Error('payload integrity mismatch')
  }
  for (const file of files) {
    if (!isAllowedPayloadPath(file.path)) throw new Error('payload path not allowed: ' + file.path)
    if (resolveSafePath('/', file.path) === null) throw new Error('payload path escapes: ' + file.path)
  }
  return manifest
}

// ---------- writing to disk ----------
// Backup + replace + rollback. Replacement is an atomic write per file (temp file + rename); the batch as a whole is not atomic,
// so on failure it must roll back to the backup state: first delete the files added by this run, then copy the backed-up files back.
function listPayloadFiles(baseDir) {
  const found = []
  const walk = (dir, prefix) => {
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const full = join(dir, name)
      const relative = prefix ? prefix + '/' + name : name
      let info
      // Do not follow symlinks: the backup stage must never read files outside the package directory because of an anomalous link.
      try { info = lstatSync(full) } catch { continue }
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) walk(full, relative)
      // .update-tmp is the temporary file of a replacement in progress: a fragment left by a crashed replacement is not package content,
      // and once backed up it would be "restored" into the package directory by rollback as a real file, so it must be skipped.
      else if (!name.endsWith('.update-tmp') && isAllowedPayloadPath(relative)) found.push(relative)
    }
  }
  walk(baseDir, '')
  return found
}

export function applyPayload(files, context) {
  const { packageDir, backupDir, log } = context || {}
  if (!packageDir || !backupDir) throw new Error('applyPayload needs packageDir and backupDir')
  if (!Array.isArray(files)) throw new Error('applyPayload needs files')
  // Pre-check everything first, so a failing path late in the list does not leave earlier valid files already replaced.
  const targets = files.map((file) => {
    const path = file && file.path
    const target = resolveSafePayloadTarget(packageDir, path)
    if (!target) throw new Error('refusing to write outside package or through a symbolic link: ' + String(path))
    return { file, target }
  })
  const before = listPayloadFiles(packageDir)
  // Back up the current content (including the directory structure) for rollback on failure
  rmSync(backupDir, { recursive: true, force: true })
  mkdirSync(backupDir, { recursive: true })
  const backedUp = []
  for (const relative of before) {
    const source = resolveSafePath(packageDir, relative)
    const target = resolveSafePath(backupDir, relative)
    if (!source || !target || !existsSync(source)) continue
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    backedUp.push(relative)
  }
  const restoredFiles = () => {
    rmSync(backupDir, { recursive: true, force: true })
  }
  const written = []
  try {
    for (const entry of targets) {
      const { file, target } = entry
      mkdirSync(dirname(target), { recursive: true })
      const temp = target + '.update-tmp'
      writeFileSync(temp, file.data)
      renameSync(temp, target)
      written.push(file.path)
    }
  } catch (error) {
    // When rename fails, the temp file being written is not in the rollback list (written):
    // if left behind it would be taken as a real file by the next backup, so remove them one by one first (the ones
    // whose rename succeeded no longer exist, and a force delete is a no-op).
    for (const entry of targets) {
      try { rmSync(entry.target + '.update-tmp', { force: true }) } catch { /* a cleanup failure must not mask the original error */ }
    }
    rollbackPayload({ packageDir, backupDir, before: backedUp, written })
    restoredFiles()
    if (typeof log === 'function') log('update rolled back: ' + error.message)
    throw error
  }
  return { before: backedUp, written, backupDir }
}

export function rollbackPayload(context) {
  const { packageDir, backupDir, before, written } = context || {}
  if (!packageDir || !backupDir) return { restored: [], removed: [] }
  const keep = new Set(Array.isArray(before) ? before : [])
  const removed = []
  for (const relative of Array.isArray(written) ? written : []) {
    if (keep.has(relative)) continue
    const target = resolveSafePath(packageDir, relative)
    if (!target) continue
    rmSync(target, { force: true })
    removed.push(relative)
  }
  const restored = []
  if (existsSync(backupDir)) {
    for (const relative of keep) {
      const source = resolveSafePath(backupDir, relative)
      const target = resolveSafePath(packageDir, relative)
      if (!source || !target || !existsSync(source)) continue
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
      restored.push(relative)
    }
  }
  return { restored, removed }
}

// Read the content length declared by the response: both shapes are accepted, fetch's Headers and a test double's plain object.
// If it cannot be determined (not declared, invalid value) return null, and the caller falls back to the existing "check after reading" safeguard.
function declaredContentLength(headers) {
  if (!headers) return null
  let raw = null
  if (typeof headers.get === 'function') {
    try { raw = headers.get('content-length') } catch { raw = null }
  } else if (typeof headers === 'object') {
    raw = headers['content-length']
  }
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

// ---------- engine ----------
// All dependencies are injected from outside for easy unit testing: when not injected, the real implementations are used (fetch / real directories / real clock).
export function createSelfUpdater(options) {
  const config = options || {}
  const packageDir = config.packageDir
  const dataDir = config.dataDir
  const runningVersion = typeof config.runningVersion === 'string' ? config.runningVersion : '0.0.0'
  const fetchImpl = config.fetch || ((...args) => fetch(...args))
  const now = config.now || (() => Date.now())
  const log = typeof config.log === 'function' ? config.log : () => {}
  const stateFile = join(dataDir, 'update-state.json')
  const logFile = join(dataDir, 'update-log.jsonl')
  const backupRoot = join(dataDir, 'update-backup')
  const keepBackups = Number.isInteger(config.keepBackups) ? config.keepBackups : 3
  const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 60000
  const maxBytes = Number.isFinite(config.maxBytes) ? config.maxBytes : 8 * 1024 * 1024
  const autoInstallAllowed = typeof config.autoInstallAllowed === 'function' ? config.autoInstallAllowed : () => true
  // Who manages this package's version: when the spec pins the source/exact version/tag (a profile's git+ dependency, an exact pin, etc.),
  // the package manager undoes the self-update on every install, and repeated overwrites can also make import read an incomplete package directory.
  const installOwner = config.installOwner && typeof config.installOwner === 'object'
    ? config.installOwner
    : describeInstallOwner(packageDir, PACKAGE_NAME)

  // holdVersion: the version the user rolled back from. Rollback is the escape hatch when "the new version is broken"; if the automatic check 8 seconds after restart
  // installed it again, the escape hatch would close itself. So after a rollback only updates "exactly equal to that version" are held back; higher versions proceed as usual.
  let state = { autoUpdate: true, pendingVersion: null, holdVersion: null, updatedAt: null, lastError: null, lastCheckAt: null }
  // Concurrent deduplication is split by action: a check is a pure read and an install is a write; their semantics differ, so they must not share one in-flight promise --
  // sharing would turn "an install request arriving while a check is running" into a no-op spin (it would receive the check's result).
  const inFlight = { check: null, install: null }

  function loadState() {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        state = {
          autoUpdate: parsed.autoUpdate !== false,
          pendingVersion: typeof parsed.pendingVersion === 'string' ? parsed.pendingVersion : null,
          holdVersion: typeof parsed.holdVersion === 'string' ? parsed.holdVersion : null,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
          lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
          lastCheckAt: typeof parsed.lastCheckAt === 'number' ? parsed.lastCheckAt : null,
        }
      }
    } catch { /* first run or corrupt file: use the defaults */ }
    return state
  }

  // Update state and the update log never hold credentials, but they live next
  // to the plugin's data and are written owner-only for consistency with the
  // rest of the credential-adjacent files.
  function writePrivateFile(file, contents, options) {
    writeFileSync(file, contents, Object.assign({ mode: 0o600 }, options || {}))
    if (process.platform !== 'win32') {
      try { chmodSync(file, 0o600) } catch { /* best effort */ }
    }
  }

  function saveState() {
    try {
      mkdirSync(dataDir, { recursive: true })
      const temp = stateFile + '.tmp'
      writePrivateFile(temp, JSON.stringify(state, null, 2) + '\n')
      renameSync(temp, stateFile)
    } catch (error) {
      log('failed to persist update state: ' + error.message)
    }
  }

  function appendLog(entry) {
    try {
      mkdirSync(dataDir, { recursive: true })
      // Redact defensively: an error message from a future layer could quote a
      // URL or a header, and this file is meant to be safe to attach to a bug.
      const safe = redactValue(Object.assign({ ts: now() }, entry))
      writePrivateFile(logFile, JSON.stringify(safe) + '\n', { flag: 'a' })
    } catch { /* logging failures never affect the update itself */ }
  }

  function diskVersion() {
    try {
      const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
      return typeof pkg.version === 'string' ? pkg.version : null
    } catch { return null }
  }

  async function fetchLatestRelease() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(UPDATE_REGISTRY_ORIGIN + '/' + PACKAGE_NAME + '/latest', {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) return null
      const body = await response.json()
      if (!body || typeof body.version !== 'string') return null
      // Defence in depth: the version number is interpolated into the download URL, written into the state file and used in version comparisons; accept only canonical x.y.z.
      if (parseSemver(body.version) === null) return null
      const integrity = body.dist && typeof body.dist.integrity === 'string' ? body.dist.integrity : null
      // No checksum, no update: better to stay on the current version than install a package that cannot be verified --
      // this module replaces all of its own files, and the verification chain must not have a "silently skip" branch.
      // npm always provides dist.integrity for published versions; a missing one can only mean the response was tampered with.
      if (!integrity) return null
      return { version: body.version, integrity }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async function downloadTarball(version) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const url = UPDATE_REGISTRY_ORIGIN + '/' + PACKAGE_NAME + '/-/' + PACKAGE_NAME + '-' + version + '.tgz'
      const response = await fetchImpl(url, { headers: { accept: 'application/octet-stream' }, signal: controller.signal })
      if (!response.ok) throw new Error('download failed: http ' + response.status)
      // Check the declared length first: if it is already over the limit, refuse right away instead of reading an abnormally large response fully into memory and checking afterwards.
      // When it is not declared, or the declaration is untrustworthy, the measured check after reading still acts as the safeguard below.
      const declared = declaredContentLength(response.headers)
      if (declared !== null && declared > maxBytes) throw new Error('download failed: too large (' + declared + ' bytes)')
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length === 0) throw new Error('download failed: empty body')
      if (buffer.length > maxBytes) throw new Error('download failed: too large (' + buffer.length + ' bytes)')
      return buffer
    } finally {
      clearTimeout(timer)
    }
  }

  // Keep only the most recent backups in the backup directory, so they do not pile up and eat the user's space.
  // Directories are named after versions, so sorting must follow semantic versions: lexicographically '0.9.0' sorts
  // after '0.10.0', and deleting in lexicographic order would delete the newer ones, keep the oldest, or even delete the one just created
  // (rollback then reports no-backup and the escape hatch stops working).
  // Two are protected unconditionally: the one just created, and the one state.pendingVersion points at
  // (rollback relies on it to locate the directory), even if that temporarily exceeds keepBackups.
  function pruneBackups(justCreated) {
    try {
      const protectedNames = new Set(
        [justCreated, state.pendingVersion].filter((name) => typeof name === 'string' && name.length > 0),
      )
      const names = readdirSync(backupRoot).filter((name) => name !== 'previous')
      const byAge = names.slice().sort((a, b) => {
        const delta = compareSemver(a, b)
        if (delta !== 0) return delta
        return a < b ? -1 : a > b ? 1 : 0
      })
      let removable = names.length - keepBackups
      for (const name of byAge) {
        if (removable <= 0) break
        if (protectedNames.has(name)) continue
        rmSync(join(backupRoot, name), { recursive: true, force: true })
        removable--
      }
    } catch { /* a missing directory means there is nothing to clean */ }
  }

  async function performUpdate(target, manual) {
    const tarball = await downloadTarball(target.version)
    const files = extractPackageFiles(tarball)
    verifyPayload(files, { integrity: target.integrity, version: target.version, tarball })
    // Once the user has opened the settings page, plugin files must not be replaced on the current page even if the automatic download started at launch.
    if (!manual && !autoInstallAllowed()) return false
    const result = applyPayload(files, { packageDir, backupDir: join(backupRoot, target.version), log })
    pruneBackups(target.version)
    return !!result
  }

  async function runOnce(options) {
    const manual = !!(options && options.manual)
    const force = !!(options && options.force)
    // 2026-09-26: "take a look" and "install it" must be two actions.
    // The user clicking "check for updates" only wants to know whether a new version exists, but this engine's old runOnce had a single path -- check, download,
    // replace all in one go -- so the "check for updates" button was effectively "install now" (the user's words: "it installed as soon as I clicked").
    // mode:'check' returns immediately after confirming the remote version really is higher: no download, no replace, no touching backups, no lastError recorded
    // (unless the check itself fails), so it is purely read-only with respect to the disk.
    const checkOnly = !!(options && options.mode === 'check')
    const latest = await fetchLatestRelease()
    state.lastCheckAt = now()
    if (!latest) {
      state.lastError = manual ? 'check-failed' : state.lastError
      saveState()
      appendLog({ event: 'check-failed' })
      return Object.assign({}, state, { latest: null })
    }
    // Upgrades only, never downgrades: equal to or lower than the running version is left alone
    if (compareSemver(latest.version, runningVersion) <= 0) {
      // Never clear pendingVersion here. It carries two identities at once: ① "the version just replaced on disk";
      // ② the only clue for locating the backup directory on rollback. Upgrade succeeded → user restarts → running version catches up with latest, and this check
      // 8 seconds after restart reaches this branch; clearing it here would weld the escape hatch shut when the user wants to roll back a broken new version
      // (rollback() would return nothing-to-roll-back). "Pending restart" is determined by the UI from whether diskVersion equals runningVersion,
      // not from this field being cleared -- caught on 2026-09-25 by tests/test-self-update.mjs.
      state.lastError = null
      saveState()
      return Object.assign({}, state, { latest: latest.version })
    }
    if (checkOnly) {
      // By now it is proven that "the remote version really is higher than the running one", so the check has done its job.
      // The previous check's failure record is cleared here (the network is back); an update failure record must stay --
      // "the last update failed" is the basis for the escape hatch in the UI and must not be casually wiped by a successful check.
      if (state.lastError && describeUpdateError(state.lastError) === 'check-failed') state.lastError = null
      saveState()
      return Object.assign({}, state, { latest: latest.version, checkedOnly: true })
    }
    // Stop here when the version does not belong to us: only report "a new version exists", do not download, do not replace.
    // This **must not** look only at the autoUpdate switch -- people who turn it off also pin the disk to the old version;
    // the key difference is "will the package manager restore it", and that is decided by the profile's spec.
    if (!installOwner.selfUpdateAllowed) {
      state.lastError = null
      saveState()
      appendLog({ event: 'skipped', version: latest.version, reason: 'managed-by-package-manager', owner: installOwner.reason || null })
      return Object.assign({}, state, { latest: latest.version, skipped: 'managed-by-package-manager' })
    }
    // A version the user rolled back from is not installed again (both automatic and manual skip it); higher versions proceed as usual. force is the
    // explicit way of saying "I want exactly this version" (the "allow update to X" button on the settings page), and only it can lift the hold.
    if (state.holdVersion && latest.version === state.holdVersion && !force) {
      saveState()
      return Object.assign({}, state, { latest: latest.version, skipped: 'held' })
    }
    if (diskVersion() === latest.version) {
      // Disk already has the new version: wait for the user to restart, do not download again.
      // `&& !manual` **must not** be added here: clicking "check for updates" manually only means "the user authorises a download while automatic is off",
      // not "bypass duplicate prevention" -- the old form made repeated clicks in manual mode download repeatedly, replace repeatedly and leave extra backups
      // (found on the side on 2026-09-25, third round, when the user asked "is the update actually implemented").
      state.pendingVersion = latest.version
      state.lastError = null
      saveState()
      return Object.assign({}, state, { latest: latest.version })
    }
    if (!state.autoUpdate && !manual) {
      saveState()
      return Object.assign({}, state, { latest: latest.version, skipped: 'auto-disabled' })
    }
    if (!manual && !autoInstallAllowed()) {
      saveState()
      return Object.assign({}, state, { latest: latest.version, skipped: 'page-visited' })
    }
    try {
      if (!await performUpdate(latest, manual)) {
        saveState()
        return Object.assign({}, state, { latest: latest.version, skipped: 'page-visited' })
      }
      state.pendingVersion = latest.version
      // A new version "not equal to the held version" was installed: the hold lifts automatically (the rolled-back old version has been surpassed)
      state.holdVersion = null
      state.updatedAt = now()
      state.lastError = null
      saveState()
      appendLog({ event: 'updated', version: latest.version })
    } catch (error) {
      // Only the code is stored in the state (the UI translates it into plain language); the raw error goes into the log for diagnosis.
      const raw = error && error.message ? error.message : 'update-failed'
      state.lastError = describeUpdateError(raw)
      saveState()
      appendLog({ event: 'update-failed', version: latest.version, kind: state.lastError, message: raw })
    }
    return Object.assign({}, state, { latest: latest.version })
  }

  return {
    loadState,
    getState() {
      return Object.assign({}, state, {
        runningVersion,
        diskVersion: diskVersion(),
        updated: state.pendingVersion !== null && state.pendingVersion !== runningVersion,
        // The UI uses this to explain "why automatic update is not doing anything".
        installOwner: {
          owner: installOwner.owner,
          reason: installOwner.reason || null,
          spec: installOwner.spec || null,
          selfUpdateAllowed: installOwner.selfUpdateAllowed !== false,
        },
        // The failure reason is additionally given as a code: the UI translates it into plain language. Historical state files store the raw error,
        // which describeUpdateError normalises on the spot, so old data displays as plain language too.
        lastErrorKind: state.lastError ? describeUpdateError(state.lastError) : null,
      })
    },
    // Check and install share one pipeline (runOnce branches on mode internally), each with its own deduplication:
    //   run()               → install (startup flow of fully automatic mode; installs when a new version exists)
    //   run({ mode: 'check' }) → check only (user clicks "check for updates"; pure read of the disk)
    //   run({ manual: true })  → install (user clicks "update to X"; explicit authorisation when automatic is off)
    run(options) {
      const slot = options && options.mode === 'check' ? 'check' : 'install'
      // While a startup automatic update is in flight, a manual install confirmed by the user must still actually run afterwards; it must not reuse the automatic task's skip result.
      if (slot === 'install' && options && options.manual && inFlight.install) {
        return inFlight.install.then(() => this.run(options))
      }
      if (inFlight[slot]) return inFlight[slot]
      const pending = runOnce(options).finally(() => { inFlight[slot] = null })
      inFlight[slot] = pending
      return pending
    },
    setAutoUpdate(enabled) {
      state.autoUpdate = enabled !== false
      saveState()
      return this.getState()
    },
    // Rollback: restore the backup of the most recent successful update (a manual safety net when a new version fails to start).
    // Also record the rolled-back version in holdVersion -- otherwise the automatic check 8 seconds after restart would install it again,
    // and the escape hatch would be pointless. It is lifted via "allow update to X" on the settings page (runUpdateCheck with force).
    rollback() {
      const target = state.pendingVersion
      if (!target) return { restored: false, reason: 'nothing-to-roll-back' }
      // No rollback while an install is in flight: when it finishes it would overwrite with the new version again and change the state,
      // so rolling back first and then installing amounts to silently undoing the rollback, while the user believes they are back on the old version.
      if (inFlight.install) return { restored: false, reason: 'update-in-flight' }
      const backupDir = join(backupRoot, target)
      if (!existsSync(backupDir)) return { restored: false, reason: 'no-backup' }
      // The version on disk must be exactly the one to roll back: if something outside the plugin changed it
      // (DSH reinstall, another package installed manually), the backup and the disk do not correspond, and rolling back blindly only makes it worse.
      if (diskVersion() !== target) return { restored: false, reason: 'version-changed' }
      const before = listPayloadFiles(backupDir)
      const current = listPayloadFiles(packageDir)
      const result = rollbackPayload({ packageDir, backupDir, before, written: current })
      state.pendingVersion = null
      state.holdVersion = target
      state.updatedAt = now()
      state.lastError = null
      saveState()
      appendLog({ event: 'rolled-back', version: target, restored: result.restored.length })
      return { restored: true, version: target, holdVersion: target, files: result.restored.length }
    },
    _internal: { fetchLatestRelease, downloadTarball, performUpdate, listPayloadFiles },
  }
}
