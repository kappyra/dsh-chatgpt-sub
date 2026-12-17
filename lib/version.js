// ChatGPT Subscription — version identity and semantic comparison: the single definition.
// The host (reading the package version, checking updates) and the self-update engine (comparing versions, building registry URLs) share this one copy;
// they used to duplicate the same regex, so changing the comparison rules would inevitably miss one side.
// Note: this file lives in src/ next to host.js / self-update.js (and in lib/ after the build),
// so '../package.json' resolves to the same package root on both sides; PACKAGE_FILE/DIR are safe here.
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_NAME = 'dsh-chatgpt-sub'
export const UPDATE_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
export const UPDATE_REGISTRY_URL = UPDATE_REGISTRY_ORIGIN + '/' + PACKAGE_NAME + '/latest'
export const PACKAGE_FILE = new URL('../package.json', import.meta.url)
export const PACKAGE_DIR = dirname(fileURLToPath(PACKAGE_FILE))

// Version of the running code: read from the package's package.json (built artifact and source share the package layout).
export function packageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

// This package is built from an upstream fork (dshFork: true in package.json).
// Self-update checks the same package name published on npm by upstream: left enabled, one upstream release would
// replace this fork's lib/ with upstream code and the fork's features would silently disappear after a restart - approved code
// replaced by unreviewed code is a supply-chain surprise. Fork builds therefore disable self-update by default;
// turn it on explicitly with DSH_CHATGPT_SELF_UPDATE=on when needed.
export function isForkBuild() {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8'))
    return pkg.dshFork === true
  } catch {
    return false
  }
}

// Semantic version comparison: accepts only x.y.z (optional v prefix) and returns [major, minor, patch] or null.
export function parseSemver(value) {
  const match = typeof value === 'string' && value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

export function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return 0
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1
  }
  return 0
}
