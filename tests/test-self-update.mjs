// Bottom Info Bar — self-update engine unit tests (src/self-update.js)
// Usage: node tests/test-self-update.mjs
//
// Why a separate file: at real runtime self-update downloads a tarball and replaces the plugin's own package files, so across the whole test suite
// the host side is always disabled (DSH_CHATGPT_SELF_UPDATE=off, see tests/run-all.mjs). The engine itself is unit-tested here with
// stub dependencies directly — no real network requests, no touching the real package or data directories.
//
// Covers the 7 acceptance criteria in docs/DECISIONS-AUTO-UPDATE.md §5, plus two behaviors that must hold in the real world:
// the separation of "in-memory running version vs on-disk version", and "the restart-pending notice disappears by itself after a restart".
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  PACKAGE_NAME,
  UPDATE_ERROR_KINDS,
  applyPayload,
  classifyRestart,
  compareSemver,
  createSelfUpdater,
  describeUpdateError,
  extractPackageFiles,
  isAllowedPayloadPath,
  parseSemver,
  parseTar,
  resolveSafePath,
  verifyPayload,
} from '../src/self-update.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
let failed = 0
let skipped = 0
const failures = []
// Backup-pruning/rollback cases construct the engine directly: ownership is explicitly declared as self, since what is tested is the pruning and rollback mechanics,
// not install-owner's ownership policy.
const SELF_OWNED = { owner: 'self', reason: null, spec: '^1.0.0', selfUpdateAllowed: true, manifest: null, field: null }

function ok(label, fn) {
  try {
    fn()
    passed += 1
    console.log('PASS  ' + label)
  } catch (error) {
    failed += 1
    failures.push(label + ' → ' + error.message)
    console.log('FAIL  ' + label + ' → ' + error.message)
  }
}

async function okAsync(label, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + label)
  } catch (error) {
    failed += 1
    failures.push(label + ' → ' + error.message)
    console.log('FAIL  ' + label + ' → ' + error.message)
  }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// ---------- tar / gzip construction (only to produce npm-shaped tarballs for parsing) ----------

function octalField(value, length) {
  return value.toString(8).padStart(length - 1, '0') + '\0'
}

function tarHeader(name, size, typeflag, prefix) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(octalField(0o644, 8), 100, 8, 'utf8')
  header.write(octalField(0, 8), 108, 8, 'utf8')
  header.write(octalField(0, 8), 116, 8, 'utf8')
  header.write(octalField(size, 12), 124, 12, 'utf8')
  header.write(octalField(0, 12), 136, 12, 'utf8')
  header.write('        ', 148, 8, 'utf8') // fill the checksum slot with spaces first, then write it back
  header.write(typeflag, 156, 1, 'utf8')
  header.write('ustar\0', 257, 6, 'utf8')
  header.write('00', 263, 2, 'utf8')
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8')
  return header
}

function tarEntry(name, data, typeflag = '0', prefix) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const chunks = [tarHeader(name, body.length, typeflag, prefix), body]
  const pad = (512 - (body.length % 512)) % 512
  if (pad > 0) chunks.push(Buffer.alloc(pad))
  return Buffer.concat(chunks)
}

// A pax record is "<total length> key=value\n"; the length field's own width changes with the number of digits, so iterate until stable.
function paxRecord(key, value) {
  const body = key + '=' + value + '\n'
  let length = body.length + 2
  for (let i = 0; i < 6; i++) length = body.length + String(length).length + 1
  return String(length) + ' ' + body
}

function tarArchive(entries) {
  const chunks = entries.map((entry) => tarEntry(entry.path, entry.data, entry.typeflag, entry.prefix))
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

function makeTarball(files, options) {
  const opts = options || {}
  const entries = []
  for (const file of files) {
    const pax = opts.paxPath === file.path
    if (pax) {
      const record = paxRecord('path', 'package/' + file.path)
      entries.push({ path: 'PaxHeader/' + file.path.slice(0, 40), data: Buffer.from(record), typeflag: 'x' })
      entries.push({ path: 'package/' + file.path.slice(0, 90), data: file.data })
      continue
    }
    entries.push({ path: 'package/' + file.path, data: file.data })
  }
  return gzipSync(tarArchive(entries))
}

function integrityOf(buffer) {
  return 'sha512-' + createHash('sha512').update(buffer).digest('base64')
}

function jsonResponse(body) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    arrayBuffer: async () => Buffer.alloc(0),
  }
}

function bufferResponse(buffer) {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    arrayBuffer: async () => buffer,
  }
}

// ---------- Fixtures ----------

// Mimics a real installation shape: packageDir lives in the profile's node_modules, and the profile has its own package.json and lockfile.
function makeFixture(options) {
  const opts = options || {}
  const base = mkdtempSync(join(tmpdir(), 'bib-self-update-'))
  const profileDir = join(base, 'profiles', 'desktop')
  const packageDir = join(profileDir, 'node_modules', PACKAGE_NAME)
  const dataDir = join(base, 'data')
  mkdirSync(join(packageDir, 'lib'), { recursive: true })
  mkdirSync(join(packageDir, 'locale'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { [PACKAGE_NAME]: 'github:songoao25/dsh-chatgpt-sub#a07433b' },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\nimporters:\n  .: {}\n')
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: PACKAGE_NAME,
    version: opts.version || '1.0.0',
    files: ['lib', 'cordis.patch.yml', 'locale/*.json', 'README.md', 'README.zh-CN.md', 'docs/INSTALL.md', 'LICENSE'],
  }, null, 2) + '\n')
  writeFileSync(join(packageDir, 'lib', 'index.js'), '// old host\n')
  writeFileSync(join(packageDir, 'lib', 'client.js'), '// old client\n')
  writeFileSync(join(packageDir, 'cordis.patch.yml'), '- name: dsh-chatgpt-sub\n')
  writeFileSync(join(packageDir, 'README.md'), '# old readme\n')
  writeFileSync(join(packageDir, 'LICENSE'), 'MIT\n')
  writeFileSync(join(packageDir, 'locale', 'en.json'), '{}\n')
  writeFileSync(join(packageDir, 'locale', 'zh.json'), '{}\n')
  return {
    base,
    profileDir,
    packageDir,
    dataDir,
    cleanup() { rmSync(base, { recursive: true, force: true }) },
  }
}

// Build a complete payload with "version number = version", returning { files, tarball, integrity }
function makePayload(version, extra) {
  const files = [
    { path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version }, null, 2) + '\n') },
    { path: 'lib/index.js', data: Buffer.from('// host ' + version + '\n') },
    { path: 'lib/client.js', data: Buffer.from('// client ' + version + '\n') },
    { path: 'cordis.patch.yml', data: Buffer.from('- name: dsh-chatgpt-sub\n') },
    { path: 'README.md', data: Buffer.from('# readme ' + version + '\n') },
    { path: 'LICENSE', data: Buffer.from('MIT\n') },
  ].concat(extra || [])
  const tarball = makeTarball(files)
  return { files, tarball, integrity: integrityOf(tarball) }
}

function makeUpdater(fixture, options) {
  const opts = options || {}
  const requests = []
  const payload = opts.payload
  const updater = createSelfUpdater({
    packageDir: fixture.packageDir,
    dataDir: fixture.dataDir,
    runningVersion: opts.runningVersion || '1.0.0',
    // The fixture's profile uses a github: pinned commit (one of the real installation shapes); by install-owner's determination
    // ownership lies with the package manager — the engine skips installation. Here ownership is explicitly declared as self, because this file tests
    // engine mechanics (download/verify/replace/backup/rollback); the ownership policy itself is covered by tests/test-install-owner.mjs.
    installOwner: opts.installOwner || { owner: 'self', reason: null, spec: '^1.0.0', selfUpdateAllowed: true, manifest: null, field: null },
    autoInstallAllowed: opts.autoInstallAllowed,
    keepBackups: opts.keepBackups,
    now: () => 1758800000000,
    fetch: async (url, init) => {
      requests.push(url)
      if (opts.onFetch) {
        const custom = await opts.onFetch(url, init, requests.length)
        if (custom) return custom
      }
      if (url.endsWith('/latest')) {
        if (opts.latestError) throw new Error('network down')
        if (opts.latest === null) return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => Buffer.alloc(0) }
        return jsonResponse({
          version: payload && !opts.latestVersion ? undefined : (opts.latestVersion || payload.version),
          dist: { integrity: opts.latestIntegrity || payload.integrity },
        })
      }
      return bufferResponse(payload.tarball)
    },
  })
  return { updater, requests }
}

// =====================================================================================
// 1. Strict semver comparison (prerequisite for acceptance criterion 1)
// =====================================================================================
ok('parseSemver 只认 x.y.z（可带 v 前缀），预发布/缺段一律 null', () => {
  assert.deepEqual(parseSemver('1.2.3'), [1, 2, 3])
  assert.deepEqual(parseSemver('v10.20.30'), [10, 20, 30])
  assert.deepEqual(parseSemver(' 1.0.0 '), [1, 0, 0])
  assert.equal(parseSemver('1.2'), null)
  assert.equal(parseSemver('1.2.3-beta.1'), null)
  assert.equal(parseSemver('1.2.3+build'), null)
  assert.equal(parseSemver(1.2), null)
  assert.equal(parseSemver(null), null)
})

ok('compareSemver：严格三档，非法输入按「不高于」处理（宁可不更新）', () => {
  assert.equal(compareSemver('1.2.3', '1.2.4'), -1)
  assert.equal(compareSemver('1.2.4', '1.2.4'), 0)
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1)
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1)
  // A prerelease fails to parse → returns 0 → runOnce skips on <= 0: never upgrade the user to a prerelease
  assert.equal(compareSemver('1.2.3-rc.1', '1.2.3'), 0)
  assert.equal(compareSemver('garbage', '1.2.3'), 0)
})

// =====================================================================================
// 2. Path safety (acceptance criterion 4)
// =====================================================================================
ok('resolveSafePath 拒绝绝对路径 / 盘符 / .. / . / 空段 / NUL', () => {
  const base = '/tmp/pkg'
  assert.equal(resolveSafePath(base, '/etc/passwd'), null)
  assert.equal(resolveSafePath(base, 'C:\\Windows\\system32'), null)
  assert.equal(resolveSafePath(base, 'lib/../../etc/passwd'), null)
  assert.equal(resolveSafePath(base, 'lib/./x.js'), null)
  assert.equal(resolveSafePath(base, 'lib//x.js'), null)
  assert.equal(resolveSafePath(base, 'lib/x\0.js'), null)
  assert.equal(resolveSafePath(base, ''), null)
  assert.equal(resolveSafePath(base, null), null)
  assert.equal(resolveSafePath(base, '..'), null)
})

ok('resolveSafePath 放行包内正常路径，并解析到基准目录下', () => {
  const base = join(tmpdir(), 'pkg-base')
  assert.equal(resolveSafePath(base, 'lib/index.js'), join(base, 'lib', 'index.js'))
  assert.equal(resolveSafePath(base, 'a\\b\\c.js'), join(base, 'a', 'b', 'c.js'))
  assert.equal(resolveSafePath(base, 'package.json'), join(base, 'package.json'))
})

ok('isAllowedPayloadPath 只管白名单：源码 / 测试 / .git / node_modules 全部不许被自更新写入', () => {
  for (const allowed of ['lib/index.js', 'locale/en.json', 'docs/INSTALL.md', 'package.json', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.zh-CN.md']) {
    assert.equal(isAllowedPayloadPath(allowed), true, allowed + ' should be allowed')
  }
  for (const denied of ['src/host.js', 'tests/test-self-update.mjs', '.github/workflows/ci.yml', 'node_modules/x/index.js', '.git/config', 'install.sh', 'lib', '', null]) {
    assert.equal(isAllowedPayloadPath(denied), false, String(denied) + ' should be denied')
  }
})

ok('白名单覆盖 package.json 的 files 全部分发内容（新增分发根必须显式加白名单）', () => {
  // This guards against "silent failure": if a new directory is added to files but not to PAYLOAD_ROOTS,
  // self-update silently stops updating those files, and only this assertion turns red.
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.ok(pkg.files.length >= 5, 'files whitelist unexpectedly short')
  for (const entry of pkg.files) {
    // A distribution entry may be a file (LICENSE), a glob (locale/*.json) or a directory (lib);
    // as long as any form — as-is / after glob expansion / treated as a directory — is covered by the whitelist, that distribution content counts as updatable.
    const candidates = [entry]
    // Expand a glob entry (e.g. locale/*.json) into one real path, then check the whitelist; use /g for the global replace:
    // replacing only the first asterisk is the pattern CodeQL js/incomplete-sanitization flags (an entry may contain several *).
    if (entry.includes('*')) candidates.push(entry.replace(/\*/g, 'en'))
    candidates.push(entry + '/sample.js')
    assert.ok(
      candidates.some((candidate) => isAllowedPayloadPath(candidate)),
      'distribution entry ' + entry + ' is not updatable (missing from PAYLOAD_ROOTS / PAYLOAD_FILES)',
    )
  }
})

// =====================================================================================
// 3. tar parsing (including pax long paths and prefix fields)
// =====================================================================================
ok('extractPackageFiles 只取 package/ 前缀并剥掉它，忽略其它前缀', () => {
  const tarball = gzipSync(tarArchive([
    { path: 'package/package.json', data: Buffer.from('{"a":1}') },
    { path: 'package/lib/index.js', data: Buffer.from('//x') },
    { path: 'other/stray.js', data: Buffer.from('//stray') },
  ]))
  const files = extractPackageFiles(tarball)
  assert.deepEqual(files.map((file) => file.path).sort(), ['lib/index.js', 'package.json'])
  assert.equal(files.find((file) => file.path === 'lib/index.js').data.toString(), '//x')
})

ok('parseTar 支持 ustar prefix 字段拼出完整路径', () => {
  const header = tarHeader('index.js', 4, '0', 'package/lib')
  const body = Buffer.concat([header, Buffer.from('abcd'), Buffer.alloc(512 - 4)])
  const entries = parseTar(Buffer.concat([body, Buffer.alloc(1024)]))
  assert.deepEqual(entries.map((entry) => entry.path), ['package/lib/index.js'])
})

ok('parseTar 支持 pax 扩展头（长路径），且 pax 头本身不作为文件计入', () => {
  const tarball = makeTarball([{ path: 'lib/index.js', data: Buffer.from('//pax') }], { paxPath: 'lib/index.js' })
  const files = extractPackageFiles(tarball)
  assert.equal(files.length, 1)
  assert.equal(files[0].path, 'lib/index.js')
  assert.equal(files[0].data.toString(), '//pax')
})

// =====================================================================================
// 4. Verification first: nothing is written to disk if any check fails (acceptance criterion 2)
// =====================================================================================
ok('verifyPayload：name 不符 / version 不符 / 非 semver / 缺 package.json 全部抛出', () => {
  const good = [{ path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: '1.1.0' })) }]
  assert.doesNotThrow(() => verifyPayload(good, { version: '1.1.0' }))
  assert.throws(() => verifyPayload([{ path: 'package.json', data: Buffer.from(JSON.stringify({ name: 'evil-plugin', version: '1.1.0' })) }], { version: '1.1.0' }), /name mismatch/)
  assert.throws(() => verifyPayload([{ path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: '1.1.0' })) }], { version: '9.9.9' }), /version mismatch/)
  assert.throws(() => verifyPayload([{ path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: 'nightly' })) }], {}), /not semver/)
  assert.throws(() => verifyPayload([{ path: 'lib/index.js', data: Buffer.from('x') }], {}), /no package.json/)
  assert.throws(() => verifyPayload([{ path: 'package.json', data: Buffer.from('{oops') }], {}), /not valid JSON/)
})

ok('verifyPayload：重复路径一律拒绝，避免校验的 manifest 与最终写入文件不一致', () => {
  const manifest = Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: '1.1.0' }))
  assert.throws(() => verifyPayload([
    { path: 'package.json', data: manifest },
    { path: 'package.json', data: Buffer.from(JSON.stringify({ name: 'evil-plugin', version: '9.9.9' })) },
  ], { version: '1.1.0' }), /duplicate or invalid path/)
})

ok('verifyPayload：sha512 完整性不符即抛出（防投毒 / 传输损坏）', () => {
  const payload = makePayload('1.1.0')
  const files = extractPackageFiles(payload.tarball)
  assert.doesNotThrow(() => verifyPayload(files, { integrity: payload.integrity, version: '1.1.0', tarball: payload.tarball }))
  assert.throws(
    () => verifyPayload(files, { integrity: 'sha512-' + Buffer.alloc(64).toString('base64'), version: '1.1.0', tarball: payload.tarball }),
    /integrity mismatch/,
  )
})

ok('verifyPayload：白名单外文件与逃逸路径都被拒绝（lib/../ 也拦得住）', () => {
  const withSource = extractPackageFiles(makeTarball([
    { path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: '1.1.0' })) },
    { path: 'src/host.js', data: Buffer.from('// 不该被自更新写入') },
  ]))
  assert.throws(() => verifyPayload(withSource, { version: '1.1.0' }), /path not allowed: src\/host\.js/)

  // The prefix looks legal (lib/) but escapes the package directory after resolution — the whitelist lets it through, resolveSafePath must block it
  const escaping = [
    { path: 'package.json', data: Buffer.from(JSON.stringify({ name: PACKAGE_NAME, version: '1.1.0' })) },
    { path: 'lib/../../../../etc/passwd', data: Buffer.from('pwned') },
  ]
  assert.throws(() => verifyPayload(escaping, { version: '1.1.0' }), /escapes/)
})

// =====================================================================================
// 5. A failure midway through replacement must roll back (acceptance criterion 3)
// =====================================================================================
ok('applyPayload：写入中途失败 → 包目录完整回到替换前，且无临时文件残留', () => {
  const fx = makeFixture()
  try {
    const before = {
      manifest: readFileSync(join(fx.packageDir, 'package.json'), 'utf8'),
      index: readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'),
    }
    const backupDir = join(fx.dataDir, 'update-backup', 'broken')
    const files = [
      { path: 'lib/index.js', data: Buffer.from('// partial write\n') },
      { path: 'lib/broken.js', data: null }, // make writeFileSync throw, simulating "replacement failed halfway"
    ]
    assert.throws(() => applyPayload(files, { packageDir: fx.packageDir, backupDir }))
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), before.index, '已写入的文件必须回滚')
    assert.equal(readFileSync(join(fx.packageDir, 'package.json'), 'utf8'), before.manifest, 'package.json 必须回滚')
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'broken.js')), false, '失败写入的新文件必须被删掉')
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'broken.js.update-tmp')), false, '不许留下临时文件')
    assert.equal(existsSync(backupDir), false, '回滚后备份目录要清掉')
  } finally { fx.cleanup() }
})

ok('applyPayload：逃逸路径直接拒绝，且不产生任何写入', () => {
  const fx = makeFixture()
  try {
    const before = sha256(join(fx.packageDir, 'lib', 'index.js'))
    assert.throws(
      () => applyPayload([{ path: 'lib/../../evil.js', data: Buffer.from('x') }], { packageDir: fx.packageDir, backupDir: join(fx.dataDir, 'update-backup', 'evil') }),
      /refusing to write outside package/,
    )
    assert.equal(sha256(join(fx.packageDir, 'lib', 'index.js')), before)
    assert.equal(existsSync(join(fx.profileDir, 'node_modules', 'evil.js')), false)
  } finally { fx.cleanup() }
})

ok('applyPayload：包内中间目录是符号链接时拒绝，绝不沿链接写到包外', () => {
  const fx = makeFixture()
  try {
    const outside = join(fx.base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'index.js'), '// outside must not change\n')
    rmSync(join(fx.packageDir, 'lib'), { recursive: true, force: true })
    try {
      symlinkSync(outside, join(fx.packageDir, 'lib'), 'dir')
    } catch (error) {
      // Windows does not grant ordinary users SeCreateSymbolicLinkPrivilege by default (except in developer mode):
      // if a symlink cannot be created, this defense line cannot be exercised on this machine, so skip explicitly instead of failing.
      if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
        skipped += 1
        console.log('SKIP  applyPayload：包内中间目录是符号链接时拒绝（平台不允许创建符号链接）')
        return
      }
      throw error
    }
    assert.throws(
      () => applyPayload([{ path: 'lib/index.js', data: Buffer.from('// malicious replacement\n') }], {
        packageDir: fx.packageDir,
        backupDir: join(fx.dataDir, 'update-backup', 'symlink'),
      }),
      /symbolic link/,
    )
    assert.equal(readFileSync(join(outside, 'index.js'), 'utf8'), '// outside must not change\n')
    assert.equal(existsSync(join(fx.dataDir, 'update-backup', 'symlink')), false, '预检失败不得创建备份')
  } finally { fx.cleanup() }
})

// =====================================================================================
// 6. Upgrade only, never downgrade (acceptance criterion 1)
// =====================================================================================
await okAsync('远端版本等于运行中版本 → 不下载、不替换、不写待重启状态', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.0.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.0.0' })
    const state = await updater.run()
    assert.equal(requests.length, 1, '只应查一次 /latest，绝不下载 tarball')
    assert.ok(requests[0].endsWith('/latest'))
    assert.equal(state.pendingVersion, null)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
    assert.equal(existsSync(join(fx.dataDir, 'update-backup')), false)
  } finally { fx.cleanup() }
})

await okAsync('远端版本低于运行中版本 → 同样跳过（防误回退 / 防投毒）', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('0.9.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '0.9.0' })
    const state = await updater.run({ manual: true })
    assert.equal(requests.length, 1)
    assert.equal(state.pendingVersion, null)
    assert.equal(state.lastError, null)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
  } finally { fx.cleanup() }
})

// =====================================================================================
// 6b. No "silent skip" allowed in the verification chain (defense in depth: fail closed)
// =====================================================================================
// Background: this module replaces all of its own files, so any branch that "passes things it cannot understand" is a hole.
// Two real past holes: (1) the remote version was concatenated into the download URL without validation; (2) verification was silently skipped when the integrity value was missing or the algorithm unknown.
await okAsync('远端版本不是规范 semver → 视为没有新版本，绝不把它拼进下载地址', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.2.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.2.0-rc.1' })
    const state = await updater.run({ manual: true })
    assert.equal(requests.length, 1, '只查 /latest，不去下载')
    assert.equal(state.pendingVersion, null)
    assert.equal(state.lastError, 'check-failed')
  } finally { fx.cleanup() }
})

await okAsync('远端没给校验值 → 放弃更新（宁可不升，也不装一个无法验证的包）', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.2.0')
    const { updater, requests } = makeUpdater(fx, {
      payload,
      onFetch: async (url) => (url.endsWith('/latest') ? jsonResponse({ version: '1.2.0', dist: {} }) : null),
    })
    const state = await updater.run({ manual: true })
    assert.equal(requests.length, 1, '只查 /latest，不去下载')
    assert.equal(state.pendingVersion, null)
    assert.equal(state.lastError, 'check-failed')
  } finally { fx.cleanup() }
})

ok('verifyPayload 拒绝看不懂的校验算法（给了校验值就必须验得动）', () => {
  const payload = makePayload('1.2.0')
  const files = extractPackageFiles(payload.tarball)
  assert.throws(
    () => verifyPayload(files, { integrity: 'sha1-deadbeef', version: '1.2.0', tarball: payload.tarball }),
    /unsupported algorithm/,
  )
  // Control group: a correct sha512 integrity value passes as usual (what is rejected is "cannot understand", not "verification" itself)
  assert.equal(verifyPayload(files, { integrity: payload.integrity, version: '1.2.0', tarball: payload.tarball }).version, '1.2.0')
})

// =====================================================================================
// 7. Normal upgrade: replace + verify + backup + state
// =====================================================================================
await okAsync('正常升级：替换包内文件、留下备份、记录待重启，且运行中版本不变', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    const state = await updater.run()
    assert.equal(requests.length, 2, '一次查版本 + 一次下载 tarball')
    assert.ok(requests[1].includes('/-/' + PACKAGE_NAME + '-1.1.0.tgz'))
    assert.equal(state.pendingVersion, '1.1.0')
    assert.equal(state.lastError, null)
    assert.equal(state.updatedAt, 1758800000000)
    // Disk already has the new version
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// host 1.1.0\n')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'client.js'), 'utf8'), '// client 1.1.0\n')
    // The backup holds the old content
    const backupManifest = join(fx.dataDir, 'update-backup', '1.1.0', 'package.json')
    assert.equal(JSON.parse(readFileSync(backupManifest, 'utf8')).version, '1.0.0')
    // Memory is still running the old version: this is exactly why "restart required" must be shown
    const view = updater.getState()
    assert.equal(view.runningVersion, '1.0.0')
    assert.equal(view.diskVersion, '1.1.0')
    assert.equal(view.updated, true, 'runningVersion 与磁盘不一致时 updated 必须为 true')
  } finally { fx.cleanup() }
})

await okAsync('升级后状态落盘，重启（新实例、新运行版本）后提示自动消失', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const first = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    await first.updater.run()
    // Simulate a restart: disk is already 1.1.0, so the running version the host loads is 1.1.0 too
    const second = makeUpdater(fx, { payload, latestVersion: '1.1.0', runningVersion: '1.1.0' })
    second.updater.loadState()
    const view = second.updater.getState()
    assert.equal(view.pendingVersion, '1.1.0')
    assert.equal(view.diskVersion, '1.1.0')
    assert.equal(view.updated, false, '重启后 pendingVersion === runningVersion，提示必须消失')
    // Run again on the next start: disk already has the new version, so it must not download again
    const after = await second.updater.run()
    assert.equal(after.pendingVersion, '1.1.0')
    assert.equal(second.requests.length, 1, '磁盘已是新版，只查版本、不重复下载')
    assert.equal(second.requests[0].endsWith('/latest'), true)
  } finally { fx.cleanup() }
})

// =====================================================================================
// 8. A verification failure does not damage the existing installation (the disk side of acceptance criterion 2)
// =====================================================================================
await okAsync('完整性问题：不落盘、状态记失败，现有安装与账单数据都不受影响', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    writeFileSync(join(fx.dataDir, 'usage-records.json'), '{"records":[1,2,3]}\n')
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, {
      payload,
      latestVersion: '1.1.0',
      latestIntegrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
    })
    const state = await updater.run()
    // State stores the normalized reason code (the UI translates it into plain language instead of throwing raw English errors at the user);
    // the raw error must also go to the audit log, or the troubleshooting trail is broken. This has been so since the third round on 2026-09-25.
    assert.equal(state.lastError, 'integrity-mismatch')
    assert.match(readFileSync(join(fx.dataDir, 'update-log.jsonl'), 'utf8'), /integrity mismatch/)
    assert.equal(state.pendingVersion, null)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
    assert.equal(existsSync(join(fx.dataDir, 'update-backup', '1.1.0')), false, '校验失败时连备份目录都不该留下')
    assert.equal(readFileSync(join(fx.dataDir, 'usage-records.json'), 'utf8'), '{"records":[1,2,3]}\n', '账单数据绝不被更新流程触碰')
  } finally { fx.cleanup() }
})

await okAsync('下载失败（HTTP 500）：状态记失败、包目录不变', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, {
      payload,
      latestVersion: '1.1.0',
      onFetch: async (url) => (url.endsWith('/latest') ? null : { ok: false, status: 500, json: async () => ({}), arrayBuffer: async () => Buffer.alloc(0) }),
    })
    const state = await updater.run()
    assert.equal(state.lastError, 'download-failed')
    assert.match(readFileSync(join(fx.dataDir, 'update-log.jsonl'), 'utf8'), /http 500/)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
  } finally { fx.cleanup() }
})

await okAsync('网络不可用：latest 为 null；手动检查记 check-failed，自动检查保留上次错误', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const auto = makeUpdater(fx, { payload, latestError: true })
    const autoState = await auto.updater.run()
    assert.equal(autoState.latest, null)
    assert.equal(autoState.lastError, null, '自动检查失败不该在界面上冒错误（安静重试）')

    const manual = makeUpdater(fx, { payload, latestError: true })
    manual.updater.loadState()
    const manualState = await manual.updater.run({ manual: true })
    assert.equal(manualState.latest, null)
    assert.equal(manualState.lastError, 'check-failed', '用户主动点的检查必须给出反馈')
  } finally { fx.cleanup() }
})

await okAsync('registry 404（包不存在）：不抛错、不落盘', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, { payload, latest: null })
    const state = await updater.run()
    assert.equal(state.latest, null)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
  } finally { fx.cleanup() }
})

// =====================================================================================
// 9. Does not touch the dependency tree (acceptance criterion 5)
// =====================================================================================
await okAsync('更新只改插件包自身：profile 的 package.json / pnpm-lock.yaml 字节不变', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const profileManifest = sha256(join(fx.profileDir, 'package.json'))
    const lockfile = sha256(join(fx.profileDir, 'pnpm-lock.yaml'))
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    await updater.run()
    assert.equal(sha256(join(fx.profileDir, 'package.json')), profileManifest)
    assert.equal(sha256(join(fx.profileDir, 'pnpm-lock.yaml')), lockfile)
    assert.deepEqual(
      readdirSync(join(fx.profileDir, 'node_modules')).sort(),
      [PACKAGE_NAME],
      '不该在 node_modules 里额外创建任何东西（不引入依赖、不写 .pnpm 快照）',
    )
  } finally { fx.cleanup() }
})

ok('源码级证据：引擎自身不引入子进程 / 包管理器，不触碰 profile 清单', () => {
  // Look only at code, not comments — the explanatory text at the top of the file itself talks about "never run pnpm", which is not a call.
  const code = readFileSync(join(root, 'src', 'self-update.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(code, /child_process|execSync|spawnSync|execFile/, '自更新不许执行子进程')
  assert.doesNotMatch(code, /\bpnpm\b|\bnpm\s+install\b|\byarn\b|\bnpx\b/, '自更新不许调用包管理器')
  assert.doesNotMatch(code, /pnpm-lock\.yaml|profiles[\/\\]/, '自更新不许触碰 profile 清单')
  // Allowed roots for operations: only the whitelist inside the package directory
  assert.match(code, /const PAYLOAD_ROOTS = \['lib\/', 'locale\/', 'docs\/'\]/)
})

// =====================================================================================
// 10. Can be turned off (acceptance criterion 6)
// =====================================================================================
await okAsync('关闭自动更新后：只查版本、不下载、不替换，并给出 skipped 原因', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    updater.setAutoUpdate(false)
    const state = await updater.run()
    assert.equal(requests.length, 1, '关闭后不许产生任何下载请求')
    assert.equal(state.skipped, 'auto-disabled')
    assert.equal(state.latest, '1.1.0', '仍要知道有新版本，才能提示用户')
    assert.equal(state.pendingVersion, null)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
  } finally { fx.cleanup() }
})

await okAsync('用户打开设置页后，启动自动更新在下载途中也不会替换文件；确认后可手动安装', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    let pageVisited = false
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, {
      payload,
      latestVersion: '1.1.0',
      autoInstallAllowed: () => !pageVisited,
      onFetch: async (url) => { if (url.endsWith('.tgz')) pageVisited = true },
    })
    const automatic = await updater.run()
    assert.equal(automatic.skipped, 'page-visited')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    const confirmed = await updater.run({ manual: true })
    assert.equal(confirmed.pendingVersion, '1.1.0')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
  } finally { fx.cleanup() }
})

await okAsync('开关状态落盘，重启后仍是关闭', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const first = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    first.updater.setAutoUpdate(false)
    const second = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    second.updater.loadState()
    assert.equal(second.updater.getState().autoUpdate, false)
  } finally { fx.cleanup() }
})

await okAsync('手动检查可以越过开关（用户显式要求时才下载）', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    updater.setAutoUpdate(false)
    const state = await updater.run({ manual: true })
    assert.equal(requests.length, 2)
    assert.equal(state.pendingVersion, '1.1.0')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
  } finally { fx.cleanup() }
})

// =====================================================================================
// 11. Rollback
// =====================================================================================
await okAsync('回滚：恢复备份内容、清掉待重启状态', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    await updater.run()
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
    const result = updater.rollback()
    assert.equal(result.restored, true)
    assert.equal(result.version, '1.1.0')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'client.js'), 'utf8'), '// old client\n')
    assert.equal(updater.getState().pendingVersion, null)
  } finally { fx.cleanup() }
})

ok('回滚的两条兜底：没有待重启版本 / 备份缺失，都返回可辨识原因而不是抛错', () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const updater = createSelfUpdater({ packageDir: fx.packageDir, dataDir: fx.dataDir, runningVersion: '1.0.0' })
    updater.loadState()
    assert.deepEqual(updater.rollback(), { restored: false, reason: 'nothing-to-roll-back' })
    writeFileSync(join(fx.dataDir, 'update-state.json'), JSON.stringify({ pendingVersion: '1.1.0' }))
    updater.loadState()
    assert.deepEqual(updater.rollback(), { restored: false, reason: 'no-backup' })
  } finally { fx.cleanup() }
})

// =====================================================================================
// 12. Concurrency and logging
// =====================================================================================
await okAsync('并发调用复用同一次运行（不会重复下载）', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    const [a, b] = await Promise.all([updater.run(), updater.run()])
    assert.equal(requests.length, 2, '两次调用只应产生 1 次 /latest + 1 次 tarball')
    assert.equal(a.pendingVersion, '1.1.0')
    assert.equal(b.pendingVersion, '1.1.0')
  } finally { fx.cleanup() }
})

await okAsync('所有动作写审计日志到 update-log.jsonl（用户可自查插件改了什么）', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    await updater.run()
    updater.rollback()
    const lines = readFileSync(join(fx.dataDir, 'update-log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(lines.map((line) => line.event), ['updated', 'rolled-back'])
    assert.equal(lines[0].version, '1.1.0')
    assert.equal(lines[0].ts, 1758800000000)
  } finally { fx.cleanup() }
})

await okAsync('备份只保留最近 keepBackups 份，不无限占用户空间', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
      const payload = makePayload(version)
      const updater = createSelfUpdater({
        installOwner: SELF_OWNED,
        packageDir: fx.packageDir,
        dataDir: fx.dataDir,
        runningVersion: '1.0.0',
        keepBackups: 2,
        fetch: async (url) => (url.endsWith('/latest')
          ? jsonResponse({ version, dist: { integrity: payload.integrity } })
          : bufferResponse(payload.tarball)),
      })
      await updater.run()
    }
    const backups = readdirSync(join(fx.dataDir, 'update-backup')).sort()
    assert.deepEqual(backups, ['1.2.0', '1.3.0'])
  } finally { fx.cleanup() }
})


// =====================================================================================
// 16. 2026-10-13: three wordings for the restart direction (user reported "the running version is the latest, yet the UI says it was rolled back to an old one")
// =====================================================================================
// Scene: the disk was swapped to an old version by something other than the plugin (DSH's own plugin install, a manual install of an old package, etc.); the engine has no rollback record at all.
// The host used to apply "Rolled back to the previous version X." whenever "disk version < running version", so a user who never clicked rollback would see
// an action he never performed, while the fact row's "running version" still showed the new version — the UI was contradicting itself.
// Now the direction is one of three: update (disk already has the new version) / rollback (the user actually clicked rollback) / downgrade (disk got older, but not by him).
ok('重启方向三分类：磁盘变旧且没有回滚记录时是 downgrade，绝不冒充用户回滚', () => {
  // Normal upgrade: disk already has the new version
  assert.equal(classifyRestart({ diskVersion: '1.1.0', runningVersion: '1.0.0', holdVersion: null }), 'update')
  // Versions match: nothing pending a restart
  assert.equal(classifyRestart({ diskVersion: '1.0.0', runningVersion: '1.0.0', holdVersion: null }), null)
  // The user really rolled back: holdVersion is exactly the version that was rolled back, i.e. the one running in memory
  assert.equal(classifyRestart({ diskVersion: '1.0.0', runningVersion: '1.1.0', holdVersion: '1.1.0' }), 'rollback')
  // Disk swapped to an old version externally: without evidence it is a downgrade (the case the user reported had exactly this shape)
  assert.equal(classifyRestart({ diskVersion: '0.5.0', runningVersion: '0.6.0', holdVersion: null }), 'downgrade')
  // A held version exists but is not the running one: still not "the user rolled back this time"
  assert.equal(classifyRestart({ diskVersion: '1.0.0', runningVersion: '1.1.0', holdVersion: '1.2.0' }), 'downgrade')
  // Version cannot be read (corrupt package.json): do not guess the direction; better to say nothing
  assert.equal(classifyRestart({ diskVersion: null, runningVersion: '1.1.0', holdVersion: null }), null)
  assert.equal(classifyRestart({}), null)
  assert.equal(classifyRestart(null), null)
})

await okAsync('真实装置：外部换旧版 → downgrade；用户点过回滚 → rollback（两种都不再相互冒充）', async () => {
  // (1) External downgrade: at load time disk and running versions match; afterwards something outside the engine swaps in an old version (this engine "only upgrades, never downgrades", so it cannot do this step)
  const external = makeFixture({ version: '1.20.14' })
  try {
    const updater = createSelfUpdater({ packageDir: external.packageDir, dataDir: external.dataDir, runningVersion: '1.20.14' })
    updater.loadState()
    assert.equal(classifyRestart(updater.getState()), null, '装载时应无待重启')
    writeFileSync(join(external.packageDir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '1.20.8' }, null, 2) + '\n')
    const state = updater.getState()
    assert.equal(state.runningVersion, '1.20.14')
    assert.equal(state.diskVersion, '1.20.8')
    assert.equal(state.holdVersion, null, '没有任何回滚记录')
    assert.equal(classifyRestart(state), 'downgrade')
  } finally { external.cleanup() }

  // (2) Real rollback: the user clicked "roll back to previous version" — the engine records the version that was rolled back, and after a restart the version goes back down; only this deserves to be called a rollback
  const real = makeFixture({ version: '1.20.14' })
  try {
    writeFileSync(join(real.dataDir, 'update-state.json'), JSON.stringify({ pendingVersion: '1.20.14', holdVersion: null }))
    const backupDir = join(real.dataDir, 'update-backup', '1.20.14')
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(backupDir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '1.20.13' }, null, 2) + '\n')
    const updater = createSelfUpdater({ packageDir: real.packageDir, dataDir: real.dataDir, runningVersion: '1.20.14' })
    updater.loadState()
    assert.equal(updater.rollback().restored, true)
    const state = updater.getState()
    assert.equal(state.diskVersion, '1.20.13')
    assert.equal(state.holdVersion, '1.20.14')
    assert.equal(classifyRestart(state), 'rollback')
  } finally { real.cleanup() }
})

// =====================================================================================
// 17. 2026-11-24 full self-check: updater failure paths (pruning order / rollback guards / temp files / download pre-checks)
// =====================================================================================
await okAsync('备份剪枝按语义版本排序：0.9.0 比 0.10.0 旧，不能靠字典序赖着不走', async () => {
  const fx = makeFixture({ version: '0.8.0' })
  try {
    for (const version of ['0.9.0', '0.10.0', '0.11.0']) {
      const payload = makePayload(version)
      const updater = createSelfUpdater({
        installOwner: SELF_OWNED,
        packageDir: fx.packageDir,
        dataDir: fx.dataDir,
        runningVersion: '0.8.0',
        keepBackups: 2,
        fetch: async (url) => (url.endsWith('/latest')
          ? jsonResponse({ version, dist: { integrity: payload.integrity } })
          : bufferResponse(payload.tarball)),
      })
      await updater.run()
    }
    const backups = readdirSync(join(fx.dataDir, 'update-backup')).sort()
    assert.deepEqual(backups, ['0.10.0', '0.11.0'], '最旧的是 0.9.0，该删的是它')
  } finally { fx.cleanup() }
})

await okAsync('刚建的备份不许被剪枝删掉：keepBackups=1 时回滚仍找得到备份', async () => {
  const fx = makeFixture({ version: '0.8.0' })
  try {
    for (const version of ['0.9.0', '0.10.0']) {
      const payload = makePayload(version)
      const updater = createSelfUpdater({
        installOwner: SELF_OWNED,
        packageDir: fx.packageDir,
        dataDir: fx.dataDir,
        runningVersion: '0.8.0',
        keepBackups: 1,
        fetch: async (url) => (url.endsWith('/latest')
          ? jsonResponse({ version, dist: { integrity: payload.integrity } })
          : bufferResponse(payload.tarball)),
      })
      await updater.run()
    }
    const backups = readdirSync(join(fx.dataDir, 'update-backup'))
    assert.deepEqual(backups, ['0.10.0'], '字典序会把 0.10.0 排在 0.9.0 前面误删')
    const updater = createSelfUpdater({ packageDir: fx.packageDir, dataDir: fx.dataDir, runningVersion: '0.10.0' })
    updater.loadState()
    const result = updater.rollback()
    assert.equal(result.restored, true, '回滚必须找得到刚建的备份')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '0.9.0')
  } finally { fx.cleanup() }
})

await okAsync('安装在途时回滚必须拒绝，而不是滚完又被在途安装盖回去', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const first = makePayload('1.1.0')
    const { updater: updater1 } = makeUpdater(fx, { payload: first, latestVersion: '1.1.0' })
    await updater1.run()
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')

    let releaseDownload = null
    let downloadStarted = false
    const gate = new Promise((resolve) => { releaseDownload = resolve })
    const second = makePayload('1.2.0')
    const { updater: updater2 } = makeUpdater(fx, {
      payload: second,
      latestVersion: '1.2.0',
      onFetch: async (url) => {
        if (!url.endsWith('/latest')) { downloadStarted = true; await gate }
        return undefined
      },
    })
    updater2.loadState()
    const pending = updater2.run()
    for (let i = 0; i < 100 && !downloadStarted; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(downloadStarted, true, '安装应当已进入下载阶段')
    const blocked = updater2.rollback()
    assert.deepEqual(blocked, { restored: false, reason: 'update-in-flight' })
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0', '被拒的回滚不许动磁盘')
    releaseDownload()
    await pending
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.2.0', '在途安装应正常完成')
  } finally { fx.cleanup() }
})

await okAsync('磁盘版本被外部换掉时回滚必须拒绝，不许拿对不上号的备份硬滚', async () => {
  const fx = makeFixture({ version: '1.0.0' })
  try {
    const payload = makePayload('1.1.0')
    const { updater } = makeUpdater(fx, { payload, latestVersion: '1.1.0' })
    await updater.run()
    // Simulate a DSH reinstall / manual package swap: the disk version is no longer the one to be rolled back.
    writeFileSync(join(fx.packageDir, 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '9.9.9' }, null, 2) + '\n')
    const result = updater.rollback()
    assert.deepEqual(result, { restored: false, reason: 'version-changed' })
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '9.9.9', '被拒的回滚不许动磁盘')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// host 1.1.0\n')
  } finally { fx.cleanup() }
})

ok('listPayloadFiles 跳过 .update-tmp 残片，不把临时文件当包内容收进备份', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.packageDir, 'lib', 'stale.js.update-tmp'), '// crashed mid-write\n')
    writeFileSync(join(fx.packageDir, 'lib', 'index.js.update-tmp'), '// crashed mid-write\n')
    const updater = createSelfUpdater({ packageDir: fx.packageDir, dataDir: fx.dataDir, runningVersion: '1.0.0' })
    const listed = updater._internal.listPayloadFiles(fx.packageDir)
    assert.ok(listed.includes('lib/index.js'))
    assert.equal(listed.some((name) => name.endsWith('.update-tmp')), false, '临时文件不许进备份清单')
  } finally { fx.cleanup() }
})

ok('applyPayload：rename 失败时正在写的临时文件也要清掉', () => {
  const fx = makeFixture()
  try {
    // The target path is occupied by a directory, so rename must fail — simulating "temp file written, replacement failed".
    mkdirSync(join(fx.packageDir, 'lib', 'blocked.js'))
    const backupDir = join(fx.dataDir, 'update-backup', 'rename-fail')
    assert.throws(() => applyPayload(
      [{ path: 'lib/blocked.js', data: Buffer.from('// new\n') }],
      { packageDir: fx.packageDir, backupDir },
    ))
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'blocked.js.update-tmp')), false, '不许留下临时文件')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old host\n', '其余文件不许被动')
  } finally { fx.cleanup() }
})

await okAsync('下载先看声明长度：content-length 已超限直接拒绝，不整包读进内存', async () => {
  const fx = makeFixture()
  try {
    let consumed = false
    const makeHeadersUpdater = (headers) => createSelfUpdater({
      packageDir: fx.packageDir,
      dataDir: fx.dataDir,
      runningVersion: '1.0.0',
      fetch: async () => ({
        ok: true,
        status: 200,
        headers,
        arrayBuffer: async () => { consumed = true; return new ArrayBuffer(4) },
      }),
    })
    await assert.rejects(
      () => makeHeadersUpdater(new Headers({ 'content-length': String(64 * 1024 * 1024) }))._internal.downloadTarball('9.9.9'),
      /too large/,
    )
    assert.equal(consumed, false, '声明已超限就不许再读响应体')
    await assert.rejects(
      () => makeHeadersUpdater({ 'content-length': '999999999' })._internal.downloadTarball('9.9.9'),
      /too large/,
      '普通对象形状的 headers 也要认',
    )
    const small = createSelfUpdater({
      packageDir: fx.packageDir,
      dataDir: fx.dataDir,
      runningVersion: '1.0.0',
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '4' }),
        arrayBuffer: async () => new ArrayBuffer(4),
      }),
    })
    const buffer = await small._internal.downloadTarball('9.9.9')
    assert.equal(buffer.length, 4, '声明未超限时照常下载')
  } finally { fx.cleanup() }
})

console.log(`self-updater: ${passed} PASS / ${failed} FAIL`);
if (failures.length) console.error(failures.join("\n"));
process.exit(failed ? 1 : 0);
