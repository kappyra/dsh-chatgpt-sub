// Read-back verification + self-healing: confirm a version is really publicly installable on npm, and correct the latest tag when needed.
//
// Why this is needed: npm publishing is **asynchronous**. `npm publish` returning 0 only means "accepted",
// and the version only appears in the registry once server-side scanning/validation (lifecycle state validating) finishes,
// during which https://registry.npmjs.org/<pkg>/<version> is always 404:
//
//   npm notice Your package is being processed and may take a few minutes to become available.
//
// Measured "upload complete → publicly downloadable" delays (same package, same content, only the npm side changing):
//   2026-09-26  v1.20.4 ~ v1.20.8   74s / 96s / 95s / 95s / 157s
//   2026-09-30  v1.20.9             1098s (≈18 min)
//   2026-09-30  v1.20.10            1370s (≈23 min)
//   2026-09-30  v1.20.11            >25 min
// Three similar incidents on the npm status page in September all said "Some newly published package versions may take
// longer than expected to become available". We cannot control this delay.
//
// The two things we can control are the entire reason this script exists:
//   1. never put this wait into the publish job (the publish job only publishes, see publish-npm.yml);
//   2. when npm has released the version but forgot to point latest at it, point it there for npm (v1.20.10 did lose it).
//
// Decision rules:
//   version public + latest not behind                     => success
//   npm explicitly says "it exists, validating"            => incomplete (accepted, not yet public)
//      but past NPM_VERIFY_STUCK_MS (default 6h)            => failure (time to ask npm)
//   npm says this version was never received, and the grace period has passed  => failure (the publish really did not run)
//   status cannot be read (no token / network failure)     => incomplete, cannot conclude the publish succeeded
//
// Environment variables:
//   NPM_RELEASE_VERSION        version to verify; defaults to package.json, and must match it
//   NPM_RELEASE_EPOCH          publish time of that version (unix seconds); when absent, treated as "just published"
//   NPM_VERIFY_WAIT_MS         how long to poll at most (default 0 = read once; hard cap 30 minutes)
//   NPM_VERIFY_GRACE_MS        grace period, default 45 minutes
//   NPM_VERIFY_STUCK_MS        how long validating may last before it counts as abnormal, default 6 hours
//   NPM_VERIFY_REPAIR_DIST_TAG when set to 1, allows running npm dist-tag add when latest is behind
//   NPM_TOKEN                  used to query the lifecycle status and to correct latest
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const PACKAGE = 'dsh-chatgpt-sub'
const REGISTRY = 'https://registry.npmjs.org'
const MAX_WAIT_MS = 30 * 60 * 1000
const noCache = { 'cache-control': 'no-cache', pragma: 'no-cache' }

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const requestedVersion = String(process.env.NPM_RELEASE_VERSION || pkg.version).replace(/^v/, '')

if (!/^\d+\.\d+\.\d+$/.test(requestedVersion) || requestedVersion !== pkg.version) {
  throw new Error('Release version must exactly match package.json')
}

function readNumber(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${name}`)
  return value
}

const waitMs = Math.min(readNumber('NPM_VERIFY_WAIT_MS', 0), MAX_WAIT_MS)
const graceMs = readNumber('NPM_VERIFY_GRACE_MS', 45 * 60 * 1000)
const stuckMs = readNumber('NPM_VERIFY_STUCK_MS', 6 * 60 * 60 * 1000)
const repairEnabled = process.env.NPM_VERIFY_REPAIR_DIST_TAG === '1' && Boolean(process.env.NPM_TOKEN)
const releaseEpochMs = readNumber('NPM_RELEASE_EPOCH', Math.floor(Date.now() / 1000)) * 1000
const releaseAgeMs = () => Math.max(0, Date.now() - releaseEpochMs)

const fmt = (ms) => {
  const seconds = Math.round(ms / 1000)
  if (seconds < 90) return seconds + 's'
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return minutes + 'min'
  return (minutes / 60).toFixed(1) + 'h'
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// latest only counts as good when it is "not behind" the verified version. npm's validation queue does not guarantee first-come-first-served.
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

// The lifecycle status is the only authoritative signal for "did npm actually receive it":
//   validating / pending => accepted, being validated server-side (metadata is always 404 during this)
//   404                  => npm does not have this version at all (the publish really did not run)
async function lifecycle() {
  if (!process.env.NPM_TOKEN) return { state: 'unknown', detail: 'no token' }
  try {
    const response = await fetch(`${REGISTRY}/-/package/${PACKAGE}/version/${requestedVersion}/status`, {
      headers: { authorization: `Bearer ${process.env.NPM_TOKEN}`, ...noCache },
    })
    if (response.status === 404) return { state: 'missing', detail: 'HTTP 404' }
    if (!response.ok) return { state: 'unknown', detail: `HTTP ${response.status}` }
    const body = await response.json()
    const status = typeof body.status === 'string' ? body.status : 'unknown'
    return { state: status, detail: status }
  } catch (error) {
    return { state: 'unknown', detail: error.name || 'network error' }
  }
}

async function packument() {
  const response = await fetch(`${REGISTRY}/${PACKAGE}`, { headers: noCache })
  if (!response.ok) return null
  return response.json()
}

// Returning null means "the version itself is public and downloadable", otherwise return a plain-language reason.
async function versionReadback() {
  const versionResponse = await fetch(`${REGISTRY}/${PACKAGE}/${requestedVersion}`, { headers: noCache })
  if (!versionResponse.ok) return `version metadata HTTP ${versionResponse.status}`
  const version = await versionResponse.json()
  if (version.version !== requestedVersion || typeof version.dist?.integrity !== 'string'
    || !version.dist.integrity.startsWith('sha512-')) return 'version metadata or integrity mismatch'

  // npm publish may return before the scan has let the package through; here we download the exact bytes the user will install,
  // recompute integrity, and avoid counting "metadata exists but the tarball is still broken" as a successful publish.
  const tarballUrl = `${REGISTRY}/${PACKAGE}/-/${PACKAGE}-${requestedVersion}.tgz`
  const tarballResponse = await fetch(tarballUrl, { headers: noCache })
  if (!tarballResponse.ok) return `tarball HTTP ${tarballResponse.status}`
  const bytes = Buffer.from(await tarballResponse.arrayBuffer())
  const actual = createHash('sha512').update(bytes).digest('base64')
  if (`sha512-${actual}` !== version.dist.integrity) return 'tarball integrity mismatch'
  return null
}

// npm sometimes puts the version in the registry but misses the latest tag (measured with v1.20.10).
// Only act when "the verified version is the highest published version", to avoid pointing latest backwards.
async function repairLatestTag(latestVersion) {
  const doc = await packument()
  const published = doc ? Object.keys(doc.versions || {}) : []
  const highest = published.reduce((acc, v) => (/^\d+\.\d+\.\d+$/.test(v) && compareVersions(v, acc) > 0 ? v : acc), '0.0.0')
  if (compareVersions(requestedVersion, highest) < 0) {
    console.log(`latest 停在 ${latestVersion}，但 registry 上已有更高的 ${highest}，不代为校正。`)
    return false
  }
  const spec = `${PACKAGE}@${requestedVersion}`
  console.log(`npm 已公开 ${spec} 但 latest 仍停在 ${latestVersion}，执行 npm dist-tag add ${spec} latest`)
  const result = spawnSync('npm', ['dist-tag', 'add', spec, 'latest'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_AUTH_TOKEN: process.env.NPM_TOKEN, npm_config_registry: REGISTRY },
  })
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim()
  if (output) console.log(output)
  if (result.status !== 0) {
    console.error(`latest 校正失败（exit ${result.status}）`)
    return false
  }
  await sleep(3_000)
  const after = await packument()
  const nowLatest = after?.['dist-tags']?.latest
  console.log(`latest 校正后为 ${nowLatest || 'unknown'}`)
  return nowLatest === requestedVersion
}

const deadline = Date.now() + waitMs
let last = ''
let repairAttempted = false

for (;;) {
  let problem = null
  try {
    problem = await versionReadback()
  } catch (error) {
    problem = `readback error: ${error.name || 'network error'}`
  }

  if (!problem) {
    const doc = await packument()
    const latestVersion = doc?.['dist-tags']?.latest
    if (typeof latestVersion === 'string' && compareVersions(latestVersion, requestedVersion) >= 0) {
      console.log(`${PACKAGE}@${requestedVersion} 已公开、latest=${latestVersion}、tarball 完整性校验通过`)
      process.exit(0)
    }
    if (!repairAttempted && repairEnabled) {
      repairAttempted = true
      if (await repairLatestTag(latestVersion || 'unknown')) {
        console.log(`${PACKAGE}@${requestedVersion} 已公开、latest 已校正、tarball 完整性校验通过`)
        process.exit(0)
      }
    }
    problem = `latest still ${latestVersion || 'unknown'}`
  }

  if (problem !== last) {
    const state = await lifecycle()
    console.log(`${PACKAGE}@${requestedVersion} 尚未就绪：${problem}`)
    console.log(`  距发布 ${fmt(releaseAgeMs())}，宽限期 ${fmt(graceMs)}，npm 生命周期状态：${state.detail}`)
  }
  last = problem

  const state = await lifecycle()

  // npm explicitly says "it exists, validating": accepted, and it can only pass verification once it is public.
  if (state.state === 'validating' || state.state === 'pending') {
    if (releaseAgeMs() >= stuckMs) {
      console.error(`${PACKAGE}@${requestedVersion} 在 npm 服务端停留 ${fmt(releaseAgeMs())} 仍未公开，超过 ${fmt(stuckMs)} 上限。`)
      console.error('发布本身已受理，但 npm 长时间没有放行，需要联系 npm 支持。')
      process.exit(1)
    }
    if (Date.now() >= deadline) break
    await sleep(Math.min(20_000, Math.max(0, deadline - Date.now())))
    continue
  }

  // npm does not have this version at all: this is the real "the publish did not run".
  if (releaseAgeMs() >= graceMs) {
    console.error(`${PACKAGE}@${requestedVersion} 发布 ${fmt(releaseAgeMs())} 后仍未公开，且 npm 侧没有该版本（${state.detail}）。`)
    console.error('这说明发布没有真正生效（发布 job 没跑 / 被 npm 拒绝 / 版本号对不上），需要人工排查。')
    process.exit(1)
  }

  if (Date.now() >= deadline) break
  await sleep(Math.min(20_000, Math.max(0, deadline - Date.now())))
}

const finalState = await lifecycle()
if (finalState.state === 'validating' || finalState.state === 'pending') {
  console.error(`结果：尚未公开 —— npm 已受理 ${PACKAGE}@${requestedVersion}（状态：${finalState.detail}），请稍后重新运行公开验证。`)
} else {
  console.error(`结果：发布未确认 —— ${PACKAGE}@${requestedVersion} 仍不可公开下载（状态：${finalState.detail}），请检查发布日志和 npm 授权后重新验证。`)
}
process.exit(1)
