// Fork safety constraint: a fork build must not have its own files silently replaced by an upstream npm release.
//
// Background: this repository is a fork of upstream dsh-chatgpt-sub, with the same package name. The plugin's self-update checks
// the latest version of the "same-named package" on npm; if left enabled as usual, one upstream release would replace this fork's lib/ with upstream code,
// swapping user-approved code for unreviewed code. Fork builds therefore disable self-update by default; it is enabled only by an explicit
// DSH_CHATGPT_SELF_UPDATE=on.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isForkBuild } from '../src/version.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const host = readFileSync(join(root, 'src', 'host.js'), 'utf8')
const client = readFileSync(join(root, 'src', 'client-bundle.js'), 'utf8')

assert.equal(pkg.dshFork, true, 'this repository must declare dshFork in package.json')
assert.equal(isForkBuild(), true, 'isForkBuild() reads the marker from package.json')

// The gate must follow the fork branch: off by default, on only with =on.
assert.match(
  host,
  /const SELF_UPDATE_ENABLED = \(isForkBuild\(\)\s*\n\s*\? process\.env\.DSH_CHATGPT_SELF_UPDATE === 'on'/,
  'fork builds must require an explicit DSH_CHATGPT_SELF_UPDATE=on',
)
assert.match(host, /forkBuild: isForkBuild\(\)/, 'the update state must tell the client this is a fork build')
assert.match(client, /ui\.updateDisabledForkWhy/, 'the disabled reason must be fork-specific, not the source-install one')

// Upstream's release/auto-merge pipelines have no keys in the fork and should not run there either.
for (const retired of ['auto-merge-own.yml', 'publish-npm.yml', 'release-please.yml', 'verify-npm-release.yml']) {
  let exists = true
  try { readFileSync(join(root, '.github', 'workflows', retired)) } catch { exists = false }
  assert.equal(exists, false, retired + ' must not run in this fork')
}

console.log('fork build safety (self-update off, upstream automation removed): PASS')
