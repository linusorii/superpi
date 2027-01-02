#!/usr/bin/env node
/**
 * 会话级规则（0.76.5）门禁：`extensions/superpi-session-rules.mjs` 的纯函数、读写、扩展与接线。
 *
 * 为什么需要它：
 *   面板标签下拉菜单「自定义当前会话规则」编辑的文本，会被 pi 扩展在每轮
 *   `before_agent_start` 注入系统提示。这条链路三处都能错，且错法都很隐蔽：
 *     ① 路径按 pi 的 sessionId 拼 —— 拼错就是静默"规则不生效"；
 *     ② 注入位置在 sections —— 用 systemPrompt 会整份重放、缓存每轮 miss；
 *     ③ 面板只负责读写 —— 注入必须发生在 pi 进程内（改真正的 systemPrompt）。
 *   所以这里盯：纯函数逐分支、临时目录真实读写、扩展只读与事件绑定、host 路由、扩展清单顺序。
 *
 * 跑法：node test/session-rules.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_SESSION_RULES_TEXT,
  SESSION_RULES_ENV,
  SESSION_RULES_HEADER,
  SESSION_RULES_SECTION,
  applySessionRulesToOptions,
  isSessionId,
  normalizeSessionRulesText,
  readSessionRulesSync,
  renderSessionRulesBlock,
  resolveSessionRulesDir,
  resolveSessionRulesPath,
  writeSessionRulesSync,
} from '../extensions/superpi-session-rules.mjs'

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
  ok(actual === expected, `${message} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

section('1. sessionId 与路径')
ok(isSessionId('01a2990c-0415-7367-a3f2-f711c2c168f5'), 'uuid 合法')
ok(isSessionId('abc_DEF-123'), '字母数字下划线连字符合法')
ok(isSessionId('') === false && isSessionId(null) === false && isSessionId(undefined) === false, '空 / 非字符串非法')
ok(isSessionId('a/b') === false && isSessionId('..') === false && isSessionId('a.b') === false, '路径穿越字符非法')
ok(isSessionId('x'.repeat(129)) === false, '超长非法')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-session-rules-'))
{
  const dir = resolveSessionRulesDir({ env: { [SESSION_RULES_ENV]: tmp }, home: '/nope' })
  eq(dir, path.resolve(tmp), 'env 覆盖目录')
  const fallback = resolveSessionRulesDir({ env: {}, home: path.join(tmp, 'home') })
  eq(fallback, path.join(tmp, 'home', '.superpi', 'session-rules'), '默认目录 <home>/.superpi/session-rules')
  eq(resolveSessionRulesPath('id-1', { env: { [SESSION_RULES_ENV]: tmp } }), path.join(path.resolve(tmp), 'id-1.md'), '规则文件按 sessionId 落盘')
  eq(resolveSessionRulesPath('../evil', { env: { [SESSION_RULES_ENV]: tmp } }), '', '非法 sessionId 不拼路径')
}

section('2. 文本归一与系统提示块')
eq(normalizeSessionRulesText('a\r\nb  \n\nc '), 'a\nb\n\nc', '统一换行、去行尾空白与首尾空行')
eq(normalizeSessionRulesText(''), '', '空文本')
eq(normalizeSessionRulesText(null), '', '非字符串')
eq(renderSessionRulesBlock(''), '', '空规则不注入（真空）')
eq(renderSessionRulesBlock('  '), '', '纯空白不注入')
{
  const block = renderSessionRulesBlock('只回答中文。\n不要写英文注释。')
  ok(block.startsWith(SESSION_RULES_HEADER), '块首是会话规则声明')
  ok(block.includes('只回答中文。') && block.includes('不要写英文注释。'), '块内含规则正文')
  ok(SESSION_RULES_SECTION === 'session_rules', 'section 名小写加下划线')
}

section('3. 注入 systemPromptOptions（就地修改）')
{
  ok(applySessionRulesToOptions({ sections: {} }, '') === null, '空规则 → null（不注入）')
  ok(applySessionRulesToOptions(null, 'x') === null, 'options 非对象 → null')
  const options = {}
  const result = applySessionRulesToOptions(options, '规则 A')
  ok(result !== null && typeof result === 'object', '返回空对象（只改 options）')
  ok(result.systemPrompt === undefined, '不返回 systemPrompt（避免整份提示重放）')
  ok(options.sections !== undefined && options.sections[SESSION_RULES_SECTION].includes('规则 A'), 'sections 写入规则块')
  const again = applySessionRulesToOptions(options, '规则 A')
  ok(again === null, '相同内容幂等（null，不产生 diff）')
  applySessionRulesToOptions(options, '规则 B')
  ok(options.sections[SESSION_RULES_SECTION].includes('规则 B'), '内容变化就地覆盖')
  const existing = { sections: { other: 'keep' } }
  applySessionRulesToOptions(existing, '规则 C')
  eq(existing.sections.other, 'keep', '保留其它 section')
}

section('4. 读写（临时目录）')
{
  const options = { env: { [SESSION_RULES_ENV]: tmp } }
  eq(readSessionRulesSync('none-1', options), '', '不存在的会话 → 空')
  eq(readSessionRulesSync('../evil', options), '', '非法 id 读 → 空')
  const written = writeSessionRulesSync('id-1', '  第一行\r\n第二行  ', options)
  ok(written.ok === true && written.text === '第一行\n第二行', '写入归一化文本')
  eq(readSessionRulesSync('id-1', options), '第一行\n第二行', '读回一致')
  ok(fs.existsSync(path.join(tmp, 'id-1.md')), '文件落在 session-rules/<id>.md')
  const cleared = writeSessionRulesSync('id-1', '   ', options)
  ok(cleared.ok === true && cleared.text === '', '空文本 = 清空')
  ok(fs.existsSync(path.join(tmp, 'id-1.md')) === false, '清空后规则文件被删除（真空）')
  const tooLong = writeSessionRulesSync('id-2', 'x'.repeat(MAX_SESSION_RULES_TEXT + 1), options)
  ok(tooLong.ok === false && /exceed/.test(tooLong.error), '超长拒绝')
  const badId = writeSessionRulesSync('../evil', 'x', options)
  ok(badId.ok === false && /invalid session id/.test(badId.error), '非法 id 拒绝写入')
  ok(Array.isArray(fs.readdirSync(tmp)) && fs.readdirSync(tmp).every(name => !name.startsWith('..')), '临时目录里没有越界文件')
}

section('5. 扩展（pi 内注入）')
{
  const ext = fs.readFileSync(path.join(root, 'extensions', 'superpi-session-rules.ts'), 'utf8')
  ok(ext.includes("pi.on('before_agent_start'"), '扩展在 before_agent_start 注入')
  ok(ext.includes('ctx.sessionManager') && ext.includes('getSessionId()'), '按 pi 的 sessionId 读会话规则')
  ok(ext.includes('readSessionRulesSync(sessionId)') && ext.includes('applySessionRulesToOptions('), '读文本 → 合并进 options.sections')
  ok(ext.includes('每轮读一次'), '每轮读盘（保存后下一轮立刻生效）')
  ok(ext.includes("typeof pi.on !== 'function'"), '没有事件 API 时安静退出')
  ok(ext.includes('registerCommand') === false, '不注册命令（编辑入口在面板）')
  const mod = fs.readFileSync(path.join(root, 'extensions', 'superpi-session-rules.mjs'), 'utf8')
  ok(mod.includes("import fs from 'node:fs'") && mod.includes("from 'node:os'") && mod.includes("from 'node:path'"), '共享模块只用 node 内建（jiti 可加载）')
}

section('6. 接线（host / 扩展清单 / 面板）')
{
  const host = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  ok(host.includes("import { MAX_SESSION_RULES_TEXT, readSessionRulesSync, writeSessionRulesSync } from './extensions/superpi-session-rules.mjs'"), 'host 导入共享模块')
  ok(host.includes("if (method === 'GET' && tail === '/session-rules')"), 'GET /sessions/:id/session-rules')
  ok(host.includes("if (method === 'POST' && tail === '/session-rules')"), 'POST /sessions/:id/session-rules')
  ok(host.includes("return send(409, { error: 'session not ready' })"), '会话未就绪 409')
  ok(host.includes("body.rules !== 'string'"), 'rules 必须是字符串（400）')
  ok(host.includes('writeSessionRulesSync(sessionId, body.rules)'), '写入按 pi sessionId 落盘')
  const inventory = fs.readFileSync(path.join(root, 'src', 'runtime-extensions.mjs'), 'utf8')
  ok(inventory.includes("['session-rules-module', 'superpi-session-rules.mjs']") && inventory.includes("['session-rules', 'superpi-session-rules.ts']"), '扩展清单登记（模块 + 扩展）')
  const modAt = inventory.indexOf("['session-rules-module'")
  const extAt = inventory.indexOf("['session-rules', 'superpi-session-rules.ts']")
  const identityAt = inventory.indexOf("['identity', 'superpi-identity.ts']")
  ok(modAt > 0 && extAt > modAt, '模块排在扩展之前（顶层 import 要求）')
  ok(extAt > 0 && identityAt > extAt, '会话规则排在身份约束之前（identity 恒为最末 section）')
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  ok(client.includes("sessionRulesMenu: '自定义当前会话规则'") && client.includes("sessionRulesMenu: 'Customize session rules'"), 'i18n 文案（zh / en）')
  ok(client.includes("sessionRules: function (id) {") && client.includes("saveSessionRules: function (id, rules) {"), '面板 API')
  ok(client.includes("t('closeSessionMenu')") && client.includes("'data-tone': 'danger'"), '菜单「删除」项（只关标签）')
}

try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
