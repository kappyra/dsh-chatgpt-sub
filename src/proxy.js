// 本地 Responses 规范化代理。
//
// 为什么需要它：DSH 的 pi-ai 适配器已经把流式解析、工具调用、图片、压缩都做好了，
// 但它发出的 Responses 请求是「普通 OpenAI 平台」的形状 —— 工具平铺在 tools 数组里，
// system 消息也照原样发送。SIWC 要求工具放进 namespace、system 改成 developer，
// 并且拒绝 max_output_tokens / temperature 等字段。与其 fork pi-ai，不如在
// 127.0.0.1 上放一个只做请求规范化的小代理：DSH 仍然用自己最熟悉的适配器，
// 协议差异集中在这一个文件里。
//
// 约束：
//   - 只监听 127.0.0.1；
//   - 只接受 /v1/responses 与 /v1/models；
//   - Authorization 必须等于插件当前的 access token，避免变成任意本地转发器；
//   - 上游固定 https://api.openai.com，不接受请求方指定。

import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { normalizeResponsesBody } from './siwc.js'
import { classifyNetworkError } from './network.js'
import { readRequestBody } from './http-body.js'
import { constantTimeEqual } from './security.js'
import { redactText } from './redact.js'

const MAX_BODY_BYTES = 48 * 1024 * 1024

// 上游连不上时，代理把失败原因一并带给调用方。
// 以前这里只回一句「Could not reach ChatGPT」，调用方（DSH 的模型适配器）无从
// 区分是 DNS 不通、代理端口没起还是握手被掐断，用户只能自己猜。
// reason 取值与 src/network.js 一致（timeout / dns / refused / unreachable / proxy-reset / tls / unknown）。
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
  // 413 时请求体还没读完：声明关连接，响应送达后由服务端收尾，
  // 不给未读完的请求体留半开状态（读取契约见 src/http-body.js）。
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
  // 端口可以指定：优先复用路由里已经写着的端口（见 host.js 的 preferredProxyPort）。
  const requestedPort = Number(options.port)
  const preferredPort = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort < 65536 ? requestedPort : 0
  // 服务器关闭（插件被卸载/重载）后通知调用方清掉句柄，下一轮 ensureProxy 才能重建。
  const onClose = typeof options.onClose === 'function' ? options.onClose : function () {}

  return new Promise(function (resolve, reject) {
    const server = createServer(async function (req, res) {
      // 客户端中途断开时 res 会 emit 'error'；没有监听者时它会变成未捕获异常，
      // 足以拖垮宿主进程。代理是长驻服务，这里只吞连接级的噪声错误，
      // 业务失败仍走各自的响应路径报告。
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
        // 上游失败也分原因：调用方拿得到 reason 才知道是代理没起还是 DNS 不通。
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

    // 首选端口：路由里已经写着的那个端口。端口固定下来，DSH 重启后不必等一次
    // 设置写入就还能连上；写入失败时也不会留下一台指向死端口的路由。
    // 真被别的程序占了就退回随机端口，交给 ensureRoute 把新端口写回去。
    let listened = false
    const ready = function () {
      listened = true
      server.removeListener('error', onListenError)
      // 常驻代理：读连接噪声之外的错误只记录，不让一个坏连接拖垮宿主进程。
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
