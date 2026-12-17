// dsh-chatgpt-sub — small, dependency-free security primitives shared by the
// host half, the local Responses proxy, and the tests.
//
// Everything here is intentionally pure (or Node-standard-library only) so it
// can be unit-tested without a running DSH host.

import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Compare two credentials without an early exit. Both sides are hashed first so
 * the comparison is fixed-length even when the inputs differ in length.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
export function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = createHash('sha256').update(left, 'utf8').digest()
  const b = createHash('sha256').update(right, 'utf8').digest()
  return timingSafeEqual(a, b)
}

/**
 * True when a browser request is clearly cross-site. Used as defence in depth
 * next to the required custom header: a cross-origin page can send a simple
 * request, but it can neither set the header nor read the response.
 *
 * `origin: null` is not treated as cross-site here because desktop shells can
 * present a null or non-HTTP origin; the custom-header requirement is what
 * actually blocks those requests.
 * @param {Record<string, unknown>} headers
 * @returns {boolean}
 */
export function isCrossSiteRequest(headers) {
  if (!headers || typeof headers !== 'object') return false
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return true
  const origin = headers.origin
  const host = headers.host
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return false
  let parsed = null
  try { parsed = new URL(origin) } catch (err) { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return typeof host !== 'string' || parsed.host !== host
}

/**
 * Response headers for the loopback OAuth result page. The page is static HTML
 * with inline styles and no scripts, so the policy can be strict.
 * @returns {Record<string, string>}
 */
export function oauthPageSecurityHeaders() {
  return {
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  }
}

/**
 * Quote one argument for a shell command line.
 *
 * POSIX: single quotes, with embedded single quotes escaped as `'\''`; this is
 * safe for every character a URL can contain.
 *
 * Windows: cmd.exe performs `%VAR%` expansion even inside double quotes. The
 * caller only ever passes a URL that is fully percent-encoded, so the only `%`
 * signs come from percent escapes; a value containing a quote, newline, or NUL
 * is refused instead of being silently rewritten.
 *
 * @param {unknown} value
 * @param {string} [platform]
 * @returns {string | null} the quoted argument, or null when it cannot be quoted safely
 */
export function quoteShellArgument(value, platform) {
  const text = String(value === undefined || value === null ? '' : value)
  if (text.length === 0 || /[\r\n\0]/.test(text)) return null
  if (platform === 'win32') {
    if (text.includes('"')) return null
    return '"' + text + '"'
  }
  return "'" + text.replace(/'/g, "'\\''") + "'"
}

/**
 * Only the official OpenAI authorization endpoint may be opened in a browser.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTrustedAuthorizeUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'auth.openai.com'
  } catch (err) {
    return false
  }
}
