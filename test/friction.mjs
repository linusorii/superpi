#!/usr/bin/env node
/**
 * 摩擦报告门禁（0.83.0）：校验、脱敏、本地落盘、滚动、汇总与扩展接线。
 *
 * 为什么需要它：摩擦报告如果写进公共文档就会混合会话记忆；如果允许空泛条目
 * 就会变成形式主义；如果扩展没接线就只是纸面功能。门禁分四层：
 *   ① 纯模型校验/归一/落盘/滚动/汇总；
 *   ② 密钥脱敏与坏行容错；
 *   ③ 真 .ts 扩展（jiti 加载）注册工具与命令并真的读写同一份本地文件；
 *   ④ 安装清单、SELF_FILES、模块地图与文档入口。
 *
 * 跑法：node test/friction.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolvePiRuntime } from '../src/pi-runtime.mjs'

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

const mod = await import(pathToFileURL(path.join(root, 'extensions', 'superpi-friction.mjs')).href)
const {
  FRICTION_CATEGORIES,
  FRICTION_COMMAND,
  FRICTION_ENV,
  FRICTION_LOG_MAX_LINES,
  FRICTION_LOG_NAME,
  FRICTION_TOOL,
  FRICTION_VERSION,
  appendFrictionSync,
  formatFrictionSummary,
  readFrictionSync,
  resolveFrictionPath,
  summarizeFriction,
  validateFrictionInput,
} = mod
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-friction-'))
const home = path.join(tempRoot, 'home')
fs.mkdirSync(home, { recursive: true })
const logPath = path.join(tempRoot, 'friction.log.jsonl')
const item = (summary, evidence = 'tool bash: npm test (12s)') => ({ summary, evidence })

/* ═════════════════════════════════════════════════════ A. 版本与路径 */

section('A. 版本与路径')
eq(FRICTION_VERSION, pkg.version, 'FRICTION_VERSION 与 package.json 同步')
eq(resolveFrictionPath({ env: {}, home }), path.join(home, '.superpi', FRICTION_LOG_NAME), '默认落 <home>/.superpi/friction.log.jsonl')
const override = path.join(tempRoot, 'custom-friction.jsonl')
eq(resolveFrictionPath({ env: { [FRICTION_ENV]: override }, home }), path.resolve(override), 'SUPERPI_FRICTION 可覆盖路径')
eq(FRICTION_CATEGORIES, ['stuck', 'contextWaste', 'improvements'], '三类字段固定')
eq(FRICTION_TOOL, 'friction_report', '工具名固定')
eq(FRICTION_COMMAND, 'superpi-friction', '命令名固定')
eq(FRICTION_LOG_MAX_LINES, 240, '滚动上限 240 行')

/* ═════════════════════════════════════════════════════ B. 输入校验 */

section('B. 输入校验与归一')
{
  const okInput = {
    goal: ' 完成工程闭环实施 ',
    stuck: [{ summary: ' 门禁超时 ', evidence: ' node test/x.mjs 90s ' }],
    contextWaste: [item('重复读取同一文件')],
    improvements: [item('把检查加入 npm test')],
  }
  const valid = validateFrictionInput(okInput)
  ok(valid.ok === true, '合法输入通过')
  eq(valid.value.goal, '完成工程闭环实施', 'goal 去首尾空白')
  eq(valid.value.stuck[0], { summary: '门禁超时', evidence: 'node test/x.mjs 90s' }, '条目去首尾空白')
  eq(valid.value.contextWaste.length, 1, 'contextWaste 保留')
  eq(valid.value.improvements.length, 1, 'improvements 保留')

  const onlyOne = validateFrictionInput({ goal: 'x', stuck: [item('卡住')] })
  ok(onlyOne.ok === true && onlyOne.value.contextWaste.length === 0, '至少一项非空即通过')
  eq(validateFrictionInput(null).ok, false, 'null 拒绝')
  eq(validateFrictionInput([]).ok, false, '数组拒绝')
  eq(validateFrictionInput({}).ok, false, '缺 goal 拒绝')
  eq(validateFrictionInput({ goal: '   ', stuck: [item('a')] }).ok, false, '空 goal 拒绝')
  eq(validateFrictionInput({ goal: 'x'.repeat(1001), stuck: [item('a')] }).ok, false, '超长 goal 拒绝')
  eq(validateFrictionInput({ goal: 'x' }).ok, false, '三类全空拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: 'not-array' }).ok, false, 'stuck 非数组拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [{ summary: 'a' }] }).ok, false, '缺 evidence 拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [{ evidence: 'b' }] }).ok, false, '缺 summary 拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [item('')] }).ok, false, '空 summary 拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [item('a', '  ')] }).ok, false, '空 evidence 拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [item('a'.repeat(501))] }).ok, false, '超长 summary 拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: Array.from({ length: 21 }, (_, i) => item('a' + i)) }).ok, false, '超过 20 项拒绝')
  eq(validateFrictionInput({ goal: 'x', stuck: [item('ok'), { summary: 'bad' }] }).ok, false, '任一条目非法整体拒绝')
}

/* ═════════════════════════════════════════════════════ C. 落盘、读取与滚动 */

section('C. 落盘、读取与滚动')
{
  const input = {
    goal: '修复门禁',
    stuck: [{ summary: '命令挂住', evidence: 'bash timeout 30s; token sk-1234567890abcdef' }],
    improvements: [{ summary: '增加超时说明', evidence: 'docs/verification.md' }],
  }
  const result = appendFrictionSync(input, { path: logPath, at: '2026-12-31T00:00:00.000Z' })
  ok(result.ok === true && result.path === logPath, '追加成功并返回路径')
  eq(result.record.schema, 1, '记录 schema = 1')
  eq(result.record.version, FRICTION_VERSION, '记录带版本')
  eq(result.record.at, '2026-12-31T00:00:00.000Z', '记录带时间')
  eq(result.summary.total, 1, '返回当次摘要')
  const raw = fs.readFileSync(logPath, 'utf8')
  ok(!raw.includes('sk-1234567890abcdef'), '落盘内容已脱敏')
  ok(raw.includes('[REDACTED]'), '脱敏占位存在')
  const lines = raw.split(/\r?\n/).filter(Boolean)
  eq(lines.length, 1, '一行一条记录')
  const parsed = JSON.parse(lines[0])
  eq(parsed.goal, '修复门禁', 'goal 落盘')
  eq(parsed.stuck.length, 1, 'stuck 落盘')
  eq(parsed.improvements.length, 1, 'improvements 落盘')

  const bad = appendFrictionSync({ goal: '', stuck: [] }, { path: path.join(tempRoot, 'bad.log') })
  ok(bad.ok === false && typeof bad.error === 'string', '非法输入返回 ok:false 与错误')
  ok(!fs.existsSync(path.join(tempRoot, 'bad.log')), '非法输入不落盘')

  appendFrictionSync({ goal: '第二条', improvements: [item('改进二')] }, { path: logPath, at: '2026-12-31T00:01:00.000Z' })
  eq(readFrictionSync({ path: logPath, limit: 10 }).length, 2, '读取两条记录')
  eq(readFrictionSync({ path: logPath, limit: 1 }).length, 1, 'limit 生效')
  fs.appendFileSync(logPath, '{坏行\n', 'utf8')
  eq(readFrictionSync({ path: logPath, limit: 10 }).length, 2, '坏行被忽略')
  eq(readFrictionSync({ path: path.join(tempRoot, 'missing.log') }), [], '缺失文件返回空数组')

  const rollPath = path.join(tempRoot, 'roll.log')
  for (let i = 0; i < FRICTION_LOG_MAX_LINES + 12; i += 1) {
    appendFrictionSync({ goal: 'g' + i, stuck: [item('s' + i)] }, { path: rollPath })
  }
  const count = fs.readFileSync(rollPath, 'utf8').split(/\r?\n/).filter(Boolean).length
  ok(count <= FRICTION_LOG_MAX_LINES, '滚动后不超过 240 行（实际 ' + count + '）')
  const last = readFrictionSync({ path: rollPath, limit: 1 })[0]
  eq(last.goal, 'g' + (FRICTION_LOG_MAX_LINES + 11), '滚动保留最新记录')
}

/* ═════════════════════════════════════════════════════ D. 汇总与格式 */

section('D. 汇总与格式')
{
  const empty = summarizeFriction([])
  eq(empty.total, 0, '空汇总 total = 0')
  eq(empty.empty, true, '空汇总 empty = true')
  eq(empty.counts, { stuck: 0, contextWaste: 0, improvements: 0 }, '空汇总计数为 0')
  ok(formatFrictionSummary(empty, logPath).includes('还没有摩擦记录'), '空汇总明确说明')

  const rows = readFrictionSync({ path: logPath, limit: 10 })
  const summary = summarizeFriction(rows)
  eq(summary.total, 2, '汇总记录数')
  eq(summary.counts.stuck, 1, '汇总卡点数')
  eq(summary.counts.improvements, 2, '汇总改进项数')
  ok(summary.improvements.length === 2, '汇总列出改进项')
  const text = formatFrictionSummary(summary, logPath)
  ok(text.includes('日志：' + logPath), '格式含日志路径')
  ok(text.includes('记录数：2'), '格式含记录数')
  ok(text.includes('卡点：1'), '格式含卡点数')
  ok(text.includes('待晋升改进项：'), '格式含待晋升改进项')
  ok(text.includes('改进二'), '格式列出改进项摘要')
}

/* ═════════════════════════════════════════════════════ E. 真 .ts 扩展接线 */

section('E. 真 .ts 扩展：工具与命令')
const piRuntime = resolvePiRuntime({ pluginRoot: root })
if (!piRuntime.packageDir) {
  console.error('FAIL[preflight] 找不到 pi 运行时（jiti 无法加载摩擦扩展）')
  process.exit(1)
}
function findJiti(start) {
  let dir = path.resolve(start)
  for (let depth = 0; depth < 8; depth += 1) {
    const target = path.join(dir, 'node_modules', 'jiti', 'lib', 'jiti.mjs')
    if (fs.existsSync(target)) return target
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}
const jitiPath = findJiti(piRuntime.packageDir)
if (jitiPath === '') {
  console.error('FAIL[preflight] 找不到 jiti（摩擦扩展无法加载）')
  process.exit(1)
}
const { createJiti } = await import(pathToFileURL(jitiPath).href)
const extensionFile = path.join(root, 'extensions', 'superpi-friction.ts')
const jiti = createJiti(extensionFile, { interopDefault: true, moduleCache: false })
const extensionModule = await jiti.import(extensionFile)
const frictionExtension = extensionModule.default

{
  const tools = new Map()
  const commands = new Map()
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool) },
    registerCommand(name, command) { commands.set(name, command) },
  }
  frictionExtension(pi)
  ok(tools.has(FRICTION_TOOL), '注册 friction_report 工具')
  ok(commands.has(FRICTION_COMMAND), '注册 /' + FRICTION_COMMAND)
  const tool = tools.get(FRICTION_TOOL)
  ok(typeof tool.execute === 'function', '工具可执行')
  ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length >= 3, '工具带使用指引')
  ok(tool.parameters?.properties?.goal !== undefined, '参数含 goal')
  ok(tool.parameters?.properties?.stuck !== undefined && tool.parameters?.properties?.contextWaste !== undefined && tool.parameters?.properties?.improvements !== undefined, '参数含三类字段')

  const extLog = path.join(tempRoot, 'ext-friction.log.jsonl')
  process.env[FRICTION_ENV] = extLog
  const executed = await tool.execute('c1', {
    goal: '端到端任务',
    stuck: [{ summary: '构建慢', evidence: 'npm test 120s' }],
    improvements: [{ summary: '缓存依赖', evidence: 'docs/verification.md' }],
  })
  ok(executed.isError !== true && executed.details?.ok === true, '工具执行成功')
  ok(executed.content?.[0]?.text?.includes(extLog), '工具回执包含落盘路径')
  ok(executed.content?.[0]?.text?.includes('卡点：1'), '工具回执包含摘要')
  eq(readFrictionSync({ path: extLog, limit: 10 }).length, 1, '工具真的写入本地文件')
  const rejected = await tool.execute('c2', { goal: '', stuck: [] })
  ok(rejected.isError === true && rejected.content?.[0]?.text?.includes('未记录'), '非法输入返回 isError 且说明原因')

  let printed = ''
  await commands.get(FRICTION_COMMAND).handler('', { ui: { editor: async (_title, text) => { printed = text } } })
  ok(printed.includes('记录数：1'), '命令输出记录数')
  ok(printed.includes('端到端任务'), '命令输出最近记录')
  ok(printed.includes('待晋升改进项：'), '命令输出待晋升改进项')

  process.env[FRICTION_ENV] = path.join(tempRoot, 'empty-ext.log.jsonl')
  let emptyPrinted = ''
  await commands.get(FRICTION_COMMAND).handler('', { ui: { editor: async (_title, text) => { emptyPrinted = text } } })
  ok(emptyPrinted.includes('还没有摩擦记录'), '空日志命令明确说明')
  delete process.env[FRICTION_ENV]
}

/* ═════════════════════════════════════════════════════ F. 安装与文档接线 */

section('F. 安装清单、SELF_FILES、模块地图与文档')
{
  const runtimeExt = fs.readFileSync(path.join(root, 'src', 'runtime-extensions.mjs'), 'utf8')
  const moduleIndex = runtimeExt.indexOf("['friction-module', 'superpi-friction.mjs']")
  const extensionIndex = runtimeExt.indexOf("['friction', 'superpi-friction.ts']")
  ok(moduleIndex >= 0 && extensionIndex > moduleIndex, 'EXTENSION_FILES 登记摩擦模块且排在扩展之前')
  ok(extensionIndex >= 0, '摩擦扩展非 TUI-only（双端生效）')
  const indexSource = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  ok(indexSource.includes("{ rel: 'extensions/superpi-friction.mjs', runtime: false }"), 'SELF_FILES 登记摩擦模块')
  ok(indexSource.includes("{ rel: 'extensions/superpi-friction.ts', runtime: false }"), 'SELF_FILES 登记摩擦扩展')
  const map = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'architecture', 'module-map.json'), 'utf8'))
  const frictionModule = map.modules.find(module => module.id === 'friction')
  ok(frictionModule !== undefined && frictionModule.paths.includes('extensions/superpi-friction.mjs') && frictionModule.paths.includes('extensions/superpi-friction.ts'), '模块地图登记摩擦模块与扩展')
  const frictionTs = fs.readFileSync(path.join(root, 'extensions', 'superpi-friction.ts'), 'utf8')
  ok(!/from ['"]typebox['"]/.test(frictionTs) && frictionTs.includes("type: 'object'"), '摩擦扩展使用纯 JSON Schema，不依赖裸 typebox 模块')
  const doc = fs.readFileSync(path.join(root, 'docs', 'friction', 'README.md'), 'utf8')
  ok(doc.includes('原始记录只写本地') && doc.includes('不自动写入仓库公共文档') && doc.includes('evidence'), '摩擦文档写明落盘边界与证据要求')
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
  ok(agents.includes('friction_report'), 'AGENTS.md 任务收尾指向 friction_report')
}

try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
