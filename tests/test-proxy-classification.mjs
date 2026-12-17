// dsh-chatgpt-sub — upstream failure classification for the local Responses proxy
//
// Background: the proxy used to answer an upstream failure with only "Could not reach ChatGPT", leaving the caller unable to tell
// whether DNS was down, the proxy port was not up, or the handshake was cut. This locks down three things:
//   1) upstream exception → reason → 502 response body (the caller gets the reason);
//   2) the response body does not contain the raw error text (internal details are not leaked to the requester);
//   3) with a bad token the proxy does not let the request through (it must not become an arbitrary local forwarder).
//
// The cases must be reproducible: upstream failures are injected with a controlled fetch double
// rather than hoping a machine's DNS or proxy happens to be in a particular state.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { startResponsesProxy } from '../src/proxy.js'

// Local addresses always connect directly: proxy variables in the environment must not affect 127.0.0.1 round trips.
process.env.NO_PROXY = '127.0.0.1,localhost'
process.env.no_proxy = '127.0.0.1,localhost'

const originalFetch = globalThis.fetch

// Make upstream requests throw the given error; other requests use the real fetch as usual.
async function withUpstreamError(error, run) {
  globalThis.fetch = async function (input, init) {
    const target = typeof input === 'string' ? input : (input && input.url ? input.url : String(input))
    let hostname = ''
    try { hostname = new URL(target).hostname } catch (err) { hostname = '' }
    if (hostname === 'upstream.test') throw error
    return originalFetch(input, init)
  }
  try {
    await run()
  } finally {
    globalThis.fetch = originalFetch
  }
}

async function callProxy(proxy, pathname, token) {
  // proxy.baseUrl already carries the /v1 prefix; adding /v1 here would produce /v1/v1.
  const res = await originalFetch(proxy.baseUrl + pathname, {
    method: pathname === '/responses' ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: pathname === '/responses' ? JSON.stringify({ model: 'gpt-test', input: 'hi' }) : undefined,
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function startProxy(options) {
  return startResponsesProxy({
    getAccessToken: function () { return 'test-token' },
    upstreamOrigin: 'http://upstream.test',
    log: function () {},
    ...options,
  })
}

// ---------- 1. Upstream connection refused: reason = refused ----------
await withUpstreamError(
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' }),
  }),
  async function () {
    const proxy = await startProxy()
    try {
      const res = await callProxy(proxy, '/models', 'test-token')
      assert.equal(res.status, 502)
      assert.equal(res.body.error.type, 'upstream_error')
      assert.equal(res.body.error.reason, 'refused')
      assert.ok(res.body.error.message.length > 0, 'the upstream message must not be empty')
      assert.ok(!res.body.error.message.includes('ECONNREFUSED'), 'the raw error text must not leak into the response')
    } finally {
      proxy.close()
    }
  },
)

// ---------- 2. Upstream domain resolution failure: reason = dns ----------
await withUpstreamError(
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.openai.com'), { code: 'ENOTFOUND' }),
  }),
  async function () {
    const proxy = await startProxy()
    try {
      const res = await callProxy(proxy, '/models', 'test-token')
      assert.equal(res.status, 502)
      assert.equal(res.body.error.reason, 'dns')
      assert.ok(!res.body.error.message.includes('ENOTFOUND'), 'the raw error text must not leak into the response')
    } finally {
      proxy.close()
    }
  },
)

// ---------- 3. Upstream disconnected before the crypto handshake completed: reason = proxy-reset ----------
await withUpstreamError(
  Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
  }),
  async function () {
    const proxy = await startProxy()
    try {
      const res = await callProxy(proxy, '/models', 'test-token')
      assert.equal(res.status, 502)
      assert.equal(res.body.error.reason, 'proxy-reset')
    } finally {
      proxy.close()
    }
  },
)

// ---------- 4. Upstream timeout: reason = timeout ----------
await withUpstreamError(
  Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
  async function () {
    const proxy = await startProxy()
    try {
      const res = await callProxy(proxy, '/models', 'test-token')
      assert.equal(res.status, 502)
      assert.equal(res.body.error.reason, 'timeout')
    } finally {
      proxy.close()
    }
  },
)

// ---------- 5. Upstream normal response: the proxy forwards status code and body as-is ----------
await withUpstreamError(null, async function () {
  globalThis.fetch = async function () {
    return new Response(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  const proxy = await startProxy()
  try {
    const res = await callProxy(proxy, '/models', 'test-token')
    assert.equal(res.status, 200)
    assert.equal(res.body.data[0].id, 'gpt-test')
  } finally {
    proxy.close()
  }
})

// ---------- 6. Bad token: the proxy does not let it through (it must not become an arbitrary local forwarder) ----------
await withUpstreamError(null, async function () {
  globalThis.fetch = async function () {
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const proxy = await startProxy()
  try {
    const res = await callProxy(proxy, '/models', 'wrong-token')
    assert.equal(res.status, 401)
  } finally {
    proxy.close()
  }
})

console.log('proxy upstream failure classification: PASS')
