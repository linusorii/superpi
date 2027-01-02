/**
 * 配置备份、校验与恢复演练（0.82.0）。
 *
 * 目标不是生产数据库灾备，而是把 SuperPi 真正依赖的本地状态
 * （~/.superpi 下的偏好/规则/守卫/模态，以及 pi 的 settings.json / models.json）
 * 做成可备份、可校验、可原子恢复、可隔离演练的一份资产。
 *
 * 三条边界：
 *   ① 备份只复制已知配置文件，不扫描无关目录；
 *   ② 恢复前先校验整份 manifest、sha256、字节数与 JSON 可解析，任一项失败不写目标；
 *   ③ 演练只在系统临时目录建备份与恢复副本，绝不改真实用户配置。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CONFIG_RECOVERY_VERSION = 1
export const CONFIG_BACKUP_MANIFEST = 'manifest.json'

/** 已知配置源：scope=home 落 <home>/.superpi，scope=agent 落 <home>/.pi/agent。 */
export const CONFIG_SOURCES = Object.freeze([
  { key: 'rules', scope: 'home', relative: path.join('.superpi', 'rules.json'), json: true },
  { key: 'ui-prefs', scope: 'home', relative: path.join('.superpi', 'ui-prefs.json'), json: true },
  { key: 'context-guard', scope: 'home', relative: path.join('.superpi', 'context-guard.json'), json: true },
  { key: 'modalities', scope: 'home', relative: path.join('.superpi', 'modalities.json'), json: true },
  { key: 'agent-settings', scope: 'agent', relative: 'settings.json', json: true },
  { key: 'models', scope: 'agent', relative: 'models.json', json: true },
])

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function parseJsonStrict(buffer, label) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return { ok: false, error: label + ' 不是合法 UTF-8' }
  }
  try {
    JSON.parse(text)
  } catch (error) {
    return { ok: false, error: label + ' 不是合法 JSON：' + String(error?.message ?? error).slice(0, 160) }
  }
  return { ok: true }
}

function writeFileAtomic(file, buffer, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.' + String(process.pid) + '.' + String(Date.now()) + '.tmp'
  try {
    fs.writeFileSync(temp, buffer, { mode })
    fs.renameSync(temp, file)
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch { /* 临时文件清理失败不覆盖主错误 */ }
  }
}

function sourcePaths({ home, agentDir }) {
  const homeRoot = path.resolve(typeof home === 'string' && home !== '' ? home : os.homedir())
  const agentRoot = path.resolve(typeof agentDir === 'string' && agentDir !== '' ? agentDir : path.join(homeRoot, '.pi', 'agent'))
  return { homeRoot, agentRoot }
}

function sourceFile(source, roots) {
  return source.scope === 'home'
    ? path.join(roots.homeRoot, source.relative)
    : path.join(roots.agentRoot, source.relative)
}

function targetFile(entry, targetHome) {
  if (entry.scope === 'home') return path.join(targetHome, entry.relative)
  if (entry.scope === 'agent') return path.join(targetHome, '.pi', 'agent', entry.relative)
  return ''
}

function safeRelative(value) {
  if (typeof value !== 'string' || value === '') return false
  if (path.isAbsolute(value)) return false
  const normalized = path.normalize(value)
  return normalized !== '..' && !normalized.startsWith('..' + path.sep) && normalized !== '.'
}

function entryBackupPath(entry) {
  return entry.scope === 'home'
    ? path.join('files', 'home', entry.relative)
    : path.join('files', 'agent', entry.relative)
}

/**
 * 创建配置备份。只备份存在的文件；坏 JSON 直接失败（不把损坏状态当成备份）。
 * @returns {{ok:boolean, target?:string, manifestPath?:string, files?:object[], bytes?:number, error?:string}}
 */
export function createConfigBackup({ home, agentDir, target } = {}) {
  try {
    if (typeof target !== 'string' || target.trim() === '') return { ok: false, error: '缺少备份目标目录' }
    const roots = sourcePaths({ home, agentDir })
    const targetRoot = path.resolve(target)
    const files = []
    for (const source of CONFIG_SOURCES) {
      const from = sourceFile(source, roots)
      let stat
      try { stat = fs.lstatSync(from) } catch (error) {
        if (error?.code === 'ENOENT') continue
        return { ok: false, error: '无法读取 ' + from + '：' + String(error?.message ?? error) }
      }
      if (!stat.isFile()) return { ok: false, error: '配置源不是普通文件：' + from }
      const data = fs.readFileSync(from)
      if (source.json) {
        const parsed = parseJsonStrict(data, source.key)
        if (!parsed.ok) return { ok: false, error: parsed.error }
      }
      const backupRelative = entryBackupPath({ scope: source.scope, relative: source.relative })
      const backupPath = path.join(targetRoot, backupRelative)
      writeFileAtomic(backupPath, data, 0o600)
      files.push({
        key: source.key,
        scope: source.scope,
        relative: source.relative,
        backup: backupRelative.split(path.sep).join('/'),
        sha256: sha256(data),
        bytes: data.length,
      })
    }
    const manifest = {
      version: CONFIG_RECOVERY_VERSION,
      createdAt: new Date().toISOString(),
      files,
    }
    const manifestPath = path.join(targetRoot, CONFIG_BACKUP_MANIFEST)
    writeFileAtomic(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'), 0o600)
    return { ok: true, target: targetRoot, manifestPath, files, bytes: files.reduce((sum, item) => sum + item.bytes, 0) }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 校验并恢复备份到目标 home 根目录。
 * 先完整校验所有条目（manifest / 路径 / 存在 / 字节数 / sha256 / JSON），全部通过才写目标。
 * @returns {{ok:boolean, target?:string, files?:object[], error?:string}}
 */
export function restoreConfigBackup({ backup, target, targetHome } = {}) {
  try {
    if (typeof backup !== 'string' || backup.trim() === '') return { ok: false, error: '缺少备份目录' }
    const destination = typeof target === 'string' && target !== '' ? target : targetHome
    if (typeof destination !== 'string' || destination.trim() === '') return { ok: false, error: '缺少恢复目标目录' }
    const backupRoot = path.resolve(backup)
    const targetRoot = path.resolve(destination)
    const manifestPath = path.join(backupRoot, CONFIG_BACKUP_MANIFEST)
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      return { ok: false, error: '无法读取备份 manifest：' + String(error?.message ?? error) }
    }
    if (manifest?.version !== CONFIG_RECOVERY_VERSION || !Array.isArray(manifest.files)) {
      return { ok: false, error: '备份 manifest 版本或结构不合法' }
    }
    const prepared = []
    const seen = new Set()
    for (const entry of manifest.files) {
      if (entry === null || typeof entry !== 'object') return { ok: false, error: 'manifest 条目不是对象' }
      const key = String(entry.key ?? '')
      if (key === '' || seen.has(key)) return { ok: false, error: 'manifest 条目 key 缺失或重复：' + key }
      seen.add(key)
      const source = CONFIG_SOURCES.find(item => item.key === key)
      if (!source) return { ok: false, error: 'manifest 条目 key 不在已知配置源中：' + key }
      if (entry.scope !== source.scope || path.normalize(String(entry.relative ?? '')) !== path.normalize(source.relative)) {
        return { ok: false, error: key + ' 的 scope/relative 与已知配置源不匹配' }
      }
      if (String(entry.backup ?? '').replaceAll('\\', '/') !== entryBackupPath(source).split(path.sep).join('/')) {
        return { ok: false, error: key + ' 的 backup 路径与已知配置源不匹配' }
      }
      if (!safeRelative(entry.relative) || !safeRelative(entry.backup)) return { ok: false, error: key + ' 的路径不合法' }
      const backupFile = path.join(backupRoot, entry.backup)
      let data
      try { data = fs.readFileSync(backupFile) } catch (error) {
        return { ok: false, error: key + ' 的备份文件缺失：' + String(error?.message ?? error) }
      }
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes !== data.length) {
        return { ok: false, error: key + ' 的字节数不匹配' }
      }
      if (typeof entry.sha256 !== 'string' || entry.sha256 !== sha256(data)) {
        return { ok: false, error: key + ' 的 sha256 不匹配' }
      }
      const parsed = parseJsonStrict(data, key)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      const destinationFile = targetFile(entry, targetRoot)
      if (destinationFile === '') return { ok: false, error: key + ' 无法映射到目标路径' }
      prepared.push({ key, destinationFile, data, sha256: entry.sha256, bytes: data.length })
    }
    for (const item of prepared) writeFileAtomic(item.destinationFile, item.data, 0o600)
    return {
      ok: true,
      target: targetRoot,
      files: prepared.map(item => ({ key: item.key, target: item.destinationFile, sha256: item.sha256, bytes: item.bytes })),
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 隔离恢复演练：临时目录建备份 → 恢复到另一个临时目录 → 逐字节/校验和比对。
 * 不触碰真实用户配置；结束后清理临时目录（keep=true 时保留供检查）。
 */
export function runRecoveryDrill({ home, agentDir, tempRoot, keep = false } = {}) {
  let base = ''
  const cleanup = () => {
    if (keep || base === '') return false
    try { fs.rmSync(base, { recursive: true, force: true }) } catch { /* 清理失败如实反映 */ }
    return !fs.existsSync(base)
  }
  try {
    base = typeof tempRoot === 'string' && tempRoot !== ''
      ? fs.mkdtempSync(path.join(path.resolve(tempRoot), 'superpi-recovery-drill-'))
      : fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-recovery-drill-'))
    const backupDir = path.join(base, 'backup')
    const restoredHome = path.join(base, 'restored-home')
    const backup = createConfigBackup({ home, agentDir, target: backupDir })
    if (!backup.ok) return { ok: false, error: backup.error, base, ...(keep ? {} : { cleaned: cleanup() }) }
    const restore = restoreConfigBackup({ backup: backupDir, target: restoredHome })
    if (!restore.ok) return { ok: false, error: restore.error, base, ...(keep ? {} : { cleaned: cleanup() }) }
    const results = []
    for (const item of restore.files) {
      const data = fs.readFileSync(item.target)
      const parsed = parseJsonStrict(data, item.key)
      results.push({
        key: item.key,
        target: item.target,
        bytes: data.length,
        sha256: sha256(data),
        checksumMatch: sha256(data) === item.sha256,
        jsonValid: parsed.ok,
      })
    }
    const ok = results.every(item => item.checksumMatch && item.jsonValid)
    const summary = { ok, base, backupDir, restoredHome, files: results, count: results.length }
    if (!keep) summary.cleaned = cleanup()
    return summary
  } catch (error) {
    const cleaned = cleanup()
    return { ok: false, error: String(error?.message ?? error), base, ...(keep ? {} : { cleaned }) }
  }
}

export function configRecoveryStatus({ home, agentDir } = {}) {
  const roots = sourcePaths({ home, agentDir })
  const files = CONFIG_SOURCES.map(source => {
    const file = sourceFile(source, roots)
    let exists = false
    let bytes = 0
    try {
      const stat = fs.lstatSync(file)
      exists = stat.isFile()
      bytes = exists ? stat.size : 0
    } catch { /* 不存在即未配置 */ }
    return { key: source.key, scope: source.scope, path: file, exists, bytes }
  })
  return {
    version: CONFIG_RECOVERY_VERSION,
    home: roots.homeRoot,
    agentDir: roots.agentRoot,
    files,
    existing: files.filter(item => item.exists).length,
  }
}
