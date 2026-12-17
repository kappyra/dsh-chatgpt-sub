// dsh-chatgpt-sub — release chain contract (2026-09-24 full-automation patch)
// Covers:
//   1) release-please / auto-merge prefer AUTOMATION_TOKEN (PAT) and fall back when it is not configured
//      to GITHUB_TOKEN — pushes with the default token do not trigger workflows, and the release branch it pushes is not
//      trusted by pull_request, which splits "fully automatic release" in two
//   2) release PRs (release-please-- branches in the same repo) are covered by auto-merge too
//   3) manual re-runs when needed: release-please / ci both keep workflow_dispatch
//   4) npm publish authentication uses Trusted Publishing (OIDC): no long-lived secret, and the job must get
//      id-token: write. (2026-10-13 switched back from a granular token to OIDC: the token's
//      stage-only permission silently puts the version into the review queue, and npm has announced that direct
//      token publishing will be removed in 2027-01)
//   5) framework alignment (2026-10-13): the single source of release config is release-please-config.json,
//      tags use the vX.Y.Z format without a component-name prefix, the manifest and package.json agree on the version,
//      and the framework record lives in CONTRIBUTING.md
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (relative) => readFileSync(join(root, relative), 'utf8')

// Fork builds have no upstream release chain: release-please / auto-merge / npm publish / npm verify are all removed.
// This contract holds only for the upstream repository; it is skipped in forks (rather than faking a pipeline).
const pkg = JSON.parse(read('package.json'))
if (pkg.dshFork === true) {
  console.log('SKIP  发布链契约：fork 构建不发布 npm，上游发版流水线已移除')
  process.exit(0)
}

const releasePlease = read('.github/workflows/release-please.yml')
const autoMerge = read('.github/workflows/auto-merge-own.yml')
const ci = read('.github/workflows/ci.yml')

// ---------- 1. PAT first, GITHUB_TOKEN as fallback ----------
assert.ok(releasePlease.includes('secrets.AUTOMATION_TOKEN || github.token'),
  'release-please must run on AUTOMATION_TOKEN, falling back to github.token')
assert.ok(autoMerge.includes('secrets.AUTOMATION_TOKEN || secrets.GITHUB_TOKEN'),
  'auto-merge must merge with AUTOMATION_TOKEN, falling back to GITHUB_TOKEN')

// Release PRs are auto-merged too (2026-10-14 the user decided on full automation: auto-review / auto-approve / auto-merge /
// auto-release). With the human gate gone, the root cause of mistaken releases like v2.0.0 is now blocked in CI by the machine
// guards in tests/test-source-guards.mjs — so this pins both "the gate is really gone" and "the guards really run".
assert.ok(autoMerge.includes('github.event.pull_request.user.login == github.repository_owner'),
  'only owner PRs auto-merge');
assert.ok(autoMerge.includes('github.event.pull_request.draft == false'), 'draft PRs must not auto-merge');
// Only look at the if: condition itself — the explanatory header still mentions these strings (to explain why they were removed).
const autoMergeCondition = autoMerge.split('if: >-')[1]?.split('runs-on:')[0] ?? ''
for (const gone of ["release-please--", 'autorelease', 'chore(main): release ']) {
  assert.ok(!autoMergeCondition.includes(gone),
    'release PRs are auto-merged now, so the exclusion of ' + gone + ' must be gone from the condition');
}
assert.ok(existsSync(join(root, 'tests/test-source-guards.mjs')),
  'the machine guards that replaced the human release gate must exist');
assert.ok(read('tests/run-all.mjs').includes('test-source-guards.mjs'),
  'the guards must actually run in CI');
assert.ok(/fetch-depth:\s*0/.test(ci), 'the metadata guard needs the full history in CI');

// ---------- 3. Manual re-run entry kept ----------
for (const [name, text] of [['release-please.yml', releasePlease], ['ci.yml', ci]]) {
  assert.ok(/^\s*workflow_dispatch:/m.test(text), name + ' must keep a workflow_dispatch fallback entry')
}

// ---------- 4. The release chain does not touch npm ----------
assert.ok(!releasePlease.includes('npm publish'), 'release-please must not publish to npm')

console.log('发布链契约测试全部通过')

const publish = read('.github/workflows/publish-npm.yml');
const verify = read('.github/workflows/verify-npm-release.yml');
// Authentication uses npm Trusted Publishing (OIDC): no long-lived secret can leak, expire or be revoked.
assert.ok(/^\s*id-token:\s*write\s*$/m.test(publish), 'publish must request id-token: write for trusted publishing');
assert.ok(!publish.includes('NODE_AUTH_TOKEN'), 'trusted publishing must not read NODE_AUTH_TOKEN');
assert.ok(!publish.includes('DSH_CHATGPT_SUB_NPM_TOKEN'),
  'trusted publishing must not depend on a long-lived npm token');
assert.ok(publish.includes('ACTIONS_ID_TOKEN_REQUEST_URL'), 'missing OIDC must be diagnosed without exposing credentials');
assert.ok(publish.includes('E_STAGE_REQUIRED'),
  'a stage-only trusted publisher must be diagnosed: npm would otherwise stage the version silently');
const nodeVersion = publish.match(/node-version:\s*['"]?(\d+)/);
assert.ok(nodeVersion && Number(nodeVersion[1]) >= 22, 'trusted publishing requires Node >= 22.14 (npm CLI >= 11.5.1)');
assert.ok(publish.includes('verify_only'), 'authentication diagnostics must not require publishing');
assert.ok(publish.includes('${GITHUB_REF_NAME#v}'), 'release tag must match package version');
assert.ok(publish.includes('npm publish --access public'), 'published package must be public');
assert.ok(!publish.includes('verify-npm-publication.mjs'), 'publish job must not wait for public registry propagation');
assert.ok(verify.includes('node scripts/verify-npm-publication.mjs'), 'public availability is verified separately');
assert.ok(/^\s*schedule:/m.test(verify),
  'verify-npm-release must keep a scheduled sentinel: a publish job that reports green without a public package must still be caught');

// ---------- 5. Framework alignment: single source of release config + tag format + framework record ----------
const rpConfig = JSON.parse(read('release-please-config.json'));
assert.equal(rpConfig['include-component-in-tag'], false, 'tags must not carry a component prefix');
assert.equal(rpConfig.packages['.'].component, 'dsh-chatgpt-sub', 'the release component is the package name');
assert.equal(rpConfig.packages['.']['include-v-in-tag'], true, 'tags must keep the v prefix');
assert.ok(rpConfig['last-release-sha'], 'moving to a config file must pin last-release-sha so old commits are not re-changelogged');
assert.ok(releasePlease.includes('googleapis/release-please-action@v5'),
  'release-please must use the maintained action');
assert.ok(!releasePlease.includes('release-type:'),
  'release-type belongs in release-please-config.json, not inlined in the workflow');
assert.ok(/^\s*concurrency:/m.test(releasePlease), 'release-please must not run twice for the same ref');

const manifest = JSON.parse(read('.release-please-manifest.json'));
assert.equal(manifest['.'], JSON.parse(read('package.json')).version,
  'the release manifest and package.json must agree on the released version');
assert.ok(verify.includes('.release-please-manifest.json'),
  'the release age must come from the release manifest, which only the release bot rewrites');
assert.ok(read('CONTRIBUTING.md').includes('Repository framework status'),
  'the framework record belongs in CONTRIBUTING.md');
