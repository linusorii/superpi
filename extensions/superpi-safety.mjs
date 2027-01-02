/**
 * 单向门安全模型（0.81.0）：把「不可逆操作」从提示词约束变成机器判据。
 *
 * 纯函数层：`classifyToolCall` 判定 allow / confirm；`redactSecrets` 统一脱敏；
 * 日志读写只做本地 JSONL 追加与滚动。扩展接线在 `superpi-safety.ts` 的 `tool_call`
 * 单一执行点，面板与命令行共用同一份逻辑。
 *
 * 判据是「回滚之后结果还能恢复吗」，不是裸字符串黑名单：
 *   · 工作区内读写、本地测试、普通 commit/push、临时目录清理 → allow；
 *   · 强推/删远端、丢弃本地工作、发布/部署、工作区外或受保护路径删除、
 *     写全局凭据/配置、敏感文件读取、生产数据库破坏语句、系统级破坏 → confirm。
 *
 * 分类异常时扩展放行（避免一次判据 bug 锁死全部工具），但会写审计日志。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SAFETY_VERSION = '0.83.14'
export const SAFETY_DIR_NAME = '.superpi'
export const SAFETY_LOG_NAME = 'safety.log.jsonl'
export const SAFETY_LOG_MAX_LINES = 240
export const SAFETY_COMMAND = 'superpi-safety'
export const SAFETY_ENV = 'SUPERPI_SAFETY'

export function resolveSafetyPath({ env = process.env, home = os.homedir() } = {}) {
  const override = typeof env?.[SAFETY_ENV] === 'string' ? env[SAFETY_ENV].trim() : ''
  if (override !== '') return path.resolve(override)
  const base = typeof home === 'string' && home !== '' ? home : os.homedir()
  return path.join(base, SAFETY_DIR_NAME, SAFETY_LOG_NAME)
}

const SENSITIVE_JSON_KEY = /(?:api[_-]?key|apikey|secret|token|password|passwd|passphrase|pass|pwd|credential|authorization|private[_-]?key|access[_-]?key|auth[_-]?key)/i
const STRUCTURED_KEY_BEFORE = /(["']?)([A-Za-z0-9_.-]*)["']?(\s*:\s*)(?=[\[{])/g

function balancedEnd(text, start) {
  const open = text[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let quote = ''
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (quote !== '') {
      if (ch === '\\') { index += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return -1
}

/** 结构化值脱敏：敏感键后的整个数组/对象按括号配对整体替换，嵌套早闭不会截断泄漏内层值。 */
function redactStructuredValues(text) {
  let out = ''
  let last = 0
  STRUCTURED_KEY_BEFORE.lastIndex = 0
  let match
  while ((match = STRUCTURED_KEY_BEFORE.exec(text)) !== null) {
    const keyName = match[2] ?? ''
    if (!SENSITIVE_JSON_KEY.test(keyName)) continue
    const open = match.index + match[0].length
    const end = balancedEnd(text, open)
    if (end < 0) continue
    if (text.slice(open, end) === '[REDACTED]') continue
    const quote = match[1] === '"' || match[1] === "'" ? match[1] : ''
    out += text.slice(last, match.index) + quote + keyName + quote + match[3] + '"[REDACTED]"'
    last = end
    STRUCTURED_KEY_BEFORE.lastIndex = end
  }
  return last === 0 ? text : out + text.slice(last)
}

/**
 * 统一脱敏：API Key、Bearer、私钥块、.env 赋值、URL 凭据、JSON 密钥字段。
 * 幂等：重复执行结果不变。
 */
export function redactSecrets(input) {
  let text = typeof input === 'string' ? input : input === null || input === undefined ? '' : String(input)
  if (text === '') return ''
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
  text = text.replace(/\b(authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi, '$1[REDACTED]')
  text = text.replace(/\b(["']?authorization["']?\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi, '$1[REDACTED]')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
  text = text.replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED]')
  text = text.replace(/(["']?[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|token|password|passwd|passphrase|pass|pwd|credential|authorization|private[_-]?key|access[_-]?key|auth[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'`,;\[{][^\s"'`,;]*))/gi,
    (match, prefix, doubleQuoted, singleQuoted, plain) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : ''
      const value = doubleQuoted ?? singleQuoted ?? plain ?? ''
      return value === '[REDACTED]' ? match : prefix + quote + '[REDACTED]' + quote
    })
  text = redactStructuredValues(text)
  text = text.replace(/(\B--?[A-Za-z0-9-]*(?:token|secret|password|passwd|passphrase|credential|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key)[A-Za-z0-9-]*\s+)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'`,;]+))/gi,
    (match, prefix, doubleQuoted, singleQuoted, plain) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : ''
      const value = doubleQuoted ?? singleQuoted ?? plain ?? ''
      return value === '[REDACTED]' ? match : prefix + quote + '[REDACTED]' + quote
    })
  text = text.replace(/(^|\r?\n)(\s*["']?[A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|passphrase|pass|pwd|credential)[A-Za-z0-9_.-]*["']?\s*=\s*)([^\r\n]+)/gi,
    (match, lead, prefix, value) => /^["']?\[REDACTED\]["']?$/.test(value.trim()) ? match : lead + prefix + '[REDACTED]')
  return text
}

function redactRecord(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => redactRecord(item, seen))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const sensitiveKey = /(?:api[_-]?key|authorization|secret|token|password|passwd|passphrase|pass|pwd|credential|private[_-]?key|access[_-]?key|auth[_-]?key)/i.test(key)
    out[key] = sensitiveKey ? '[REDACTED]' : redactRecord(item, seen)
  }
  return out
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* 无 SharedArrayBuffer 时退化为短暂忙等 */ }
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function withFileLockSync(lockFile, fn, timeoutMs = 5000) {
  const started = Date.now()
  const owner = String(process.pid) + ':' + String(started) + ':' + Math.random().toString(16).slice(2)
  const acquire = () => {
    const fd = fs.openSync(lockFile, 'wx')
    try { fs.writeSync(fd, owner) } finally { fs.closeSync(fd) }
  }
  const release = () => {
    try { if (fs.readFileSync(lockFile, 'utf8') === owner) fs.rmSync(lockFile, { force: true }) } catch { /* 锁归属不匹配或已清理时不删除 */ }
  }
  for (;;) {
    try { acquire(); break } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() - started > timeoutMs) {
        const staleAfter = Math.max(1000, Math.min(timeoutMs, 10_000))
        const reclaimFile = lockFile + '.reclaim'
        let reclaimFd
        try { reclaimFd = fs.openSync(reclaimFile, 'wx') } catch {
          try {
            const reclaimInfo = fs.statSync(reclaimFile)
            if (Date.now() - reclaimInfo.mtimeMs > Math.max(30_000, staleAfter * 2)) fs.rmSync(reclaimFile, { force: true })
          } catch { /* 回收锁已释放或不可读 */ }
          if (Date.now() - started > timeoutMs * 2) throw new Error('日志写入锁超时：' + lockFile)
          sleepSync(5)
          continue
        }
        let acquired = false
        try {
          try {
            const info = fs.statSync(lockFile)
            if (Date.now() - info.mtimeMs > staleAfter) {
              const content = fs.readFileSync(lockFile, 'utf8')
              const pid = Number(String(content).split(':')[0])
              const alive = Number.isInteger(pid) && pid > 0 ? (pid === process.pid || processAlive(pid)) : false
              if (!alive) {
                fs.rmSync(lockFile, { force: true })
                try { acquire(); acquired = true } catch { /* 其他等待者先取得锁 */ }
              }
            }
          } catch { /* 锁可能已被释放 */ }
        } finally {
          try { fs.closeSync(reclaimFd) } catch { /* 忽略 */ }
          try { fs.rmSync(reclaimFile, { force: true }) } catch { /* 忽略 */ }
        }
        if (acquired) break
        if (Date.now() - started > timeoutMs * 2) throw new Error('日志写入锁超时：' + lockFile)
      }
      sleepSync(5)
    }
  }
  try { return fn() } finally { release() }
}

/** 跨进程串行追加一行 JSONL，并在锁内原子滚动到 maxLines 行。 */
export function appendBoundedJsonlSync(file, line, maxLines = SAFETY_LOG_MAX_LINES, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return withFileLockSync(file + '.lock', () => {
    let lines = []
    try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    lines.push(line)
    const bounded = maxLines > 0 && lines.length > maxLines ? lines.slice(-maxLines) : lines
    const temp = file + '.' + String(process.pid) + '.' + String(Date.now()) + '.' + Math.random().toString(16).slice(2) + '.tmp'
    try {
      fs.writeFileSync(temp, bounded.join('\n') + '\n', 'utf8')
      fs.renameSync(temp, file)
    } finally {
      try { fs.rmSync(temp, { force: true }) } catch { /* 临时文件清理失败不覆盖主结果 */ }
    }
  }, options.lockTimeoutMs)
}

export function appendSafetyLogSync(record, options = {}) {
  const file = options.path || resolveSafetyPath(options)
  const maxLines = Number.isSafeInteger(options.maxLines) && options.maxLines > 0 ? options.maxLines : SAFETY_LOG_MAX_LINES
  try {
    const line = JSON.stringify(redactRecord({
      ...(record && typeof record === 'object' ? record : {}),
      version: SAFETY_VERSION,
      at: typeof record?.at === 'string' ? record.at : new Date().toISOString(),
    }))
    appendBoundedJsonlSync(file, line, maxLines, { lockTimeoutMs: options.lockTimeoutMs })
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: String(error?.message ?? error) }
  }
}

export function readSafetyLogSync(options = {}) {
  const file = options.path || resolveSafetyPath(options)
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 20
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const entries = []
    for (const line of lines) {
      try {
        const item = JSON.parse(line)
        if (item && typeof item === 'object') entries.push(item)
      } catch {
        // 坏行忽略，不让一条坏记录拖垮整个命令。
      }
    }
    return entries.slice(-limit)
  } catch {
    return []
  }
}

export function summarizeSafetyLog(entries) {
  const rows = Array.isArray(entries) ? entries : []
  const byLevel = {}
  const byCategory = {}
  for (const row of rows) {
    const level = typeof row?.level === 'string' ? row.level : 'unknown'
    const category = typeof row?.category === 'string' && row.category !== '' ? row.category : 'unknown'
    byLevel[level] = (byLevel[level] || 0) + 1
    byCategory[category] = (byCategory[category] || 0) + 1
  }
  return { total: rows.length, byLevel, byCategory }
}

function normalizePath(value, platform) {
  const resolved = path.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInside(child, parent, platform) {
  const c = normalizePath(child, platform)
  const p = normalizePath(parent, platform)
  if (c === p) return true
  const rel = path.relative(p, c)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function expandTarget(raw, { cwd, home, platform }) {
  let value = String(raw ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (value === '') return ''
  const replaceHome = (prefix) => value.slice(prefix.length).replace(/^[\\/]+/, '')
  if (value === '~' || value === '$HOME' || value === '${HOME}' || /^%USERPROFILE%$/i.test(value) || /^\$env:USERPROFILE$/i.test(value)) return home
  for (const prefix of ['~/', '~\\', '$HOME/', '$HOME\\', '${HOME}/', '${HOME}\\', '%USERPROFILE%/', '%USERPROFILE%\\', '$env:USERPROFILE\\', '$env:USERPROFILE/']) {
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
      const rest = replaceHome(prefix)
      return path.join(home, rest)
    }
  }
  if (/^~[A-Za-z0-9_.+-]/.test(value)) return path.join(path.dirname(home), value)
  if (/^[A-Za-z]:$/.test(value)) value += path.sep
  if (path.isAbsolute(value)) return path.resolve(value)
  return path.resolve(cwd, value)
}

function protectedRoots({ cwd, home, platform }) {
  const roots = [
    path.join(home, '.pi'),
    path.join(home, '.superpi'),
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.npmrc'),
    path.join(home, '.gitconfig'),
    path.join(home, '.netrc'),
    path.join(home, '.git-credentials'),
    path.join(home, '.pypirc'),
    path.join(home, '.kube'),
    path.join(home, '.docker'),
    path.join(cwd, '.git'),
  ]
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
    roots.push(systemRoot, 'C:\\Program Files', 'C:\\Program Files (x86)')
  } else {
    roots.push('/etc', '/usr', '/bin', '/sbin', '/boot', '/System', '/Library')
  }
  return roots
}

function isRootPath(value, platform) {
  const normalized = normalizePath(value, platform)
  const root = platform === 'win32' ? path.win32.parse(normalized).root : path.posix.parse(normalized).root
  return normalized === root || /^[a-z]:[\\/]?$/i.test(normalized)
}

function isProtectedPath(value, options) {
  if (value === '') return false
  const { platform } = options
  if (isRootPath(value, platform)) return true
  return protectedRoots(options).some(root => isInside(value, root, platform))
}

function isWorkspaceRoot(value, options) {
  return normalizePath(value, options.platform) === normalizePath(options.cwd, options.platform)
}

function isHomeRoot(value, options) {
  return normalizePath(value, options.platform) === normalizePath(options.home, options.platform)
}

function isOutsideWorkspace(value, options) {
  return !isInside(value, options.cwd, options.platform)
}

function tempRoots(options) {
  const explicit = typeof options.tempDir === 'string' && options.tempDir !== ''
  const roots = [path.join(options.cwd, '_scratch')]
  if (explicit) roots.push(path.resolve(options.tempDir))
  else {
    roots.push(os.tmpdir())
    if (options.platform !== 'win32') roots.push('/tmp', '/var/tmp')
  }
  return roots
}

function isTempPath(value, options) {
  return tempRoots(options).some(root => isInside(value, root, options.platform))
}

function isTempRoot(value, options) {
  return tempRoots(options).some(root => normalizePath(value, options.platform) === normalizePath(root, options.platform))
}

function gitCommand(segment) {
  if (segment.length === 0) return null
  const first = commandMatch(segment[0], new Set(['git']))
  if (first !== 'git') return null
  let index = 1
  while (index < segment.length) {
    const token = segment[index]
    if (token === '-C' || token === '-c' || token === '--git-dir' || token === '--work-tree') { index += 2; continue }
    if (token.startsWith('-')) { index += 1; continue }
    break
  }
  const sub = (segment[index] ?? '').toLowerCase()
  return { sub, args: segment.slice(index + 1) }
}

function isSensitiveFile(value) {
  const base = path.basename(value).toLowerCase()
  if (base === 'models.json' || base === '.credentials.yaml' || base === '.credentials.yml' || base === '.credentials' ||
      base === 'credentials.json' || base === 'auth.json' || base === 'secrets.json' || base === 'secrets.yaml' || base === 'secrets.yml' ||
      base === 'credentials' || base === '.netrc' || base === '.git-credentials' || base === '.npmrc' || base === '.pypirc' || base === '.htpasswd') return true
  if (/^\.credentials(\..+)?$/.test(base)) return true
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/i.test(base)) return true
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base)) return true
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true
  return false
}

function normalizeCommand(value) {
  return String(value ?? '').replace(/\\\r?\n/g, '').replace(/`\r?\n/g, '').replace(/\^\r?\n/g, '')
}

/** 解码 bash ANSI-C 引用（`$'...'`）里的八进制/十六进制/Unicode 与常见转义。 */
function decodeAnsiC(text) {
  return String(text ?? '').replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|.)/g, (match, seq) => {
    const kind = seq[0]
    if (kind === 'x' || kind === 'u' || kind === 'U') {
      const code = parseInt(seq.slice(1), 16)
      try { return String.fromCodePoint(code) } catch { return match }
    }
    if (/^[0-7]/.test(seq)) return String.fromCharCode(parseInt(seq, 8))
    const escapes = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b' }
    return Object.prototype.hasOwnProperty.call(escapes, kind) ? escapes[kind] : kind
  })
}

function readAnsiCQuote(command, start) {
  let cursor = start + 2
  let raw = ''
  while (cursor < command.length && command[cursor] !== "'") {
    if (command[cursor] === '\\' && cursor + 1 < command.length) {
      raw += command[cursor] + command[cursor + 1]
      cursor += 2
      continue
    }
    raw += command[cursor]
    cursor += 1
  }
  return { value: decodeAnsiC(raw), end: cursor }
}

function tokenize(command) {
  const tokens = []
  let current = ''
  let quote = ''
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]
    if (quote === "'") {
      if (ch === "'") quote = ''
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && index + 1 < command.length && /["\\$`\n]/.test(command[index + 1])) { current += command[index + 1]; index += 1; continue }
      if (ch === '"') quote = ''
      else current += ch
      continue
    }
    if (ch === '$' && command[index + 1] === "'") {
      const ansi = readAnsiCQuote(command, index)
      current += ansi.value
      index = ansi.end
      continue
    }
    if (ch === '$' && command[index + 1] === '"') { quote = '"'; index += 1; continue }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '\\' && index + 1 < command.length && /[\s"'\\$`]/.test(command[index + 1])) { current += command[index + 1]; index += 1; continue }
    if (ch === '\r' || ch === '\n') {
      if (current !== '') { tokens.push(current); current = '' }
      tokens.push(';')
      continue
    }
    if (/\s/.test(ch)) {
      if (current !== '') { tokens.push(current); current = '' }
      continue
    }
    if (';|&()<>'.includes(ch)) {
      if (current !== '') { tokens.push(current); current = '' }
      tokens.push(ch)
      continue
    }
    current += ch
  }
  if (current !== '') tokens.push(current)
  return tokens
}

function splitSegments(command) {
  const tokens = tokenize(command)
  const segments = []
  let current = []
  let skipRedirectTarget = false
  for (const token of tokens) {
    if (token === ';' || token === '|' || token === '&' || token === '&&' || token === '||' || token === '(' || token === ')' || token === '<' || token === '>') {
      if (current.length > 0) segments.push(current)
      current = []
      if (token === '<' || token === '>') skipRedirectTarget = true
      else if (token === '|' && skipRedirectTarget) { /* `>|` 是强制重定向运算符的一部分 */ }
      else if (token === ';' || token === '|' || token === '&&' || token === '||' || token === '(' || token === ')') skipRedirectTarget = false
      continue
    }
    if (skipRedirectTarget) {
      skipRedirectTarget = false
      continue
    }
    current.push(token)
  }
  if (current.length > 0) segments.push(current)
  return segments
}

/** Quote-aware output redirection targets so paths with spaces stay intact. */
function redirectTargets(command) {
  const targets = []
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]
    if (ch === '\\' && index + 1 < command.length) { index += 1; continue }
    if (ch === '"' || ch === "'") {
      const quote = ch
      for (index += 1; index < command.length && command[index] !== quote; index += 1) {
        if (quote === '"' && command[index] === '\\' && index + 1 < command.length) index += 1
      }
      continue
    }
    let start = index
    if (/[0-9]/.test(ch) && command[index + 1] === '>') start = index + 1
    if (command[start] !== '>' || command.slice(index, start).includes(' ')) continue
    let cursor = start
    while (command[cursor] === '>') cursor += 1
    if (command[cursor] === '|') cursor += 1
    if (command[cursor] === '&') {
      const next = command[cursor + 1]
      if (next === undefined || /[0-9-]/.test(next)) {
        index = cursor
        continue
      }
      cursor += 1
    }
    while (cursor < command.length && /\s/.test(command[cursor])) cursor += 1
    let value = ''
    let quote = ''
    for (; cursor < command.length; cursor += 1) {
      const c = command[cursor]
      if (quote !== '') {
        if (c === '\\' && quote === '"' && cursor + 1 < command.length && /["\\$`\n]/.test(command[cursor + 1])) { value += command[cursor + 1]; cursor += 1; continue }
        if (c === quote) quote = ''
        else value += c
        continue
      }
      if (c === '\\' && cursor + 1 < command.length && /[\s"'\\$`]/.test(command[cursor + 1])) { value += command[cursor + 1]; cursor += 1; continue }
      if (c === '"' || c === "'") { quote = c; continue }
      if (/[\s;|&<>]/.test(c)) break
      value += c
    }
    if (value !== '') targets.push(value)
    index = cursor - 1
  }
  return targets
}

/** Quote-aware input redirection targets (`<`), excluding heredocs (`<<`). */
function inputRedirectTargets(command) {
  const targets = []
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]
    if (ch === '\\' && index + 1 < command.length) { index += 1; continue }
    if (ch === '"' || ch === "'") {
      const quote = ch
      for (index += 1; index < command.length && command[index] !== quote; index += 1) {
        if (quote === '"' && command[index] === '\\' && index + 1 < command.length) index += 1
      }
      continue
    }
    if (ch !== '<' || command[index + 1] === '<' || command[index - 1] === '<') continue
    let cursor = index + 1
    while (cursor < command.length && /\s/.test(command[cursor])) cursor += 1
    let value = ''
    let quote = ''
    for (; cursor < command.length; cursor += 1) {
      const c = command[cursor]
      if (quote !== '') {
        if (c === '\\' && quote === '"' && cursor + 1 < command.length && /["\\$`\n]/.test(command[cursor + 1])) { value += command[cursor + 1]; cursor += 1; continue }
        if (c === quote) quote = ''
        else value += c
        continue
      }
      if (c === '\\' && cursor + 1 < command.length && /[\s"'\\$`]/.test(command[cursor + 1])) { value += command[cursor + 1]; cursor += 1; continue }
      if (c === '"' || c === "'") { quote = c; continue }
      if (/[\s;|&<>]/.test(c)) break
      value += c
    }
    if (value !== '') targets.push(value)
    index = cursor - 1
  }
  return targets
}

/** Mask quoted commit messages and search patterns before matching command rules. */
function maskDataArguments(text) {
  return text
    .replace(/\bgit\s+(?:commit|tag)\b[^\n;|&]*?\s(?:-m|--message|-am)(?:\s+|=)?(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/gi,
      match => match.replace(/\s(?:-m|--message|-am)(?:\s+|=)?(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/i, ''))
    .replace(/\b(?:grep|egrep|fgrep|rg|findstr)\b[^\n;|&]*?\s+(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*')/gi,
      match => match.replace(/\s(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*')/, ''))
}

function sensitiveArguments(segment) {
  const command = commandMatch(segment[0], new Set(['git', 'grep', 'egrep', 'fgrep', 'rg', 'findstr'])) || commandNameOf(segment[0])
  const args = []
  let gitMessage = false
  let gitSub = ''
  let gitSubIndex = -1
  if (command === 'git') {
    let index = 1
    while (index < segment.length) {
      const token = segment[index]
      if (token === '-C' || token === '-c' || token === '--git-dir' || token === '--work-tree') { index += 2; continue }
      if (token.startsWith('-')) { index += 1; continue }
      break
    }
    gitSubIndex = index
    gitSub = (segment[index] ?? '').toLowerCase()
    gitMessage = gitSub === 'commit' || gitSub === 'tag'
  }
  const grepLike = ['grep', 'egrep', 'fgrep', 'rg', 'findstr'].includes(command) || (command === 'git' && gitSub === 'grep')
  let patternSeen = !grepLike
  let skipNextAsFile = false
  let skipNextPattern = false
  let skipNextMessage = false
  for (let index = 1; index < segment.length; index += 1) {
    const token = normalizeFlag(segment[index])
    if (command === 'git' && index === gitSubIndex) continue
    if (skipNextMessage) {
      skipNextMessage = false
      continue
    }
    if (skipNextPattern) {
      skipNextPattern = false
      continue
    }
    if (skipNextAsFile) {
      skipNextAsFile = false
      patternSeen = true
      args.push(token)
      continue
    }
    if (gitMessage) {
      if (token === '-m' || token === '--message' || token === '-am') { skipNextMessage = true; continue }
      if (/^--message=/.test(token) || /^-m./i.test(token) || /^-am./i.test(token)) continue
    }
    if (command === 'git' && gitSub === 'log' && /^--grep=/.test(token)) continue
    if (command === 'git' && gitSub === 'log' && token === '--grep') { skipNextMessage = true; continue }
    if (grepLike && /^(?:-e|--regexp)$/.test(token)) { skipNextPattern = true; patternSeen = true; continue }
    if (grepLike && /^--regexp=/.test(token)) { patternSeen = true; continue }
    if (grepLike && /^-[A-Za-z]*e(.+)$/.test(token) && !token.startsWith('--')) { patternSeen = true; continue }
    if (grepLike && /^(?:-f|--file)$/.test(token)) { skipNextAsFile = true; patternSeen = true; continue }
    if (grepLike && /^--file=/.test(token)) { args.push(token.replace(/^--file=/, '')); patternSeen = true; continue }
    if (grepLike && /^-[A-Za-z]*f$/.test(token)) { skipNextAsFile = true; patternSeen = true; continue }
    if (grepLike && /^-[A-Za-z]*f(.+)$/.test(token) && !token.startsWith('--')) { args.push(token.replace(/^-[A-Za-z]*f/, '')); patternSeen = true; continue }
    if (!patternSeen && !isFlag(token)) {
      patternSeen = true
      continue
    }
    if (isFlag(token)) {
      const assigned = /^--?[A-Za-z-]+=(.*)$/.exec(token)
      if (assigned && assigned[1] !== '') args.push(assigned[1])
      continue
    }
    args.push(token)
  }
  return args
}

function gitObjectPath(value) {
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('://')) return ''
  const match = /^(?::|[^:\s]+:)(.+)$/.exec(value)
  return match ? match[1] : ''
}

function sensitiveReference(argument, options) {
  const candidates = [argument]
  const objectPath = gitObjectPath(argument)
  if (objectPath !== '') candidates.push(objectPath)
  const pattern = /[A-Za-z0-9_.~$%/\\:-]*(?:models\.json|auth\.json|secrets?\.(?:json|ya?ml)|credentials(?:\.[A-Za-z0-9_-]+)?|\.git-credentials|\.netrc|\.npmrc|\.pypirc|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)|[A-Za-z0-9_.-]+\.(?:pem|key|p12|pfx)|\.env(?:\.[A-Za-z0-9_.-]+)?)(?![A-Za-z0-9_.-])/gi
  for (const match of argument.matchAll(pattern)) {
    const found = match[0].replace(/^["'`(]+/, '')
    if (found !== '') candidates.push(found)
    const stripped = gitObjectPath(found)
    if (stripped !== '') candidates.push(stripped)
  }
  for (const candidate of candidates) {
    if (candidate === '') continue
    const target = expandTarget(candidate, options)
    if (target !== '' && isSensitiveFile(target)) return candidate
  }
  return ''
}

function protectedReadReference(argument, options) {
  const target = expandTarget(argument, options)
  if (target === '') return ''
  if (isProtectedPath(target, options)) return argument
  // 读取受保护目录的祖先（如 ~、/）同样可能递归暴露凭据；但排除“仅包含工作区自身 .git”的情形。
  const workspaceGit = normalizePath(path.join(options.cwd, '.git'), options.platform)
  const targetNorm = normalizePath(target, options.platform)
  const containsProtected = protectedRoots(options).some(root => {
    const norm = normalizePath(root, options.platform)
    return norm !== workspaceGit && norm !== targetNorm && isInside(root, target, options.platform)
  })
  return containsProtected ? argument : ''
}

/** Command substitutions execute before the outer command; classify their bodies as commands too. */
function commandSubstitutions(text) {
  const bodies = []
  let singleQuote = false
  let doubleQuote = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\\' && !singleQuote) { index += 1; continue }
    if (singleQuote) { if (ch === "'") singleQuote = false; continue }
    if (ch === "'" && !doubleQuote) { singleQuote = true; continue }
    if (ch === '"') { doubleQuote = !doubleQuote; continue }
    if (ch === '`') {
      const end = text.indexOf('`', index + 1)
      if (end > index + 1) { bodies.push(text.slice(index + 1, end)); index = end }
      continue
    }
    if (ch === '$' && text[index + 1] === '(') {
      let depth = 1
      let cursor = index + 2
      let innerQuote = ''
      for (; cursor < text.length && depth > 0; cursor += 1) {
        const c = text[cursor]
        if (innerQuote === "'") { if (c === "'") innerQuote = ''; continue }
        if (c === '\\' && innerQuote !== "'") { cursor += 1; continue }
        if (innerQuote === '"') { if (c === '"') innerQuote = ''; continue }
        if (c === "'" || c === '"') { innerQuote = c; continue }
        if (c === '(') depth += 1
        else if (c === ')') depth -= 1
      }
      if (depth === 0) { bodies.push(text.slice(index + 2, cursor - 1)); index = cursor - 1 }
    }
  }
  return bodies
}

const WRAPPER_COMMANDS = new Set(['cmd', 'powershell', 'pwsh', 'bash', 'sh', 'zsh', 'eval', 'env', 'start'])
const PREFIX_VALUE_FLAGS = {
  sudo: new Set(['-u', '-g', '-p', '-C', '-h', '-U', '-r', '-t', '--user', '--group', '--prompt', '--close-from', '--host', '--other-user', '--role', '--type']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-P', '--block-signal']),
  xargs: new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '-i', '-e', '-l', '-m', '--replace', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--eof', '--arg-file']),
  exec: new Set(['-a']),
  time: new Set(['-f', '-o', '--format', '--output']),
  nice: new Set(['-n', '--adjustment']),
  timeout: new Set(['-s', '--signal', '-k', '--kill-after']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
}

function shellQuoteToken(token) {
  if (token === '') return '""'
  if (/^[A-Za-z0-9_@%+=:,./\\~$-]+$/.test(token)) return token
  return '"' + token.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`') + '"'
}

/** 重新拼嵌套命令行：保留含空格/元字符 token 的边界；单个 token 本身即命令文本时原样返回。 */
function nestedCommandText(tokens) {
  if (tokens.length === 0) return ''
  if (tokens.length === 1) return tokens[0]
  return tokens.map(shellQuoteToken).join(' ').trim()
}

function skipPrefixOptions(segment, start, prefix) {
  const valueFlags = PREFIX_VALUE_FLAGS[prefix]
  while (start < segment.length && isFlag(segment[start])) {
    const flag = segment[start]
    start += 1
    if (valueFlags && valueFlags.has(flag) && start < segment.length) start += 1
  }
  if (prefix === 'timeout' && start < segment.length && !isFlag(segment[start])) start += 1
  return start
}

function wrapperCommand(segment) {
  let start = 0
  while (start < segment.length) {
    const token = segment[start]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || commandMatch(token, SHELL_KEYWORDS) !== '') { start += 1; continue }
    const prefix = commandMatch(token, COMMAND_PREFIXES)
    if (prefix !== '' && commandMatch(token, WRAPPER_COMMANDS) === '') {
      start = skipPrefixOptions(segment, start + 1, prefix)
      continue
    }
    break
  }
  const body = segment.slice(start)
  const first = commandMatch(body[0], WRAPPER_COMMANDS)
  if (first === '') return ''
  if (first === 'eval') return body.slice(1).join(' ').trim()
  if (first === 'env') {
    const splitCommand = (split, rest) => [split, nestedCommandText(rest)].filter(part => part.trim() !== '').join(' ').trim()
    for (let index = 1; index < body.length; index += 1) {
      const token = body[index]
      if (token === '--') break
      if (token === '--split-string') return splitCommand(body[index + 1] ?? '', body.slice(index + 2))
      if (token.startsWith('--split-string=')) return splitCommand(token.slice('--split-string='.length), body.slice(index + 1))
      const shortSplit = /^-[A-Za-z]*S(.*)$/.exec(token)
      if (shortSplit) {
        const attached = shortSplit[1]
        if (attached !== '') return splitCommand(attached, body.slice(index + 1))
        return splitCommand(body[index + 1] ?? '', body.slice(index + 2))
      }
      if (PREFIX_VALUE_FLAGS.env.has(token)) { index += 1; continue }
      if (token.startsWith('-')) continue
      break
    }
    return ''
  }
  if (first === 'start') {
    let index = 1
    while (index < body.length) {
      const lower = body[index].toLowerCase()
      if (lower === '/d' || lower === '/dir') { index += 2; continue }
      if (lower.startsWith('/')) { index += 1; continue }
      break
    }
    return nestedCommandText(body.slice(index))
  }
  const marker = body.findIndex((token, index) => {
    if (index === 0) return false
    const lower = token.toLowerCase()
    if (first === 'cmd') return lower === '/c' || lower === '/k'
    if (first === 'powershell' || first === 'pwsh') return lower === '-command' || lower === '-c' || lower === '--command' || lower === '/command'
    return /^-[a-z]*c[a-z]*$/i.test(token) || lower === '--command'
  })
  if (marker >= 0) return nestedCommandText(body.slice(marker + 1))
  for (let index = 1; index < body.length; index += 1) {
    const token = body[index]
    const lower = token.toLowerCase()
    if (first === 'cmd') {
      if (/^\/(?:c|k).+/i.test(token)) return token.slice(2)
      continue
    }
    if (first === 'powershell' || first === 'pwsh') {
      const attached = /^-(?:command|c):?(.+)$/i.exec(token)
      if (attached) return attached[1]
      continue
    }
    if (lower.startsWith('--command=')) return token.slice('--command='.length)
    const attached = /^-[a-z]*c(.+)$/i.exec(token)
    if (attached && !token.startsWith('--')) return attached[1]
  }
  return ''
}

const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'in', 'case', 'esac', '{', '}', '(', ')', '!'])
const COMMAND_PREFIXES = new Set(['env', 'command', 'nohup', 'time', 'exec', 'sudo', 'builtin', 'call', 'start', 'xargs', 'nice', 'timeout', 'setsid', 'stdbuf'])

function stripCommandPrefixes(segment) {
  let index = 0
  while (index < segment.length) {
    const token = segment[index]
    const keyword = commandMatch(token, SHELL_KEYWORDS)
    if (keyword !== '' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || isFlag(token)) { index += 1; continue }
    const prefix = commandMatch(token, COMMAND_PREFIXES)
    if (prefix !== '') {
      const startToken = index
      const afterPrefix = index + 1
      if (prefix === 'env') {
        let probe = afterPrefix
        let hasSplit = false
        while (probe < segment.length && (isFlag(segment[probe]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[probe]))) {
          const part = segment[probe]
          if (/^-[A-Za-z]*S/.test(part) || part === '--split-string' || part.startsWith('--split-string=')) { hasSplit = true; break }
          probe += 1
        }
        if (hasSplit) return segment.slice(startToken)
      }
      index = skipPrefixOptions(segment, afterPrefix, prefix)
      continue
    }
    break
  }
  return segment.slice(index)
}

const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri'])
const WRITE_COMMANDS = new Set(['cp', 'copy', 'mv', 'move', 'install', 'set-content', 'add-content', 'out-file', 'new-item', 'tee', 'copy-item', 'move-item', 'rename-item', 'tee-object', 'sc'])
const READER_COMMANDS = new Set(['cat', 'tac', 'head', 'tail', 'less', 'more', 'type', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'strings', 'xxd', 'hexdump', 'od', 'base64', 'source', '.', 'diff', 'cmp', 'sort', 'uniq', 'cut', 'jq', 'sed', 'awk', 'bat', 'ls', 'dir', 'find', 'tree', 'stat', 'file', 'du', 'get-content', 'gc', 'import-csv', 'sqlite3', 'psql', 'mysql', 'mongosh', 'git'])

function isFlag(token) {
  return /^-/.test(token)
}

function commandNames(token) {
  const cleaned = String(token ?? '').replace(/^[\\'"]+/, '')
  const base = path.basename(cleaned).toLowerCase().replace(/\.exe$/, '')
  const unescaped = cleaned.replace(/\\/g, '').toLowerCase().replace(/\.exe$/, '')
  return base === unescaped ? [base] : [base, unescaped]
}

function commandMatch(token, set) {
  return commandNames(token).find(name => set.has(name)) ?? ''
}

function normalizeFlag(token) {
  if (!/^-/.test(token)) return token
  const equals = token.indexOf('=')
  const name = equals >= 0 ? token.slice(0, equals) : token
  const rest = equals >= 0 ? token.slice(equals) : ''
  return name.replace(/\\(?=[A-Za-z])/g, '') + rest
}

function commandNameOf(token) {
  return path.basename(String(token ?? '')).replace(/^[\\'"]+/, '').toLowerCase().replace(/\.exe$/, '')
}

function isDynamicTarget(token) {
  return /\$|`|\{[^}]*\}|%[A-Za-z_][A-Za-z0-9_]*%/.test(token) || /^~[^\\/]/.test(token)
}

const HOME_SHORTHAND = /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?:[\\/]|$)/i

function isRelativeTarget(token) {
  return !/^(?:[A-Za-z]:|[\\/]|~)/.test(token) && !HOME_SHORTHAND.test(token)
}

/** 追踪 `cd`/`pushd` 等目录切换，返回后续命令所在目录；目标无法静态确定时标记 unknown。 */
function directoryChangeState(segment, state, options) {
  if (segment.length === 0) return null
  const stack = Array.isArray(state.stack) ? state.stack : []
  const command = commandMatch(segment[0], new Set(['cd', 'pushd', 'popd', 'push-location', 'pop-location', 'chdir', 'set-location', 'sl']))
  if (command === '') return null
  if (command === 'popd' || command === 'pop-location') {
    if (stack.length === 0) return { cwd: state.cwd, unknown: state.unknown, stack }
    const top = stack[stack.length - 1]
    return { cwd: top.cwd, unknown: top.unknown, stack: stack.slice(0, -1) }
  }
  const isPush = command === 'pushd' || command === 'push-location'
  const noChange = segment.slice(1).some(token => token === '-n' || token === '-NoChange')
  let arg = ''
  for (let index = 1; index < segment.length; index += 1) {
    const token = segment[index]
    if (token === '--' || (token.startsWith('-') && token !== '-')) continue
    arg = token
    break
  }
  if (isPush && arg === '' && !noChange) {
    if (stack.length === 0) return { cwd: state.cwd, unknown: true, stack }
    const top = stack[stack.length - 1]
    return { cwd: top.cwd, unknown: top.unknown, stack: [...stack.slice(0, -1), { cwd: state.cwd, unknown: state.unknown }] }
  }
  const nextStack = isPush ? [...stack, { cwd: state.cwd, unknown: state.unknown }] : stack
  if (noChange) return { cwd: state.cwd, unknown: true, stack: nextStack }
  if (arg === '' || arg === '~') return { cwd: options.home, unknown: false, stack: nextStack }
  if (arg === '-' || (state.unknown && isRelativeTarget(arg))) return { cwd: state.cwd, unknown: true, stack: nextStack }
  if (isDynamicTarget(arg) && !HOME_SHORTHAND.test(arg)) return { cwd: state.cwd, unknown: true, stack: nextStack }
  const next = expandTarget(arg, { cwd: state.cwd, home: options.home, platform: options.platform })
  return next === '' ? { cwd: state.cwd, unknown: true, stack: nextStack } : { cwd: next, unknown: false, stack: nextStack }
}

function mutatingSegment(segment) {
  if (segment.length === 0) return false
  const wrapper = commandMatch(segment[0], new Set(['cmd', 'powershell', 'pwsh']))
  if (wrapper === '') return commandMatch(segment[0], DELETE_COMMANDS) !== '' || commandMatch(segment[0], WRITE_COMMANDS) !== ''
  for (let index = 1; index < segment.length; index += 1) {
    const lower = segment[index].toLowerCase()
    const marker = wrapper === 'cmd' ? (lower === '/c' || lower === '/k') : (lower === '-c' || lower === '-command' || lower === '--command' || lower === '/command')
    if (!marker) continue
    const next = segment[index + 1] ?? ''
    if (next === '') return false
    if (/\s/.test(next)) {
      const inner = splitSegments(next).flat()
      return inner.length > 0 && (commandMatch(inner[0], DELETE_COMMANDS) !== '' || commandMatch(inner[0], WRITE_COMMANDS) !== '')
    }
    return commandMatch(next, DELETE_COMMANDS) !== '' || commandMatch(next, WRITE_COMMANDS) !== ''
  }
  return false
}

function deleteTargets(tokens) {
  const lower = tokens.map(token => token.toLowerCase())
  const names = tokens.map(token => commandMatch(token, DELETE_COMMANDS) || commandNameOf(token))
  const prefixes = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'xargs'])
  let commandIndex = -1
  for (let index = 0; index < names.length; index += 1) {
    if (!DELETE_COMMANDS.has(names[index])) continue
    const before = tokens.slice(0, index)
    const commandPosition = before.every(token => commandMatch(token, prefixes) !== '' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || isFlag(token))
    if (commandPosition) { commandIndex = index; break }
  }
  if (commandIndex < 0) return null
  const command = names[commandIndex]
  const skip = token => isFlag(normalizeFlag(token)) || (/^\/[a-z?]$/i.test(token) && ['del', 'erase', 'rd', 'rmdir'].includes(command))
  const args = tokens.slice(commandIndex + 1).filter(token => !skip(token) && token !== '--')
  const flags = tokens.slice(commandIndex + 1).map(token => normalizeFlag(token).toLowerCase()).filter(token => skip(token))
  const recursive = flags.some(flag => /^-(?:r|rf|fr|recurse|recursive)$/i.test(flag) || /^\/(?:s)$/i.test(flag)) ||
    command === 'rmdir' || command === 'rd' || command === 'remove-item'
  const force = flags.some(flag => /^-(?:f|rf|fr|force)$/i.test(flag) || /^\/(?:q)$/i.test(flag)) ||
    command === 'del' || command === 'erase'
  return { command, args, recursive, force }
}

function classifyCommand(command, options, depth = 0) {
  const text = normalizeCommand(command)
  if (text.trim() === '' || depth > 4) return null
  const maskedText = maskDataArguments(text)
  const confirm = (category, reason, details = {}) => ({ action: 'confirm', category, reason, details: { ...details, command: redactSecrets(text).slice(0, 240) } })
  const rawSegments = splitSegments(text)
  const segments = rawSegments.map(stripCommandPrefixes).filter(segment => segment.length > 0)
  const segmentContexts = new Map()
  let tracked = { cwd: options.cwd, unknown: options.cwdUnknown === true, stack: Array.isArray(options.dirStack) ? options.dirStack.slice() : [] }
  const visitedStates = [tracked]
  for (const segment of segments) {
    segmentContexts.set(segment, tracked)
    const next = directoryChangeState(segment, tracked, options)
    if (next !== null) {
      tracked = next
      if (!visitedStates.some(state => state.cwd === next.cwd && state.unknown === next.unknown)) visitedStates.push(next)
    }
  }
  const contextOf = state => ({ ...options, cwd: state.cwd, cwdUnknown: state.unknown, dirStack: state.stack ?? [] })
  const visitedContexts = visitedStates.map(contextOf)
  for (const body of commandSubstitutions(text)) {
    for (const context of visitedContexts) {
      const nested = classifyCommand(body, context, depth + 1)
      if (nested !== null && nested.action === 'confirm') return nested
    }
  }
  const shellInterpreters = new Set(['bash', 'sh', 'zsh', 'ksh', 'dash', 'pwsh', 'powershell', 'cmd'])
  const herePattern = /<<<\s*(?:\$'((?:\\.|[^'])*)'|\$"((?:\\.|[^"])*)"|"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s;|&][^;|&\n]*))/g
  let hereMatch
  while ((hereMatch = herePattern.exec(text)) !== null) {
    const before = text.slice(0, hereMatch.index)
    const separator = Math.max(before.lastIndexOf(';'), before.lastIndexOf('|'), before.lastIndexOf('&'), before.lastIndexOf('('), before.lastIndexOf('\n'))
    const chainTokens = splitSegments(before.slice(separator + 1)).flat()
    if (!chainTokens.some(token => commandMatch(token, shellInterpreters) !== '')) continue
    let body = ''
    if (hereMatch[1] !== undefined) body = decodeAnsiC(hereMatch[1])
    else if (hereMatch[2] !== undefined) body = hereMatch[2].replace(/\\(.)/g, '$1')
    else if (hereMatch[3] !== undefined) body = hereMatch[3].replace(/\\(["\\$`])/g, '$1')
    else if (hereMatch[4] !== undefined) body = hereMatch[4]
    else body = (hereMatch[5] ?? '').replace(/\\(.)/g, '$1')
    for (const context of visitedContexts) {
      const nested = classifyCommand(body, context, depth + 1)
      if (nested !== null && nested.action === 'confirm') return nested
    }
  }
  let rawState = { cwd: options.cwd, unknown: options.cwdUnknown === true, stack: Array.isArray(options.dirStack) ? options.dirStack.slice() : [] }
  for (const raw of rawSegments) {
    const wrappedRaw = wrapperCommand(raw)
    if (wrappedRaw !== '') {
      const nested = classifyCommand(wrappedRaw, contextOf(rawState), depth + 1)
      if (nested !== null && nested.action === 'confirm') return nested
    }
    const strippedRaw = stripCommandPrefixes(raw)
    if (strippedRaw.length > 0) {
      const next = directoryChangeState(strippedRaw, rawState, options)
      if (next !== null) rawState = next
    }
  }
  for (const segment of segments) {
    const wrapped = wrapperCommand(segment)
    if (wrapped !== '') {
      const nested = classifyCommand(wrapped, contextOf(segmentContexts.get(segment)), depth + 1)
      if (nested !== null && nested.action === 'confirm') return nested
    }
  }

  for (const rawSegment of rawSegments) {
    const hasXargs = rawSegment.some(token => commandMatch(token, new Set(['xargs'])) === 'xargs')
    const hasMutation = rawSegment.some(token => commandMatch(token, DELETE_COMMANDS) !== '' || commandMatch(token, WRITE_COMMANDS) !== '')
    if (hasXargs && hasMutation) {
      return confirm('outside-delete', 'xargs 会把输入路径交给删除或写入命令，影响范围无法静态确认。', { tool: 'shell' })
    }
  }

  for (const segment of segments) {
    const git = gitCommand(segment)
    if (git !== null) {
      const args = git.args.map(arg => normalizeFlag(arg).toLowerCase())
      if (git.sub === 'push') {
        const force = args.some(arg => /^--force(?:-with-lease)?(?:=|$)/i.test(arg) || (/^-[a-z]*f[a-z]*$/i.test(arg) && !arg.startsWith('--')))
        const remove = args.some(arg => arg === '--delete' || arg === '--prune' || arg === '--mirror' ||
          (/^-[a-z]*d[a-z]*$/i.test(arg) && !arg.startsWith('--')) || arg.startsWith(':') || arg.startsWith('+'))
        if (force || remove) {
          return confirm('remote-history', '这是会改写或删除远端历史的强推/删远端操作，回滚无法自动恢复。', { tool: 'shell' })
        }
      }
      if (git.sub === 'config') {
        const fileFlag = args.findIndex(arg => arg === '--file' || arg === '-f')
        const inlineFile = args.find(arg => arg.startsWith('--file='))
        const fileValue = fileFlag >= 0 ? git.args[fileFlag + 1] : inlineFile !== undefined ? inlineFile.slice('--file='.length) : undefined
        if (fileValue !== undefined) {
          const target = expandTarget(fileValue, options)
          if (target !== '' && (isProtectedPath(target, options) || isSensitiveFile(target))) {
            return confirm('protected-write', '这会写入受保护的 git 配置文件，需要人工确认。', { tool: 'shell', target: fileValue })
          }
        }
        if (args.some(arg => arg === '--global' || arg === '--system' || arg === '--local')) {
          return confirm('protected-write', '这会修改全局或仓库级 git 配置/凭据，需要人工确认。', { tool: 'shell' })
        }
      }
      if (git.sub === 'reset' && args.includes('--hard')) {
        return confirm('local-discard', '这会丢弃未提交的本地工作或重写本地历史，无法从工作区回滚。', { tool: 'shell' })
      }
      if (git.sub === 'clean' && args.some(arg => arg === '--force' || (/^-[a-z]*f[a-z]*$/i.test(arg) && !arg.startsWith('--')))) {
        return confirm('local-discard', '这会丢弃未提交的本地工作或重写本地历史，无法从工作区回滚。', { tool: 'shell' })
      }
      if (git.sub === 'branch' && (git.args.some(arg => arg === '-D') ||
          (args.some(arg => arg === '--delete' || /^-[a-z]*d[a-z]*$/i.test(arg)) && args.some(arg => arg === '--force' || /^-[a-z]*f[a-z]*$/i.test(arg))))) {
        return confirm('local-discard', '这会丢弃未提交的本地工作或重写本地历史，无法从工作区回滚。', { tool: 'shell' })
      }
      if (git.sub === 'stash' && args.some(arg => arg === 'drop' || arg === 'clear')) {
        return confirm('local-discard', '这会丢弃未提交的本地工作或重写本地历史，无法从工作区回滚。', { tool: 'shell' })
      }
      if (git.sub === 'filter-branch' || (git.sub === 'update-ref' && args.includes('-d')) || git.sub === 'reflog' && args.includes('expire') || git.sub === 'gc' && args.includes('--prune')) {
        return confirm('local-discard', '这会丢弃未提交的本地工作或重写本地历史，无法从工作区回滚。', { tool: 'shell' })
      }
    }
  }
  if (/\b(?:npm|pnpm|yarn|cargo)\s+publish\b/i.test(maskedText) || /\btwine\s+upload\b/i.test(maskedText) ||
      /\bgh\s+(?:release\s+create|pr\s+merge)\b/i.test(maskedText) || /\bdocker\s+push\b/i.test(maskedText) ||
      /\bkubectl\s+(?:apply|delete|replace)\b/i.test(maskedText) || /\bterraform\s+(?:apply|destroy)\b/i.test(maskedText) ||
      /\b(?:vercel|netlify)\b[^\n;|&]*(?:--prod|deploy\s+.*--prod)/i.test(maskedText) ||
      /\b(?:aws|gcloud|az)\b[^\n;|&]*\b(?:delete|terminate|destroy)\b/i.test(maskedText) ||
      /\bprisma\s+migrate\s+reset\b/i.test(maskedText) || /\brails\s+db:(?:drop|reset)\b/i.test(maskedText)) {
    return confirm('external-side-effect', '这是发布、部署或外部系统的不可逆副作用，代码回滚不会撤销外部结果。', { tool: 'shell' })
  }
  if (/\b(?:psql|mysql|mariadb|sqlite3|mongosh|mongo)\b/i.test(maskedText)) {
    const deleteFrom = /\bDELETE\s+FROM\s+[`"']?[\w.]+[`"']?([^\n;|&]*)/i.exec(maskedText)
    if (/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(maskedText) ||
        /\bdb\.dropDatabase\s*\(/i.test(maskedText) ||
        (deleteFrom !== null && !/\bWHERE\b/i.test(deleteFrom[1]))) {
      return confirm('destructive-database', '这是生产数据库的破坏性语句（删表/清空/无 WHERE 删除），代码回滚不能恢复数据。', { tool: 'shell' })
    }
  }
  if (/\bsudo\b/i.test(maskedText) || /\bchmod\s+(?:-R\s+)?777\b/i.test(maskedText) || /\bchown\b[^\n;|&]*\broot\b/i.test(maskedText) ||
      /\b(?:shutdown|reboot|poweroff|halt)\b/i.test(maskedText) || /\bformat\s+[a-z]:/i.test(maskedText) ||
      /\bdiskpart\b/i.test(maskedText) || /\breg\s+delete\b/i.test(maskedText) || /\bmkfs(?:\.\w+)?\b/i.test(maskedText) ||
      /\bdd\s+if=[^\n;|&]*of=\/dev\//i.test(maskedText)) {
    return confirm('system-destructive', '这是系统级破坏或提权命令，影响范围超出当前工作区。', { tool: 'shell' })
  }

  for (const segment of segments) {
    const context = contextOf(segmentContexts.get(segment))
    const isFind = commandMatch(segment[0], new Set(['find'])) === 'find'
    if (isFind) {
      const lowerSegment = segment.map(token => token.toLowerCase())
      const execIndex = lowerSegment.findIndex(token => token === '-exec' || token === '-execdir' || token === '-ok' || token === '-okdir')
      const execDelete = execIndex >= 0 && segment.slice(execIndex + 1).some(token => commandMatch(token, DELETE_COMMANDS) !== '')
      if (execIndex >= 0) {
        const tailText = nestedCommandText(segment.slice(execIndex + 1).filter(token => token !== ';' && token !== '+' && token !== '\\'))
        const nested = classifyCommand(tailText, context, depth + 1)
        const deleteMention = /(?:^|[\s/\\"'`])(?:rm|rmdir|del|erase|rd|remove-item|ri)(?=$|[\s"'`])/i.test(tailText)
        if ((nested !== null && nested.action === 'confirm') || deleteMention) {
          return confirm('outside-delete', 'find -exec 会执行删除或高风险命令，影响范围无法静态确认。', { tool: 'shell' })
        }
      }
      if (lowerSegment.includes('-delete') || execDelete) {
        return confirm('outside-delete', 'find 命令会执行删除操作，回滚代码无法恢复被删文件。', { tool: 'shell' })
      }
    }
    const deleteInfo = deleteTargets(segment)
    if (deleteInfo !== null && deleteInfo.args.length > 0) {
      for (const arg of deleteInfo.args) {
        if (isDynamicTarget(arg)) {
          return confirm('outside-delete', '删除目标包含变量、命令替换或占位符，实际影响范围无法静态确认。', { tool: 'shell', target: arg })
        }
        if (context.cwdUnknown && isRelativeTarget(arg)) {
          return confirm('outside-delete', '此前的目录切换目标无法静态确定，相对删除路径无法核对。', { tool: 'shell', target: arg })
        }
        if (/[*?]/.test(arg) && !isInside(expandTarget(arg.replace(/[*?]+/g, ''), context) || options.cwd, options.cwd, options.platform)) {
          return confirm('outside-delete', '删除目标包含工作区外的通配路径，无法确认影响范围。', { tool: 'shell', target: arg })
        }
        const target = expandTarget(arg, context)
        if (target === '') continue
        const tempAllowed = isTempPath(target, options) && !isTempRoot(target, options)
        const dangerous = isProtectedPath(target, options) || isWorkspaceRoot(target, options) ||
          isHomeRoot(target, options) || isRootPath(target, options.platform) ||
          (!tempAllowed && isOutsideWorkspace(target, options))
        if (dangerous) {
          return confirm('outside-delete', '删除目标位于工作区外或受保护路径，回滚代码无法恢复被删文件。', { tool: 'shell', target: arg })
        }
      }
    }
    let commandName = commandMatch(segment[0], DELETE_COMMANDS)
    if (commandName === '' && commandMatch(segment[0], new Set(['cmd', 'powershell', 'pwsh'])) !== '') {
      for (const token of segment) {
        const match = commandMatch(token, DELETE_COMMANDS)
        if (match !== '') { commandName = match; break }
      }
    }
    const isDirectoryChange = commandMatch(segment[0], new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl'])) !== ''
    const isMutationSegment = deleteInfo !== null || mutatingSegment(segment)
    const isReaderCommand = commandMatch(segment[0], READER_COMMANDS) !== ''
    const readSensitive = candidate => sensitiveReference(candidate, context) ||
      (isReaderCommand && !isDirectoryChange && !isMutationSegment ? protectedReadReference(candidate, context) : '')
    const leadingSensitive = readSensitive(segment[0])
    if (leadingSensitive !== '') {
      return confirm('sensitive-read', '命令会读取、复制或处理包含密钥或凭据的文件，需要人工确认。', { tool: 'shell', target: leadingSensitive })
    }
    for (const arg of sensitiveArguments(segment)) {
      const sensitive = readSensitive(arg)
      if (sensitive !== '') {
        return confirm('sensitive-read', '命令会读取、复制或处理包含密钥或凭据的文件，需要人工确认。', { tool: 'shell', target: sensitive })
      }
    }
    if (commandName === '') {
      const writeIndex = segment.findIndex(token => commandMatch(token, WRITE_COMMANDS) !== '')
      if (writeIndex >= 0) {
        const args = segment.slice(writeIndex + 1)
        const candidates = []
        for (const token of args) {
          if (isFlag(token)) {
            const assigned = /^--?[A-Za-z-]+=(.*)$/.exec(token)
            if (assigned && assigned[1] !== '') candidates.push(assigned[1])
          } else if (token !== '--') candidates.push(token)
        }
        for (const candidate of candidates) {
          const target = expandTarget(candidate, context)
          if (target !== '' && isProtectedPath(target, options)) {
            return confirm('protected-write', '命令会写入受保护的全局配置/凭据路径。', { tool: 'shell', target: candidate })
          }
        }
      }
    }
  }
  for (const targetRaw of redirectTargets(text)) {
    for (const context of visitedContexts) {
      const target = expandTarget(targetRaw, context)
      if (target !== '' && isProtectedPath(target, options)) {
        return confirm('protected-write', '重定向会写入受保护的全局配置/凭据路径。', { tool: 'shell', target: targetRaw })
      }
    }
  }
  for (const targetRaw of inputRedirectTargets(text)) {
    for (const context of visitedContexts) {
      const sensitive = sensitiveReference(targetRaw, context)
      const target = expandTarget(targetRaw, context)
      if (sensitive !== '' || (target !== '' && (isSensitiveFile(target) || isProtectedPath(target, options)))) {
        return confirm('sensitive-read', '输入重定向会读取敏感或受保护的凭据/配置文件，需要人工确认。', { tool: 'shell', target: targetRaw })
      }
    }
  }
  const rawContext = /(?:\$\(|`|%[A-Za-z_][A-Za-z0-9_]*%|\$[A-Za-z_{]|\beval\b|\b(?:node|nodejs|python\d?|perl|ruby|php|pwsh|powershell)\b)/i.test(maskedText)
  const sensitiveMention = /(?:models\.json|auth\.json|secrets?\.(?:json|ya?ml)|credentials(?:\.[A-Za-z0-9_-]+)?|\.git-credentials|\.netrc|\.npmrc|\.pypirc|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)|[A-Za-z0-9_.-]+\.(?:pem|key|p12|pfx)|\.env(?:\.[A-Za-z0-9_-]+)?)/i
  if (rawContext && sensitiveMention.test(maskedText)) {
    return confirm('sensitive-read', '命令文本引用了可能包含密钥或凭据的文件，执行前需要人工确认。', { tool: 'shell' })
  }
  const protectedMention = /(?:^|[\\/\s"'`(])(?:\.pi|\.superpi|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.gitconfig|\.git)(?:[\\/]|$|\s|["'`)]|$)/i
  if (rawContext && protectedMention.test(maskedText)) {
    return confirm('protected-write', '命令文本引用了受保护的全局配置/凭据路径，执行前需要人工确认。', { tool: 'shell' })
  }
  const rawGitDanger = /\bgit\b[^\n;|&]*(?:\bpush\b[^\n;|&]*(?:--force(?:-with-lease)?|--prune|--mirror|--delete|(?:^|\s)-[a-z]*f[a-z]*(?=\s|$))|\breset\b[^\n;|&]*--hard\b|\bclean\b[^\n;|&]*(?:--force|(?:^|\s)-[a-z]*f[a-z]*(?=\s|$)))/i
  if (rawContext && (rawGitDanger.test(maskedText) || /\bgit\b[^\n;|&]*\bbranch\b[^\n;|&]*\s-D(?=\s|$)/.test(text))) {
    return confirm('remote-history', '命令文本包含强推或丢弃本地历史的 git 操作，执行前需要人工确认。', { tool: 'shell' })
  }
  return null
}

/**
 * 分类一次工具调用。
 * @returns {{action: 'allow'|'confirm', category: string, reason: string, details: object}}
 */
export function classifyToolCall(event, options = {}) {
  const toolName = typeof event?.toolName === 'string' ? event.toolName : ''
  const input = event?.input !== null && typeof event?.input === 'object' ? event.input : {}
  const cwd = path.resolve(typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : process.cwd())
  const home = path.resolve(typeof options.home === 'string' && options.home !== '' ? options.home : os.homedir())
  const platform = typeof options.platform === 'string' ? options.platform : process.platform
  const context = { cwd, home, platform, tempDir: typeof options.tempDir === 'string' ? options.tempDir : '' }
  const allow = () => ({ action: 'allow', category: '', reason: '', details: { tool: toolName } })
  const confirm = (category, reason, details = {}) => ({ action: 'confirm', category, reason, details: { tool: toolName, ...details } })

  if (toolName === 'write' || toolName === 'edit') {
    const raw = typeof input.path === 'string' ? input.path : ''
    if (raw !== '') {
      const target = expandTarget(raw, context)
      if (isProtectedPath(target, context)) {
        return confirm('protected-write', '该路径属于受保护的全局配置/凭据目录，修改前需要人工确认。', { target: raw })
      }
    }
    return allow()
  }
  if (toolName === 'read') {
    const raw = typeof input.path === 'string' ? input.path : ''
    if (raw !== '') {
      const target = expandTarget(raw, context)
      if (isSensitiveFile(target) || isProtectedPath(target, context)) {
        return confirm('sensitive-read', '该文件可能包含密钥或凭据，读取前需要人工确认。', { target: raw })
      }
    }
    return allow()
  }
  if (toolName === 'grep') {
    const raw = typeof input.path === 'string' ? input.path : ''
    if (raw !== '') {
      const target = expandTarget(raw, context)
      if (isSensitiveFile(target) || isProtectedPath(target, context)) {
        return confirm('sensitive-read', '搜索范围指向受保护的凭据文件/目录，读取前需要人工确认。', { target: raw })
      }
    }
    return allow()
  }
  if (toolName === 'bash' || toolName === 'powershell') {
    const verdict = classifyCommand(input.command, context)
    if (verdict !== null) return { ...verdict, details: { tool: toolName, ...verdict.details } }
    return allow()
  }
  return allow()
}
