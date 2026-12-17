// Local Responses normalising proxy.
//
// Why it is needed: DSH's pi-ai adapter already handles streaming parsing, tool calls,
// images and compression, but the Responses requests it sends have the shape of the
// "ordinary OpenAI platform" — tools are flat in the tools array, and system messages are
// sent as-is. SIWC requires tools to be placed in a namespace, system to become developer,
// and rejects fields such as max_output_tokens / temperature. Rather than fork pi-ai, put
// a small proxy on 127.0.0.1 that only normalises requests: DSH keeps using the adapter it
// knows best, and the protocol differences are concentrated in this one file.
//
// Constraints:
//   - listen on 127.0.0.1 only;
//   - accept only /v1/responses and /v1/models;
//   - Authorization must equal the plugin's current access token, so it does not become
//     an arbitrary local forwarder;
//   - upstream is fixed to https://api.openai.com and cannot be chosen by the requester.

import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { normalizeResponsesBody } from './siwc.js'
import { classifyNetworkError } from './network.js'
import { readRequestBody } from './http-body.js'
import { constantTimeEqual } from './security.js'
import { redactText } from './redact.js'

const MAX_BODY_BYTES = 48 * 1024 * 1024

// When the upstream cannot be reached, the proxy passes the failure reason to the caller too.
// It used to reply with just "Could not reach ChatGPT", leaving the caller (DSH's model
// adapter) unable to tell a DNS failure, a proxy port that is not up, or a dropped
// handshake apart, so the user could only guess.
// reason values match src/network.js (timeout / dns / refused / unreachable / proxy-reset / tls / unknown).
const UPSTREAM_MESSAGES = {
  timeout: 'Timed out reaching ChatGPT',
  dns: 'The ChatGPT domain name did not resolve',
  refused: 'The connection to ChatGPT was refused',
  unreachable: 'The network to ChatGPT is unreachable',
  'proxy-reset': 'The connection to ChatGPT was closed before the encrypted handshake finished',
  tls: 'Certificate verification failed for the connection to ChatGPT',
}

function sendJson(res, status, payload, closeConnection) {
  if (res.headersSent) { try { res.destroy() } catch (err) {} return }
  const body = JSON.stringify(payload)
  const headers = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) }
  // On 413 the request body has not been fully read: declare that the connection will
  // close, let the server finish after the response is delivered, and do not leave a
  // half-open state for an unread request body (read contract in src/http-body.js).
  if (closeConnection) headers.connection = 'close'
  res.writeHead(status, headers)
  res.end(body)
}

function bearerToken(req) {
  const header = req.headers.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1] : null
}

// Constant-time membership test: the proxy must not become a timing oracle for
// the access token it accepts.
function tokenAccepted(presented, accepted) {
  if (typeof presented !== 'string' || presented.length === 0) return false
  let matched = false
  for (const candidate of accepted) {
    if (constantTimeEqual(presented, candidate)) matched = true
  }
  return matched
}

function pickResponseHeaders(headers) {
  const out = {}
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase()
    if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding' ||
        lower === 'connection' || lower === 'keep-alive') continue
    out[name] = value
  }
  return out
}

/**
 * Start the local Responses normalising proxy.
 *
 * `port` asks for a stable port — the host passes the port already written into
 * the `chatgpt-siwc` route so a restart reuses it instead of stranding the route
 * on the previous run's port. A busy port falls back to a free one.
 *
 * @param {{ getAccessToken: () => string | null, upstreamOrigin?: string, port?: number, onClose?: (port: number) => void, log?: (msg: string) => void, fetch?: typeof fetch }} options
 * @returns {Promise<{ port: number, baseUrl: string, close: () => void }>}
 */
export function startResponsesProxy(options) {
  const getAccessToken = options.getAccessToken
  const upstreamOrigin = options.upstreamOrigin || 'https://api.openai.com'
  const log = typeof options.log === 'function' ? options.log : function () {}
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : function () { return fetch.apply(globalThis, arguments) }
  // The port can be specified: prefer reusing the port already written in the route (see preferredProxyPort in host.js).
  const requestedPort = Number(options.port)
  const preferredPort = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort < 65536 ? requestedPort : 0
  // After the server closes (plugin uninstalled/reloaded), notify the caller to clear the handle so the next ensureProxy can rebuild it.
  const onClose = typeof options.onClose === 'function' ? options.onClose : function () {}

  return new Promise(function (resolve, reject) {
    const server = createServer(async function (req, res) {
      // When the client disconnects midway, res emits 'error'; without a listener that
      // becomes an uncaught exception, enough to bring down the host process. The proxy
      // is a long-running service, so only connection-level noise errors are swallowed
      // here; business failures are still reported through their own response paths.
      res.on('error', function () {})
      const started = Date.now()
      let pathname = '/'
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        pathname = url.pathname
      } catch (err) {
        sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Invalid request URL' } })
        return
      }

      if (pathname !== '/v1/responses' && pathname !== '/v1/models') {
        sendJson(res, 404, { error: { type: 'invalid_request_error', message: 'Not found' } })
        return
      }
      if (pathname === '/v1/responses' && req.method !== 'POST') {
        sendJson(res, 405, { error: { type: 'invalid_request_error', message: 'Method not allowed' } })
        return
      }
      if (pathname === '/v1/models' && req.method !== 'GET') {
        sendJson(res, 405, { error: { type: 'invalid_request_error', message: 'Method not allowed' } })
        return
      }

      // Browser-originated requests are never legitimate here: DSH's model
      // adapter is a server-side fetch. Rejecting any Origin header keeps a web
      // page from using the loopback proxy as a confused deputy, on top of the
      // bearer-token requirement below.
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        sendJson(res, 403, { error: { type: 'permission_error', message: 'Browser-originated requests are not allowed' } })
        return
      }

      // Only the current token is accepted: the proxy must not become a free
      // forwarder for other local processes.
      const expectedRaw = typeof getAccessToken === 'function' ? getAccessToken() : null
      const accepted = Array.isArray(expectedRaw) ? expectedRaw.filter(Boolean) : (expectedRaw ? [expectedRaw] : [])
      const presented = bearerToken(req)
      if (accepted.length === 0 || !tokenAccepted(presented, accepted)) {
        sendJson(res, 401, { error: { type: 'authentication_error', message: 'ChatGPT credential is missing or stale' } })
        return
      }

      let body = null
      if (pathname === '/v1/responses') {
        try {
          const raw = await readRequestBody(req, MAX_BODY_BYTES)
          const parsed = JSON.parse(raw)
          body = JSON.stringify(normalizeResponsesBody(parsed))
        } catch (err) {
          const status = err && err.status === 413 ? 413 : 400
          sendJson(res, status, { error: { type: 'invalid_request_error', message: status === 413 ? 'Request body is too large' : 'Request body is not valid JSON' } }, status === 413)
          return
        }
      }

      const controller = new AbortController()
      req.on('aborted', function () { controller.abort() })
      res.on('close', function () { if (!res.writableFinished) controller.abort() })

      const headers = {
        authorization: 'Bearer ' + presented,
        accept: pathname === '/v1/responses' ? 'text/event-stream' : 'application/json',
      }
      if (pathname === '/v1/responses') headers['content-type'] = 'application/json'

      try {
        const upstream = await fetchImpl(upstreamOrigin + pathname, {
          method: pathname === '/v1/responses' ? 'POST' : 'GET',
          headers: headers,
          body: body === null ? undefined : body,
          signal: controller.signal,
        })
        // DSH's model discovery expects the OpenAI list shape ({ data: [...] })
        // or an object-valued { models: {...} }; SIWC returns { models: [...] }
        // (an array), which discovery rejects with "neither a data array nor a
        // models object". Normalise the listing so the Models page can read
        // this provider instead of asking the user to type every model by hand.
        if (pathname === '/v1/models') {
          const text = await upstream.text()
          let payload = null
          try { payload = text.length > 0 ? JSON.parse(text) : null } catch (err) { payload = null }
          if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
            if (!Array.isArray(payload.data) && Array.isArray(payload.models)) {
              payload.object = 'list'
              payload.data = payload.models.map(function (model) {
                const entry = model && typeof model === 'object' ? model : {}
                const id = typeof entry.slug === 'string' ? entry.slug : (typeof entry.id === 'string' ? entry.id : undefined)
                return Object.assign({}, entry, id === undefined ? {} : { id: id, object: 'model', owned_by: 'openai' })
              })
            }
            sendJson(res, upstream.status, payload)
            return
          }
          // Not JSON: hand the body through untouched rather than wrapping it.
          res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8' })
          res.end(text)
          return
        }
        res.writeHead(upstream.status, pickResponseHeaders(upstream.headers))
        if (!upstream.body) { res.end(); return }
        const stream = Readable.fromWeb(upstream.body)
        stream.on('error', function (err) {
          try { res.destroy(err) } catch (destroyErr) {}
        })
        stream.pipe(res)
        stream.on('end', function () {
          log('proxy ' + pathname + ' ' + upstream.status + ' ' + (Date.now() - started) + 'ms')
        })
      } catch (err) {
        if (controller.signal.aborted) { try { res.destroy() } catch (destroyErr) {} ; return }
        // Upstream failures also have reasons: only with the reason can the caller tell whether the proxy is not up or DNS failed.
        const failure = classifyNetworkError(err)
        const reason = failure && typeof failure.reason === 'string' ? failure.reason : 'unknown'
        log('proxy ' + pathname + ' upstream failed (' + reason + '): ' + redactText(err && err.message ? err.message : 'unknown error'))
        sendJson(res, 502, {
          error: {
            type: 'upstream_error',
            message: UPSTREAM_MESSAGES[reason] || 'Could not reach ChatGPT',
            reason: reason,
          },
        })
      }
    })

    // Preferred port: the port already written in the route. With the port fixed, DSH can
    // still connect after a restart without waiting for a settings write; and a failed
    // write does not leave a route pointing at a dead port.
    // If another program really has taken it, fall back to a random port and let
    // ensureRoute write the new port back.
    let listened = false
    const ready = function () {
      listened = true
      server.removeListener('error', onListenError)
      // Long-running proxy: log errors other than connection noise, never let one bad connection bring down the host process.
      server.on('error', function (err) { log('proxy server error: ' + (err && err.message ? err.message : 'unknown')) })
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      server.on('close', function () { try { onClose(port) } catch (err) {} })
      resolve({
        port: port,
        baseUrl: 'http://127.0.0.1:' + port + '/v1',
        close: function () {
          try { server.close() } catch (err) {}
          try { server.closeAllConnections && server.closeAllConnections() } catch (err) {}
        },
      })
    }
    const onListenError = function (err) {
      if (!listened && preferredPort !== 0 && err && err.code === 'EADDRINUSE') {
        log('proxy port ' + preferredPort + ' is busy, falling back to a free port')
        server.listen(0, '127.0.0.1', ready)
        return
      }
      reject(err)
    }
    server.on('error', onListenError)
    server.listen(preferredPort, '127.0.0.1', ready)
  })
}
