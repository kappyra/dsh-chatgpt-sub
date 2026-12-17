// dsh-chatgpt-sub — classification of outbound network failures and error-code mapping
//
// Background: when the host has no proxy variables, the plugin's bare fetch connects directly to OpenAI; after a regional policy rejection or timeout,
// it used to leave only "cannot reach the network". This locks down the "failure → reason → error code" mapping,
// and guards that every error code has text in all 13 languages with consistent placeholders.
import assert from 'node:assert/strict'
import { LOCALES } from '../src/locales.js'
import { classifyHttpFailure, classifyNetworkError } from '../src/network.js'

// Error-code mapping is the host's responsibility (the host is the contract party between error codes and text), so take it from the host.
const hostModule = await import('../src/host.js')
const exchangeFailure = hostModule.exchangeFailure
const modelsFailure = hostModule.modelsFailure
const idTokenFailure = hostModule.idTokenFailure
const refreshFailure = hostModule.refreshFailure

// ---------- 1. Network exception classification ----------
assert.deepEqual(classifyNetworkError({ name: 'TimeoutError' }), { reason: 'timeout' })
assert.deepEqual(classifyNetworkError({ name: 'AbortError', message: 'This operation was aborted' }), { reason: 'timeout' })
assert.deepEqual(classifyNetworkError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND auth.openai.com' }), { reason: 'dns' })
assert.deepEqual(classifyNetworkError({ code: 'EAI_AGAIN' }), { reason: 'dns' })
assert.deepEqual(classifyNetworkError({ code: 'ECONNREFUSED' }), { reason: 'refused' })
assert.deepEqual(classifyNetworkError({ code: 'ENETUNREACH' }), { reason: 'unreachable' })
assert.deepEqual(classifyNetworkError({ code: 'EHOSTUNREACH' }), { reason: 'unreachable' })
assert.deepEqual(classifyNetworkError({ code: 'ECONNRESET' }), { reason: 'unreachable' })
assert.deepEqual(classifyNetworkError(null), { reason: 'unknown' })
assert.deepEqual(classifyNetworkError(new Error('boom')), { reason: 'unknown' })

// The real undici shape: the top level is TypeError('fetch failed'), the real code is on cause, possibly more than one level deep.
const undiciRefused = new TypeError('fetch failed')
undiciRefused.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' })
assert.deepEqual(classifyNetworkError(undiciRefused), { reason: 'refused' })
const undiciDns = new TypeError('fetch failed')
undiciDns.cause = Object.assign(new Error('getaddrinfo ENOTFOUND auth.openai.com'), { code: 'ENOTFOUND' })
assert.deepEqual(classifyNetworkError(undiciDns), { reason: 'dns' })
const undiciDeepReset = new TypeError('fetch failed')
const socketLayer = new Error('socket hang up')
socketLayer.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
undiciDeepReset.cause = socketLayer
assert.deepEqual(classifyNetworkError(undiciDeepReset), { reason: 'unreachable' })

// The proxy cut the connection before the TLS handshake completed: this is not the same as "the link is down"; it is usually a proxy restart or node switch.
const proxyReset = new TypeError('fetch failed')
proxyReset.cause = Object.assign(
  new Error('Client network socket disconnected before secure TLS connection was established'),
  { code: 'ECONNRESET' },
)
assert.deepEqual(classifyNetworkError(proxyReset), { reason: 'proxy-reset' })
assert.deepEqual(
  classifyNetworkError({ code: 'ECONNRESET', message: 'other side closed' }),
  { reason: 'proxy-reset' },
)
// undici socket-layer errors sometimes carry no system error code and only state in the message that the peer closed the connection.
assert.deepEqual(
  classifyNetworkError({ code: 'UND_ERR_SOCKET', message: 'other side closed' }),
  { reason: 'proxy-reset' },
)

// Timeouts do not only come from AbortSignal: undici's own three timeout codes and the system ETIMEDOUT must also be recognized,
// otherwise a timeout falls into unknown when the host provided no signal. The real code can likewise hide in the cause chain.
assert.deepEqual(classifyNetworkError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }), { reason: 'timeout' })
assert.deepEqual(classifyNetworkError({ code: 'UND_ERR_CONNECT_TIMEOUT' }), { reason: 'timeout' })
assert.deepEqual(classifyNetworkError({ code: 'UND_ERR_HEADERS_TIMEOUT' }), { reason: 'timeout' })
assert.deepEqual(classifyNetworkError({ code: 'UND_ERR_BODY_TIMEOUT' }), { reason: 'timeout' })
const undiciConnectTimeout = new TypeError('fetch failed')
undiciConnectTimeout.cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
assert.deepEqual(classifyNetworkError(undiciConnectTimeout), { reason: 'timeout' })

// Certificate verification failure: an untrusted self-signed CA when a proxy intercepts HTTPS is a common scenario and must be its own class,
// not fall into unknown. Covers Node's typical certificate codes and undici's cause-chain shape.
assert.deepEqual(classifyNetworkError({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), { reason: 'tls' })
assert.deepEqual(classifyNetworkError({ code: 'CERT_HAS_EXPIRED' }), { reason: 'tls' })
assert.deepEqual(classifyNetworkError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), { reason: 'tls' })
assert.deepEqual(classifyNetworkError({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), { reason: 'tls' })
assert.deepEqual(classifyNetworkError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }), { reason: 'tls' })
const undiciTls = new TypeError('fetch failed')
undiciTls.cause = Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
assert.deepEqual(classifyNetworkError(undiciTls), { reason: 'tls' })

// musl (Alpine)'s resolution failure code EAI_NONAME means the same as glibc's ENOTFOUND.
assert.deepEqual(classifyNetworkError({ code: 'EAI_NONAME', message: 'getaddrinfo EAI_NONAME auth.openai.com' }), { reason: 'dns' })

// ---------- 2. HTTP failure classification ----------
assert.deepEqual(
  classifyHttpFailure(403, { error: { code: 'unsupported_country_region_territory' } }),
  { reason: 'region-blocked', status: 403 },
)
assert.deepEqual(
  classifyHttpFailure(403, '{"error":{"code":"unsupported_country_region_territory"}}'),
  { reason: 'region-blocked', status: 403 },
)
assert.deepEqual(classifyHttpFailure(403, { error: { code: 'invalid_api_key' } }), { reason: 'http', status: 403 })
assert.deepEqual(classifyHttpFailure(500, null), { reason: 'http', status: 500 })

// ---------- 3. Error-code mapping ----------
assert.deepEqual(exchangeFailure({ reason: 'region-blocked', status: 403 }), { code: 'oauth.exchange-region-blocked', params: null })
assert.deepEqual(exchangeFailure({ reason: 'timeout' }), { code: 'oauth.exchange-timeout', params: null })
assert.deepEqual(exchangeFailure({ reason: 'dns' }), { code: 'oauth.exchange-dns', params: null })
assert.deepEqual(exchangeFailure({ reason: 'refused' }), { code: 'oauth.exchange-refused', params: null })
assert.deepEqual(exchangeFailure({ reason: 'unreachable' }), { code: 'oauth.exchange-unreachable', params: null })
assert.deepEqual(exchangeFailure({ reason: 'http', status: 500 }), { code: 'oauth.exchange-http', params: { status: 500 } })
assert.deepEqual(exchangeFailure({ reason: 'unknown' }), { code: 'oauth.exchange-network', params: null })
assert.deepEqual(exchangeFailure(null), { code: 'oauth.exchange-network', params: null })

assert.deepEqual(modelsFailure({ reason: 'region-blocked' }), { code: 'models.region-blocked', params: null })
assert.deepEqual(modelsFailure({ reason: 'timeout' }), { code: 'models.timeout', params: null })
assert.deepEqual(modelsFailure({ reason: 'dns' }), { code: 'models.dns', params: null })
assert.deepEqual(modelsFailure({ reason: 'refused' }), { code: 'models.refused', params: null })
assert.deepEqual(modelsFailure({ reason: 'unreachable' }), { code: 'models.unreachable', params: null })
assert.deepEqual(modelsFailure({ reason: 'http', status: 503 }), { code: 'models.http', params: { status: 503 } })
assert.deepEqual(modelsFailure({ reason: 'unknown' }), { code: 'models.network', params: null })
assert.deepEqual(modelsFailure(null), { code: 'models.network', params: null })
assert.deepEqual(modelsFailure({ reason: 'empty', status: 200 }), { code: 'models.empty', params: null })
assert.deepEqual(modelsFailure({ reason: 'proxy-reset' }), { code: 'models.proxy-reset', params: null })
assert.deepEqual(exchangeFailure({ reason: 'proxy-reset' }), { code: 'oauth.exchange-proxy-reset', params: null })
assert.deepEqual(exchangeFailure({ reason: 'tls' }), { code: 'oauth.exchange-tls', params: null })
assert.deepEqual(modelsFailure({ reason: 'tls' }), { code: 'models.tls', params: null })

assert.deepEqual(idTokenFailure({ reason: 'timeout' }), { code: 'oauth.id-token-timeout', params: null })
assert.deepEqual(idTokenFailure({ reason: 'http', status: 500 }), { code: 'oauth.id-token-http', params: { status: 500 } })
assert.deepEqual(idTokenFailure({ reason: 'dns' }), { code: 'oauth.id-token-dns', params: null })
assert.deepEqual(idTokenFailure({ reason: 'refused' }), { code: 'oauth.id-token-refused', params: null })
assert.deepEqual(idTokenFailure({ reason: 'unreachable' }), { code: 'oauth.id-token-unreachable', params: null })
assert.deepEqual(idTokenFailure({ reason: 'proxy-reset' }), { code: 'oauth.id-token-proxy-reset', params: null })
assert.deepEqual(idTokenFailure({ reason: 'tls' }), { code: 'oauth.id-token-tls', params: null })
assert.deepEqual(idTokenFailure({ reason: 'unknown' }), { code: 'oauth.id-token-network', params: null })
assert.deepEqual(idTokenFailure(null), { code: 'oauth.id-token-invalid', params: null })

// Automatic refresh failure: network causes are named separately; an unrecognized cause returns null and the host falls back to the generic failure.
assert.deepEqual(refreshFailure({ reason: 'timeout' }), { code: 'token.refresh-timeout', params: null })
assert.deepEqual(refreshFailure({ reason: 'dns' }), { code: 'token.refresh-dns', params: null })
assert.deepEqual(refreshFailure({ reason: 'refused' }), { code: 'token.refresh-refused', params: null })
assert.deepEqual(refreshFailure({ reason: 'unreachable' }), { code: 'token.refresh-unreachable', params: null })
assert.deepEqual(refreshFailure({ reason: 'proxy-reset' }), { code: 'token.refresh-proxy-reset', params: null })
assert.deepEqual(refreshFailure({ reason: 'tls' }), { code: 'token.refresh-tls', params: null })
assert.deepEqual(refreshFailure({ reason: 'http', status: 503 }), { code: 'token.refresh-http', params: { status: 503 } })
assert.equal(refreshFailure({ reason: 'unknown' }), null)
assert.equal(refreshFailure(null), null)

// ---------- 4. Every error code has text in all 13 languages ----------
const reasons = ['region-blocked', 'timeout', 'dns', 'refused', 'unreachable', 'proxy-reset', 'tls', 'http', 'unknown']
const codes = []
for (const reason of reasons) codes.push(exchangeFailure({ reason, status: 500 }).code)
for (const reason of reasons) codes.push(modelsFailure({ reason, status: 500 }).code)
codes.push(modelsFailure({ reason: 'empty', status: 200 }).code)
for (const reason of reasons) codes.push(idTokenFailure({ reason, status: 500 }).code)
for (const reason of reasons) codes.push(refreshFailure({ reason, status: 500 }) ? refreshFailure({ reason, status: 500 }).code : 'token.refresh-failed')
codes.push(idTokenFailure(null).code)

const placeholders = (text) => (String(text).match(/\{\w+\}/g) || []).sort().join(',')
for (const [language, dictionary] of Object.entries(LOCALES)) {
  for (const code of codes) {
    const key = 'error.' + code
    assert.equal(typeof dictionary[key], 'string', language + ' missing ' + key)
    assert.ok(dictionary[key].trim().length > 0, language + ' empty ' + key)
    assert.equal(placeholders(dictionary[key]), placeholders(LOCALES.en[key]), language + ' placeholders in ' + key)
  }
}
assert.ok(codes.length >= 12, 'the mapping must cover every failure reason')

// ---------- 5. The protocol layer surfaces network failures ----------
const { exchangeAuthorizationCode } = await import('../src/siwc.js')
const originalFetch = globalThis.fetch
const request = { clientId: 'oaiapp_test', code: 'synthetic-code', verifier: 'v', redirectUri: 'http://127.0.0.1:1/auth/callback' }
try {
  globalThis.fetch = async function () {
    const error = new Error('timed out')
    error.name = 'TimeoutError'
    throw error
  }
  const timedOut = await exchangeAuthorizationCode(request)
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.status, null)
  assert.deepEqual(timedOut.failure, { reason: 'timeout' })

  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ error: { code: 'unsupported_country_region_territory' } }), {
      status: 403, headers: { 'content-type': 'application/json' },
    })
  }
  const blocked = await exchangeAuthorizationCode(request)
  assert.equal(blocked.ok, false)
  assert.deepEqual(blocked.failure, { reason: 'region-blocked', status: 403 })

  // undici-shaped connection refused: top-level TypeError, real code on cause (typical when the proxy port is not up).
  globalThis.fetch = async function () {
    const error = new TypeError('fetch failed')
    error.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' })
    throw error
  }
  const refused = await exchangeAuthorizationCode(request)
  assert.equal(refused.ok, false)
  assert.deepEqual(refused.failure, { reason: 'refused' })
} finally {
  globalThis.fetch = originalFetch
}

console.log('network failure classification + error code mapping: PASS')
