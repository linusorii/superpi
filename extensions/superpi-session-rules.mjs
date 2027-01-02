/**
 * 会话级规则（0.76.5）—— 面板「自定义当前会话规则」编辑的那段文本，在**每个会话**里由
 * pi 扩展注入系统提示（`session_rules` section，位于用户全局规则之后、身份约束之前）。
 *
 * 为什么按 `<piSessionId>.md` 落盘：
 *   面板拿到的规则属于「某个会话」；pi 扩展在 `before_agent_start` 里只能拿到
 *   `ctx.sessionManager.getSessionId()`。两边用同一把钥匙（pi 的 sessionId）在同一个目录里
 *   认到同一份文本，不需要任何 IPC，也不碰 pi 自己的文件。
 *
 * 只读约束：本模块同时被 host（写）与 pi 扩展（读）import，因此**只能依赖 node 内建**，
 * 也不能有副作用（扩展在 jiti 里加载，任何第三方依赖都会解析失败）。
 */
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const SESSION_RULES_DIR_NAME = '.superpi'
export const SESSION_RULES_SUBDIR = 'session-rules'
/** 目录覆盖（测试 / 多套配置共存）。 */
export const SESSION_RULES_ENV = 'SUPERPI_SESSION_RULES'
/** 写进系统提示的 section 名（pi 的规则：小写 + 下划线）。 */
export const SESSION_RULES_SECTION = 'session_rules'
/** 与全局规则同一个上限（20k 字符 ≈ 5k token）。 */
export const MAX_SESSION_RULES_TEXT = 20000
/**
 * 块首声明。和全局规则的区别写在字面上：**只约束当前会话**，不是全局覆盖。
 * 放在段首是因为模型读长前缀时对末尾指令的遵循度最高，而这段就在提示末尾。
 */
export const SESSION_RULES_HEADER =
  '以下规则由用户在本会话内亲自设定：只约束当前会话的输出，优先级高于本会话中的其它约定；冲突时以本段为准。'

/** pi 的 sessionId 是 uuid（`01a2939c-...`），整型校验同时挡住路径穿越。 */
export function isSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

/** 规则目录：环境变量优先，否则 `<home>/.superpi/session-rules`（与 ui-prefs 同一目录家族）。 */
export function resolveSessionRulesDir({ env = process.env, home = homedir() } = {}) {
  const fromEnv = typeof env?.[SESSION_RULES_ENV] === 'string' ? env[SESSION_RULES_ENV].trim() : ''
  if (fromEnv !== '') return path.resolve(fromEnv)
  const base = typeof home === 'string' && home.trim() !== '' ? home : homedir()
  return path.join(base, SESSION_RULES_DIR_NAME, SESSION_RULES_SUBDIR)
}

/** 单个会话的规则文件；sessionId 非法时返回 ''（调用方据此拒绝）。 */
export function resolveSessionRulesPath(sessionId, options) {
  if (!isSessionId(sessionId)) return ''
  return path.join(resolveSessionRulesDir(options), sessionId + '.md')
}

/** 统一换行、去行尾空白、去首尾空行；空文本返回 ''。 */
export function normalizeSessionRulesText(input) {
  if (typeof input !== 'string') return ''
  return input
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim()
}

/** 拼成系统提示里的一段；空文本 → ''（真空：不注入）。 */
export function renderSessionRulesBlock(input) {
  const text = normalizeSessionRulesText(input)
  if (text === '') return ''
  return SESSION_RULES_HEADER + '\n\n' + text
}

/**
 * 把会话规则合并进 systemPromptOptions.sections（就地修改，让 pi 只对变化的段做补丁）。
 * 返回 {} = 「options 改好了」；null = 无需改动。不要返回 systemPrompt（会触发整份提示重放）。
 */
export function applySessionRulesToOptions(systemPromptOptions, text) {
  const block = renderSessionRulesBlock(text)
  if (block === '') return null
  if (systemPromptOptions === null || typeof systemPromptOptions !== 'object') return null
  const sections = systemPromptOptions.sections !== null && typeof systemPromptOptions.sections === 'object'
    ? systemPromptOptions.sections
    : {}
  if (sections[SESSION_RULES_SECTION] === block) return null
  sections[SESSION_RULES_SECTION] = block
  systemPromptOptions.sections = sections
  return {}
}

/** 读该会话的规则文本（不存在 / 读失败 → ''，绝不抛）。 */
export function readSessionRulesSync(sessionId, options) {
  const file = resolveSessionRulesPath(sessionId, options)
  if (file === '') return ''
  try {
    return normalizeSessionRulesText(fs.readFileSync(file, 'utf8'))
  } catch {
    return ''
  }
}

/**
 * 写规则：空文本 = 删除该会话的规则文件（真空，不注入）。
 * 返回 { ok:true, text } 或 { ok:false, error }。
 */
export function writeSessionRulesSync(sessionId, text, options) {
  const file = resolveSessionRulesPath(sessionId, options)
  if (file === '') return { ok: false, error: 'invalid session id' }
  const normalized = normalizeSessionRulesText(text)
  if (normalized.length > MAX_SESSION_RULES_TEXT) return { ok: false, error: 'session rules exceed ' + String(MAX_SESSION_RULES_TEXT) + ' characters' }
  if (normalized === '') {
    try { fs.rmSync(file, { force: true }) } catch { /* 已经不存在 */ }
    return { ok: true, text: '' }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + String(process.pid)
  fs.writeFileSync(tmp, normalized + '\n', 'utf8')
  fs.renameSync(tmp, file)
  return { ok: true, text: normalized }
}
