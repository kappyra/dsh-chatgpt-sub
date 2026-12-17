// dsh-chatgpt-sub — stable route port + backfilling scopes in old records
//
// Background (2026-11-27): the account showed as connected, but every request failed. Two independent defects:
//
//   1) Sync returned early at `hasPlanUsage(active.scopes)`. In old binding records scopes was
//      an empty array, so "this login is not allowed to use plan quota" — yet the access token's
//      own scope claim clearly had chatgpt.tokens.use.direct. Sync never called ensureRoute again,
//      and the route stayed on the old port forever.
//   2) The proxy took a random port on every start. When the route could not be written, DSH was
//      still connected to the previous process's port, every request got ECONNREFUSED, while the
//      proxy was actually alive on another port.
//
// This case locks down three things:
//   A. When the token can provide scopes, an empty record is no longer misjudged as "no plan permission";
//   B. When scopes are stored in the record, the record wins (it is not overwritten by the token);
//   C. The proxy prefers the specified port, falls back to a random port only when it is taken, and truthfully reports the closed port.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { startResponsesProxy } from '../src/proxy.js'
import { hasPlanUsage, scopesFromAccessToken, PLAN_USAGE_SCOPE } from '../src/siwc.js'
import { parseSession } from '../src/host.js'

// Local addresses always connect directly: proxy variables in the environment must not affect 127.0.0.1 round trips.
process.env.NO_PROXY = '127.0.0.1,localhost'
process.env.no_proxy = '127.0.0.1,localhost'

// Build a JWT where only the scope claim matters: this plugin only decodes the payload and does not verify the signature.
function fakeJwt(claims) {
  const enc = function (value) { return Buffer.from(JSON.stringify(value)).toString('base64url') }
  return enc({ alg: 'none', typ: 'JWT' }) + '.' + enc(claims) + '.' + 'sig'
}

const token = fakeJwt({ scope: 'openid profile email ' + PLAN_USAGE_SCOPE, exp: 9999999999 })

// ---------- A/B: scopes source ----------
assert.deepEqual(scopesFromAccessToken(token).includes(PLAN_USAGE_SCOPE), true, 'token scope claim must be readable')
assert.deepEqual(scopesFromAccessToken('not-a-jwt'), [], 'malformed token yields no scopes')
assert.deepEqual(scopesFromAccessToken(''), [], 'empty token yields no scopes')

const baseRecord = { kind: 'grant', payload: { version: 1, clientId: 'client', accessToken: token, expiresAt: Date.now() + 60000 } }

const emptyScopes = parseSession({ kind: 'grant', payload: { ...baseRecord.payload, scopes: [] } })
assert.deepEqual(emptyScopes.scopes.includes(PLAN_USAGE_SCOPE), true, 'empty stored scopes fall back to the token claim')
assert.deepEqual(hasPlanUsage(emptyScopes.scopes), true, 'a usable login must not be reported as plan-less')

const missingScopes = parseSession(baseRecord)
assert.deepEqual(hasPlanUsage(missingScopes.scopes), true, 'absent scopes field also falls back to the token claim')

const storedScopes = parseSession({ kind: 'grant', payload: { ...baseRecord.payload, scopes: ['keep.me'] } })
assert.deepEqual(storedScopes.scopes, ['keep.me'], 'stored scopes win when present')

const bogusScopes = parseSession({ kind: 'grant', payload: { ...baseRecord.payload, scopes: 'nope' } })
assert.deepEqual(hasPlanUsage(bogusScopes.scopes), true, 'non-array scopes are treated as absent')

console.log('A/B scopes fallback: PASS')

// ---------- C: preferred port + fallback when occupied ----------
const prefix = []
const proxyLogger = function (line) { prefix.push(line) }

// First occupy a port, simulating "the port in the route was taken by another program".
const squatter = createServer(function (_req, res) { res.end('occupied') })
await new Promise(function (resolve, reject) {
  squatter.once('error', reject)
  squatter.listen(0, '127.0.0.1', resolve)
})
const busyPort = squatter.address().port

const grabbed = []
let closedWith = null
const freed = await startResponsesProxy({
  getAccessToken: function () { return ['token'] },
  port: 0,
  log: proxyLogger,
  onClose: function (port) { closedWith = port },
})
grabbed.push(freed)
assert.equal(freed.port > 0, true, 'a free port must be bound')
assert.equal(freed.baseUrl, 'http://127.0.0.1:' + freed.port + '/v1', 'baseUrl must name the bound port')

// Close it, get the same port back, and verify "the preferred port wins".
const freePort = freed.port
freed.close()
await new Promise(function (resolve) { setTimeout(resolve, 100) })
assert.equal(closedWith, freePort, 'onClose must report the bound port')

const onPreferred = await startResponsesProxy({ getAccessToken: function () { return ['token'] }, port: freePort, log: proxyLogger })
grabbed.push(onPreferred)
assert.equal(onPreferred.port, freePort, 'the requested port must be honoured when free')

// When the port is taken, fall back to a random port instead of failing to start.
const fallback = await startResponsesProxy({ getAccessToken: function () { return ['token'] }, port: busyPort, log: proxyLogger })
grabbed.push(fallback)
assert.notEqual(fallback.port, busyPort, 'a busy preferred port must fall back to a free one')
assert.equal(fallback.port > 0, true, 'fallback must still bind a port')
assert.equal(prefix.some(function (line) { return line.includes('busy') }), true, 'the fallback must be reported to the log')

for (const handle of grabbed) handle.close()
await new Promise(function (resolve) { squatter.close(resolve) })

console.log('C proxy port stability: PASS')
console.log('\nroute port stability + scopes fallback: PASS')
