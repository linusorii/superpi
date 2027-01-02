#!/usr/bin/env node
/**
 * 配置恢复演练门禁（0.82.0）：备份、校验、原子恢复与隔离演练。
 *
 * 为什么需要它：配置恢复只写在文档里等于没有；必须证明
 *   ① 备份真的写出 manifest 与每个文件的 sha256/字节数；
 *   ② 恢复前先全量校验，任何哈希/缺文件/坏 JSON 都不写目标（目标不被污染）；
 *   ③ 演练只在临时目录完成，不碰真实用户配置；
 *   ④ CLI 的 --drill/--backup/--restore/--status 退出码正确。
 *
 * 跑法：node test/config-recovery.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runtimeSessionOptions } from '../src/runtime-extensions.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
let checks = 0
let failed = 0
function ok(condition, message) {
  checks += 1
  if (condition) return
  failed += 1
  console.error('FAIL: ' + message)
}
function eq(actual, expected, message) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), message + ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')')
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

const mod = await import(pathToFileURL(path.join(root, 'src', 'config-recovery.mjs')).href)
const {
  CONFIG_BACKUP_MANIFEST,
  CONFIG_RECOVERY_VERSION,
  CONFIG_SOURCES,
  configRecoveryStatus,
  createConfigBackup,
  restoreConfigBackup,
  runRecoveryDrill,
} = mod
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-config-recovery-'))
const fixtureHome = path.join(tempRoot, 'home')
const fixtureAgent = path.join(fixtureHome, '.pi', 'agent')
fs.mkdirSync(path.join(fixtureHome, '.superpi'), { recursive: true })
fs.mkdirSync(fixtureAgent, { recursive: true })

const fixtureFiles = {
  rules: path.join(fixtureHome, '.superpi', 'rules.json'),
  'ui-prefs': path.join(fixtureHome, '.superpi', 'ui-prefs.json'),
  'context-guard': path.join(fixtureHome, '.superpi', 'context-guard.json'),
  'agent-settings': path.join(fixtureAgent, 'settings.json'),
  models: path.join(fixtureAgent, 'models.json'),
}
const contents = {
  rules: JSON.stringify({ version: 1, text: '规则内容' }) + '\n',
  'ui-prefs': JSON.stringify({ version: 1, projects: { demo: { name: '演示' } } }) + '\n',
  'context-guard': JSON.stringify({ enabled: true, targetRatio: 0.72 }) + '\n',
  'agent-settings': JSON.stringify({ defaultProvider: 'demo', httpIdleTimeoutMs: 1800000 }) + '\n',
  models: JSON.stringify({ providers: { demo: { baseUrl: 'http://example.invalid/v1', api: 'openai-completions' } } }) + '\n',
}
for (const [key, file] of Object.entries(fixtureFiles)) fs.writeFileSync(file, contents[key], 'utf8')
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const originalHashes = Object.fromEntries(Object.entries(fixtureFiles).map(([key, file]) => [key, sha256(fs.readFileSync(file))]))

function copyBackup(source, name) {
  const dest = path.join(tempRoot, name)
  fs.cpSync(source, dest, { recursive: true })
  return dest
}

try {
  section('A. 模块常量与状态')
  eq(CONFIG_RECOVERY_VERSION, 1, '备份格式版本 = 1')
  eq(CONFIG_SOURCES.length, 6, '登记 6 个已知配置源')
  const status = configRecoveryStatus({ home: fixtureHome, agentDir: fixtureAgent })
  eq(status.existing, 5, '状态统计 5 个已存在配置（modalities 未配置）')
  ok(status.files.some(item => item.key === 'modalities' && item.exists === false), '未配置项明确标记不存在')

  section('B. 创建备份')
  const backupDir = path.join(tempRoot, 'backup')
  const backup = createConfigBackup({ home: fixtureHome, agentDir: fixtureAgent, target: backupDir })
  ok(backup.ok === true, '创建备份成功')
  eq(backup.files.length, 5, '只备份存在的 5 个文件')
  const manifestPath = path.join(backupDir, CONFIG_BACKUP_MANIFEST)
  ok(fs.existsSync(manifestPath), '写出 manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  eq(manifest.version, CONFIG_RECOVERY_VERSION, 'manifest 版本正确')
  eq(manifest.files.length, 5, 'manifest 列出 5 个文件')
  for (const entry of manifest.files) {
    const sourceFile = fixtureFiles[entry.key]
    const bytes = fs.readFileSync(sourceFile)
    eq(entry.sha256, sha256(bytes), entry.key + ' 的 sha256 正确')
    eq(entry.bytes, bytes.length, entry.key + ' 的字节数正确')
    ok(fs.existsSync(path.join(backupDir, entry.backup)), entry.key + ' 备份文件存在')
  }
  ok(!manifest.files.some(item => item.key === 'modalities'), '未配置的 modalities 不进入备份')
  const emptyBackup = createConfigBackup({ home: path.join(tempRoot, 'empty-home'), agentDir: path.join(tempRoot, 'empty-home', '.pi', 'agent'), target: path.join(tempRoot, 'empty-backup') })
  ok(emptyBackup.ok === true && emptyBackup.files.length === 0, '没有配置时也能生成空备份')

  section('C. 恢复与校验')
  const restoreHome = path.join(tempRoot, 'restored-home')
  const restore = restoreConfigBackup({ backup: backupDir, target: restoreHome })
  ok(restore.ok === true, '恢复成功')
  eq(restore.files.length, 5, '恢复 5 个文件')
  for (const [key, sourceFile] of Object.entries(fixtureFiles)) {
    const relative = key === 'agent-settings' || key === 'models'
      ? path.join('.pi', 'agent', path.basename(sourceFile))
      : path.join('.superpi', path.basename(sourceFile))
    const restoredFile = path.join(restoreHome, relative)
    ok(fs.existsSync(restoredFile), key + ' 恢复到目标路径')
    eq(fs.readFileSync(restoredFile, 'utf8'), contents[key], key + ' 内容逐字节一致')
  }
  eq(Object.fromEntries(Object.entries(fixtureFiles).map(([key, file]) => [key, sha256(fs.readFileSync(file))])), originalHashes, '恢复演练不改动真实源配置')

  section('D. 失败路径不污染目标')
  const untouchedTarget = path.join(tempRoot, 'untouched')
  const missingManifest = path.join(tempRoot, 'missing-manifest')
  ok(restoreConfigBackup({ backup: missingManifest, target: untouchedTarget }).ok === false, '缺 manifest 恢复失败')
  ok(!fs.existsSync(untouchedTarget), '缺 manifest 不创建目标文件')

  const tampered = copyBackup(backupDir, 'tampered')
  const firstEntry = manifest.files[0]
  fs.appendFileSync(path.join(tampered, firstEntry.backup), 'x')
  const tamperedResult = restoreConfigBackup({ backup: tampered, target: untouchedTarget })
  ok(tamperedResult.ok === false && /sha256|字节数/.test(tamperedResult.error), '篡改备份文件被校验拒绝')
  ok(!fs.existsSync(untouchedTarget), '篡改备份不写目标')

  const missingFile = copyBackup(backupDir, 'missing-file')
  fs.rmSync(path.join(missingFile, firstEntry.backup))
  ok(restoreConfigBackup({ backup: missingFile, target: untouchedTarget }).ok === false, '备份文件缺失恢复失败')
  ok(!fs.existsSync(untouchedTarget), '缺文件不写目标')

  const badJson = copyBackup(backupDir, 'bad-json')
  const badData = Buffer.from('{坏', 'utf8')
  fs.writeFileSync(path.join(badJson, firstEntry.backup), badData)
  const badManifest = JSON.parse(fs.readFileSync(path.join(badJson, CONFIG_BACKUP_MANIFEST), 'utf8'))
  badManifest.files.find(item => item.key === firstEntry.key).sha256 = sha256(badData)
  badManifest.files.find(item => item.key === firstEntry.key).bytes = badData.length
  fs.writeFileSync(path.join(badJson, CONFIG_BACKUP_MANIFEST), JSON.stringify(badManifest), 'utf8')
  const badJsonResult = restoreConfigBackup({ backup: badJson, target: untouchedTarget })
  ok(badJsonResult.ok === false && /JSON/.test(badJsonResult.error), '哈希正确但 JSON 损坏仍被拒绝')
  ok(!fs.existsSync(untouchedTarget), '坏 JSON 不写目标')

  const traversal = copyBackup(backupDir, 'traversal')
  const traversalManifest = JSON.parse(fs.readFileSync(path.join(traversal, CONFIG_BACKUP_MANIFEST), 'utf8'))
  traversalManifest.files[0].relative = '../escape.json'
  fs.writeFileSync(path.join(traversal, CONFIG_BACKUP_MANIFEST), JSON.stringify(traversalManifest), 'utf8')
  ok(restoreConfigBackup({ backup: traversal, target: untouchedTarget }).ok === false, '路径穿越条目被拒绝')

  const badVersion = copyBackup(backupDir, 'bad-version')
  const badVersionManifest = JSON.parse(fs.readFileSync(path.join(badVersion, CONFIG_BACKUP_MANIFEST), 'utf8'))
  badVersionManifest.version = 999
  fs.writeFileSync(path.join(badVersion, CONFIG_BACKUP_MANIFEST), JSON.stringify(badVersionManifest), 'utf8')
  ok(restoreConfigBackup({ backup: badVersion, target: untouchedTarget }).ok === false, 'manifest 版本不匹配被拒绝')

  const rebound = copyBackup(backupDir, 'rebound')
  const reboundManifest = JSON.parse(fs.readFileSync(path.join(rebound, CONFIG_BACKUP_MANIFEST), 'utf8'))
  reboundManifest.files[0].relative = path.join('.pi', 'agent', 'settings.json')
  fs.writeFileSync(path.join(rebound, CONFIG_BACKUP_MANIFEST), JSON.stringify(reboundManifest), 'utf8')
  const reboundResult = restoreConfigBackup({ backup: rebound, target: untouchedTarget })
  ok(reboundResult.ok === false && /已知配置源|不匹配/.test(reboundResult.error), 'manifest 条目必须绑定已知配置源')
  ok(!fs.existsSync(untouchedTarget), '伪造 manifest 路径不写目标')

  const tamperCase = (name, mutate) => {
    const dir = copyBackup(backupDir, name)
    const copy = JSON.parse(fs.readFileSync(path.join(dir, CONFIG_BACKUP_MANIFEST), 'utf8'))
    mutate(copy)
    fs.writeFileSync(path.join(dir, CONFIG_BACKUP_MANIFEST), JSON.stringify(copy), 'utf8')
    return restoreConfigBackup({ backup: dir, target: untouchedTarget })
  }
  const badScope = tamperCase('bad-scope', copy => { copy.files[0].scope = copy.files[0].scope === 'home' ? 'agent' : 'home' })
  ok(badScope.ok === false && /不匹配/.test(badScope.error), 'manifest scope 被篡改拒绝')
  const badBackupPath = tamperCase('bad-backup-path', copy => { copy.files[0].backup = 'files/other.json' })
  ok(badBackupPath.ok === false && /不匹配/.test(badBackupPath.error), 'manifest backup 路径被篡改拒绝')
  const unknownKey = tamperCase('unknown-key', copy => { copy.files[0].key = 'evil' })
  ok(unknownKey.ok === false && /已知配置源/.test(unknownKey.error), 'manifest 未知 key 被拒绝')
  const duplicateKey = tamperCase('duplicate-key', copy => { copy.files[1].key = copy.files[0].key })
  ok(duplicateKey.ok === false && /重复/.test(duplicateKey.error), 'manifest 重复 key 被拒绝')
  ok(!fs.existsSync(untouchedTarget), '所有伪造 manifest 均不写目标')
  const lateCorrupt = copyBackup(backupDir, 'late-corrupt')
  const lateManifest = JSON.parse(fs.readFileSync(path.join(lateCorrupt, CONFIG_BACKUP_MANIFEST), 'utf8'))
  lateManifest.files[4].sha256 = '0'.repeat(64)
  fs.writeFileSync(path.join(lateCorrupt, CONFIG_BACKUP_MANIFEST), JSON.stringify(lateManifest), 'utf8')
  const lateResult = restoreConfigBackup({ backup: lateCorrupt, target: untouchedTarget })
  ok(lateResult.ok === false && /sha256/.test(lateResult.error) && !fs.existsSync(untouchedTarget),
    '后续条目校验失败时不写任何先前文件')

  const badSourceHome = path.join(tempRoot, 'bad-source-home')
  fs.mkdirSync(path.join(badSourceHome, '.superpi'), { recursive: true })
  fs.writeFileSync(path.join(badSourceHome, '.superpi', 'rules.json'), '{坏', 'utf8')
  const badSourceResult = createConfigBackup({ home: badSourceHome, agentDir: path.join(badSourceHome, '.pi', 'agent'), target: path.join(tempRoot, 'bad-source-backup') })
  ok(badSourceResult.ok === false && /JSON/.test(badSourceResult.error), '坏配置源不被当成备份')

  section('E. 隔离演练')
  const drill = runRecoveryDrill({ home: fixtureHome, agentDir: fixtureAgent })
  ok(drill.ok === true, '恢复演练通过')
  ok(drill.count === 5 && drill.files.every(item => item.checksumMatch && item.jsonValid), '演练逐文件校验和与 JSON 均通过')
  ok(drill.cleaned === true && !fs.existsSync(drill.base), '演练默认清理临时目录')
  eq(Object.fromEntries(Object.entries(fixtureFiles).map(([key, file]) => [key, sha256(fs.readFileSync(file))])), originalHashes, '演练不改真实配置')
  const kept = runRecoveryDrill({ home: fixtureHome, agentDir: fixtureAgent, keep: true })
  ok(kept.ok === true && fs.existsSync(kept.base), 'keep=true 保留演练目录')
  fs.rmSync(kept.base, { recursive: true, force: true })

  section('F. CLI 工具')
  const tool = path.join(root, 'tools', 'config-recovery.mjs')
  const run = args => spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true })
  const statusRun = run(['--status', '--home', fixtureHome, '--agent-dir', fixtureAgent, '--json'])
  ok(statusRun.status === 0 && JSON.parse(statusRun.stdout).existing === 5, '--status 输出 JSON 且状态正确')
  const defaultStatusRun = spawnSync(process.execPath, [tool, '--status', '--home', fixtureHome, '--json'], {
    cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, PI_CODING_AGENT_DIR: '', SUPERPI_CODING_AGENT_DIR: '', SUPERPI_AGENT_DIR: '' },
  })
  const defaultStatus = defaultStatusRun.status === 0 ? JSON.parse(defaultStatusRun.stdout) : null
  ok(defaultStatus !== null && path.resolve(defaultStatus.agentDir) === path.resolve(fixtureAgent) && defaultStatus.existing === 5,
    '缺省 agentDir 走 <home>/.pi/agent 分支')
  const directOptions = runtimeSessionOptions({ packageDir: root, env: {}, home: fixtureHome, cwd: root })
  ok(path.resolve(directOptions.agentDir) === path.resolve(fixtureAgent) &&
    runtimeSessionOptions({ packageDir: root, env: { PI_CODING_AGENT_DIR: '', SUPERPI_CODING_AGENT_DIR: '' }, home: fixtureHome, cwd: root }).agentDir === directOptions.agentDir,
    'runtimeSessionOptions 默认 agentDir 为 <home>/.pi/agent 并忽略空字符串覆盖')
  const drillRun = run(['--drill', '--home', fixtureHome, '--agent-dir', fixtureAgent])
  ok(drillRun.status === 0 && drillRun.stdout.includes('恢复演练：通过'), '--drill 通过并输出结论')
  const cliBackup = path.join(tempRoot, 'cli-backup')
  const backupRun = run(['--backup', cliBackup, '--home', fixtureHome, '--agent-dir', fixtureAgent])
  ok(backupRun.status === 0 && fs.existsSync(path.join(cliBackup, CONFIG_BACKUP_MANIFEST)), '--backup 写出备份')
  const cliRestore = path.join(tempRoot, 'cli-restore')
  const restoreRun = run(['--restore', cliBackup, '--target', cliRestore])
  ok(restoreRun.status === 0 && fs.existsSync(path.join(cliRestore, '.superpi', 'rules.json')), '--restore 恢复文件')
  const failRun = run(['--restore', path.join(tempRoot, 'missing'), '--target', path.join(tempRoot, 'nope')])
  ok(failRun.status !== 0 && failRun.stdout.includes('失败'), '失败路径退出码非 0')
  const badArgs = run(['--restore', cliBackup])
  ok(badArgs.status !== 0 && badArgs.stderr.includes('--target'), '缺少 --target 参数被拒绝')

  section('G. 版本与接线')
  ok(/^\d+\.\d+\.\d+$/.test(pkg.version), '版本号格式合法')
  const map = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'architecture', 'module-map.json'), 'utf8'))
  ok(map.modules.some(module => module.paths.includes('src/config-recovery.mjs')), '模块地图登记 src/config-recovery.mjs')
} catch (error) {
  failed += 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : String(error)))
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
