// dsh-chatgpt-sub — security controls regression tests.
//
// Covers the mechanisms added by the security hardening pass:
//   - credential redaction for logs, errors, URLs and structured values;
//   - constant-time bearer comparison and the browser-origin guard on the
//     local Responses proxy;
//   - CSRF-relevant helpers, shell quoting, and the loopback OAuth page headers.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createRedactingLogger, maskSecret, redactError, redactText, redactUrl, redactValue } from '../src/redact.js'
import { constantTimeEqual, isCrossSiteRequest, isTrustedAuthorizeUrl, oauthPageSecurityHeaders, quoteShellArgument } from '../src/security.js'
import { startResponsesProxy } from '../src/proxy.js'
import { respondOAuthPage } from '../src/host.js'

// ---------- redaction ----------
{
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl'
  assert.ok(!redactText('id_token=' + jwt).includes('eyJhbGciOiJSUzI1NiJ9'), 'JWTs are redacted')
  assert.equal(redactText('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer [REDACTED]')
  assert.equal(redactText('key sk-abcdefghijklmnopqrstuvwxyz'), 'key [REDACTED]')
  assert.equal(redactText('"refresh_token": "rt_secret_value"'), '"refresh_token": [REDACTED]')
  assert.equal(redactText('https://x.test/cb?code=abc123&state=st'), 'https://x.test/cb?code=[REDACTED]&state=st')
  assert.equal(redactText('plain diagnostic text'), 'plain diagnostic text', 'ordinary text is untouched')

  assert.equal(maskSecret('short'), '[REDACTED]')
  assert.ok(maskSecret('abcdefghijklmnopqrstuvwxyz').startsWith('abcd'))
  assert.ok(maskSecret('abcdefghijklmnopqrstuvwxyz').includes('[REDACTED]'))

  const value = redactValue({
    accessToken: 'a-very-long-access-token-value',
    nested: { refresh_token: 'r-very-long-refresh-token-value' },
    note: 'Bearer abcdefghijklmnop',
    count: 3,
  })
  assert.ok(value.accessToken.includes('[REDACTED]') && !value.accessToken.includes('access-token-value'))
  assert.ok(value.nested.refresh_token.includes('[REDACTED]') && !value.nested.refresh_token.includes('refresh-token-value'))
  assert.equal(value.note, 'Bearer [REDACTED]')
  assert.equal(value.count, 3, 'non-secret values keep their type and value')

  const url = String(redactUrl('https://auth.openai.com/api/accounts/authorize?client_id=x&code=abc&state=st&nonce=no'))
  assert.ok(!url.includes('abc') && !url.includes('state=st') && !url.includes('nonce=no'), 'authorization URLs lose their per-attempt secrets')
  assert.ok(url.includes('client_id=x'), 'non-secret parameters survive')

  assert.ok(!redactError(new Error('upstream said Bearer abcdefghijklmnop')).includes('abcdefghijklmnop'))

  // The redactor must never throw, whatever it is handed.
  const exotic = Object.create(null)
  assert.doesNotThrow(function () { redactText(exotic) })
  assert.doesNotThrow(function () { redactError(exotic) })
  const cyclic = { accessToken: null }
  cyclic.accessToken = cyclic
  assert.doesNotThrow(function () { redactValue(cyclic) })
  assert.ok(redactValue({ when: new Date(0), err: new Error('x') }).when.startsWith('1970'))

  const lines = []
  const log = createRedactingLogger(function (message) { lines.push(message) }, '[test] ')
  log('token=' + jwt)
  assert.equal(lines.length, 1)
  assert.ok(lines[0].startsWith('[test] '))
  assert.ok(!lines[0].includes(jwt))
  const throwing = createRedactingLogger(function () { throw new Error('sink is gone') })
  assert.doesNotThrow(function () { throwing('still safe') }, 'a broken log sink never breaks the caller')
  console.log('credential redaction: PASS')
}

// ---------- shared security primitives ----------
{
  assert.equal(constantTimeEqual('same-value', 'same-value'), true)
  assert.equal(constantTimeEqual('same-value', 'other-value'), false)
  assert.equal(constantTimeEqual('short', 'a-much-longer-value'), false)
  assert.equal(constantTimeEqual(undefined, 'x'), false)

  assert.equal(isCrossSiteRequest({ 'sec-fetch-site': 'cross-site' }), true)
  assert.equal(isCrossSiteRequest({ 'sec-fetch-site': 'same-origin' }), false)
  assert.equal(isCrossSiteRequest({ origin: 'https://evil.test', host: '127.0.0.1:1234' }), true)
  assert.equal(isCrossSiteRequest({ origin: 'http://127.0.0.1:1234', host: '127.0.0.1:1234' }), false)
  assert.equal(isCrossSiteRequest({ origin: 'null' }), false, 'a null origin is not classified as cross-site; the custom header is the real gate')
  assert.equal(isCrossSiteRequest({}), false)

  assert.equal(quoteShellArgument("https://a.test/x?y='z", 'linux'), "'https://a.test/x?y='\\''z'")
  assert.equal(quoteShellArgument('https://a.test/x', 'win32'), '"https://a.test/x"')
  assert.equal(quoteShellArgument('https://a.test/x"y', 'win32'), null, 'a quote is refused rather than rewritten')
  assert.equal(quoteShellArgument('a\nb', 'linux'), null, 'newlines are refused')

  assert.equal(isTrustedAuthorizeUrl('https://auth.openai.com/api/accounts/authorize?x=1'), true)
  assert.equal(isTrustedAuthorizeUrl('http://auth.openai.com/api/accounts/authorize'), false, 'plain HTTP is never opened')
  assert.equal(isTrustedAuthorizeUrl('https://auth.openai.com.evil.test/'), false)
  assert.equal(isTrustedAuthorizeUrl('javascript:alert(1)'), false)

  const headers = oauthPageSecurityHeaders()
  assert.match(headers['Content-Security-Policy'], /default-src 'none'/)
  assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/)
  assert.equal(headers['X-Content-Type-Options'], 'nosniff')
  assert.equal(headers['Referrer-Policy'], 'no-referrer')
  console.log('security primitives (constant time, origin, quoting, URL trust): PASS')
}

// ---------- OAuth result page headers ----------
{
  const captured = { status: 0, headers: {}, body: '' }
  const response = {
    statusCode: 0,
    setHeader(name, value) { captured.headers[name.toLowerCase()] = value },
    end(body) { captured.body = body; captured.status = this.statusCode },
  }
  respondOAuthPage(response, 200, 'oauth.complete', 'en')
  assert.equal(captured.status, 200)
  assert.equal(captured.headers['cache-control'], 'no-store')
  assert.match(captured.headers['content-security-policy'], /default-src 'none'/)
  assert.equal(captured.headers['x-frame-options'], 'DENY')
  assert.ok(captured.body.includes('<!DOCTYPE html>'))
  console.log('OAuth result page hardening headers: PASS')
}

// ---------- local proxy authentication ----------
{
  const upstream = createServer(function (req, res) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"models":[{"slug":"gpt-x","display_name":"GPT X"}]}')
  })
  await new Promise(function (resolve) { upstream.listen(0, '127.0.0.1', resolve) })
  const upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port
  const proxy = await startResponsesProxy({
    getAccessToken: function () { return 'correct-token' },
    upstreamOrigin: upstreamOrigin,
    log: function () {},
  })
  try {
    const missing = await fetch(proxy.baseUrl + '/models')
    assert.equal(missing.status, 401, 'no credential is rejected')
    const wrong = await fetch(proxy.baseUrl + '/models', { headers: { authorization: 'Bearer wrong-token' } })
    assert.equal(wrong.status, 401, 'a wrong credential is rejected')
    const right = await fetch(proxy.baseUrl + '/models', { headers: { authorization: 'Bearer correct-token' } })
    assert.equal(right.status, 200, 'the current credential is accepted')
    const listing = await right.json()
    assert.equal(listing.object, 'list')
    assert.equal(listing.data[0].id, 'gpt-x', 'SIWC model listings are exposed in the OpenAI shape DSH discovery expects')
    assert.equal(listing.models[0].slug, 'gpt-x', 'the original listing is preserved')
    const browser = await fetch(proxy.baseUrl + '/models', {
      headers: { authorization: 'Bearer correct-token', origin: 'https://evil.test' },
    })
    assert.equal(browser.status, 403, 'browser-originated requests are rejected even with a valid token')
    console.log('local proxy auth + browser-origin guard: PASS')
  } finally {
    proxy.close()
    upstream.closeAllConnections()
    await new Promise(function (resolve) { upstream.close(resolve) })
  }
}

console.log('\nsecurity hardening: all checks passed')
