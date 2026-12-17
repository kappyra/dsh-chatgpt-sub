// Who owns this package: self-update may only act when the package manager will
// not undo its changes.
//
// Background (a real incident on 2026-12-02): when the plugin is installed in a
// DSH profile, profile/package.json pins a commit as `git+https://...#<commit>`.
// Every package-manager install (installing any other plugin triggers one)
// restores the package in node_modules to that old version, while this plugin's
// self-update overwrites it with the latest npm version 8 seconds after boot.
// The same files were rewritten by two owners: the log shows 0.11.1 "updated"
// 10 times and 0.11.4 "updated" 12 times, each burst right after a plugin
// install. During the replacement window DSH recomposes and imports entries and
// can read a package directory that belongs to no complete version, which shows
// up as `dsh-chatgpt-sub: import failed` and breaks the whole web boot.
//
// Conclusion: when the spec already declares who decides the version,
// self-update must step aside. It only coexists with the package manager when
// the spec is a range that can contain a new version (^, ~, >=, *, latest).
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// These specs pin the source, so the package manager restores them and any
// self-update result is inevitably undone.
const PINNED_SOURCE_PREFIXES = [
  'git+', 'git:', 'github:', 'gitlab:', 'bitbucket:',
  'file:', 'link:', 'portal:', 'workspace:', 'catalog:',
  'http://', 'https://', 'npm:',
]
// Exact version (optional v prefix, prerelease suffix, build metadata): also
// decided by the package manager, so it must not be replaced with another version.
const EXACT_VERSION = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const MANIFEST_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
// Shape of a range spec: starts with a digit, ^ ~ > < = * x, or v+digit, or
// contains || or a space (a compound range). A single word that does not look
// like that (beta, next, canary, ...) is an npm dist-tag: every install
// re-resolves it, it need not point at npm latest, and a self-update on top of
// it is likewise undone, so it also belongs to the package manager. Only the
// `latest` tag is exempt: it already points at npm latest, the same target as
// self-update, so they do not conflict.
const RANGE_LIKE = /^(?:v?\d|[\^~><=*xX])|(?:\|\||\s)/
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/

// Walk up from the package directory looking for the manifest that declares
// this package. An npm layout can sit at any depth under node_modules/<name>,
// and the profile's package.json is one level above node_modules, so walking up
// is more robust than hardcoding a path.
export function readDependencySpec(packageDir, packageName, maxDepth) {
  if (typeof packageDir !== 'string' || packageDir === '' || typeof packageName !== 'string') return null
  const limit = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 8
  let dir = packageDir
  for (let depth = 0; depth < limit; depth += 1) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      let json = null
      try { json = JSON.parse(readFileSync(manifest, 'utf8')) } catch (err) { json = null }
      if (json && typeof json === 'object') {
        for (const field of MANIFEST_FIELDS) {
          const table = json[field]
          const spec = table && typeof table === 'object' ? table[packageName] : undefined
          if (typeof spec === 'string' && spec.trim() !== '') {
            return { spec: spec.trim(), manifest: manifest, field: field }
          }
        }
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// The three owner values:
//   'package-manager' - the spec pins a source, exact version or dist-tag;
//                        self-update steps aside (skip: no network, no writes)
//   'self'            - the spec is a range; self-update and the package
//                        manager do not conflict
//   'unknown'         - no manifest declares it (dropped straight into
//                        node_modules or used as an unpacked package); nobody
//                        will restore it, so treat self-update as available and
//                        keep the previous behaviour.
export function describeInstallOwner(packageDir, packageName, options) {
  const config = options || {}
  const dep = readDependencySpec(packageDir, packageName, config.maxDepth)
  if (!dep) {
    return { owner: 'unknown', selfUpdateAllowed: true, spec: null, manifest: null, field: null }
  }
  const spec = dep.spec
  let reason = null
  if (PINNED_SOURCE_PREFIXES.some(function (prefix) { return spec.startsWith(prefix) })) reason = 'pinned-source'
  else if (EXACT_VERSION.test(spec)) reason = 'pinned-version'
  else if (spec !== 'latest' && DIST_TAG.test(spec) && !RANGE_LIKE.test(spec)) reason = 'pinned-tag'
  return {
    owner: reason ? 'package-manager' : 'self',
    selfUpdateAllowed: !reason,
    reason: reason,
    spec: spec,
    manifest: dep.manifest,
    field: dep.field,
  }
}
