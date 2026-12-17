// dsh-chatgpt-sub — classification of outbound network failures
//
// Why this layer is needed: the plugin's outbound requests all go through the proxy
// strategy chosen by outbound-proxy.js (direct / system proxy / explicit port). After a
// request is rejected by a regional policy, or fails to resolve/connect, the caller only
// receives an Error thrown by fetch. The plugin used to show all of them as "cannot reach
// the network", so the user could not tell a regional restriction, a DNS resolution
// failure, a proxy port that is not up, or a plain timeout apart, and had no way forward.
//
// This module does exactly one thing: map "one failure" to a stable reason.
// Pure functions: no requests, no environment variables, no host dependency, easy to unit-test.
// The reason → error-code mapping lives in the host (src/host.js): the error code is the
// contract between the host and the user-visible text, and the host is its only owner.
//
// reason values:
//   region-blocked  OpenAI explicitly refuses (403 + unsupported_country_region_territory)
//   timeout        timed out or was aborted
//   dns            domain resolution failed
//   refused        connection refused (most often the proxy port is not up)
//   unreachable    network unreachable
//   proxy-reset    connection dropped before the encrypted handshake completed (proxy restart, node switch, link cut)
//   tls            certificate verification failed (most often when a proxy intercepts HTTPS)
//   http           a response arrived, but the status code is wrong
//   empty          the request succeeded, but the content is empty
//   unknown        a failure we do not recognize

// The error code OpenAI uses to express "unavailable in this region".
const REGION_BLOCK_CODES = ['unsupported_country_region_territory']

// What undici says when it drops the connection before the TLS handshake completes. This
// differs from "reset by the peer while reading the response": the former is almost always
// a proxy-side problem (the proxy just restarted, just switched nodes, or the link was cut
// by an intermediate device), while the latter is an ordinary reset from the peer or the
// path. The two require completely different handling from the user, so they must be split.
const PROXY_RESET_MARKERS = [
  'before secure tls connection was established',
  'other side closed',
]

// EPROTO is OpenSSL's protocol-layer error code: it may be a TLS handshake mismatch (a
// proxy speaking HTTP on the HTTPS port, a protocol version rewritten by an intermediate
// device), or another protocol reporting an error. Classify it as tls only when the
// message carries SSL/TLS markers; do not widen the table blindly — a wrong class sends
// the user to fix an unrelated problem with certificate-oriented advice.
const TLS_MESSAGE_MARKERS = ['ssl', 'tls', 'record layer', 'packet length', 'wrong version']

// Timeouts do not only come from AbortSignal: when the host gives no signal, undici has
// its own three timeout codes (connect / response headers / response body), and the
// system layer has ETIMEDOUT. Matching only the TimeoutError/AbortError names would let
// these timeouts fall through as unknown, and the user could not tell "slow" from "broken".
const TIMEOUT_CODES = ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']

// Certificate verification failures: certificate-related error codes thrown by Node and
// undici. Many users of this plugin go through a local proxy, and an untrusted self-signed
// CA used by the proxy to intercept HTTPS is a real, frequent situation; classifying it as
// unknown would only show the user "an unrecognized failure" with no way forward.
const TLS_CODES = [
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]

function errorCode(error) {
  if (!error) return ''
  const raw = error.code || error.errno || ''
  return typeof raw === 'string' ? raw.toUpperCase() : ''
}

// When undici's fetch fails it throws TypeError('fetch failed'); the real error code is
// not at the top level but on error.cause (the underlying socket error may add another
// layer). Collect signals layer by layer along the cause chain; a hit on any layer
// classifies it. If the host throws a system error directly (code at the top level), the
// first layer is that error itself.
function errorChain(error) {
  const chain = []
  let current = error
  while (current && chain.length < 5) {
    chain.push(current)
    current = current.cause
  }
  return chain
}

// Classify an exception thrown by fetch. Network error codes come from Node (ENOTFOUND etc.), timeouts from AbortSignal.timeout.
export function classifyNetworkError(error) {
  if (!error) return { reason: 'unknown' }
  const chain = errorChain(error)
  for (const item of chain) {
    if (item && (item.name === 'TimeoutError' || item.name === 'AbortError')) return { reason: 'timeout' }
  }
  const codes = chain.map(errorCode)
  const messages = chain.map(function (item) {
    return item && typeof item.message === 'string' ? item.message.toLowerCase() : ''
  })
  if (codes.some(function (code) { return TIMEOUT_CODES.includes(code) })) return { reason: 'timeout' }
  if (codes.some(function (code) { return TLS_CODES.includes(code) })) return { reason: 'tls' }
  // Node's TLS-layer error-code family (ERR_SSL_WRONG_VERSION_NUMBER,
  // ERR_SSL_PACKET_LENGTH_TOO_LONG, etc.): enumerating them one by one never catches up, match by prefix.
  if (codes.some(function (code) { return code.startsWith('ERR_SSL_') })) return { reason: 'tls' }
  if (codes.some(function (code) { return code === 'EPROTO' }) &&
    messages.some(function (message) {
      return TLS_MESSAGE_MARKERS.some(function (marker) { return message.includes(marker) })
    })) return { reason: 'tls' }
  // EAI_NONAME is musl's (Alpine) "resolution failed" code, synonymous with glibc's
  // ENOTFOUND/EAI_NODATA; without it, DNS failures inside Alpine containers fall into unknown.
  if (codes.some(function (code) { return code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA' || code === 'EAI_NONAME' })) return { reason: 'dns' }
  if (messages.some(function (message) { return message.includes('getaddrinfo') })) return { reason: 'dns' }
  if (codes.some(function (code) { return code === 'ECONNREFUSED' })) return { reason: 'refused' }
  if (codes.some(function (code) { return code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ENETDOWN' })) return { reason: 'unreachable' }
  // ECONNABORTED (the connection was already gone when the request was aborted) and
  // UND_ERR_CLOSED (undici's connection was closed) belong to the same "connection
  // dropped" class as ECONNRESET, get the same handling, and are merged into one branch.
  if (codes.some(function (code) { return code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET' || code === 'ECONNABORTED' || code === 'UND_ERR_CLOSED' })) {
    // Dropped before the handshake: first check whether it is a proxy-side problem, then fall back to an ordinary reset.
    if (messages.some(function (message) {
      return PROXY_RESET_MARKERS.some(function (marker) { return message.includes(marker) })
    })) return { reason: 'proxy-reset' }
    return { reason: 'unreachable' }
  }
  // undici's socket-layer error codes (UND_ERR_SOCKET etc.) sometimes carry none of the
  // system codes above and only say in the message that "the other side closed the
  // connection". These are almost always a proxy or a link cutting in halfway.
  if (messages.some(function (message) {
    return PROXY_RESET_MARKERS.some(function (marker) { return message.includes(marker) })
  })) return { reason: 'proxy-reset' }
  return { reason: 'unknown' }
}

// Classify "a response arrived but the status code is wrong". body may already be parsed JSON, or raw text.
export function classifyHttpFailure(status, body) {
  const httpStatus = typeof status === 'number' ? status : null
  let marker = ''
  if (body && typeof body === 'object' && body.error && typeof body.error.code === 'string') {
    marker = body.error.code
  } else if (body && typeof body === 'object' && typeof body.error === 'string') {
    marker = body.error
  } else if (typeof body === 'string') {
    marker = body
  }
  if (httpStatus === 403 && REGION_BLOCK_CODES.some(function (code) { return marker.includes(code) })) {
    return { reason: 'region-blocked', status: httpStatus }
  }
  return { reason: 'http', status: httpStatus }
}
