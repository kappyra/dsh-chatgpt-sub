// Source guards: turn the lessons of "release accidents" from documented conventions into hard constraints CI can enforce.
//
// Background: on 2026-09-11 this series of repositories had a mistaken v2.0.0 release — someone bumped the version by hand,
// so Release Please lost its "last release" baseline, treated all history as unreleased content, and computed a wrong
// major version; and the release PR at the time was auto-merged, so it went straight out.
//
// 2026-10-14 the user decided: make the release chain fully automatic (auto-review / auto-approve / auto-merge / auto-release),
// with release PRs auto-merged too. Once the human gate is gone, CI must block the root cause of mistaken releases, hence two guards here:
//   Guard 1 (normal PR): version metadata must not be edited by hand — the root cause of v2.0.0.
//   Guard 2 (release PR): only those four version files may change, and the new version in the manifest must match package.json.
// These checks depend on the git context CI provides (GITHUB_BASE_REF); running locally skips them.
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let failures = 0
function check(name, condition, detail) {
  if (condition) console.log('PASS  ' + name)
  else { failures += 1; console.log('FAIL  ' + name + (detail !== undefined ? '\n      ' + detail : '')) }
}

const baseRef = process.env.GITHUB_BASE_REF || ''
const headRef = process.env.GITHUB_HEAD_REF || ''

if (!baseRef) {
  console.log('SKIP  发布元数据守卫：非 PR 场景（无 GITHUB_BASE_REF），跳过')
} else {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  let changed = null
  try {
    git(['fetch', '--no-tags', '--quiet', 'origin', baseRef])
    changed = git(['diff', '--name-only', 'origin/' + baseRef + '...HEAD']).split('\n').filter(Boolean)
  } catch (err) {
    console.log('WARN  无法取得基线（' + String(err && err.message).split('\n')[0] + '），跳过发布元数据守卫')
  }

  if (changed) {
    if (headRef.startsWith('release-please--')) {
      // ---------- Guard 2: a release PR may only change version files, and the two versions must agree ----------
      const ALLOWED = new Set(['package.json', 'package-lock.json', 'CHANGELOG.md', '.release-please-manifest.json'])
      const unexpected = changed.filter((f) => !ALLOWED.has(f))
      check(
        '守卫 2a：发版 PR 只改版本元数据四个文件',
        unexpected.length === 0,
        unexpected.length === 0 ? undefined
          : '多改了：' + unexpected.join(', ') +
            '\n      发版 PR 由 Release Please 生成，只应含 package.json / package-lock.json / CHANGELOG.md / .release-please-manifest.json。' +
            '\n      其它改动请另开代码 PR —— 塞进发版提交等于绕过评审直接发布。'
      )

      let pkgVersion = null
      let manifestVersion = null
      try { pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version } catch (err) { /* left to the assertion below to report failure */ }
      try { manifestVersion = JSON.parse(readFileSync(join(root, '.release-please-manifest.json'), 'utf8'))['.'] } catch (err) { /* same as above */ }
      check(
        '守卫 2b：发版 PR 里 package.json 与 manifest 的新版本一致',
        Boolean(pkgVersion) && pkgVersion === manifestVersion,
        'package.json = ' + pkgVersion + '，.release-please-manifest.json = ' + manifestVersion +
          '\n      两者不一致会让 Release Please 的发布基准错位，可能重演 v2.0.0 误发。'
      )
    } else {
      // ---------- Guard 1: a normal PR must not edit version metadata by hand ----------
      const GUARDED = ['.release-please-manifest.json', 'CHANGELOG.md']
      const touched = changed.filter((f) => GUARDED.includes(f))
      if (changed.includes('package.json')) {
        // package.json locks only the version field: normal edits like description / keywords should not be blocked.
        let versionTouched = null
        try {
          const pkgDiff = git(['diff', 'origin/' + baseRef + '...HEAD', '--', 'package.json'])
          versionTouched = pkgDiff.split('\n').some((l) => /^[+-]\s*"version"\s*:/.test(l))
        } catch (err) { /* if the diff cannot be fetched, treat it as a version change and rather block */ }
        if (versionTouched !== false) touched.push('package.json（version 字段）')
      }
      // Escape hatch: if Release Please itself corrupts the metadata, there must still be a manual repair path
      // (main has enforce_admins enabled; without this, things would be stuck forever).
      let override = false
      try {
        override = git(['log', 'origin/' + baseRef + '..HEAD', '--format=%B']).includes('[release-metadata-override]')
      } catch (err) { /* if the commit message cannot be fetched, treat it as unauthorized and rather block */ }
      check(
        '守卫 1：普通 PR 不得手工修改版本元数据（版本号由 Release Please 独占）',
        touched.length === 0 || override,
        touched.length === 0 ? undefined
          : '被修改：' + touched.join(', ') +
            (override ? '\n      （已检测到 [release-metadata-override]，本次放行）' : '') +
            '\n      版本号 / CHANGELOG / manifest 由 Release Please 维护，手工改会破坏它的发布基准。' +
            '\n      发版 PR 现在也是自动合并的，没有人再帮你看一眼，所以这道守卫必须拦住。' +
            '\n      确有抢修需要时：在提交信息里写 [release-metadata-override]，并在 PR 描述里说明原因。'
      )
    }
  }
}

if (failures > 0) {
  console.log('\n源码守卫：' + failures + ' 项失败')
  process.exit(1)
}
console.log('\n源码守卫通过（非 PR 场景会跳过依赖 git 上下文的检查）')
