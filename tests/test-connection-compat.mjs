// Regression: DSH 0.2.3's Connection refactor removed connection.requestRejection,
// the plugin route handler called it directly without a guard → TypeError → every route was caught and turned into a 500 internal error,
// and the settings page could not open at all (same root cause as dsh-bottom-info-bar Issue #313; this repo had missed the fix).
// This test pins down three things:
//   1) When the host has no requestRejection (new host shape), both read/write routes must return 200, never 500;
//   2) When the host still provides requestRejection and it returns 401 (old host), admission behavior stays unchanged;
//   3) When the host still provides requestRejection and it admits, routes return 200 normally.
// Data-directory rule: point env at a temporary directory before importing the module under test; never touch real user data.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temporary = mkdtempSync(join(tmpdir(), 'chatgpt-sub-conn-compat-'))
const originalFetch = globalThis.fetch
process.env.DSH_HOME = temporary
process.env.DSH_CHATGPT_DATA_DIR = join(temporary, 'data')
process.env.DSH_CHATGPT_AUTH = join(temporary, 'synthetic-auth.json')
writeFileSync(process.env.DSH_CHATGPT_AUTH, '{"fixture":"preserve"}')
process.env.DSH_CHATGPT_SELF_UPDATE = 'off'
// This test has no real network: any outbound call fails immediately, and the route layer must not turn that into a 500.
globalThis.fetch = async () => { throw new Error('network disabled in connection-compat test') }

async function boot(tag, connection) {
  const plugin = (await import('../lib/index.js?conncompat=' + tag)).default
  let route
  plugin.apply({
    effect(fn) { return fn() },
    get: () => undefined,
    credentials: {},
    settings: {},
    interval() {},
    inject(_names, fn) {
      fn({
        effect(fn2) { const dispose = fn2(); return () => dispose && dispose() },
        connection,
        webServer: { register(value) { route = value; return () => {} } },
      })
    },
  })
  assert.ok(route, 'route registered')
  const server = createServer(route.handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + route.path + '/'
  const request = async (method, body) => {
    const response = await originalFetch(base + method, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dsh-chatgpt-sub': '1' }, body: JSON.stringify(body) })
    return { status: response.status, data: await response.json() }
  }
  return { server, request }
}

try {
  // ---------- Scenario 1: DSH 0.2.3 new host — connection has no requestRejection ----------
  {
    const { server, request } = await boot('new-host', {})
    const read = await request('getUpdateState')
    assert.equal(read.status, 200, 'new host without requestRejection: read route must be 200, got ' + read.status + ' ' + JSON.stringify(read.data))
    const write = await request('setUpdateAuto', { enabled: false })
    assert.equal(write.status, 200, 'new host without requestRejection: mutating route must be 200, got ' + write.status)
    server.close()
  }
  // ---------- Scenario 2: old host — requestRejection returns 401 ----------
  {
    const { server, request } = await boot('old-host-reject', { requestRejection: () => 401 })
    const read = await request('getUpdateState')
    assert.equal(read.status, 401, 'old host rejection must still apply, got ' + read.status)
    assert.equal(read.data.error, 'authentication required')
    server.close()
  }
  // ---------- Scenario 3: old host — requestRejection admits ----------
  {
    const { server, request } = await boot('old-host-admit', { requestRejection: () => undefined })
    const read = await request('getUpdateState')
    assert.equal(read.status, 200, 'old host admission must still work, got ' + read.status)
    server.close()
  }
  console.log('connection requestRejection compat: PASS')
} finally {
  globalThis.fetch = originalFetch
  rmSync(temporary, { recursive: true, force: true })
}
// The plugin has a persistent handle after boot (same cleanup as test-siwc-flow): we only get here if all assertions passed, so exit explicitly.
process.exit(0)
