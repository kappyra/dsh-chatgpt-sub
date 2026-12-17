// dsh-chatgpt-sub — install-method contract (added 2026-09-24 after the desktop client release)
// Covers:
//   1) package.json keeps only prepublishOnly: pnpm runs and blocks prepare for git dependencies
//      (ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED), and a leftover install-time script turns the plugin page's
//      "paste a GitHub address" install into a "build script awaiting approval" blocker
//   2) the repository root is the plugin package: dsh.bundle points at the root cordis.patch.yml, lib/ is committed,
//      so pasting the address in the plugin page installs with zero build
//   3) all three user documents (README / README.zh-CN / docs/INSTALL) give both
//      "add plugin from the plugin page" and the command line path, and no code block shows --profile desktop
//      (the desktop profile is owned exclusively by the desktop client; the CLI refuses it outright)
//   4) install.sh / uninstall.sh explicitly refuse and redirect the desktop profile, and are syntactically valid
//   5) this repository publishes to npm (package name = repository name = dsh-chatgpt-sub): publish-npm.yml exists,
//      and all three documents give the install/update entry by package name (alongside the repository-address entry)
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (relative) => readFileSync(join(root, relative), 'utf8')
const pkg = JSON.parse(read('package.json'))

// ---------- 1. Install-time scripts: only prepublishOnly is allowed ----------
assert.ok(pkg.scripts.prepublishOnly, 'package.json keeps prepublishOnly as the only lifecycle hook (inert unless someone publishes)')
for (const forbidden of ['prepare', 'prepack', 'postinstall', 'install']) {
  assert.equal(pkg.scripts[forbidden], undefined,
    'package.json must not declare a ' + forbidden + ' script: pnpm runs it for git dependencies, ' +
    'which turns a GitHub-address install into an approval prompt')
}

// ---------- 2. The repository root is the plugin package ----------
assert.equal(pkg.main, 'lib/index.js', 'the package entry is the committed lib/index.js')
assert.equal(pkg.exports['./client'], './lib/client.js', 'the client half is exported from lib/client.js')
assert.equal(pkg.exports['./cordis.patch.yml'], './cordis.patch.yml', 'the bundle patch must stay importable')
assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml', 'dsh.bundle.patch points at the repository-root patch')
for (const file of ['lib', 'cordis.patch.yml', 'locale/*.json', 'docs/INSTALL.md', 'README.md', 'README.zh-CN.md']) {
  assert.ok(pkg.files.includes(file), 'the installed package must ship ' + file)
}
for (const built of ['lib/index.js', 'lib/client.js']) {
  assert.ok(existsSync(join(root, built)), built + ' must be committed: a GitHub-address install runs no build')
}
const ignoreRules = read('.gitignore').split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'))
const ignoredLib = ignoreRules.filter((line) => !line.startsWith('!') && /^\/?lib\/?$/.test(line))
assert.deepEqual(ignoredLib, [], '.gitignore must not ignore lib/ — the built bundle is committed on purpose')

// Mount row: the row name must be the package name and the row id must differ (the plugin card renders them as two lines)
const patch = read('cordis.patch.yml')
const rowName = patch.match(/^\s*name:\s*'([^']+)'/m)?.[1]
const rowId = patch.match(/^\s*-\s*id:\s*(\S+)/m)?.[1]
assert.equal(rowName, pkg.name, 'the bundle row name must be the package name')
assert.notEqual(rowId, rowName, 'the bundle row id must differ from the package name')

// ---------- 3. The user documents cover all three paths ----------
// Match the full address with a regex instead of asserting a URL substring (CodeQL js/incomplete-url-substring-sanitization)
// A fork build must send users to this repository: the npm package of the same name is upstream code and lacks this fork's features.
const REPO_ADDRESS = pkg.dshFork === true
  ? /https:\/\/github\.com\/kappyra\/dsh-chatgpt-sub(?![\w.-])/
  : /https:\/\/github\.com\/SONGOAO25\/dsh-chatgpt-sub(?![\w.-])/
const docs = {
  'README.md': read('README.md'),
  'README.zh-CN.md': read('README.zh-CN.md'),
  'docs/INSTALL.md': read('docs/INSTALL.md'),
}
for (const [name, text] of Object.entries(docs)) {
  assert.ok(REPO_ADDRESS.test(text), name + ' must give the repository address users paste into the plugin page')
  assert.ok(/添加插件|Add plugin/.test(text), name + ' must document the plugin page install box')
  assert.ok(text.includes('dsh plugin --profile'), name + ' must document the CLI install path')
}
assert.ok(/Add plugin/.test(docs['README.md']) && /添加插件/.test(docs['README.zh-CN.md']),
  'each README must name the install box in its own language')
assert.ok(docs['docs/INSTALL.md'].includes('desktop'), 'docs/INSTALL.md must explain the desktop profile constraint')
assert.ok(/拒绝|refused|managed exclusively/.test(docs['docs/INSTALL.md']),
  'docs/INSTALL.md must say the CLI refuses the desktop profile')

// Code blocks in the documents must not present --profile desktop as a runnable command
for (const [name, text] of Object.entries(docs)) {
  const blocks = text.match(/```[\s\S]*?```/g) ?? []
  for (const block of blocks) {
    assert.ok(!block.includes('--profile desktop'), name + ' must not present --profile desktop as a runnable command')
  }
}

// ---------- 4. One-click scripts: desktop is explicitly refused ----------
for (const script of ['install.sh', 'uninstall.sh']) {
  const text = read(script)
  assert.ok(text.includes('desktop'), script + ' must handle the desktop profile')
  const syntax = spawnSync('bash', ['-n', join(root, script)], { encoding: 'utf8' })
  assert.equal(syntax.status, 0, script + ' must be valid bash: ' + syntax.stderr)
}
assert.ok(read('install.sh').includes('添加插件'), 'install.sh must route desktop users to the plugin page')
assert.ok(read('uninstall.sh').includes('插件'), 'uninstall.sh must route desktop users to the plugin page')
// Actually run it once: install.sh must refuse on desktop and point at the plugin page address (same on a machine where dsh is not installed)
const desktopRun = spawnSync('bash', [join(root, 'install.sh'), '--profile', 'desktop'], { encoding: 'utf8' })
assert.notEqual(desktopRun.status, 0, 'install.sh --profile desktop must fail instead of forwarding to the CLI')
assert.ok(/desktop/.test(desktopRun.stdout + desktopRun.stderr), 'install.sh must name the refused profile')
assert.ok(/添加插件/.test(desktopRun.stdout + desktopRun.stderr), 'install.sh must send desktop users to the plugin page')

// ---------- 5. Install entry: the difference between fork and upstream must be spelled out ----------
assert.equal(pkg.name, 'dsh-chatgpt-sub', 'the package name stays identical to upstream (the client bundle id depends on it)')
if (pkg.dshFork === true) {
  // fork: no npm publication, the only install entry is this repository address, and the documents must clearly discourage installing by package name.
  assert.equal(existsSync(join(root, '.github/workflows/publish-npm.yml')), false,
    'a fork build must not carry upstream\'s npm publish pipeline')
  for (const [name, text] of Object.entries(docs)) {
    assert.ok(/kappyra\/dsh-chatgpt-sub/.test(text), name + ' must give the fork repository address')
    assert.ok(!/add dsh-chatgpt-sub(\s|$)/m.test(text),
      name + ' must not hand users the bare package-name install command: it resolves to upstream code')
    assert.ok(/npm/.test(text), name + ' must explain that the npm package is upstream, not this fork')
  }
  assert.ok(existsSync(join(root, 'docs/FORK.md')), 'the fork must document what changed in docs/FORK.md')
} else {
  assert.ok(existsSync(join(root, '.github/workflows/publish-npm.yml')),
    'the package is published to npm — keep .github/workflows/publish-npm.yml present')
  const PKG_NAME_INSTALL = /add dsh-chatgpt-sub(\s|$)/m
  for (const [name, text] of Object.entries(docs)) {
    assert.ok(PKG_NAME_INSTALL.test(text),
      name + ' must present the bare package-name install command (the package is on npm)')
    assert.ok(!/dsh-chatgpt-sub@latest/.test(text),
      name + ' must not hand users an npm @latest install command (DSH takes a plain package name)')
    assert.ok(!/Yes — the package name|有，包名/.test(text),
      name + ' must not assert npm availability without a verified publication')
  }
  assert.ok(/dsh-chatgpt-sub/.test(docs['docs/INSTALL.md']),
    'docs/INSTALL.md must name the npm package for the plugin-page install box')
}

// The locale dictionaries are the source of the metadata the plugin page shows; the install contract test also pins them so they are not deleted
assert.deepEqual(readdirSync(join(root, 'locale')).sort(), Object.keys((await import('../src/locales.js')).LOCALES).map(language => language + '.json').sort(), 'locale/ must expose every built-in plugin language')

console.log('安装方式契约测试全部通过')
