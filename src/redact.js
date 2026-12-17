// dsh-chatgpt-sub — secret redaction for logs, errors, and diagnostics.
//
// Why this module exists: a token that reaches a log file, a crash report, an
// update log, or a UI error string has left the protected credential store and
// must be treated as disclosed. Redaction is applied at the boundary (every log
// sink and every RPC error payload) instead of at each call site, so a new log
// line cannot silently leak a credential.
//
// Design rules:
//   - pure functions, no I/O, no environment access;
//   - never throws: a redactor that fails open is worse than none;
//   - conservative patterns: only values that are credentials by shape or by
//     field name are masked, so diagnostic text stays readable.

// Field names whose values are credentials, matched case-insensitively.
// `refresh` alone is not included: fields such as `earliestRefreshAt` are timestamps.
const SECRET_KEY_PATTERN = /(?:token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|code[-_]?verifier)/i

// A compact JWT (JOSE header, payload, signature). Access, refresh, and ID
// tokens issued by OpenAI are JWTs, and the header always starts with `eyJ`.
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g

// `Authorization: Bearer <credential>` in any casing.
const BEARER_PATTERN = /\b(Bearer)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi

// OpenAI platform API keys.
const OPENAI_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/g

// `access_token=...`, `"refresh_token": "..."`, `client_secret: ...` and friends.
const ASSIGNMENT_PATTERN = /(["']?\b(?:access_token|refresh_token|id_token|id_token_hint|client_secret|api_key|code_verifier|authorization_code)\b["']?)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"']+)/gi

// OAuth callback query parameters: the authorization code and token hints.
const QUERY_SECRET_PATTERN = /([?&](?:code|access_token|refresh_token|id_token|id_token_hint|code_verifier|client_secret)=)[^&\s#]+/gi

const REDACTED = '[REDACTED]'

/**
 * Mask one secret for display. Short values are fully hidden; long values keep
 * a short prefix so an operator can still correlate two log lines.
 * @param {unknown} value
 * @returns {string}
 */
export function maskSecret(value) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  if (text.length === 0) return REDACTED
  if (text.length < 20) return REDACTED
  return text.slice(0, 4) + '…' + REDACTED
}

/**
 * Redact credentials that appear inside free-form text.
 * @param {unknown} value
 * @returns {string}
 */
export function redactText(value) {
  if (typeof value === 'string') {
    if (value.length === 0) return value
  } else {
    // Never throw from a redactor: exotic values (a null-prototype object, a
    // throwing toString) must degrade to a safe placeholder, not crash a log.
    try { value = value === undefined ? '' : String(value) } catch (err) { return REDACTED }
    if (value.length === 0) return value
  }
  try {
    return value
      .replace(JWT_PATTERN, REDACTED)
      .replace(BEARER_PATTERN, '$1$2' + REDACTED)
      .replace(OPENAI_KEY_PATTERN, REDACTED)
      .replace(ASSIGNMENT_PATTERN, (match, key, separator) => key + separator + REDACTED)
      .replace(QUERY_SECRET_PATTERN, (match, prefix) => prefix + REDACTED)
  } catch (err) {
    return REDACTED
  }
}

/**
 * Redact an error into a safe one-line message. The error code is kept because
 * callers branch on it, but the message never carries a credential.
 * @param {unknown} error
 * @returns {string}
 */
export function redactError(error) {
  if (error === undefined || error === null) return 'unknown error'
  try {
    const raw = typeof error === 'string' ? error : (error && error.message) || String(error)
    return redactText(String(raw))
  } catch (err) {
    return REDACTED
  }
}

/**
 * Deep-copy a value for logging, masking credential-named fields and any
 * credential-shaped string. Cycles and very deep objects are cut off.
 * @param {unknown} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
export function redactValue(value, depth, seen) {
  const level = typeof depth === 'number' ? depth : 0
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) return redactError(value)
  if (ArrayBuffer.isView(value)) return '[BINARY]'
  if (level >= 6) return '[TRUNCATED]'
  const visited = seen || new WeakSet()
  if (visited.has(value)) return '[CIRCULAR]'
  visited.add(value)
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, level + 1, visited))
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      // A secret-named field is masked as a whole; never let stringify of a
      // cyclic or exotic value escape as an exception from a logger.
      let text = ''
      try { text = typeof entry === 'string' ? entry : JSON.stringify(entry) } catch (err) { text = '' }
      out[key] = maskSecret(text)
      continue
    }
    out[key] = redactValue(entry, level + 1, visited)
  }
  return out
}

/**
 * Redact sensitive query parameters of a URL (authorization URLs carry the
 * code, token hints, state, nonce, and login hint). Returns the input unchanged
 * when it is not a URL.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  try {
    const url = new URL(value)
    const names = ['code', 'access_token', 'refresh_token', 'id_token', 'id_token_hint', 'code_verifier', 'client_secret', 'state', 'nonce', 'login_hint']
    let changed = false
    for (const name of names) {
      if (url.searchParams.has(name)) {
        url.searchParams.set(name, REDACTED)
        changed = true
      }
    }
    return changed ? url.toString() : value
  } catch (err) {
    return redactText(value)
  }
}

/**
 * Build a logger that redacts every message before forwarding it. A logging
 * failure never propagates into the caller.
 * @param {(message: string) => void} sink
 * @param {string} [prefix]
 * @returns {(message: unknown) => void}
 */
export function createRedactingLogger(sink, prefix) {
  const label = typeof prefix === 'string' ? prefix : ''
  return function log(message) {
    try {
      sink(label + redactText(typeof message === 'string' ? message : String(message)))
    } catch (err) { /* logging must never break the plugin */ }
  }
}
