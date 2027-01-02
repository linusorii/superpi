#!/usr/bin/env node
/**
 * 上下文窗口化（context guard）的门禁。
 *
 * 三层都要测，缺一层就有一种「看起来做了、其实没生效」的失败模式：
 *   ① 纯函数 —— 估算 / 保护区 / 分级裁剪 / 幂等（`extensions/superpi-context-guard.mjs`）；
 *   ② 落盘 —— 设置读取容错（坏 JSON 不许抛）与观测日志滚动；
 *   ③ **真扩展** —— 用 jiti 加载 `extensions/superpi-context-guard.ts`，喂假 `pi`，
 *      证明 `context` 事件真的把超限请求裁进预算、真的返回 undefined 当无需裁剪、
 *      并且本轮的图片一张都不许动。
 *
 * 第 ③ 层是重点：只测 ①② 的话，「扩展装上了但事件没接上」完全测不出来 ——
 * 而这正是本项目历史上反复出现的失败模式（面板写了、pi 读不到）。
 *
 * 跑法：node test/context-guard.mjs
 * 需要 pi 运行时（jiti 从它那儿借）。**缺了直接失败，不 SKIP**（0.16.1 起）：
 * 扩展层是本门禁的被测对象，跳过等于「守卫有没有真生效」完全未验证。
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
function describe(value) {
  const text = JSON.stringify(value)
  if (typeof text !== 'string') return String(value)
  return text.length > 320 ? text.slice(0, 320) + '…' : text
}
function eq(actual, expected, message) {
  const same = actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object'
    ? JSON.stringify(actual) === JSON.stringify(expected)
    : actual === expected
  ok(same, `${message} (got ${describe(actual)}, want ${describe(expected)})`)
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

const mod = await import(pathToFileURL(path.join(root, 'extensions', 'superpi-context-guard.mjs')).href)
const {
  DEFAULT_GUARD_SETTINGS,
  GUARD_VERSION,
  GUARD_LOG_LIMIT,
  HYGIENE_SECTION_NAME,
  appendGuardLogSync,
  applyHygieneToOptions,
  estimateMessageTokens,
  estimateMessagesTokens,
  imagePlaceholder,
  normalizeGuardSettings,
  planContextWindow,
  protectionStartIndex,
  readGuardLogSync,
  readGuardSettingsSync,
  resolveGuardLogPath,
  renderHygieneBlock,
  resolveGuardPath,
  METER_SECTION_NAME,
  METER_DETAIL_RATIO,
  breakdownMessages,
  goalFromMessages,
  renderMeterBlock,
  applyMeterToOptions,
  resetMeterMemo,
  PHILOSOPHY_SECTION_NAME,
  DEFAULT_PHILOSOPHY_TEXT,
  renderPhilosophyBlock,
  applyPhilosophyToOptions,
  resolveUsageLogPath,
  resolveContextStoreDir,
  archiveContentSync,
  archiveImageBlockSync,
  archivePlaceholder,
  archiveOversizedToolText,
  searchArchiveSync,
  outputHeadroomTokens,
  computeCalibration,
  computeUsageRecord,
  summarizeUsageLog,
  appendUsageSampleSync,
  readUsageSamplesSync,
  computeContextBudget,
  calibratedSettings,
  matchesToolPattern,
  protectedMessageInfo,
  messageRef,
  assignMessageRefs,
  replayBlockEntries,
  activeBlocks,
  blockRenderText,
  renderWithBlocks,
  buildFoldCandidates,
  renderNudgeText,
  planCompressBlock,
  messageDisplayText,
  searchContextItems,
  formatRestoreItems,
  CONTEXT_BLOCK_ENTRY_TYPE,
  DEFAULT_HYGIENE_TEXT,
  normalizeGuardOverride,
  normalizePromptPacks,
  resolveGuardSettingsForModel,
  resolveGuardSettingsForModelWithLayers,
  resolvePromptPackText,
  summarizeFoldEconomics,
  assignMessageLabels,
  prefixedMessageWithLabel,
  resolveMessageInputRef,
  measureMessageLabelOverhead,
} = mod

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-guard-'))
const guardFile = path.join(tmp, 'context-guard.json')
const env = { ...process.env, SUPERPI_CONTEXT_GUARD: guardFile }

/* ═════════════════════════════════════════════════════ A. 设置 */

section('A. 设置：归一化必须幂等，坏文件必须不抛')

eq(GUARD_VERSION >= 1, true, '版本号存在')
eq(normalizeGuardSettings(undefined).enabled, true, '默认启用')
eq(normalizeGuardSettings(DEFAULT_GUARD_SETTINGS).targetRatio, DEFAULT_GUARD_SETTINGS.targetRatio, '默认值原样通过')
const idempotent = normalizeGuardSettings(normalizeGuardSettings({ targetRatio: 5, keepRecentTurns: 0, charsPerToken: 0 }))
eq(normalizeGuardSettings(idempotent), idempotent, '归一化幂等（连续两次结果相同）')
eq(idempotent.targetRatio, 0.95, 'targetRatio 被夹到上限')
eq(idempotent.keepRecentTurns, 1, 'keepRecentTurns 被夹到下限')
eq(idempotent.charsPerToken, 1.5, 'charsPerToken 被夹到下限')
eq(normalizeGuardSettings({ enabled: 'yes' }).enabled, false, '非布尔 enabled 视为 false（宁可不动）')

eq(resolveGuardPath({ env: {}, home: 'C:/home/x' }).replace(/\\/g, '/'), 'C:/home/x/.superpi/context-guard.json', '默认路径在 .superpi 下')
eq(resolveGuardPath({ env: { SUPERPI_CONTEXT_GUARD: guardFile }, home: 'C:/home/x' }), path.resolve(guardFile), '环境变量优先')
eq(resolveGuardLogPath({ env, home: tmp }), path.join(tmp, 'context-guard.log.jsonl'), '日志与设置同目录')

eq(readGuardSettingsSync({ env: {}, home: path.join(tmp, 'nope') }).enabled, true, '文件不存在时回退默认且不抛')
fs.writeFileSync(guardFile, '{ this is not json', 'utf8')
eq(readGuardSettingsSync({ env }).enabled, true, '坏 JSON 回退默认且不抛')
fs.writeFileSync(guardFile, JSON.stringify({ enabled: false, targetRatio: 0.5 }), 'utf8')
const loaded = readGuardSettingsSync({ env })
eq(loaded.enabled, false, '读到文件的 enabled')
eq(loaded.targetRatio, 0.5, '读到文件的 targetRatio')

/* ═════════════════════════════════════════════════════ B. 估算 */

section('B. 估算：图片按视觉 token 计，不按字符数')

const settings = normalizeGuardSettings({ charsPerToken: 4, imageTokens: 12000 })
const imageMessage = {
  role: 'toolResult',
  toolCallId: 'c1',
  toolName: 'read',
  content: [
    { type: 'text', text: 'Read image file [image/png]' },
    { type: 'image', data: 'A'.repeat(1_500_000), mimeType: 'image/png' },
  ],
}
const imageTokens = estimateMessageTokens(imageMessage, settings)
eq(imageTokens >= 12000 && imageTokens < 14000, true, '一张 1.5MB 图 ≈ imageTokens，而不是 37 万（' + imageTokens + '）')
const textMessage = { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(4000) }] }
eq(estimateMessageTokens(textMessage, settings), 1000, '纯文本按 chars/charsPerToken')
const assistantMessage = {
  role: 'assistant',
  content: [
    { type: 'thinking', thinking: 'y'.repeat(400) },
    { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.png' } },
  ],
}
ok(estimateMessageTokens(assistantMessage, settings) > 100, '思考与工具参数都计入')
eq(estimateMessagesTokens([textMessage, null, undefined], settings), 1000, '空消息不炸且不加分')

/* ═════════════════════════════════════════════════════ C. 裁剪 */

section('C. 裁剪：分级、保护区、本轮图片、幂等、诚实')

function bigImage(index) {
  return {
    role: 'toolResult',
    toolCallId: 'img' + String(index),
    toolName: 'read',
    content: [
      { type: 'text', text: 'Read image file [image/png]' },
      { type: 'image', data: 'B'.repeat(400000), mimeType: 'image/png' },
    ],
  }
}
function bigTool(index) {
  return {
    role: 'toolResult',
    toolCallId: 'tool' + String(index),
    toolName: 'bash',
    content: [{ type: 'text', text: 'line of output ' + String(index) + '\n' + 'z'.repeat(6000) }],
  }
}
function turn(index) {
  return [
    { role: 'user', content: [{ type: 'text', text: '第 ' + String(index) + ' 轮任务' }] },
    { role: 'assistant', content: [{ type: 'text', text: '开始' }, { type: 'thinking', thinking: 'w'.repeat(2000) }] },
    bigImage(index),
    bigTool(index),
    { role: 'assistant', content: [{ type: 'text', text: '第 ' + String(index) + ' 轮结论' }] },
  ]
}

const manyTurns = []
for (let i = 0; i < 40; i += 1) manyTurns.push(...turn(i))
const windowTokens = 100000
const budget = windowTokens * settings.targetRatio
eq(estimateMessagesTokens(manyTurns, settings) > budget, true, '构造的前置条件：原始消息超预算')

const planned = planContextWindow(manyTurns, { windowTokens, settings })
eq(planned.stats.trimmed, true, '超预算时发生裁剪')
ok(planned.stats.after <= budget, '裁剪后进入预算（' + planned.stats.after + ' <= ' + Math.floor(budget) + '）')
eq(planned.stats.overBudget, false, '达标时不报 overBudget')
ok(planned.stats.stages.images > 0, '先裁图片（' + planned.stats.stages.images + ' 条）')
ok(planned.messages.length === manyTurns.length, '消息条数不变（非破坏性：只换内容，不删消息）')
eq(estimateMessagesTokens(manyTurns, settings), planned.stats.before, '原始输入未被就地修改')

const again = planContextWindow(planned.messages, { windowTokens, settings })
eq(again.stats.after, planned.stats.after, '幂等：对已裁剪结果再跑不再变化')
eq(again.messages, planned.messages, '幂等：直接返回同一数组引用')

// 本轮图片必须保留：最后一条 user 之后读进来的图不能换成占位。
const inTurn = [
  { role: 'user', content: [{ type: 'text', text: '看这几张图' }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'k1', name: 'read', arguments: { path: 'a.png' } }, { type: 'toolCall', id: 'k2', name: 'read', arguments: { path: 'b.png' } }] },
  { role: 'toolResult', toolCallId: 'k1', toolName: 'read', content: [{ type: 'image', data: 'C'.repeat(300000) }] },
  { role: 'toolResult', toolCallId: 'k2', toolName: 'read', content: [{ type: 'image', data: 'D'.repeat(300000) }] },
]
for (let i = 0; i < 30; i += 1) inTurn.unshift(...turn(i + 100))
const keep = planContextWindow(inTurn, { windowTokens, settings })
const tailImages = keep.messages.slice(-2).reduce((sum, message) => sum + (Array.isArray(message.content) ? message.content.filter(block => block.type === 'image').length : 0), 0)
eq(tailImages, 2, '本轮的两张图一张都没被替换（低于限额 4，不该裁）')

/* -------------------- C2'. 本轮图片限额：超过上限时必须裁（0.14.0） */

section('C2. 本轮图片限额：48 张只留最近 4 张，text 与 toolCall 一字不动')

/**
 * 这一条对应 docs/performance-acceptance.md 判据 F。
 *
 * 病根：旧规则「本轮图片一律保留」让视觉迭代任务（同一轮里渲染→截图→比对）
 * 产出的几十张图永久免疫裁剪 —— 实测一个真实会话本轮 48 张图 = 576k tokens，
 * 占预算 80%，于是守卫裁到最狠仍超预算 71%、overBudget 恒为 true。
 */
function turnWithImages(count, { textEvery = 1 } = {}) {
  const list = [{ role: 'user', content: [{ type: 'text', text: '看这些图并给结论' }] }]
  for (let i = 0; i < count; i += 1) {
    list.push({ role: 'assistant', content: [{ type: 'toolCall', id: 'tc' + String(i), name: 'read', arguments: { path: 'shot' + String(i) + '.png' } }] })
    list.push({ role: 'toolResult', toolCallId: 'tc' + String(i), toolName: 'read', content: [{ type: 'image', data: 'E'.repeat(200000), mimeType: 'image/png' }] })
    if (textEvery > 0 && i % textEvery === 0) {
      list.push({ role: 'assistant', content: [{ type: 'text', text: '第 ' + String(i) + ' 张的结论：尺子对齐、颜色正确。' }] })
    }
  }
  return list
}
const heavyTurn = turnWithImages(48)
// 前面垫一点历史，确保确实会触发裁剪（本轮自己就已经远超预算）。
for (let i = 0; i < 6; i += 1) heavyTurn.unshift(...turn(i + 200))
const heavyWindow = 300000
const heavySettings = normalizeGuardSettings({ ...settings, keepRecentImagesPerTurn: 4 })
const heavy = planContextWindow(heavyTurn, { windowTokens: heavyWindow, settings: heavySettings })

let heavyTurnImages = 0
{
  let lastUser = heavy.messages.length
  for (let i = heavy.messages.length - 1; i >= 0; i -= 1) {
    if (heavy.messages[i]?.role === 'user') { lastUser = i; break }
  }
  for (let i = lastUser; i < heavy.messages.length; i += 1) {
    heavyTurnImages += Array.isArray(heavy.messages[i].content)
      ? heavy.messages[i].content.filter(block => block.type === 'image').length
      : 0
  }
}
ok(heavyTurnImages <= 4, '本轮图片被裁到限额以内（实际 ' + String(heavyTurnImages) + ' 张，限额 4）')
ok(heavy.stats.imagesDropped >= 44, '确实丢掉了大部分本轮图片（' + String(heavy.stats.imagesDropped) + ' 张）')

// 被替换的位置必须是**带路径的文本占位**（可重读），不能是空块或 undefined。
const replaced = heavy.messages.filter(message => Array.isArray(message.content) &&
  message.content.some(block => block?.type === 'text' && String(block.text).includes('image omitted')))
ok(replaced.length > 0, '被替换的图片变成了 image omitted 占位（' + String(replaced.length) + ' 条）')
ok(replaced.some(message => message.content.some(block => block?.type === 'text' && /shot\d+\.png/.test(String(block.text)))), '占位文本带原文件路径（可重读）')

// 本轮的文本与工具调用结构不能被这条规则碰到：模型正在读的文字抽走就是能力退化。
const heavyOriginalTexts = heavyTurn.filter(message => message.role === 'assistant')
  .map(message => (Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text).join('') : ''))
const heavyAfterTexts = heavy.messages.filter(message => message.role === 'assistant')
  .map(message => (Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text).join('') : ''))
eq(heavyAfterTexts.length, heavyOriginalTexts.length, 'assistant 消息条数不变（不做破坏性删除）')
const turnToolCalls = heavy.messages.reduce((sum, message) => sum + (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall').length : 0), 0)
const turnToolCallsBefore = heavyTurn.reduce((sum, message) => sum + (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall').length : 0), 0)
eq(turnToolCalls, turnToolCallsBefore, 'toolCall 一个都没少（只换图片块，不动调用）')

// 幂等：对结果再跑一次不能再变（否则每轮都在改 prompt，cache 被反复击穿）。
const heavyAgain = planContextWindow(heavy.messages, { windowTokens: heavyWindow, settings: heavySettings })
eq(heavyAgain.stats.imagesDropped, 0, '幂等：已裁过的图片不会被重复计数')
ok(heavyAgain.stats.after <= heavy.stats.after + 1, '幂等：再跑不会变大（' + String(heavyAgain.stats.after) + ' <= ' + String(heavy.stats.after) + '）')

{
  const images = ['a', 'b', 'c', 'd', 'e', 'f'].map(data => ({ type: 'image', data, mimeType: 'image/png' }))
  const [user, assistant, result] = turnWithImages(1)
  const batch = [user, assistant, { ...result, content: images }]
  const planned = planContextWindow(batch, { windowTokens: heavyWindow, settings: heavySettings })
  eq(planned.messages[2].content.filter(block => block.type === 'image').map(block => block.data),
    ['c', 'd', 'e', 'f'], '一条工具结果包含多张图时也保留最新四个图片块')
}

/* -------------------- C3. toolCallArgs 折叠（0.14.0） */

section('C3. 参数折叠：write/edit 的正文不该在上下文里留副本')

{
  const text = '摘要与验证进度。'.repeat(200)
  for (const role of ['compactionSummary', 'branchSummary']) {
    const message = { role, summary: text, timestamp: 1 }
    const estimate = estimateMessagesTokens([message], settings)
    ok(estimate > 0, role + ' 要计入真实发送的摘要')
    eq(breakdownMessages([message], settings).total, estimate, role + ' 在摘要拆解和总量使用同一口径')
  }
}

/**
 * 判据 G。病根：五个阶段没有一个处理 `toolCall.arguments`，实测裁剪后前缀里
 * assistant 的参数仍有 1,377,032 字符 ≈ 459k tokens，其中 177 条 >2000 字符 ——
 * 全是已落盘的 write/edit 正文，上下文里留一份毫无价值（需要时重新 read 文件）。
 */
function turnWithWrites(index, chars) {
  return [
    { role: 'user', content: [{ type: 'text', text: '第 ' + String(index) + ' 轮' }] },
    {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'w' + String(index), name: 'write', arguments: { path: 'src/f' + String(index) + '.mjs', content: 'x'.repeat(chars) } },
        { type: 'text', text: '写好了第 ' + String(index) + ' 个文件' },
      ],
    },
    { role: 'toolResult', toolCallId: 'w' + String(index), toolName: 'write', isError: false, content: [{ type: 'text', text: 'ok' }] },
  ]
}
const writeTurns = []
for (let i = 0; i < 60; i += 1) writeTurns.push(...turnWithWrites(i, 8000))
// 前置条件必须成立：不超预算时 planContextWindow 按设计一条都不动，
// 那样下面的断言就测不到折叠逻辑（而不是"折叠没生效"）。
ok(estimateMessagesTokens(writeTurns, settings) > Math.floor(100000 * settings.targetRatio), 'C3 前置条件：参数确实撑爆预算')
const writePlanned = planContextWindow(writeTurns, { windowTokens: 100000, settings })
const argSizeOf = list => list.reduce((sum, message) => sum + (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall').reduce((inner, block) => inner + JSON.stringify(block.arguments ?? {}).length, 0)
  : 0), 0)
const argBefore = argSizeOf(writeTurns)
const argAfter = argSizeOf(writePlanned.messages)
ok(argAfter < argBefore * 0.2, '参数体积降到原来的 20% 以下（' + argBefore + ' → ' + argAfter + '）')
ok(writePlanned.stats.stages.toolCallArgs > 0, '发生了参数折叠（' + String(writePlanned.stats.stages.toolCallArgs) + ' 条）')

const historicalOutcomes = writePlanned.messages.filter(message => message.role === 'custom' && message.customType === 'superpi-tool-evidence')
const retainedCalls = new Map(writePlanned.messages.flatMap(message => (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall').map(block => [block.id, block]) : [])))
ok(historicalOutcomes.length > 0, '完成的历史写入成对折成普通证据消息')
ok(historicalOutcomes.every(message => message.content.includes('src/f') && message.content.includes('Read the file')), '证据保留可重新读取的文件路径')
ok(writePlanned.messages.filter(message => message.role === 'toolResult').every(result => retainedCalls.get(result.toolCallId)?.name === result.toolName) &&
  [...retainedCalls.values()].every(block => typeof block.arguments?.content === 'string' && !block.arguments._omitted),
'保留真实调用与结果配对，折叠时移出完整的已执行调用与结果')

const legacyTurn = [
  { role: 'user', content: [{ type: 'text', text: 'Restore the prior work.' }] },
  { role: 'assistant', content: [
    { type: 'toolCall', id: 'old-write', name: 'write', arguments: { path: 'old.mjs', _omitted: true, note: 'Historical body omitted.' } },
    { type: 'toolCall', id: 'old-denial', name: 'edit', arguments: { path: 'fix.mjs', note:
      'SuperPi rejected these arguments before execution. See the tool result for the reason. Regenerate the input before retrying.' } },
    { type: 'toolCall', id: 'real-read', name: 'read', arguments: { path: 'public.mjs' } },
  ] },
  { role: 'toolResult', toolCallId: 'old-write', toolName: 'write', isError: false, content: [{ type: 'text', text: 'Wrote file.' }] },
  { role: 'toolResult', toolCallId: 'old-denial', toolName: 'edit', isError: true, content: [{ type: 'text', text: 'fix.mjs contains U+FFFD.' }] },
  { role: 'toolResult', toolCallId: 'real-read', toolName: 'read', isError: false, content: [{ type: 'text', text: 'Public contract.' }] },
]
const legacy = planContextWindow(legacyTurn, { windowTokens: 100000, settings: { ...settings, enabled: false } }).messages
ok(legacy.length === 4 && legacy[1].content.length === 1 && legacy[1].content[0] === legacyTurn[1].content[2] &&
  legacy[2] === legacyTurn[4] && legacy[3].role === 'custom' && legacy[3].content.includes('old.mjs') && legacy[3].content.includes('U+FFFD'),
'旧版投影始终恢复为普通证据，真实调用仍紧接原结果')
ok(legacyTurn[1].content.length === 3 && planContextWindow(legacy, { windowTokens: 100000, settings }).messages === legacy,
  '旧会话向后兼容，源消息原样保留且归一化幂等')

const rawWrite = { type: 'toolCall', id: 'archived-write', name: 'write',
  arguments: { path: 'archive.mjs', content: 'the persisted file body' } }
const activeRead = legacyTurn[1].content[2]
const confirmed = { ...legacyTurn[2], toolCallId: rawWrite.id, timestamp: 102 }
const writeReceipt = { role: 'custom', customType: 'superpi-tool-evidence', content: 'Recorded tool outcomes.\nwrite completed for "archive.mjs".',
  display: false, timestamp: 102, details: { assistantTimestamp: 101, toolCallIds: [rawWrite.id] } }
const fullAssistant = { role: 'assistant', timestamp: 101, content: [rawWrite, activeRead] }
const retainedAssistant = { ...fullAssistant, content: [activeRead] }
for (const [description, prefix] of [
  ['只落盘了证据', [fullAssistant, confirmed, legacyTurn[4]]],
  ['结果投影已经落盘', [fullAssistant, legacyTurn[4]]],
  ['调用投影已经落盘', [retainedAssistant, confirmed, legacyTurn[4]]],
]) {
  const recovered = planContextWindow([legacyTurn[0], ...prefix, writeReceipt], { windowTokens: 100000, settings }).messages
  ok(recovered.length === 4 && recovered[1].content.length === 1 && recovered[1].content[0] === activeRead &&
    recovered[2] === legacyTurn[4] && recovered[3] === writeReceipt,
  '中断恢复保持工具帧和普通证据一致 · ' + description)
}

// bash 不折叠：它的 command 是"当时干了什么"的唯一线索，且通常很短。
const bashTurn = [
  { role: 'user', content: [{ type: 'text', text: '跑测试' }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'node test/x.mjs 2>&1 | tail -20' + ' && echo ok'.repeat(200) } }] },
  { role: 'toolResult', toolCallId: 'b1', toolName: 'bash', content: [{ type: 'text', text: 'passed' }] },
]
for (let i = 0; i < 45; i += 1) bashTurn.unshift(...turnWithWrites(i + 300, 8000))
const bashPlanned = planContextWindow(bashTurn, { windowTokens: 100000, settings })
const bashCall = bashPlanned.messages.flatMap(message => (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall' && block.name === 'bash') : []))[0]
ok(bashCall !== undefined && bashCall.arguments._omitted !== true, 'bash 的 command 不被折叠（要看它干了什么）')

// 本轮（最后一条 user 之后）的参数一律不动：模型正在用它们干活。
const liveTurn = [
  { role: 'user', content: [{ type: 'text', text: '写一个大文件' }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'live', name: 'write', arguments: { path: 'big.mjs', content: 'y'.repeat(40000) } }] },
]
for (let i = 0; i < 55; i += 1) liveTurn.unshift(...turnWithWrites(i + 500, 8000))
const livePlanned = planContextWindow(liveTurn, { windowTokens: 100000, settings })
const liveCall = livePlanned.messages.flatMap(message => (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'toolCall' && block.id === 'live') : []))[0]
ok(liveCall !== undefined && liveCall.arguments._omitted !== true, '本轮的 write 参数不折叠（正在用它干活）')

/* -------------------- C4. overBudget 兜底（0.14.0） */


/* -------------------- C9. 裁剪必须「填满预算」，不许断崖掏空（0.15.4） */


/* -------------------- C10. 裁剪顺序：thinking 必须最后才牺牲（0.15.5） */

section('C10. 裁剪顺序按「单位损失换来的空间」排序')

/**
 * 这条来自一个刺眼的实测现象：
 *
 * 预算很宽松时（594,974，实际只需 592,582）—— **thinking 仍被删掉 294 条**，
 * 而 `toolFold` 只折 6 条就达标了。
 * 也就是"先牺牲了最不该牺牲的东西，然后马上就够了"。
 *
 * 量化依据（真实会话实测单条消息的估算 token）：
 *   单条 thinking 消息     ≈   206 tokens
 *   单条 toolResult 消息   ≈ 2,000 tokens   ← **9.7 倍**
 *
 * 折一条 toolResult 换来的空间相当于删掉近 10 条 thinking；
 * 而 toolResult 折叠后**仍保留首行摘要**（"当时跑了什么、结果是什么"的线索），
 * thinking 删掉则是**彻底消失**。所以顺序必须是「先动大块且可降级的」。
 *
 * 正确顺序（信息可恢复性从高到低）：
 *   images → toolText → toolFold → toolCallArgs → replies → **thinking（最后）**
 */
{
  const buildRich = (n) => {
    const out = []
    for (let i = 0; i < n; i += 1) {
      out.push({ role: 'user', content: [{ type: 'text', text: '任务' + String(i) }] })
      out.push({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '思考'.repeat(300) },
          { type: 'toolCall', id: 't' + String(i), name: 'bash', arguments: { command: 'cmd' + String(i) } },
        ],
      })
      out.push({ role: 'toolResult', toolCallId: 't' + String(i), toolName: 'bash', content: [{ type: 'text', text: '结果'.repeat(3000) }] })
      out.push({ role: 'assistant', content: [{ type: 'text', text: '完成' + String(i) }] })
    }
    return out
  }

  // ① 只要「折工具结果」还够用，thinking 就一条都不该动。
  //    改前：targetRatio=0.72 时 thinking 被删 294 条（而 toolFold 只折了 6 条）。
  for (const ratio of [0.72, 0.62]) {
    const tuned = { ...settings, targetRatio: ratio }
    // 600 轮：测试用 charsPerToken=4（比生产默认 3 更省），300 轮不会超预算、测不到裁剪。
    const planned = planContextWindow(buildRich(600), { windowTokens: 1048576, settings: tuned })
    eq(planned.stats.stages.thinking, 0,
      'targetRatio=' + String(ratio) + '：工具结果够折时，thinking 不应被删（实测删了 ' +
      String(planned.stats.stages.thinking) + ' 条）')
    const degradable = planned.stats.stages.toolFold + planned.stats.stages.toolText + planned.stats.stages.replies
    ok(degradable > 0, 'targetRatio=' + String(ratio) + '：确实通过可降级阶段（折工具结果/截文本/折回复）达标了')
  }

  // ② 单个 toolResult 的 token 必须显著高于单条 thinking —— 这是上面顺序的**前提**。
  //    若哪天估算口径改了导致这个关系翻转，顺序就该重新评估，此断言会先红。
  {
    const sample = buildRich(3)
    const thinkTok = estimateMessagesTokens([sample[1]], settings)
    const resultTok = estimateMessagesTokens([sample[2]], settings)
    ok(resultTok > thinkTok * 3,
      '单条 toolResult(' + String(resultTok) + ') 应显著大于单条 thinking(' + String(thinkTok) + ')，否则裁剪顺序的依据不成立')
  }

  // ③ 极端情况：只有 thinking 可删时才允许删它（防线不能被"永远不删"架空）。
  {
    const onlyThinking = []
    for (let i = 0; i < 900; i += 1) {
      onlyThinking.push({ role: 'user', content: [{ type: 'text', text: 'q' + String(i) }] })
      onlyThinking.push({ role: 'assistant', content: [{ type: 'thinking', thinking: '深思'.repeat(1500) }, { type: 'text', text: 'a' }] })
    }
    const planned = planContextWindow(onlyThinking, { windowTokens: 1048576, settings })
    ok(planned.stats.stages.thinking > 0, '只有 thinking 可删时，它仍然要能被删（防线不能被架空）')
    ok(planned.stats.after <= planned.stats.budget, '这种情况下仍须落在预算内')
  }
}

section('C9. 裁剪后的预算利用率不得出现断崖')

/**
 * 这条判据来自一次真机事故，而且是**我自己上一轮修复引入的**。
 *
 * 用户截图：`~46.0%/1.0M` 的上下文，仍然出现畸形工具调用（DSML）→ 会话中断。
 * 46% 远低于我上一轮认定的 77.8% 退化线 —— 说明「占用高导致退化」是错的归因。
 *
 * 真因（构造数据复现）：五阶段折叠是**一刀切**的 ——
 * 某个阶段一旦启动就作用于保护区之前的**全部**消息，然后才看是否达标。
 * 于是出现：**明明有 93% 的预算没用，却把上下文掏空了。**
 *
 * 实测断崖（构造 N 轮、窗口 1M、预算 490117）：
 *   200 轮 → 占预算 **90.2%**（正常）
 *   250 轮 → 占预算 ** 6.6%**（断崖，droppedTurns=0）
 *   300 轮 → 占预算 ** 7.4%**
 *
 * 模型拿到一个「只剩骨架」的历史，就失去了任务上下文 → 开始吐 DSML。
 * 所以这不是"裁剪有效性"问题，是**裁剪粒度与预算严重错配**。
 *
 * 修法：改为按批次（24 条）从旧到新推进，每批处理完立刻估算，达标即停。
 * 同时区分两类阶段（见 progressApply 的注释）：
 *   ① 无条件规则类（images / toolCallArgs）必须跑完 —— 它们的判据是"留着有独立价值损害"
 *   ② 预算救急类（thinking / toolText / toolFold / replies）达标即停
 *
 * 本段门禁锁住「利用率不许断崖」这个性质本身，而不是锁住某个具体实现。
 */
{
  // 构造 N 轮会话：每轮 = user + (thinking + toolCall) + toolResult + assistant 回复
  const buildTurns = (n) => {
    const out = []
    for (let i = 0; i < n; i += 1) {
      out.push({ role: 'user', content: [{ type: 'text', text: '任务' + String(i) }] })
      out.push({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '思考'.repeat(300) },
          { type: 'toolCall', id: 't' + String(i), name: 'bash', arguments: { command: 'cmd' + String(i) } },
        ],
      })
      out.push({ role: 'toolResult', toolCallId: 't' + String(i), toolName: 'bash', content: [{ type: 'text', text: '结果'.repeat(3000) }] })
      out.push({ role: 'assistant', content: [{ type: 'text', text: '完成' + String(i) }] })
    }
    return out
  }

  // ① 只要触发了裁剪，利用率就必须接近预算（>= 80%）。
  //    改前 250/300 轮只有 6.6%/7.4%，这条会直接红。
  const sizes = [220, 240, 250, 300, 400]
  for (const n of sizes) {
    const planned = planContextWindow(buildTurns(n), { windowTokens: 1048576, settings })
    const used = planned.stats.after
    const ratio = used / planned.stats.budget
    const trimmed = used < planned.stats.before
    if (trimmed !== true) continue // 没触发裁剪就不用填满
    ok(ratio >= 0.8,
      'n=' + String(n) + '：触发裁剪后必须填满预算（实测 ' + (ratio * 100).toFixed(1) + '%，要求 >= 80%）')
  }

  // ② 相邻规模之间不许出现"利用率暴跌"（这是断崖的数学定义）。
  //    改前 200→250 是 90.2% → 6.6%，跌幅 83.6 个百分点。
  {
    let worst = 0
    let worstPair = ''
    for (let i = 1; i < sizes.length; i += 1) {
      const a = planContextWindow(buildTurns(sizes[i - 1]), { windowTokens: 1048576, settings })
      const b = planContextWindow(buildTurns(sizes[i]), { windowTokens: 1048576, settings })
      const ra = a.stats.after / a.stats.budget
      const rb = b.stats.after / b.stats.budget
      if (ra < 0.8) continue
      const drop = (ra - rb) * 100
      if (drop > worst) { worst = drop; worstPair = String(sizes[i - 1]) + '→' + String(sizes[i]) }
    }
    ok(worst < 20, '相邻规模间利用率跌幅 < 20 个百分点（实测最大 ' + worst.toFixed(1) + '，' + worstPair + '）')
  }

  // ③ 兜底路径不应再被触发 —— 渐进折叠足够填满预算，不需要整轮丢弃。
  //    （droppedTurns > 0 意味着模型真的丢了整轮历史，代价最高。）
  {
    const planned = planContextWindow(buildTurns(300), { windowTokens: 1048576, settings })
    eq(planned.stats.droppedTurns, 0, '渐进折叠足够时不需要丢整轮（droppedTurns 应为 0）')
  }
}

section('C4. 兜底：裁到最狠仍超预算时按整轮丢弃，而不是只举一只手')

/**
 * 判据 H。病根：五阶段跑完仍超预算时只把 overBudget:true 写进日志，于是日志里
 * 连续上百行全是 true —— 这个信号失去所有区分度。
 */
// 关键：这里的"超"必须**五阶段都治不动**，否则兜底本来就不该触发 ——
// 那就变成"测了个寂寞"。user 正文是唯一五阶段完全碰不到的类别（永不裁剪），
// 用大量超长 user 需求把窗口塞爆，五阶段跑完必然仍超，这时才轮到兜底出场。
const extreme = []
for (let i = 0; i < 400; i += 1) {
  extreme.push({ role: 'user', content: [{ type: 'text', text: '第 ' + String(i) + ' 轮要求：' + '很长的需求描述'.repeat(300) }] })
  extreme.push({ role: 'assistant', content: [{ type: 'text', text: '结论 ' + String(i) }] })
}
const extremeWindow = 120000
ok(estimateMessagesTokens(extreme, settings) > Math.floor(extremeWindow * settings.targetRatio) * 1.5, 'C4 前置条件：确实远超预算')
const extremePlanned = planContextWindow(extreme, { windowTokens: extremeWindow, settings })
ok(extremePlanned.stats.after <= Math.floor(extremeWindow * settings.targetRatio), '极端会话被兜底压回预算内（' + String(extremePlanned.stats.after) + '）')
eq(extremePlanned.stats.overBudget, false, '兜底后不再报 overBudget（信号恢复区分度）')
ok(extremePlanned.stats.droppedTurns > 0, '确实丢了最旧的轮次（' + String(extremePlanned.stats.droppedTurns) + ' 轮）')
// 兜底按「整轮」丢最旧，所以最早那条 user 会被丢掉 —— 这是设计意图（它已完成）。
// 真正要守的是：剩下的第一条 user 仍是一条**完整的**任务要求，不是被截断的半截。
const firstRemainingUser = extremePlanned.messages.find(message => message.role === 'user')
ok(firstRemainingUser !== undefined, '兜底后仍有 user 消息（没有把任务全丢光）')
ok(String(JSON.stringify(firstRemainingUser?.content ?? [])).includes('轮要求：'), '剩下的第一条 user 仍是完整任务要求（按整轮丢，不是截半截）')
const extremeUsers = extremePlanned.messages.filter(message => message.role === 'user').length
ok(extremeUsers >= Math.min(settings.keepRecentTurns, 6), '最近若干轮被保留（剩 ' + String(extremeUsers) + ' 条 user）')

// 只有一轮、且这一轮自己就超预算：不许崩、不许无限循环，必须诚实报 overBudget。
// 单轮、且这一轮**只有 user 正文**（五阶段唯一碰不到的类别）。
// 不用图片：图片一裁就能达标，那样测到的是"图片阶段有效"，不是"无轮可丢"。
const singleRound = [{ role: 'user', content: [{ type: 'text', text: '唯一的一轮，但要求极长：' + '细节'.repeat(200000) }] },
  { role: 'assistant', content: [{ type: 'text', text: '收到' }] }]
const single = planContextWindow(singleRound, { windowTokens: 120000, settings })
eq(single.stats.overBudget, true, '无轮可丢时诚实报 overBudget')
eq(single.stats.droppedTurns, 0, '无轮可丢时不假装丢了')
ok(single.messages.length > 0, '无轮可丢时仍然返回内容（不返回空列表）')
ok(keep.stats.after <= budget || keep.stats.overBudget === true, '本轮图保留后要么达标、要么诚实报 overBudget')

// 保护区不得自己吃掉整个窗口：轮次多、消息多、token 多的会话要能压下来。
const protect = protectionStartIndex(manyTurns, settings, windowTokens)
ok(protect > 0, '保护区起点被算出（' + protect + '）')
const protectedTokens = estimateMessagesTokens(manyTurns.slice(protect), settings)
ok(protectedTokens <= windowTokens * settings.protectedTokenRatio + 13000, '保护区不超过其 token 上限（' + protectedTokens + '）')

// 未超预算时一律不动。
const small = turn(1)
const untouched = planContextWindow(small, { windowTokens: 1000000, settings })
eq(untouched.messages, small, '未超预算时返回原数组（不给 pi 无谓的重放）')
eq(untouched.stats.trimmed, false, '未超预算时 trimmed=false')

// 停用开关：一条都不许动。
const disabled = planContextWindow(manyTurns, { windowTokens, settings: { ...settings, enabled: false } })
eq(disabled.messages, manyTurns, '停用时原样返回')
eq(disabled.stats.disabled, true, '停用时标记 disabled')

// 没有窗口信息时不猜、不动。
const noWindow = planContextWindow(manyTurns, { windowTokens: 0, settings })
eq(noWindow.messages, manyTurns, '窗口未知时原样返回（不瞎裁）')

// 占位文本可逆：带路径，模型能再 read。
ok(imagePlaceholder({ filePath: 'D:/x/a.png', kilobytes: 12 }).includes('D:/x/a.png'), '图片占位带路径（可重读）')
ok(imagePlaceholder({ filePath: 'D:/x/a.png' }).includes('omitted'), '图片占位显式声明已省略')

/* -------------------- C4'. 兜底的三个致命缺陷（0.15.0 实测全部命中） */

section('C4. 兜底：按整轮丢弃，必须真的生效且不丢任务目标')

/**
 * 这三条不是"补充覆盖"，每一条都对应一个**真实存在过、且静默失效**的 bug：
 *
 * ① 索引失效：旧实现把 protectionStartIndex 的绝对下标缓存进 guardFrom，
 *    而每丢一轮都 slice，数组变短、下标没变 → 第二轮 cut 恒 -1 → 直接 break。
 * ② 空切片死锁：cut 落在可丢区第一条 user 上时 slice(start, cut) 是空数组，
 *    防御判据 break —— 兜底"跑了"但一条都没删（droppedTurns 恒 0）。
 * ③ 丢任务目标：cut 落在第二条 user 上时 slice(1, cut) 把**首条 user** 也包进被丢区间，
 *    实测 dropped:9 后剩余消息从「轮9」开始，任务目标没了。
 *
 * 三条共同的表现是：日志里 overBudget 恒 true、droppedTurns 恒 0，
 * 看起来"守卫在工作"，实际兜底从未生效。
 */
function turnList(count, chars) {
  const list = [{ role: 'system', content: [{ type: 'text', text: 'system prompt' }] }]
  for (let i = 0; i < count; i += 1) {
    list.push({ role: 'user', content: [{ type: 'text', text: '轮' + String(i) + ' ' + 'x'.repeat(chars) }] })
    list.push({ role: 'assistant', content: [{ type: 'text', text: '结论' + String(i) }] })
  }
  return list
}

{
  // 用纯 user 正文（五阶段唯一碰不到的类别）逼兜底出手。
  // 数据量必须在本测试的 settings（charsPerToken=4）下确实超预算，
  // 否则测到的是"本就不需要兜底"，而不是"兜底生效"。
  const list = turnList(160, 3000)
  ok(estimateMessagesTokens(list, settings) > Math.floor(100000 * settings.targetRatio), 'C4 前置条件：确实超预算')
  const planned = planContextWindow(list, { windowTokens: 100000, settings })
  ok(planned.stats.droppedTurns > 0, '兜底真的丢了轮次（不是恒 0）——' + String(planned.stats.droppedTurns) + ' 轮')
  ok(planned.stats.after <= planned.stats.budget, '兜底后回到预算内（' + String(planned.stats.after) + ' <= ' + String(planned.stats.budget) + '）')
  eq(planned.stats.overBudget, false, '兜底后不再报 overBudget')

  // ③ 任务目标必须留：首条 user 仍是「轮0」，不是「轮9」。
  const users = planned.messages.filter(message => message.role === 'user')
  ok(users.length > 0, '兜底后仍有 user')
  ok(String(JSON.stringify(users[0].content)).includes('轮0 '), '首条 user（任务目标）仍在，没被丢掉')
  // system 必须留
  ok(planned.messages.some(message => message.role === 'system'), 'system 消息仍在（不然模型不知道能干什么）')
  // 末轮必须留（正在干的活）
  ok(String(JSON.stringify(users[users.length - 1].content)).includes('轮159'), '最后一轮仍在')
}

/* -------------------- C5. 固定开销预留（守卫低估 15 个百分点） */

section('C5. 固定开销：守卫低估系统提示与工具定义，必须显式扣掉')

/**
 * 实测一个真实长会话：守卫算 messages = 638,469，provider 的 totalTokens = 813,842，
 * 相差 **175,373 tokens（16.7 个百分点）** —— 差的就是系统提示 + 工具声明。
 * 不扣的话「守卫算 62% 安全」对应「实际 78%」，再走几轮就撞 1,048,576 硬墙，
 * 历史 2 次 CONTEXT_OVERFLOW 就是这么发生的。
 */
{
  eq(DEFAULT_GUARD_SETTINGS.reservedOverheadTokens > 0, true, '默认预留固定开销（不为 0）')
  ok(DEFAULT_GUARD_SETTINGS.reservedOverheadTokens >= 150000, '预留量覆盖实测的 157k 偏差')

  // 大窗口：必须真的扣掉
  const big = planContextWindow(turnList(10, 100), { windowTokens: 1048576, settings })
  eq(big.stats.reservedOverhead, DEFAULT_GUARD_SETTINGS.reservedOverheadTokens, '大窗口下扣满固定开销')
  eq(big.stats.budget, Math.floor(1048576 * settings.targetRatio) - DEFAULT_GUARD_SETTINGS.reservedOverheadTokens, '预算 = 窗口×targetRatio − 开销')

  // 小窗口：开销比窗口还大时**不能扣**，否则预算被压到地板、守卫疯狂削内容
  // （那是用"更早的降级"换"更晚的溢出"，属于 C5 反模式）。
  const small = planContextWindow(turnList(10, 100), { windowTokens: 100000, settings })
  eq(small.stats.reservedOverhead, 0, '小窗口下不扣固定开销（否则预算失真）')
  eq(small.stats.budget, Math.floor(100000 * settings.targetRatio), '小窗口预算 = 窗口×targetRatio')

  // 预算下限：任何情况下都不低于窗口 40%
  const tiny = planContextWindow(turnList(10, 100), { windowTokens: 200000, settings })
  ok(tiny.stats.budget >= Math.floor(200000 * 0.4), '预算不低于窗口 40%（真下限保护）')

  // 幂等：reservedOverhead 归一化后不变
  const norm = normalizeGuardSettings({ ...DEFAULT_GUARD_SETTINGS })
  eq(norm.reservedOverheadTokens, DEFAULT_GUARD_SETTINGS.reservedOverheadTokens, '归一化保留 reservedOverheadTokens')
  eq(normalizeGuardSettings(norm), norm, '含新字段的归一化仍幂等')
  eq(normalizeGuardSettings({ reservedOverheadTokens: -100 }).reservedOverheadTokens, 0, '负数被夹到 0')
}

/* ═════════════════════════════════════════════════════ C2. 卫生准则 */

section('C2. 上下文卫生：让模型自己知道「图用完即弃」')

const hygiene = renderHygieneBlock({ enabled: true })
ok(hygiene.includes('不要反复 read'), '准则里明确禁止反复读同一张图')
ok(hygiene.includes('_scratch/archive'), '准则里给出中间产物的归档去向')
ok(hygiene.includes('只清理本次任务自己生成的中间产物'), '准则写死边界：不许动用户素材')
eq(renderHygieneBlock({ enabled: false }), '', '停用时不出准则（提示与没装扩展一致）')
eq(renderHygieneBlock({ enabled: true, hygiene: false }), '', '单独关掉 hygiene 时不出准则')
ok(!hygiene.includes('<user_defined_rules>'), '准则不自带规则标签（标签的唯一来源是 pi）')
ok(hygiene.length < 900, '准则足够短（' + hygiene.length + ' 字符，避免顶掉有效上下文）')

const hygieneOptions = { sections: {} }
eq(applyHygieneToOptions(hygieneOptions, { enabled: true }), {}, '注入成功时返回空对象')
eq(typeof hygieneOptions.sections[HYGIENE_SECTION_NAME], 'string', '写进独立 section（不与用户规则抢 key）')
eq(applyHygieneToOptions(hygieneOptions, { enabled: true }), null, '同一内容不重复写（幂等）')
eq(applyHygieneToOptions({ sections: {} }, { enabled: true, hygiene: false }), null, '停用时不动提示')


/* -------------------- C6. 上下文仪表：每轮带上目标 + 占用 + 拆解（0.15.0） */


/* -------------------- C7. 能力退化线：targetRatio 必须留足安全边际（0.15.1） */


/* -------------------- C8. 仪表必须「同档稳定」——否则每轮追加 system 进历史（0.15.2） */

section('C8. 仪表文本在同档位内必须逐字节一致')

/**
 * 这是一次真实事故换来的判据，且它**只在真机跑久了才暴露**。
 *
 * pi 的系统提示是「结构化 sections + diff」：每轮把新 sections 与当前那条 system 的
 * sections 做 diff，有变化就**追加一条 `role:"system"` 进历史**（`agent-session.js:1392`）。
 * 这个增量协议本身很好 —— 缓存因此满血工作（实测 cacheRead 813k、cacheWrite ~200）。
 *
 * 但仪表第一版报**精确百分比**（53.4% → 54.4% → 55.3%），几乎每轮文本都不同，
 * 于是**每轮都追加一条 system**，请求体持续膨胀，直到 provider 判
 * `400 invalid JSON request body`（真机触发点：历史里 9 条 system、其中一条 45KB）。
 *
 * 根因是**架构错位**：把一个高频变化的值放进了设计为「低频稳定」的通道。
 * 修法是量化到档位，让同档内文本逐字节一致 —— **不是**改走 forceSystemPrompt，
 * 那会每轮整份重放提示、直接击穿上面那个缓存（为了修个问题而引入更贵的问题）。
 */
{
  const bd = (total) => ({ text: total, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0, total })
  const render = (afterTokens) => renderMeterBlock({
    settings,
    windowTokens: 1048576,
    breakdown: bd(afterTokens),
    afterTokens,
    reservedOverhead: DEFAULT_GUARD_SETTINGS.reservedOverheadTokens,
    goal: '目标A',
  })

  // ① 同一档内必须完全一致（这是"不产生 diff"的充要条件）
  // 67.5% 档：after ∈ [547840, 574070)
  const sameBand = [550000, 555000, 560000, 565000, 570000].map(render)
  eq(new Set(sameBand).size, 1, '同一档位内文本逐字节一致（否则每轮产生新 diff）')

  // ② 跨档必须变化（否则信息就没有意义了）
  const b1 = render(300000)
  const b2 = render(700000)
  ok(b1 !== b2, '跨档位时文本必须变化（档位信息要真实）')

  // ③ 关键回归：连续 20 轮的增长中，文本变化次数必须**远小于** 20
  //    第一版是 20/20，改成量化后应 <= 10。这条直接锁住"历史膨胀"这个病。
  {
    let prev = null
    let changes = 0
    for (let i = 0; i < 20; i += 1) {
      const text = render(300000 + i * 18000)
      if (prev !== null && text !== prev) changes += 1
      prev = text
    }
    ok(changes <= 10, '连续 20 轮里文本变化 <= 10 次（实测 ' + String(changes) + ' 次；改前是 20 次 = 每轮都变）')
  }

  // ④ 不报绝对 token 数：它每涨 10k 就改写文本，且对模型决策没有额外价值
  ok(!/tokens）/.test(render(560000).split('\n')[1] ?? '') || !/\d+\.\d+k \//.test(render(560000)),
    '不报绝对 token 数（只报档位百分比 + 窗口大小）')


  // ⑥ 「当前目标」绝不能进系统提示（真机测出的元凶）
  //
  // 目标取的是「最近一条 user 的首行」，每轮必然不同（回复 ok1 → ok2 → ok3）。
  // 第一版把它写进系统提示，真机 5 轮里产生了 5 条额外的 system 消息。
  // 它同时也是零收益字段：模型刚读完用户消息，不需要系统提示再复述一遍。
  {
    const withGoal = renderMeterBlock({
      settings,
      windowTokens: 1048576,
      breakdown: { text: 500000, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0, total: 500000 },
      afterTokens: 500000,
      reservedOverhead: DEFAULT_GUARD_SETTINGS.reservedOverheadTokens,
      goal: '把登录页改好',
    })
    ok(!withGoal.includes('当前目标'), '系统提示里不含「当前目标」（每轮必变 → 每轮一条 system）')
    ok(!withGoal.includes('把登录页改好'), '目标文本本身也不注入')

    // 目标变了但占用同档 → 文本必须完全一致（这才是"不产生 diff"）
    const goalB = renderMeterBlock({
      settings,
      windowTokens: 1048576,
      breakdown: { text: 500000, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0, total: 500000 },
      afterTokens: 500000,
      reservedOverhead: DEFAULT_GUARD_SETTINGS.reservedOverheadTokens,
      goal: '完全不同的另一个目标',
    })
    eq(goalB, withGoal, '换目标但占用同档时，仪表文本必须逐字节一致')
  }

  // ⑦ 模块级记忆：同样内容第二次调用必须返回 null（不写 = 不产生 system）
  {
    resetMeterMemo()
    const opts1 = { sections: {} }
    const args = {
      settings,
      windowTokens: 1048576,
      breakdown: { text: 500000, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0, total: 500000 },
      afterTokens: 500000,
      reservedOverhead: DEFAULT_GUARD_SETTINGS.reservedOverheadTokens,
    }
    eq(applyMeterToOptions(opts1, args), {}, '首次注入返回空对象（写了）')
    const opts2 = { sections: {} }
    eq(applyMeterToOptions(opts2, args), null, '同内容第二次调用返回 null（不写 → pi 不追加 system）')
    eq(opts2.sections[METER_SECTION_NAME], undefined, '第二次确实没往 sections 里塞东西')
    resetMeterMemo()
  }

  // ⑤ 幂等：同样输入两次调用必须完全相等
  eq(render(560000), render(560000), '同一输入幂等')
}

section('C7. targetRatio 必须留足余量（退化线表述已降级为未证实）')

/**
 * ⚠️ **本段的历史归因已被 0.15.4 推翻，但断言保留。**
 *
 * 0.15.1 的做法：观察到 33 次 DSML 全落在 77.4~77.9%，就认定「上下文占用到 77.8%
 * 模型会退化成 DSML」，并据此把 targetRatio 从 0.72 降到 0.62。
 *
 * 0.15.4 的反证：用户在 `~46.0%/1.0M` 的会话里**仍然**复现 DSML。
 * 真因是**裁剪把上下文掏空**（见 AGENTS.md §5.0.1 与 C9 段）——
 * 那个会话每次都被裁到 77.8% 附近，所以 DSML 与 77.8% 同时出现，属于**相关而非因果**。
 *
 * 那为什么断言还留着？因为「留足余量」这个**结论**本身是对的，
 * 只是理由变了：余量是为了吸收
 *   ① 估算误差（charsPerToken / imageTokens 都是估的）
 *   ② provider 侧模板与工具的额外包装
 *   ③ 裁剪策略的不确定性
 * 而不是为了躲一条未经证实的「退化线」。
 *
 * 所以这里的判据写成「必须留 >= 10 个百分点边际」，**不再声称那条线的存在**。
 * 未来若有人能证明退化线存在，应当另加断言，而不是复用这条。
 */
{
  // 余量的用途是吸收估算误差、provider 包装、裁剪不确定性 —— 不是躲一条未经证实的线。
  // 实测最高安全观测点（仅作余量基准，不代表存在退化阈值）。
  const OBSERVED_DEGRADE_LINE = 0.74
  // 必须留的最小安全边际：10 个百分点。
  const MIN_MARGIN = 0.10
  ok(DEFAULT_GUARD_SETTINGS.targetRatio <= OBSERVED_DEGRADE_LINE - MIN_MARGIN,
    'targetRatio(' + String(DEFAULT_GUARD_SETTINGS.targetRatio) + ') 必须 <= 基准(' +
    String(OBSERVED_DEGRADE_LINE) + ') − 边际(' + String(MIN_MARGIN) + ')，为估算误差与裁剪不确定性留出余量')

  // 实际发送量（messages + 固定开销）必须真的落在这条线以下 —— 这才是模型感受到的量。
  const list = turnList(120, 3000)
  const planned = planContextWindow(list, { windowTokens: 1048576, settings })
  const sentTotal = planned.stats.after + planned.stats.reservedOverhead
  ok(sentTotal / 1048576 < OBSERVED_DEGRADE_LINE,
    '实际发送量(' + (sentTotal / 1048576 * 100).toFixed(1) + '%) 也必须留出余量，不能只看 targetRatio')
  ok(planned.stats.after <= planned.stats.budget, '预算约束仍然成立')

  // 硬上限：预算永不得超过 targetRatio（防止 floor 反过来突破上限）
  for (const w of [4000, 16000, 128000, 1048576]) {
    const p = planContextWindow(turnList(40, 2000), { windowTokens: w, settings })
    ok(p.stats.budget <= Math.floor(w * settings.targetRatio),
      '窗口 ' + String(w) + '：预算不超 targetRatio（floor 不得突破上限）')
  }
}

section('C6. 上下文仪表：让模型每轮都知道自己有多满')

/**
 * 用户要求「每次对话都带上当前任务目标和系统上下文占用比例，以及每一种上下文的占比」。
 *
 * 为什么必须进系统提示：模型看不见自己的上下文规模，只能在"感觉快满了"时才想起整理 ——
 * 而那时往往已经撞墙（本会话实测到过 77.6%，距 1M 硬墙只剩 22%）。
 *
 * 三条设计约束，每条都有对应的断言：
 *  ① 低于 50% 只给一行（不浪费 token，但"每轮都带上"必须成立）；
 *  ② ≥50% 给拆解，且必须指出"最贵的是哪一类"（否则等于让模型自己算）；
 *  ③ 不编造进度／百分比（没有真实数据就不装）。
 */
{
  eq(typeof METER_SECTION_NAME, 'string', '仪表有独立 section 名')
  ok(METER_SECTION_NAME !== HYGIENE_SECTION_NAME, '仪表与卫生准则分开（一个是状态事实，一个是行为约束）')
  eq(METER_DETAIL_RATIO, 0.5, '50% 以上才给详细拆解')

  // 构造一组有明确构成的消息
  const meterMessages = [
    { role: 'user', content: [{ type: 'text', text: '目标：把登录页改好' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'z'.repeat(300) }, { type: 'toolCall', id: 'a', name: 'write', arguments: { path: 'x', content: 'y'.repeat(900) } }] },
    { role: 'toolResult', toolCallId: 'a', toolName: 'bash', content: [{ type: 'text', text: 'w'.repeat(3000) }] },
    { role: 'toolResult', toolCallId: 'b', toolName: 'read', content: [{ type: 'image', data: 'A'.repeat(1000), mimeType: 'image/png' }] },
  ]
  const bd = breakdownMessages(meterMessages, settings)
  ok(bd.toolResult > 0, '拆解统计到工具输出')
  ok(bd.thinking > 0, '拆解统计到思考')
  ok(bd.toolCallArgs > 0, '拆解统计到工具参数')
  ok(bd.images > 0, '拆解统计到图片（按 imageTokens 而非字符数）')
  eq(bd.total, bd.text + bd.thinking + bd.toolResult + bd.toolCallArgs + bd.images, 'total = 五类之和')

  // 目标提取：取最近一条 user 的首行
  eq(goalFromMessages(meterMessages), '目标：把登录页改好', '目标取自最近一条 user 的首行')
  eq(goalFromMessages([]), '', '没有 user 时目标为空（不编造）')
  ok(goalFromMessages([{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(300) }] }]).length <= 121, '超长目标被截断')

  // ① 低占比：只一行
  const lowMeter = renderMeterBlock({ settings, windowTokens: 1000000, messages: meterMessages })
  // 规格变更（0.15.2）：目标**不再进**系统提示 —— 它每轮必变，会把'每轮都带上'
  // 变成'每轮都追加一条 system 进历史'。详见 C8 段的真机说明。
  ok(!lowMeter.includes('当前目标'), '低占比也不注入目标（每轮必变的值不能进系统提示）')
  ok(lowMeter.includes('上下文占用'), '低占比也带占用百分比')
  ok(!lowMeter.includes('原始构成'), '低占比不给拆解（不浪费 token）')

  // ② 高占比：给拆解 + 最贵的一类
  const tightMessages = [{ role: 'user', content: [{ type: 'text', text: '目标：继续' }] }]
  for (let i = 0; i < 60; i += 1) tightMessages.push({ role: 'toolResult', toolCallId: 'c' + String(i), toolName: 'bash', content: [{ type: 'text', text: 'o'.repeat(40000) }] })
  const highMeter = renderMeterBlock({ settings, windowTokens: 1000000, messages: tightMessages })
  ok(highMeter.includes('原始构成'), '高占比给按类拆解')
  ok(highMeter.includes('最贵的是'), '指出最贵的一类（不让模型自己算）')
  ok(highMeter.includes('工具输出'), '拆解里有工具输出这一项')
  ok(!/固定开销/.test(highMeter), '不再单独报固定开销绝对量（改由窗口值隐含，避免每轮改文本）')

  // ③ 窗口未知 → 不注入（宁可没有，也不给假百分比）
  eq(renderMeterBlock({ settings, windowTokens: 0, messages: meterMessages }), '', '窗口未知时不注入（不编造）')
  // 停用 → 不注入
  eq(renderMeterBlock({ settings: { ...settings, enabled: false }, windowTokens: 1000000, messages: meterMessages }), '', '停用时仪表也不注入')


  // ④ 双数字：实际发送量 与 原始规模必须都报，且以实际发送量为准（0.15.0 修）
  //
  // 踩过的坑：第一版只报裁剪前的 96%，而实际发送只有 69.5% —— 模型每轮都看到
  // "已接近硬上限"的假警报。那是 D1 类失真（报表与实际不符）。
  {
    const tight = [{ role: 'user', content: [{ type: 'text', text: '目标：继续' }] }]
    for (let i = 0; i < 60; i += 1) tight.push({ role: 'toolResult', toolCallId: 'c' + String(i), toolName: 'bash', content: [{ type: 'text', text: 'o'.repeat(40000) }] })
    const planned = planContextWindow(tight, { windowTokens: 1000000, settings })
    const block = renderMeterBlock({
      settings,
      windowTokens: 1000000,
      messages: tight,
      afterTokens: planned.stats.after,
      reservedOverhead: planned.stats.reservedOverhead,
    })
    const sentPct = Math.round((planned.stats.after + planned.stats.reservedOverhead) / 1000000 * 1000) / 10
    const quantized = Math.round(Math.round(sentPct / 5) * 5)
    ok(block.includes(String(quantized) + '%'), '头部报**实际发送**占比（量化到 ' + String(quantized) + '% 档），不是裁剪前的吓人数字')
    ok(block.includes('原始内容'), '同时报原始规模（让模型知道自己的生产行为是否失控）')
    ok(block.includes('守卫已折叠'), '点明差距是守卫折叠掉的（否则模型会以为数据自相矛盾）')
    // 折叠之后若已达标，就不该再给"接近硬上限"的警告。
    ok(sentPct < 85 || block.includes('已接近硬上限'), '耗尽的警告跟着实际发送量走，不是跟着原始规模')

    // 未折叠时（after == raw）不该出现"已折叠"这句废话
    const clean = renderMeterBlock({ settings, windowTokens: 1000000, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })
    ok(!clean.includes('守卫已折叠'), '没有折叠时不显示"已折叠"（不制造噪音）')
  }

  // 幂等 + 可清除
  const meterOptions = { sections: {} }
  eq(applyMeterToOptions(meterOptions, { settings, windowTokens: 1000000, messages: meterMessages }), {}, '注入成功返回空对象')
  ok(typeof meterOptions.sections[METER_SECTION_NAME] === 'string', '写进独立 section')
  eq(applyMeterToOptions(meterOptions, { settings, windowTokens: 1000000, messages: meterMessages }), null, '同一内容不重复写（幂等）')
  // 条件不满足时清掉过期段
  eq(applyMeterToOptions(meterOptions, { settings, windowTokens: 0 }), {}, '窗口未知时清掉过期仪表')
  eq(meterOptions.sections[METER_SECTION_NAME], undefined, '过期段真的被删掉了')
}

/* ═════════════════════════════════════════════════════ D. 日志 */

section('D. 观测日志：滚动上限，坏行不影响其它行')

for (let i = 0; i < GUARD_LOG_LIMIT + 5; i += 1) {
  appendGuardLogSync({ at: new Date().toISOString(), window: 1, budget: 1, before: i, after: i - 1, trimmed: true, stages: {} }, { env })
}
const logLines = fs.readFileSync(resolveGuardLogPath({ env }), 'utf8').split('\n').filter(Boolean)
eq(logLines.length, GUARD_LOG_LIMIT, '日志行数被滚到上限')
fs.appendFileSync(resolveGuardLogPath({ env }), 'not json\n', 'utf8')
const parsedLog = readGuardLogSync({ env, limit: 3 })
ok(parsedLog.length >= 1, '坏行不影响其它行的解析')
eq(appendGuardLogSync({ before: 1 }, { env: { ...env, SUPERPI_CONTEXT_GUARD: path.join(tmp, 'deep', 'x.json') } }), true, '目录不存在时自动建')

/* ═════════════════════════════════════════════════════ E. 真扩展 */

section('E. 真扩展：context 事件真的接上了')

// 扩展内部读的是 process.env（它要能在 pi 进程里零参数工作），所以测试必须把
// 环境变量指到临时文件 —— 否则读到的是用户真实设置，断言会变成"看心情"。
const previousGuardEnv = process.env.SUPERPI_CONTEXT_GUARD
process.env.SUPERPI_CONTEXT_GUARD = guardFile

const pi = resolvePiRuntime({ pluginRoot: root })
let extensionModule = null
if (!pi.cliPath || !pi.packageDir) {
  /**
   * 这里曾经是 `skippedExtension = true` 然后继续跑（0.16.1 修）。
   *
   * 扩展层测的是**真实接线**：`pi.on('context')` 返回裁剪后的 messages、
   * `before_agent_start` 把准则写进系统提示。缺 pi 时整段跳过，
   * 等于「守卫到底有没有真的生效」完全未验证，而 `npm test` 是绿的。
   * 而 `.runtime/` 是 gitignore 的 —— 新机器 clone 下来必然走到这条分支。
   */
  console.error('')
  console.error('FAIL[preflight] pi 运行时不可用 —— 扩展层（superpi-context-guard.ts）无法加载')
  console.error('  这一层是本门禁的被测对象，不能跳过。修法：npm run test:runtime')
  console.error('')
  process.exit(1)
} else {
  function findJitiEntry(startDir) {
    let dir = path.resolve(startDir)
    for (let depth = 0; depth < 8; depth += 1) {
      const target = path.join(dir, 'node_modules', 'jiti', 'lib', 'jiti.mjs')
      if (fs.existsSync(target)) return target
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return ''
  }
  const jitiPath = findJitiEntry(pi.packageDir)
  if (jitiPath === '') {
    console.error('')
    console.error('FAIL[preflight] 找不到 jiti —— 扩展层（superpi-context-guard.ts）无法加载')
    console.error('  修法：重装 pi 运行时（npm run test:runtime）')
    console.error('')
    process.exit(1)
  } else {
    const { createJiti } = await import(pathToFileURL(jitiPath).href)
    const extensionFile = path.join(root, 'extensions', 'superpi-context-guard.ts')
    const jiti = createJiti(extensionFile, { interopDefault: true, moduleCache: false })
    extensionModule = await jiti.import(extensionFile)
  }
}

if (extensionModule !== null) {
  const entry = extensionModule.default
  eq(typeof entry, 'function', '扩展默认导出是函数')
  eq(typeof extensionModule.GUARD_COMMAND, 'string', '导出命令名')

  const handlers = {}
  const commands = []
  const fakePi = {
    on: (name, handler) => { handlers[name] = handler },
    registerCommand: (name, options) => { commands.push({ name, options }) },
  }
  entry(fakePi)
  eq(typeof handlers.context, 'function', '订阅了 context 事件')
  eq(typeof handlers.before_agent_start, 'function', '订阅了 before_agent_start（注入卫生准则）')

  /**
   * 会话切换必须清缓存（0.15.0）。
   *
   * `lastStats` / `lastMeterSnapshot` 是进程级缓存，而 `/new`、`switch_session`
   * 会在**同一进程**里换掉整棵会话树。不清就会让新会话第一轮显示旧会话的占用 ——
   * 模型据此会误判"我已经很满了"，做出保守甚至错误的决策。
   */
  ok(typeof handlers.session_start === 'function', '订阅了 session_start（用于清缓存）')
  ok(typeof handlers.session_switch === 'function', '订阅了 session_switch（用于清缓存）')
  eq(commands.length, 1, '注册了一个命令')
  eq(commands[0].name, extensionModule.GUARD_COMMAND, '命令名与导出常量一致')

  // 让扩展读到「启用 + 小窗口」的设置，保证必然触发裁剪。
  fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20 }), 'utf8')
  const ctx = { model: { contextWindow: windowTokens } }
  const returned = await handlers.context({ messages: manyTurns }, ctx)
  ok(returned !== null && Array.isArray(returned.messages), '超限时返回 { messages }（真的交给 pi）')
  ok(estimateMessagesTokens(returned.messages, normalizeGuardSettings({ charsPerToken: 3 })) < estimateMessagesTokens(manyTurns, normalizeGuardSettings({ charsPerToken: 3 })), '返回的消息确实变小了')

  const noop = await handlers.context({ messages: turn(1) }, { model: { contextWindow: 1000000 } })
  eq(noop, undefined, '无需裁剪时返回 undefined（不触发 pi 重放提示）')

  // 卫生准则：真扩展必须把「用完即弃」送进系统提示，否则模型永远不知道自己该清图。
  const promptOptions = { sections: {} }
  const hygieneResult = await handlers.before_agent_start({ systemPromptOptions: promptOptions }, ctx)
  eq(hygieneResult, {}, 'before_agent_start 返回空对象（只改 options，不整份重放提示）')
  ok(typeof promptOptions.sections[HYGIENE_SECTION_NAME] === 'string', '准则进了 systemPromptOptions.sections')
  ok(promptOptions.sections[HYGIENE_SECTION_NAME].includes('不要反复 read'), '进提示的准则内容正确')

  const broken = await handlers.context({ messages: null }, ctx)
  eq(broken, undefined, '异常输入不抛、返回 undefined')

  fs.writeFileSync(guardFile, JSON.stringify({ enabled: false }), 'utf8')
  const off = await handlers.context({ messages: manyTurns }, ctx)
  eq(off, undefined, '停用后扩展不动任何东西')
  const offPrompt = { sections: {} }
  eq(await handlers.before_agent_start({ systemPromptOptions: offPrompt }, ctx), undefined, '停用后不注入准则')
  eq(offPrompt.sections[HYGIENE_SECTION_NAME], undefined, '停用后 sections 未被写入')

  // 坏配置退回默认（默认是启用）：守护失效比"静默不裁"更危险，所以这里必须仍然裁剪。
  fs.writeFileSync(guardFile, '{ broken', 'utf8')
  const tolerant = await handlers.context({ messages: manyTurns }, ctx)
  ok(tolerant !== null && Array.isArray(tolerant.messages), '设置文件坏掉时退回默认并继续守护（不抛）')
}

/* ═══════════════════════════════════════ H. thinking 前缀绑定（0.68.0） */

/**
 * 官方规则（preserved-thinking/prefix-checks）：prefix check 比较的是发出去的
 * system / tools / 每一条更早消息 —— 裁剪改动了前缀，改动点之后的 thinking 必须移除
 * （「remove the kept turns' thinking」），否则可能 400。
 *
 * 这一层只证明「扩展真的把模型能力传进了裁剪器」：纯函数层已由
 * test/model-capabilities.mjs 覆盖。
 */
if (extensionModule !== null) {
  const h = {}
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {} })
  fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20 }), 'utf8')

  const countThinking = messages => messages.reduce((sum, message) =>
    sum + (Array.isArray(message.content) ? message.content.filter(block => block?.type === 'thinking').length : 0), 0)

  const prefixModel = { id: 'claude-opus-5-5', contextWindow: windowTokens }
  const out = await h.context({ messages: manyTurns }, { model: prefixModel })
  ok(out !== null && Array.isArray(out.messages), 'H1 前缀绑定模型超限时仍然裁剪')
  let firstChanged = -1
  for (let i = 0; i < Math.min(manyTurns.length, out.messages.length); i += 1) {
    if (manyTurns[i] !== out.messages[i]) { firstChanged = i; break }
  }
  ok(firstChanged !== -1, 'H2 确实改动了消息')
  let after = 0
  for (let i = firstChanged; i < out.messages.length; i += 1) after += countThinking([out.messages[i]])
  eq(after, 0, 'H3 改动点之后不再有 thinking（扩展把能力传进了裁剪器）')

  // 非前缀绑定模型：thinking 不因 prefix 规则被移除（原有顺序：最后才动）。
  const plainOut = await h.context({ messages: manyTurns }, { model: { id: 'gpt-4o', contextWindow: windowTokens } })
  ok(plainOut !== null && Array.isArray(plainOut.messages), 'H4 非前缀绑定模型超限时仍然裁剪')
  ok(countThinking(plainOut.messages) > 0, 'H5 非前缀绑定模型保留 thinking（prefix 规则未误伤）')

  // 前缀绑定模型 + 未超预算：原样返回 undefined（零改动）。
  const small = await h.context({ messages: turn(0).concat(turn(1)) }, { model: { ...prefixModel, contextWindow: 10000000 } })
  eq(small, undefined, 'H6 前缀绑定模型未超预算时返回 undefined（零改动）')
}

/* ═══════════════════════════════════════ I. 装配指纹 + 压缩语义（0.70.0） */

section('I. 装配指纹：system prompt + 工具声明；hygiene 含压缩语义')

{
  const fpA = mod.fingerprintAssembly({
    systemPrompt: 'sys A', selectedTools: ['read', 'bash'],
    toolSnippets: { read: 'Read a file', bash: 'Run a command' },
  })
  const fpB = mod.fingerprintAssembly({
    systemPrompt: 'sys A', selectedTools: ['read', 'bash'],
    toolSnippets: { read: 'Read a file', bash: 'Run a command' },
  })
  eq(fpA, fpB, 'I1 同一装配两次指纹相同')
  eq(fpA.systemPrompt.length, 16, 'I2 systemPrompt 指纹 16 位')
  eq(fpA.tools.length, 16, 'I3 tools 指纹 16 位')
  const fpC = mod.fingerprintAssembly({
    systemPrompt: 'sys B', selectedTools: ['read', 'bash'],
    toolSnippets: { read: 'Read a file', bash: 'Run a command' },
  })
  ok(fpC.systemPrompt !== fpA.systemPrompt, 'I4 改 system prompt → systemPrompt 指纹变化')
  eq(fpC.tools, fpA.tools, 'I5 只改 system prompt 不影响 tools 指纹')
  const fpD = mod.fingerprintAssembly({
    systemPrompt: 'sys A', selectedTools: ['read'],
    toolSnippets: { read: 'Read a file', bash: 'Run a command' },
  })
  ok(fpD.tools !== fpA.tools, 'I6 改工具 → tools 指纹变化')
  eq(fpD.systemPrompt, fpA.systemPrompt, 'I7 只改工具不影响 systemPrompt 指纹')
  const fpE = mod.fingerprintAssembly({
    systemPrompt: 'sys A', selectedTools: ['read', 'bash'],
    toolSnippets: { bash: 'Run a command', read: 'Read a file' },
  })
  eq(fpE, fpA, 'I8 toolSnippets 键顺序不影响指纹')
}

if (extensionModule !== null) {
  const h = {}
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {} })
  fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20 }), 'utf8')
  const options = { sections: {}, selectedTools: ['read', 'bash'], toolSnippets: { read: 'Read a file', bash: 'Run a command' } }
  await h.before_agent_start({ systemPrompt: 'superpi test system prompt', systemPromptOptions: options }, {})
  const out = await h.context({ messages: manyTurns }, { model: { contextWindow: windowTokens } })
  ok(out !== null && Array.isArray(out.messages), 'I9 超限时裁剪（写日志的前提）')
  const rows = fs.readFileSync(resolveGuardLogPath({ env }), 'utf8').split('\n').filter(Boolean)
  const last = JSON.parse(rows[rows.length - 1])
  ok(last.assemblyFingerprint !== undefined, 'I10 观测日志含 assemblyFingerprint')
  eq(last.assemblyFingerprint, mod.fingerprintAssembly({
    systemPrompt: 'superpi test system prompt', selectedTools: options.selectedTools, toolSnippets: options.toolSnippets,
  }), 'I11 指纹与输入一致')
}

{
  const text = renderHygieneBlock({ enabled: true, hygiene: true })
  ok(text.includes('可复制的命令'), 'I12 hygiene 含「可复制的命令」')
  ok(text.includes('试过并失败的路'), 'I13 hygiene 含「试过并失败的路」')
  ok(text.includes('计划 / 待办状态不要写进摘要'), 'I14 hygiene 含「计划状态不进摘要」')
}

/* ═══════════════════════════════════════ G. 写入时图片限额（tool_result，0.17.0） */

/**
 * 为什么必须在这一层做（取证见 docs/context-overload.md）：
 *
 * `context` 事件的契约是 **Modify messages non-destructively** —— 它每轮从
 * *完整历史* 重新算一遍。实测一个真实会话：`before` 恒定在 284.9 万 tokens、
 * `imagesDropped` 240 轮里恒为 117（总图数 118，只留 1 张）。两个"恒定"就是
 * 「每轮重算同一件事」的指纹 —— 裁剪压到 65 万发出去，但历史本体仍是 285 万，
 * 下一轮照样从 285 万开始切。压缩比恒定 4.40x，永不复原。
 *
 * pi 的 `tool_result` 事件（extensions.md:1040）契约是
 * 「after tool execution finishes and **before** the final tool result message
 * events are emitted. **Can modify result**」—— 这是唯一能在**写入时**处置图片的入口。
 *
 * 为什么复用 `keepRecentImagesPerTurn` 而不是新增配置：
 * 「保留几张图」是一个决策，不能有两个真源。若 context 层按 4 张、写时按另一个数，
 * 两套规则就会互相打脸（写时留 4、读时又丢 3），这正是本仓库反复消除的形态。
 */
section('G. 写入时图片限额：图片在进入历史时就换成路径占位')

/**
 * 为什么必须在这一层做（取证见 docs/context-overload.md）：
 *
 * `context` 事件的契约是 **Modify messages non-destructively** —— 每轮从
 * *完整历史* 重新算一遍。实测一个真实会话：`before` 恒定在 284.9 万 tokens、
 * `imagesDropped` 240 轮里恒为 117（总图数 118，只留 1 张）。两个"恒定"就是
 * 「每轮重算同一件事」的指纹 —— 裁剪压到 65 万发出去，历史本体仍是 285 万。
 *
 * pi 的 `tool_result`（extensions.md:1040）在最终 toolResult 写入**之前**触发，
 * 且明确 "Can modify result" —— 唯一能在图片进入历史那一刻处置它的入口。
 *
 * ⚠️ **限额必须按「会话累计」而不是「单条消息」**。第一版按单条做，
 * 实测收益为 0：真实形状是 118 条消息各含 1 张图，每条都没超限额。
 * 这个错误是探针抓出来的（`_scratch/probe-write-limit-gain.mjs`），不是推理。
 */
if (extensionModule !== null) {
  const handlers = {}
  const fakePi = {
    on: (name, handler) => { handlers[name] = handler },
    registerCommand: () => {},
  }
  extensionModule.default(fakePi)

  ok(typeof handlers.tool_result === 'function', 'G1 订阅了 tool_result 事件（写入时处置图片的唯一入口）')

  const imgBlock = (data, mimeType) => ({ type: 'image', data, mimeType: mimeType ?? 'image/png' })
  const textBlock = text => ({ type: 'text', text })

  /** 每段用独立进程状态的做法：重新调一次 default() 拿到干净的计数器。 */
  const freshHandlers = () => {
    const map = {}
    extensionModule.default({ on: (name, fn) => { map[name] = fn }, registerCommand: () => {} })
    return map
  }

  // G2. 未达限额：一张都不动，且返回 undefined（不产生无谓补丁）
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 4 }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({ toolName: 'read', input: { path: 'D:/a.png' }, content: [textBlock('Read image file'), imgBlock('AAA')] }, {})
    eq(out, undefined, 'G2 只读 1 张图（未达限额）时不动结果')
  }

  // G3. 累计恰好等于限额：仍不动
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 4 }), 'utf8')
    const h = freshHandlers()
    for (let i = 0; i < 4; i += 1) {
      const out = await h.tool_result({ toolName: 'read', input: { path: 'D:/m' + String(i) + '.png' }, content: [imgBlock('M' + String(i))] }, {})
      eq(out, undefined, 'G3 第 ' + String(i + 1) + ' 张（累计未超限额）不动')
    }
  }

  // G4. 累计超过限额：新图置换为占位 —— 这是「累计」与「单条」的关键区别。
  //     真实形状是每条各 1 张图，单条做法在这里会全部放过（收益 0）。
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 4 }), 'utf8')
    const h = freshHandlers()
    const results = []
    for (let i = 0; i < 9; i += 1) {
      results.push(await h.tool_result({ toolName: 'read', input: { path: 'D:/shots/' + String(i) + '.png' }, content: [textBlock('Read image file'), imgBlock('P' + String(i))] }, {}))
    }
    const passed = results.filter(r => r === undefined).length
    const patched = results.filter(r => r !== undefined).length
    eq(passed, 4, 'G4 前 4 张原样保留（额度用尽前）')
    eq(patched, 5, 'G4 第 5 张起被置换（累计超限）')
    const firstPatch = results.find(r => r !== undefined)
    const textOut = (firstPatch?.content ?? []).filter(b => b?.type === 'text').map(b => String(b.text)).join('\n')
    ok(textOut.includes('D:/shots/4.png'), 'G4 占位必须带该图自己的路径')
    ok(/omitted|省略/i.test(textOut), 'G4 占位必须明确说明图片被省略')
    eq((firstPatch?.content ?? []).filter(b => b?.type === 'image').length, 0, 'G4 被置换的那条不再留位图')
  }

  // G5. Preserve unrelated structured data when replacing content. Pi drops it if omitted.
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 0 }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({
      toolName: 'read',
      input: { path: 'D:/b.png' },
      content: [imgBlock('X')],
      details: { keep: 'me' },
      isError: false,
      structuredContent: { also: 'keep' },
    }, {})
    eq(out?.details, undefined, 'G5 不得覆盖 details（省略即保留原值）')
    eq(out?.isError, undefined, 'G5 不得覆盖 isError')
    eq(out?.structuredContent, { also: 'keep' }, 'G5 替换图片时仍保留 Pi 的结构化结果')
  }

  // G6. 非图片结果一字不动
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 4 }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({ toolName: 'bash', input: { command: 'ls' }, content: [textBlock('a'.repeat(5000))] }, {})
    eq(out, undefined, 'G6 没有图片的结果不动')
  }

  // G7. 畸形入参不得抛
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 4 }), 'utf8')
    const h = freshHandlers()
    let threw = null
    try {
      await h.tool_result({ toolName: 'read', input: {}, content: [] }, {})
      await h.tool_result({ toolName: 'read', input: {}, content: null }, {})
      await h.tool_result({ toolName: 'read', input: undefined, content: [imgBlock('A')] }, {})
      await h.tool_result({}, {})
    } catch (error) { threw = error }
    eq(threw, null, 'G7 畸形入参不得抛（守护失效不能让一轮对话失败）')
  }

  // G8. 没有路径时占位仍要说明省略
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 0 }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({ toolName: 'read', input: {}, content: [imgBlock('N')] }, {})
    const textOut = (out?.content ?? []).filter(b => b?.type === 'text').map(b => String(b.text)).join('\n')
    ok(/omitted|省略/i.test(textOut), 'G8 没有路径时占位仍须说明「图片已省略」')
  }

  // G9. 限额 0 = 一张都不留
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 0 }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({ toolName: 'read', input: { path: 'D:/c.png' }, content: [imgBlock('A'), imgBlock('B')] }, {})
    eq((out?.content ?? []).filter(b => b?.type === 'image').length, 0, 'G9 限额 0 时一张图都不留在历史里')
  }

  // G10. 停用后完全不动
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: false }), 'utf8')
    const h = freshHandlers()
    const out = await h.tool_result({ toolName: 'read', input: { path: 'D:/d.png' }, content: [imgBlock('D')] }, {})
    eq(out, undefined, 'G10 停用后不动任何图片')
  }

  // G11. 会话切换必须清零额度（否则新会话一开始就"额度已满"）
  {
    fs.writeFileSync(guardFile, JSON.stringify({ enabled: true, keepRecentImagesPerTurn: 2 }), 'utf8')
    const h = freshHandlers()
    // 先用满额度
    for (let i = 0; i < 2; i += 1) await h.tool_result({ toolName: 'read', input: { path: 'D:/e' + String(i) + '.png' }, content: [imgBlock('E' + String(i))] }, {})
    const beforeSwitch = await h.tool_result({ toolName: 'read', input: { path: 'D:/e2.png' }, content: [imgBlock('E2')] }, {})
    ok(beforeSwitch !== undefined, 'G11 切换前额度已满（第 3 张被置换）')
    // 会话切换
    ok(typeof h.session_switch === 'function', 'G11 订阅了 session_switch')
    await h.session_switch({}, {})
    const afterSwitch = await h.tool_result({ toolName: 'read', input: { path: 'D:/f.png' }, content: [imgBlock('F')] }, {})
    eq(afterSwitch, undefined, 'G11 会话切换后额度重置（新会话第 1 张原样保留）')
  }

  fs.writeFileSync(guardFile, JSON.stringify({ enabled: true }), 'utf8')
}

/* ═════════════════════════════════════════════════════ F. 源码约束 */

section('F. 源码约束：不许依赖第三方，不许写 session')

const extensionSource = fs.readFileSync(path.join(root, 'extensions', 'superpi-context-guard.ts'), 'utf8')
const modelSource = fs.readFileSync(path.join(root, 'extensions', 'superpi-context-guard.mjs'), 'utf8')
const piImports = (extensionSource.match(/@earendil-works\/[A-Za-z-]+/g) ?? [])
eq(piImports, [], '扩展不 import @earendil-works/*（多份 pi 副本都能加载）')
eq((modelSource.match(/from '[^.][^']*'/g) ?? []).filter(line => !line.includes('node:')), [], '模型模块只依赖 node 内建')
ok(extensionSource.includes("./superpi-context-guard.mjs"), '扩展引用同目录共享模块（安装后路径不变）')
ok(!/appendContextEdit|writeFileSync\([^)]*session/i.test(extensionSource), '扩展不写 session（非破坏性）')

/* ═══════════════════════════════════════ J. 0.78.0 上下文借鉴（P0 / P1 纯函数层） */

section('J. 0.78.0 P0：压缩哲学 / 真实用量 / 预算 / 归档 / 保护')

{
  ok(typeof DEFAULT_PHILOSOPHY_TEXT === 'string' && DEFAULT_PHILOSOPHY_TEXT.length > 100, 'J1 压缩哲学静态文本存在')
  for (const phrase of ['两种失败模式', '唯一判据', '当前任务步骤', '受保护内容', 'KEEP / DROP', '目标 > 决策与理由 > 工件 > 结论 > 教训']) {
    ok(DEFAULT_PHILOSOPHY_TEXT.includes(phrase), 'J2 压缩哲学包含五部分之一：' + phrase)
  }
  const pOpts = { sections: {} }
  eq(applyPhilosophyToOptions(pOpts, { enabled: true }), {}, 'J3 哲学注入成功返回空对象')
  ok(typeof pOpts.sections[PHILOSOPHY_SECTION_NAME] === 'string', 'J4 哲学写进独立 section')
  eq(applyPhilosophyToOptions(pOpts, { enabled: true }), null, 'J5 同内容第二次不重复写')
  eq(new Set(Array.from({ length: 20 }, () => renderPhilosophyBlock({ enabled: true }))).size, 1, 'J6 连续 20 次哲学文本逐字节一致')
  eq(renderPhilosophyBlock({ enabled: false }), '', 'J7 停用时不出哲学')
  eq(renderPhilosophyBlock({ enabled: true, philosophy: false }), '', 'J8 philosophy:false 时不出哲学')
}

{
  const cs = normalizeGuardSettings({ charsPerToken: 4, imageTokens: 1000, reservedOverheadTokens: 1000, targetRatio: 0.5 })
  eq(outputHeadroomTokens({ maxTokens: 500 }, 10000, cs), 500, 'J9 输出预留取 min(maxTokens, pct×window) 的 maxTokens 一侧')
  eq(outputHeadroomTokens({ maxTokens: 99999 }, 10000, cs), 2500, 'J10 输出预留取 pct×window 一侧（默认 25%）')
  eq(outputHeadroomTokens({}, 10000, cs), 0, 'J11 模型未声明 maxTokens 时不凭空预留')
  const b1 = computeContextBudget({ windowTokens: 100000, settings: { ...cs, reservedOverheadTokens: 160000 }, outputReserveTokens: 5000 })
  eq(b1.outputReserve, 5000, 'J12 输出预留计入预算参数')
  eq(b1.reservedOverhead, 0, 'J13 小窗口不扣固定开销')
  eq(b1.budget, 45000, 'J14 预算 = target − 开销 − 输出预留')
  const b2 = computeContextBudget({ windowTokens: 1048576, settings: { ...cs, reservedOverheadTokens: 160000, targetRatio: 0.62 }, outputReserveTokens: 20000 })
  eq(b2.reservedOverhead, 160000, 'J15 大窗口扣固定开销')
  eq(b2.budget, Math.min(b2.targetBudget, Math.max(b2.floorBudget, b2.targetBudget - 160000 - 20000)), 'J16 大窗口预算公式一致')
  const b3 = computeContextBudget({ windowTokens: 100000, settings: { ...cs, reservedOverheadTokens: 0, targetRatio: 0.5 }, outputReserveTokens: 90000 })
  eq(b3.budget, b3.floorBudget, 'J17 输出预留过大时受窗口 30% 下限夹取，且不突破 targetRatio')

  const plain = planContextWindow(turnList(10, 100), { windowTokens: 1048576, settings: cs })
  const calibrated = planContextWindow(turnList(10, 100), { windowTokens: 1048576, settings: cs, calibration: { overheadTokens: 100, messageScale: 2 } })
  eq(plain.stats.reservedOverhead, 1000, 'J18 无校准时使用设置开销')
  eq(calibrated.stats.reservedOverhead, 100, 'J19 有校准时预算改用校准开销')
  eq(calibrated.stats.rawBefore, plain.stats.before, 'J20 rawBefore 保留未缩放估算')
  ok(calibrated.stats.before > plain.stats.before, 'J21 校准消息缩放会作用于估算（scale=2 更保守）')
  const calibratedTrip = planContextWindow(turnList(10, 100), { windowTokens: 1048576, settings: cs, calibration: { overheadTokens: 100, messageScale: 2 }, outputReserveTokens: 20000 })
  eq(calibratedTrip.stats.outputReserve, 20000, 'J22 stats 记录输出预留')
}

{
  const modelKey = 'provider/model'
  const sampleA = {
    at: '2026-01-01T00:00:00.000Z', sessionId: 's1', modelKey, promptTokens: 10000, cacheRead: 9000, cacheWrite: 500,
    input: 500, output: 100, estimatedAfter: 8000, estimatedBefore: 8000, rawAfter: 8000, trimmed: false,
    assemblyFingerprint: { systemPrompt: 'a', tools: 'b' }, cacheHitRate: 0.9, missTokens: 1000, attribution: 'new-content',
  }
  const cal = computeCalibration([sampleA, { ...sampleA, promptTokens: 10200 }], modelKey)
  eq(cal.overheadTokens, 2100, 'J23 校准开销取中位数（10000/10200 − 8000）')
  eq(cal.messageScale, 1, 'J24 扣除开销后的消息缩放取中位数')
  const rec = computeUsageRecord({
    snapshot: { window: 100000, estimatedAfter: 8000, estimatedBefore: 9000, rawAfter: 8500, reservedOverhead: 2000,
      outputReserve: 500, trimmed: true, assemblyFingerprint: { systemPrompt: 'a', tools: 'b' }, sessionId: 's1', modelKey },
    usage: { input: 1000, cacheRead: 3000, cacheWrite: 2000, output: 50, totalTokens: 6050 },
    previous: sampleA, model: { provider: 'provider', id: 'model' }, modelKey, sessionId: 's1',
    now: Date.parse('2026-01-01T00:00:01.000Z'),
  })
  ok(rec !== null, 'J25 有效 usage 生成样本')
  eq(rec.promptTokens, 6000, 'J26 promptTokens = input + cacheRead + cacheWrite')
  eq(rec.attribution, 'trim-repay', 'J27 裁剪且未命中偏高时归因为裁剪重付')
  eq(rec.cacheHitRate, 0.5, 'J28 缓存命中率按 promptTokens 计算')
  eq(computeUsageRecord({ snapshot: null, usage: { input: 1 } }), null, 'J29 无快照不生成样本')
  eq(computeUsageRecord({ snapshot: { estimatedAfter: 100 }, usage: null }), null, 'J30 无 usage 不编译样本')

  const usageFile = path.join(tmp, 'context-usage.jsonl')
  process.env.SUPERPI_CONTEXT_USAGE_FOR_TEST = usageFile
  eq(resolveUsageLogPath({ env, home: tmp }), path.join(tmp, 'context-usage.jsonl'), 'J31 用量日志与守卫设置同目录')
  appendUsageSampleSync(rec, { env, home: tmp, limit: 3 })
  appendUsageSampleSync(sampleA, { env, home: tmp, limit: 3 })
  const samples = readUsageSamplesSync({ env, home: tmp, limit: 10 })
  eq(samples.length, 2, 'J32 用量样本可读取')
  const report = summarizeUsageLog(samples, { modelKey, limit: 20 })
  ok(report.samples === 2 && report.latest !== null, 'J33 summarizeUsageLog 返回样本与最新')
  ok(report.cache.hitRate !== null && report.attribution['new-content'].count >= 1, 'J34 汇总缓存命中与归因计数')
  ok(report.calibration.samples >= 1, 'J35 汇总携带校准值')
  eq(summarizeUsageLog([], { modelKey }).latest, null, 'J36 无样本时不编造最新值')
}

{
  const archiveSettings = normalizeGuardSettings({ archiveToolResultChars: 100, archivePreviewChars: 200, protectedTools: [], protectedLatestTools: [], preserveRecentTools: [] })
  const longText = 'HEAD-ARCHIVE-' + 'a'.repeat(500) + '-TAIL-ARCHIVE'
  const out = archiveOversizedToolText([{ type: 'text', text: longText }], { toolName: 'read', settings: archiveSettings, sessionId: 's-archive', env, home: tmp })
  ok(Array.isArray(out) && out.length === 1, 'J37 超阈值文本块被替换')
  const placeholder = out[0].text
  for (const part of ['tool output archived', 'tool: read', 'chars: ' + String(longText.length), 'sha256:', 'archive:', 'HEAD-ARCHIVE']) {
    ok(placeholder.includes(part), 'J38 归档占位包含：' + part)
  }
  const sha = /sha256: ([0-9a-f]{64})/.exec(placeholder)?.[1]
  ok(typeof sha === 'string' && sha.length === 64, 'J39 占位带完整 sha256')
  const archivePath = path.join(resolveContextStoreDir({ sessionId: 's-archive', env, home: tmp }), sha + '.txt')
  eq(fs.readFileSync(archivePath, 'utf8'), longText, 'J40 归档文件保存完整原文')
  const again = archiveOversizedToolText([{ type: 'text', text: longText }], { toolName: 'read', settings: archiveSettings, sessionId: 's-archive', env, home: tmp })
  eq(again[0].text, placeholder, 'J41 同一内容占位稳定（幂等复用）')
  eq(archiveOversizedToolText([{ type: 'text', text: 'short' }], { toolName: 'read', settings: archiveSettings, sessionId: 's-archive', env, home: tmp }), null, 'J42 未超阈值不动')
  eq(archiveOversizedToolText([{ type: 'text', text: longText }], { toolName: 'context_search', settings: archiveSettings, sessionId: 's-archive', env, home: tmp }), null, 'J43 跳过语义工具自身')
  eq(archiveOversizedToolText([{ type: 'text', text: longText }], { toolName: 'read', settings: { ...archiveSettings, archiveToolResultChars: 0 }, sessionId: 's-archive', env, home: tmp }), null, 'J44 阈值 0 关闭文本归档')
  const img = archiveImageBlockSync({ type: 'image', mimeType: 'image/png', data: Buffer.from('PNG-ARCHIVE-BYTES').toString('base64') }, { sessionId: 's-archive', filePath: 'D:/shot.png', env, home: tmp })
  ok(img !== null && fs.existsSync(img.archivePath), 'J45 位图归档落盘')
  eq(fs.readFileSync(img.archivePath, 'utf8'), 'PNG-ARCHIVE-BYTES', 'J46 位图归档字节一致')
  const found = searchArchiveSync({ query: 'TAIL-ARCHIVE', sessionId: 's-archive', env, home: tmp })
  ok(found.length >= 1 && found[0].archivePath === archivePath && found[0].snippet.includes('TAIL-ARCHIVE'), 'J47 归档检索返回片段与路径')
  const ph = imagePlaceholder({ filePath: 'D:/shot.png', kilobytes: 3, archivePath: img.archivePath, sha256: img.sha256 })
  ok(ph.includes('D:/shot.png') && ph.includes(img.archivePath) && ph.includes(img.sha256), 'J48 图片占位包含原路径、归档路径与哈希')
}

{
  const ps = normalizeGuardSettings({
    targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, charsPerToken: 4,
    protectedTools: ['ask_user'], protectedLatestTools: ['task_progress'], protectedUserPatterns: ['KEEP-ME'],
    preserveRecentTools: ['read'], preserveRecentToolMessages: 4,
  })
  eq(ps.protectedTools, ['ask_user'], 'J49 protectedTools 归一化保留')
  eq(ps.protectedLatestTools, ['task_progress'], 'J50 protectedLatestTools 归一化保留')
  eq(ps.protectedUserPatterns, ['KEEP-ME'], 'J51 protectedUserPatterns 归一化保留')
  eq(ps.preserveRecentTools, ['read'], 'J52 preserveRecentTools 归一化保留')
  eq(normalizeGuardSettings(ps), ps, 'J53 含保护字段的归一化仍幂等')
  eq(normalizeGuardSettings({ protectedTools: [' a ', 'a', '', 3] }).protectedTools, ['a'], 'J54 模式列表去重/去空/过滤非字符串')
  ok(matchesToolPattern('ask_user', ['ask_*']) && matchesToolPattern('task_progress', ['task_progress']) && !matchesToolPattern('read', ['ask_user']), 'J55 工具名模式匹配支持尾部通配')

  const call = (id, name) => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: { path: 'x' } }], timestamp: id.length })
  const result = (id, name, text) => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: id.length + 1 })
  const list = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    call('t1', 'task_progress'), result('t1', 'task_progress', 'old snapshot'),
    call('t2', 'task_progress'), result('t2', 'task_progress', 'latest snapshot'),
    { role: 'user', content: [{ type: 'text', text: 'KEEP-ME task marker' }], timestamp: 10 },
    call('r1', 'read'), result('r1', 'read', 'read result in band'),
    call('a1', 'ask_user'), result('a1', 'ask_user', 'answer'),
  ]
  const info = protectedMessageInfo(list, ps, null, list.length - 2)
  ok(info.full.has(3) && info.full.has(4), 'J56 protectedLatestTools 保护最新实例的调用与结果')
  ok(!info.full.has(1) && !info.full.has(2), 'J57 protectedLatestTools 不保护旧实例快照')
  ok(info.full.has(5), 'J59 protectedUserPatterns 保护匹配的 user 消息')
  ok(info.full.has(8) && info.full.has(9), 'J60 protectedTools 保护全部实例及配对')
  ok(info.preserve.has(6) && info.preserve.has(7), 'J61 preserveRecentTools 在保护区前额外保护 read 配对')

  const big = 'x'.repeat(4000)
  const protectedList = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    call('tp1', 'task_progress'), result('tp1', 'task_progress', 'OLD ' + big),
    call('tp2', 'task_progress'), result('tp2', 'task_progress', 'NEW ' + big),
    { role: 'user', content: [{ type: 'text', text: 'KEEP-ME constraint ' + big }], timestamp: 5 },
    { role: 'assistant', content: [{ type: 'text', text: 'reply ' + big }], timestamp: 6 },
    { role: 'user', content: [{ type: 'text', text: 'tail' }], timestamp: 7 },
    { role: 'assistant', content: [{ type: 'text', text: 'tail reply' }], timestamp: 8 },
  ]
  for (let i = 0; i < 30; i += 1) protectedList.splice(1, 0,
    { role: 'user', content: [{ type: 'text', text: 'filler' + i + ' ' + big }], timestamp: 100 + i * 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'filler reply ' + big }], timestamp: 101 + i * 2 })
  const pplanned = planContextWindow(protectedList, { windowTokens: 20000, settings: ps })
  const ptext = JSON.stringify(pplanned.messages)
  ok(ptext.includes('NEW ' + big.slice(0, 200)), 'J62 最新 task_progress 快照不被折叠/丢弃')
  ok(ptext.includes('KEEP-ME constraint'), 'J63 protectedUserPatterns 的 user 消息不被折叠/丢弃')
}

{
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'turn1 user' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'turn1 reply ' + 'a'.repeat(400) }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'turn2 user' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'turn2 reply ' + 'b'.repeat(400) }], timestamp: 4 },
  ]
  const refs = assignMessageRefs(msgs)
  eq(refs.length, 4, 'J64 每个消息都有引用')
  eq(assignMessageRefs(msgs), refs, 'J65 引用稳定可重算')
  eq(new Set(refs).size, 4, 'J66 不同消息引用不同')
  const dup = [{ role: 'user', content: [{ type: 'text', text: 'same' }], timestamp: 1 }, { role: 'user', content: [{ type: 'text', text: 'same' }], timestamp: 1 }]
  const dupRefs = assignMessageRefs(dup)
  ok(dupRefs[0] !== dupRefs[1] && dupRefs[1].includes('-1'), 'J67 重复内容引用带序号后缀')
  eq(messageRef(msgs[0]), refs[0], 'J68 messageRef 与 assignMessageRefs 同口径')

  const entry = (id, block) => ({ type: 'custom', customType: CONTEXT_BLOCK_ENTRY_TYPE, id, data: { action: 'upsert', block } })
  const b1 = { id: 'b1', tier: 1, topic: 't1', summary: 'summary one', active: true, directMessageIds: [refs[0], refs[1]], effectiveMessageIds: [refs[0], refs[1]], directEntryIds: ['e0', 'e1'], effectiveEntryIds: ['e0', 'e1'], directBlockIds: [], sourceRange: { startRef: refs[0], endRef: refs[1], startIndex: 0, endIndex: 1, messageCount: 2 }, createdAt: 1 }
  const blocks = replayBlockEntries([entry('x1', b1)])
  eq(blocks.length, 1, 'J69 块状态可从分支条目重放')
  eq(activeBlocks(blocks).length, 1, 'J70 activeBlocks 过滤停用块')
  const rendered = renderWithBlocks(msgs, blocks)
  ok(rendered.changed && rendered.messages[0].role === 'custom' && rendered.messages[0].customType === CONTEXT_BLOCK_ENTRY_TYPE, 'J71 摘要块以 custom 消息放在请求前部')
  ok(blockRenderText(b1).includes('b1') && blockRenderText(b1).includes('summary one') && blockRenderText(b1).includes(refs[0]), 'J72 块渲染文本含 id/摘要/引用')
  eq(rendered.messages.length, 3, 'J73 被覆盖的原文从请求视图移除（2 条原文变 1 条摘要块 + 2 条尾部）')
  ok(JSON.stringify(rendered.messages).includes('turn2 reply'), 'J74 近期原文尾巴保持原样')

  const compressCall = { role: 'assistant', content: [{ type: 'toolCall', id: 'cc1', name: 'context_compress', arguments: { startRef: 'a', endRef: 'b', summary: 's' } }], timestamp: 5 }
  const compressOk = { role: 'toolResult', toolCallId: 'cc1', toolName: 'context_compress', content: [{ type: 'text', text: '已折叠为摘要块 b1' }], details: { superpiContextCompress: true }, isError: false, timestamp: 6 }
  const compressErr = { role: 'toolResult', toolCallId: 'cc2', toolName: 'context_compress', content: [{ type: 'text', text: '被拒绝' }], isError: true, timestamp: 7 }
  const hidden = renderWithBlocks([...msgs, compressCall, compressOk], blocks)
  ok(!JSON.stringify(hidden.messages).includes('context_compress'), 'J75 成功的压缩调用与结果在请求视图中隐藏')
  const visible = renderWithBlocks([...msgs, { role: 'assistant', content: [{ type: 'toolCall', id: 'cc2', name: 'context_compress', arguments: {} }], timestamp: 5 }, compressErr], blocks)
  ok(JSON.stringify(visible.messages).includes('context_compress') && JSON.stringify(visible.messages).includes('被拒绝'), 'J76 失败的压缩调用与错误保持可见，模型可纠正')
}

{
  const big = 'r'.repeat(400)
  const ms = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'old reply ' + big }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'second ' + big }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'second reply ' + big }], timestamp: 4 },
    { role: 'user', content: [{ type: 'text', text: 'tail question' }], timestamp: 5 },
    { role: 'assistant', content: [{ type: 'text', text: 'tail reply' }], timestamp: 6 },
  ]
  const rs = assignMessageRefs(ms)
  const eids = ms.map((_m, i) => 'e' + i)
  const cs = normalizeGuardSettings({ semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000, protectedTools: [], protectedLatestTools: [], protectedUserPatterns: [], preserveRecentTools: [], keepRecentTurns: 2 })
  const success = planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[2], endRef: rs[3], summary: '第二轮摘要：决定与错误', topic: '第二轮' }, settings: cs, protectedFrom: 4, now: 100 })
  ok(success.ok === true, 'J77 合法范围压缩成功')
  eq(success.block.tier, 1, 'J78 普通压缩生成 tier-1 块')
  eq(success.block.directMessageIds, [rs[2], rs[3]], 'J79 块记录 directMessageIds')
  eq(success.block.effectiveMessageIds, [rs[2], rs[3]], 'J80 tier-1 effectiveMessageIds 等于直接引用')
  eq(success.block.directEntryIds, ['e2', 'e3'], 'J81 块记录直接条目 id')
  ok(success.block.sourceRange.startRef === rs[2] && success.block.sourceRange.endRef === rs[3] && success.block.sourceRange.messageCount === 2, 'J82 块记录原文位置')
  ok(success.block.active === true && typeof success.block.createdAt === 'number' && success.block.id === 'b1', 'J83 块字段完整且 active')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[0], endRef: rs[1], summary: 'x' }, settings: cs, protectedFrom: 4 }).ok === false, 'J84 拒绝折叠首条 user')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[3], endRef: rs[2], summary: 'x' }, settings: cs, protectedFrom: 4 }).ok === false, 'J85 拒绝反向范围')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[4], endRef: rs[5], summary: 'x' }, settings: cs, protectedFrom: 4 }).ok === false, 'J86 拒绝折叠保护区/最后一条 user')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[2], endRef: rs[3], summary: 'x'.repeat(1000) }, settings: cs, protectedFrom: 4 }).ok === false, 'J87 拒绝过长摘要')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[2], endRef: rs[3], summary: 's' }, settings: { ...cs, semanticMinRangeChars: 5000 }, protectedFrom: 4 }).ok === false, 'J88 拒绝过短范围')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: 'm-missing', endRef: rs[3], summary: 's' }, settings: cs, protectedFrom: 4 }).ok === false, 'J89 拒绝不存在的引用')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [success.block], params: { startRef: rs[2], endRef: rs[3], summary: 's' }, settings: cs, protectedFrom: 4 }).ok === false, 'J90 拒绝重复折叠已覆盖消息')
  ok(planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [], params: { startRef: rs[2], endRef: rs[3], summary: 's' }, settings: { ...cs, protectedUserPatterns: ['second'] }, protectedFrom: 4 }).ok === false, 'J91 拒绝折叠受保护 user 内容')

  const tier2 = planCompressBlock({ messages: ms, refs: rs, entryIds: eids, blocks: [success.block], params: { blockIds: ['b1'], summary: '多代摘要' }, settings: cs, now: 101 })
  ok(tier2.ok === true, 'J92 blockIds 生成多代摘要')
  eq(tier2.block.tier, 2, 'J93 多代块 tier = 来源最大 tier + 1')
  eq(tier2.block.directBlockIds, ['b1'], 'J94 多代块记录 directBlockIds')
  eq(tier2.block.effectiveMessageIds, [rs[2], rs[3]], 'J95 多代块传递 effectiveMessageIds')
  ok(tier2.updates.some(block => block.id === 'b1' && block.active === false), 'J96 来源块被停用')
  ok(tier2.updates.some(block => block.id === 'b2' && block.active === true), 'J97 新多代块 active')

  const toolMs = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'w1', name: 'read', arguments: { path: 'a' } }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'w1', toolName: 'read', content: [{ type: 'text', text: 'result ' + big }], timestamp: 3 },
    { role: 'user', content: [{ type: 'text', text: 'tail' }], timestamp: 4 },
  ]
  const trs = assignMessageRefs(toolMs)
  const split = planCompressBlock({ messages: toolMs, refs: trs, entryIds: toolMs.map((_m, i) => 't' + i), blocks: [], params: { startRef: trs[2], endRef: trs[2], summary: 's' }, settings: cs, protectedFrom: 3 })
  ok(split.ok === false && split.error.includes('配对'), 'J98 拒绝拆分工具调用与结果配对')


  const cand = buildFoldCandidates(ms, { settings: cs, refs: rs, protectedFrom: 4, blocks: [] })
  ok(cand.totalFoldableTokens > 0 && cand.candidates.length >= 1, 'J99 增长门控候选区间可生成')
  ok(cand.candidates.every(candidate => candidate.startRef !== rs[0]), 'J100 候选不包含首条 user')
  const nudge = renderNudgeText(cand.candidates)
  ok(nudge.includes(cand.candidates[0].startRef) && nudge.includes('tokens') && nudge.includes('context_compress'), 'J101 提醒含候选引用/尺寸/工具名')
  ok(!nudge.includes('已用') && !nudge.includes('窗口占用') && !nudge.includes('填充'), 'J102 提醒不含窗口填充百分比')

  const searchItems = [
    { ref: 'm00000001', entryId: 'e1', role: 'assistant', text: 'exact error SECRET-VALUE at line 42', folded: true },
    { ref: 'm00000002', entryId: 'e2', role: 'user', text: 'normal question', folded: false },
  ]
  const found = searchContextItems(searchItems, 'SECRET-VALUE', 8)
  ok(found.length === 1 && found[0].ref === 'm00000001' && found[0].snippet.includes('SECRET-VALUE') && found[0].folded === true, 'J103 折叠区检索返回引用/片段/folded')
  eq(searchContextItems(searchItems, 'm00000002', 8)[0].entryId, 'e2', 'J104 可按消息引用检索')
  const restored = formatRestoreItems(searchItems, { maxChars: 1000 })
  ok(restored.text.includes('SECRET-VALUE') && restored.truncated === false, 'J105 恢复原文包含原始细节')
  const truncated = formatRestoreItems(Array.from({ length: 50 }, (_v, i) => ({ ref: 'm' + i, role: 'assistant', text: 'x'.repeat(100) })), { maxChars: 1000 })
  ok(truncated.truncated === true && truncated.text.includes('truncated at 1000'), 'J106 恢复超过上限时诚实标注截断')
  ok(messageDisplayText({ role: 'assistant', content: [{ type: 'thinking', thinking: 'why' }, { type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'x' } }] }).includes('[thinking]'), 'J107 消息文本展示含 thinking/toolCall')
}


/* ═══════════════════════════════════════ K. 0.78.0 真扩展接线与 pi 原生压缩复现 */

section('K. 0.78.0 扩展接线：哲学 / 工具 / 用量 / 压缩器所有权 / 归档')

if (extensionModule !== null) {
  const settingsPath = guardFile
  const baseSettings = {
    enabled: true, semanticFold: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20,
    keepRecentImagesPerTurn: 2, archiveToolResultChars: 100, archivePreviewChars: 200,
    semanticGrowthTokens: 1000, semanticMinFoldTokens: 1000, semanticLowerBoundRatio: 0,
    semanticNudgeRegateTokens: 500, semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000,
    protectedTools: [], protectedLatestTools: [], preserveRecentTools: [], protectedUserPatterns: [],
  }
  const writeSettings = value => fs.writeFileSync(settingsPath, JSON.stringify(value), 'utf8')
  writeSettings(baseSettings)
  const h = {}
  const tools = {}
  const commands = []
  const appended = []
  const fakePi = {
    on: (name, fn) => { h[name] = fn },
    registerCommand: (name, options) => { commands.push({ name, options }) },
    registerTool: tool => { tools[tool.name] = tool },
    appendEntry: (type, data) => { appended.push({ type, data }) },
  }
  extensionModule.default(fakePi)
  ok(typeof h.context === 'function' && typeof h.tool_result === 'function' && typeof h.message_end === 'function', 'K1 注册 context/tool_result/message_end')
  ok(typeof h.session_before_compact === 'function', 'K2 注册 session_before_compact')
  ok(tools.context_compress && tools.context_search && tools.context_restore, 'K3 语义折叠三个工具已注册')
  ok(commands.some(item => item.name === extensionModule.GUARD_COMMAND), 'K4 注册 /superpi-context 命令')

  const opts = { sections: {} }
  await h.before_agent_start({ systemPrompt: 'sys', systemPromptOptions: opts }, {})
  ok(typeof opts.sections[PHILOSOPHY_SECTION_NAME] === 'string' && opts.sections[PHILOSOPHY_SECTION_NAME].includes('唯一判据'), 'K5 before_agent_start 注入静态压缩哲学')

  eq(await h.session_before_compact({ reason: 'threshold' }), { cancel: true }, 'K6 阈值压缩在 guard 启用时被取消')
  eq(await h.session_before_compact({ reason: 'manual' }), undefined, 'K7 手动 /compact 放行')
  eq(await h.session_before_compact({ reason: 'overflow' }), undefined, 'K8 overflow 兜底压缩放行')
  writeSettings({ ...baseSettings, enabled: false, extraPadding: 'x'.repeat(50) })
  eq(await h.session_before_compact({ reason: 'threshold' }), undefined, 'K9 guard 停用时阈值压缩放行')
  writeSettings(baseSettings)
  // 重新读设置缓存（内容长度与停用版本不同，mtime/size 会刷新）。
  await h.before_agent_start({ systemPrompt: 'sys', systemPromptOptions: { sections: {} } }, {})

  const ctxSession = sessionId => ({ sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } })
  const textResult = await h.tool_result({
    toolName: 'read', toolCallId: 'r1', content: [{ type: 'text', text: 'ARCHIVE-TEXT-' + 'z'.repeat(300) }],
  }, ctxSession('sess-k'))
  ok(textResult !== null && Array.isArray(textResult.content) && textResult.content[0].text.includes('tool output archived'), 'K10 tool_result 超阈值文本被归档占位')
  const kSha = /sha256: ([0-9a-f]{64})/.exec(textResult.content[0].text)?.[1]
  ok(typeof kSha === 'string' && fs.existsSync(path.join(resolveContextStoreDir({ sessionId: 'sess-k', env, home: tmp }), kSha + '.txt')), 'K11 文本归档文件落盘且含原文')

  const imgBlock = { type: 'image', mimeType: 'image/png', data: Buffer.from('IMG-KEEP').toString('base64') }
  const imgResult = await h.tool_result({
    toolName: 'read', toolCallId: 'r2', input: { path: 'shot.png' },
    content: [imgBlock, { ...imgBlock }, { ...imgBlock }],
  }, ctxSession('sess-k'))
  ok(imgResult !== null && JSON.stringify(imgResult.content).includes('image omitted'), 'K12 超累计限额图片被替换为占位')
  ok(JSON.stringify(imgResult.content).includes('archive=') && fs.existsSync(path.join(resolveContextStoreDir({ sessionId: 'sess-k', env, home: tmp }))), 'K13 被替换图片写时归档')
  ok(JSON.stringify(imgResult.content).includes('shot.png'), 'K14 图片占位保留原路径')

  const model = { provider: 'p', id: 'm', contextWindow: 100000, maxTokens: 2000 }
  await h.context({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 }] }, { model, sessionManager: { getSessionId: () => 'sess-k', getBranch: () => [] } })
  await h.message_end({ message: { role: 'assistant', stopReason: 'stop', usage: { input: 1000, output: 50, cacheRead: 500, cacheWrite: 0, totalTokens: 1550, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } }, { model, sessionManager: { getSessionId: () => 'sess-k' } })
  const usageSamples = readUsageSamplesSync({ env, home: tmp, limit: 20 })
  ok(usageSamples.length >= 1 && usageSamples.at(-1).promptTokens === 1500, 'K15 message_end 记录真实 usage 样本')
  ok(usageSamples.at(-1).modelKey === 'p/m', 'K16 usage 样本按 provider/id 归组')

  let commandText = ''
  const command = commands.find(item => item.name === extensionModule.GUARD_COMMAND)
  await command.options.handler('--full', { model, ui: { editor: async (_title, text) => { commandText = text } }, sessionManager: { getSessionId: () => 'sess-k', getBranch: () => [] } })
  for (const phrase of ['真实用量', '校准：', '未命中归因', '分阶段释放', '摘要块']) {
    ok(commandText.includes(phrase), 'K17 /superpi-context 报告包含：' + phrase)
  }
}

/* ═══════════════════════════════════════ L. 0.78.0 复现与渲染（pi SessionManager / 块 / 增长门控） */

section('L. 0.78.0 原生压缩复现、块渲染与增长门控')

if (extensionModule !== null && pi.packageDir) {
  const sdk = await import(pathToFileURL(path.join(pi.packageDir, 'dist', 'index.js')).href)
  const compaction = await import(pathToFileURL(path.join(pi.packageDir, 'dist', 'core', 'compaction', 'index.js')).href)
  const sm = sdk.SessionManager.inMemory(process.cwd())
  sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 })
  for (let i = 0; i < 10; i += 1) sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(2000) }], timestamp: 10 + i })
  const aId = sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: 'openai-completions', provider: 'p', model: 'm',
    usage: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop', timestamp: 2 })
  sm.appendContextEdit(aId, { content: [{ type: 'text', text: 'ok' }] })
  const projection = sm.buildSessionProjection()
  const branch = sm.getBranch()
  const usageEstimate = compaction.estimateContextTokens(projection.messages)
  const projectedEstimate = compaction.estimateProjectedContextTokens(projection, branch)
  ok(projectedEstimate.lastUsageIndex === null && projectedEstimate.tokens > 3000, 'L1 存在 context_edit 时 pi 放弃真实 usage，改用投影原始估算')
  ok(usageEstimate.lastUsageIndex !== null && usageEstimate.usageTokens === 1010, 'L2 无 context_edit 失效时真实 usage 可用')
  ok(compaction.shouldCompact(projectedEstimate.tokens, 20000, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1000 }) === true, 'L3 原始投影估算会触发原生阈值压缩')
  ok(compaction.shouldCompact(usageEstimate.tokens, 20000, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1000 }) === false, 'L4 真实 usage 不会触发同一阈值')
}

if (extensionModule !== null) {
  const settingsPath = guardFile
  const baseSettings = {
    enabled: true, semanticFold: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20,
    archiveToolResultChars: 0, semanticGrowthTokens: 1000, semanticMinFoldTokens: 1000, semanticLowerBoundRatio: 0,
    semanticNudgeRegateTokens: 500, semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000,
    protectedTools: [], protectedLatestTools: [], preserveRecentTools: [], protectedUserPatterns: [],
  }
  fs.writeFileSync(settingsPath, JSON.stringify(baseSettings), 'utf8')
  const h = {}
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {}, registerTool: () => {}, appendEntry: () => {} })
  const model = { provider: 'p', id: 'm', contextWindow: 100000, maxTokens: 2000 }
  const big = 'b'.repeat(3000)
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer ' + big }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'second' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer2 ' + big }], timestamp: 4 },
    { role: 'user', content: [{ type: 'text', text: 'third' }], timestamp: 5 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer3 ' + big }], timestamp: 6 },
    { role: 'user', content: [{ type: 'text', text: 'fourth' }], timestamp: 7 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer4 ' + big }], timestamp: 8 },
    { role: 'user', content: [{ type: 'text', text: 'tail' }], timestamp: 9 },
    { role: 'assistant', content: [{ type: 'text', text: 'tail answer' }], timestamp: 10 },
  ]
  const refs = assignMessageRefs(messages)
  const blockOutcome = planCompressBlock({
    messages, refs, entryIds: messages.map((_m, i) => 'k' + i), blocks: [],
    params: { startRef: refs[2], endRef: refs[3], summary: '摘要：第二轮决定与错误', topic: '第二轮' },
    settings: baseSettings, protectedFrom: 6, now: 50,
  })
  ok(blockOutcome.ok === true, 'L5 测试用块构造成功')
  const branch = [{ type: 'custom', customType: CONTEXT_BLOCK_ENTRY_TYPE, id: 'be1', data: { action: 'upsert', block: blockOutcome.block } }]
  const ctx = { model, sessionManager: { getSessionId: () => 'sess-l1', getBranch: () => branch } }
  const out = await h.context({ messages }, ctx)
  ok(out !== null && Array.isArray(out.messages), 'L6 带摘要块的 context 返回新消息')
  ok(out.messages[0].customType === CONTEXT_BLOCK_ENTRY_TYPE && JSON.stringify(out.messages[0]).includes('摘要：第二轮决定与错误'), 'L7 摘要块放在请求前部')
  ok(!JSON.stringify(out.messages).includes('answer2 ' + big.slice(0, 100)), 'L8 被覆盖原文从请求视图移除')
  ok(JSON.stringify(out.messages).includes('tail answer'), 'L9 近期原文尾巴保持原样')

  await h.context({ messages: messages.slice(0, 4) }, ctx)
  const nudgeOut = await h.context({ messages }, ctx)
  ok(nudgeOut !== null && nudgeOut.messages.at(-1)?.customType === 'superpi-context-nudge', 'L10 满足增长门控时注入瞬态提醒')
  ok(JSON.stringify(nudgeOut.messages.at(-1)).includes('context_compress') && !JSON.stringify(nudgeOut.messages.at(-1)).includes('填充'), 'L11 提醒含工具名且不含填充百分比')
  const again = await h.context({ messages }, ctx)
  ok(again === undefined || !JSON.stringify(again.messages).includes('superpi-context-nudge'), 'L12 无新增长时不重复注入提醒')
}

/* ═══════════════════════════════════════ M. 0.79.0 P2：三层配置 / 提示 packs / 诊断 / 标签 */

section('M. 0.79.0 P2：三层配置、提示 packs、折叠经济学与消息标签')

{
  eq(DEFAULT_GUARD_SETTINGS.messageRefLabels, false, 'M1 消息标签默认关闭（避免额外 token 与前缀变化）')
  const defaults = normalizeGuardSettings(undefined)
  eq(defaults.providers, {}, 'M2 providers 默认空')
  eq(defaults.models, {}, 'M3 models 默认空')
  eq(defaults.promptPacks, {}, 'M4 promptPacks 默认空')
  eq(defaults.promptPack, '', 'M5 promptPack 默认空串')

  const ov = normalizeGuardOverride({ targetRatio: 0.7, protectedTools: [], philosophy: false, messageRefLabels: true, unknown: 1, keepRecentTurns: 'bad', enabled: true })
  eq(Object.keys(ov).sort(), ['enabled', 'messageRefLabels', 'philosophy', 'protectedTools', 'targetRatio'], 'M6 覆盖对象只保留显式且类型合法的字段（空数组/布尔可覆盖）')
  eq(ov.protectedTools, [], 'M6b 显式空数组可覆盖')
  eq(ov.philosophy, false, 'M6c 显式 false 可覆盖')
  eq(normalizeGuardOverride(null), {}, 'M7 非对象覆盖忽略')
  const packs = { base: { philosophy: 'PACK-PHIL', hygiene: 'PACK-HYG', nudge: 'PACK-NUDGE' }, bad: { philosophy: '   ' }, empty: {} }
  const np = normalizePromptPacks(packs)
  eq(Object.keys(np), ['base'], 'M8 promptPacks 过滤空文本/空 pack')
  eq(np.base.hygiene, 'PACK-HYG', 'M9 promptPacks 保留有效字段')
  eq(normalizePromptPacks(np), np, 'M10 promptPacks 归一化幂等')

  const raw = {
    targetRatio: 0.5,
    protectedTools: ['ask_user'],
    philosophy: true,
    promptPack: 'base',
    promptPacks: {
      base: { philosophy: 'BASE-PHIL' },
      prov: { philosophy: 'PROV-PHIL', hygiene: 'PROV-HYG' },
      mod: { nudge: 'MODEL-NUDGE' },
    },
    providers: {
      p: { targetRatio: 0.6, preserveRecentTools: ['read'], promptPack: 'prov' },
      off: { enabled: false, protectedTools: [] },
    },
    models: {
      'p/m': { targetRatio: 0.7, protectedTools: ['task_progress'], promptPack: 'mod' },
      bare: { keepRecentTurns: 3 },
    },
  }
  const rm = resolveGuardSettingsForModelWithLayers(raw, { provider: 'p', id: 'm' })
  eq(rm.settings.targetRatio, 0.7, 'M11 model 层覆盖 provider/global')
  eq(rm.settings.protectedTools, ['task_progress'], 'M12 数组覆盖是整体替换（不合并 global）')
  eq(rm.settings.preserveRecentTools, ['read'], 'M13 provider 的数组覆盖在 model 未覆盖时生效')
  eq(rm.settings.promptPack, 'mod', 'M14 promptPack 按全局→provider→model 选择')
  eq(rm.layers.providerMatched, true, 'M15 命中 provider 层记录')
  eq(rm.layers.modelMatchedBy, 'p/m', 'M16 优先按 provider/id 命中 model 层')
  eq(rm.layers.applied, ['global', 'provider', 'model'], 'M17 三层命中顺序一致')

  const rb = resolveGuardSettingsForModelWithLayers(raw, { provider: 'p', id: 'bare' })
  eq(rb.settings.keepRecentTurns, 3, 'M19 model 键支持裸 id 回退')
  eq(rb.settings.targetRatio, 0.6, 'M20 裸 id 模型仍继承 provider 的 targetRatio')
  eq(rb.settings.promptPack, 'prov', 'M21 裸 id 模型继承 provider promptPack')
  eq(rb.layers.modelMatchedBy, 'bare', 'M22 记录裸 id 命中')

  const rq = resolveGuardSettingsForModelWithLayers(raw, { provider: 'q', id: 'm' })
  eq(rq.settings.targetRatio, 0.5, 'M23 未命中 provider/model 时回退全局')
  eq(rq.settings.protectedTools, ['ask_user'], 'M24 未命中时保留全局保护工具')
  eq(rq.settings.promptPack, 'base', 'M25 未命中时用全局 promptPack')
  eq(rq.layers.providerMatched, false, 'M26 未命中 provider 记录为 false')
  eq(resolveGuardSettingsForModelWithLayers(raw, null).settings.targetRatio, 0.5, 'M27 无模型上下文回退全局')

  const roff = resolveGuardSettingsForModelWithLayers(raw, { provider: 'off', id: 'x' })
  eq(roff.settings.enabled, false, 'M28 provider 层可停用（包括空数组覆盖）')
  eq(roff.settings.protectedTools, [], 'M29 provider 空数组显式清空全局保护列表')
  eq(normalizeGuardSettings(resolveGuardSettingsForModel(raw, { provider: 'p', id: 'm' })), resolveGuardSettingsForModel(raw, { provider: 'p', id: 'm' }), 'M30 合并结果仍可幂等归一化')

  eq(resolvePromptPackText(rq.settings, 'philosophy'), 'BASE-PHIL', 'M31 prompt pack 文本解析')
  eq(resolvePromptPackText(rq.settings, 'hygiene'), '', 'M32 pack 缺段返回空（由默认文本回退）')
  eq(renderPhilosophyBlock(rq.settings), 'BASE-PHIL', 'M33 压缩哲学使用 pack 覆盖')
  eq(renderHygieneBlock(rq.settings), DEFAULT_HYGIENE_TEXT, 'M34 hygiene 缺段回退默认文本')
  const rp = resolveGuardSettingsForModelWithLayers(raw, { provider: 'p', id: 'bare' }).settings
  eq(renderPhilosophyBlock(rp), 'PROV-PHIL', 'M35 provider pack 覆盖 philosophy')
  eq(renderHygieneBlock(rp), 'PROV-HYG', 'M36 provider pack 覆盖 hygiene')
  const rmod = rm.settings
  eq(resolvePromptPackText(rmod, 'philosophy'), '', 'M37 model pack 缺段不继承 provider pack（pack 选择是单值）')
  eq(renderPhilosophyBlock(rmod), DEFAULT_PHILOSOPHY_TEXT, 'M38 缺段回退默认 philosophy')
  const nudgePack = renderNudgeText([{ startRef: 'm00001', endRef: 'm00002', tokens: 100, messageCount: 2, composition: {} }], { instructions: resolvePromptPackText(rmod, 'nudge') })
  ok(nudgePack.includes('MODEL-NUDGE'), 'M39 nudge 使用 pack 指令')
  const missingPack = resolveGuardSettingsForModel({ promptPack: 'missing', promptPacks: { other: { philosophy: 'X' } } }, null).settings
  eq(renderPhilosophyBlock(missingPack), DEFAULT_PHILOSOPHY_TEXT, 'M40 缺失 pack 名回退默认')
}


{
  const samples = [
    { trimmed: true, estimatedBefore: 10000, estimatedAfter: 4000, releasedTokens: 6000, attribution: 'trim-repay', missTokens: 500, cacheRead: 5000, promptTokens: 6000, stages: { images: 1, toolFold: 3, replies: 2 } },
    { trimmed: false, estimatedBefore: 4000, estimatedAfter: 4000, releasedTokens: 0, attribution: 'new-content', missTokens: 500, cacheRead: 4500, promptTokens: 5000, stages: {} },
  ]
  const eco = summarizeFoldEconomics(samples)
  eq(eco.samples, 2, 'M41 折叠经济学统计样本数')
  eq(eco.trimmedRequests, 1, 'M42 统计裁剪请求数')
  eq(eco.untrimmedRequests, 1, 'M43 统计未裁剪请求数')
  eq(eco.releasedTokens, 6000, 'M44 累计估算释放量')
  eq(eco.trimRepayTokens, 500, 'M45 裁剪重付成本')
  eq(eco.netEstimatedSaved, 5500, 'M46 净估算节省 = 释放 − 重付')
  eq(eco.averageReductionRatio, 0.6, 'M47 平均降幅 60%')
  eq(eco.trimmedCacheHitRate, 0.8333, 'M48 裁剪样本缓存命中率')
  eq(eco.untrimmedCacheHitRate, 0.9, 'M49 未裁剪样本缓存命中率')
  eq(eco.stages.toolFold, 3, 'M50 分阶段计数聚合')
  eq(summarizeFoldEconomics([]).trimmedCacheHitRate, null, 'M51 无样本命中率不编造')

  const modelKey = 'provider/model'
  const rec = computeUsageRecord({
    snapshot: { window: 100000, estimatedBefore: 9000, estimatedAfter: 6000, rawAfter: 6000, reservedOverhead: 1000, outputReserve: 0,
      trimmed: true, assemblyFingerprint: { systemPrompt: 'a', tools: 'b' }, sessionId: 's', modelKey, stages: { toolFold: 2 }, droppedTurns: 1 },
    usage: { input: 1000, cacheRead: 4000, cacheWrite: 1000, output: 50, totalTokens: 6050 },
    previous: null, model: { provider: 'provider', id: 'model' }, modelKey, sessionId: 's', now: Date.parse('2026-01-01T00:00:05.000Z'),
  })
  eq(rec.releasedTokens, 3000, 'M52 样本记录 releasedTokens')
  eq(rec.stages.toolFold, 2, 'M53 样本记录裁剪阶段计数')
  eq(rec.droppedTurns, 1, 'M54 样本记录丢弃轮数')
  const reportM = summarizeUsageLog([rec], { modelKey, limit: 20 })
  ok(reportM.economics && reportM.economics.releasedTokens === 3000, 'M55 summarizeUsageLog 携带折叠经济学')
}

{
  const msgs = Array.from({ length: 100 }, (_value, i) => ({ role: 'user', content: [{ type: 'text', text: 'msg ' + String(i) }], timestamp: i + 1 }))
  const labels = assignMessageLabels(msgs)
  eq(labels[0], 'm00001', 'M56 消息标签从 m00001 开始')
  eq(labels[99], 'm00100', 'M57 消息标签补零到 5 位')
  eq(labels.length, 100, 'M58 每条消息都有标签')
  const overhead = measureMessageLabelOverhead(msgs, normalizeGuardSettings({ charsPerToken: 3 }))
  eq(overhead.messages, 100, 'M59 标签开销统计消息数')
  eq(overhead.charsAdded, 900, 'M60 每条消息固定 +9 字符（[m00001] + 空格）')
  eq(overhead.tokensAdded, 300, 'M61 标签开销换算 tokens（100 条 ≈ 300 tokens/请求）')

  const thinkingAssistant = { role: 'assistant', content: [{ type: 'thinking', thinking: 'why' }, { type: 'text', text: 'answer' }], timestamp: 2 }
  const prefixed = prefixedMessageWithLabel(thinkingAssistant, 'm00002')
  eq(prefixed.content[0].type, 'thinking', 'M62 标签不插入到 thinking 之前（保持前缀约束）')
  eq(prefixed.content[1].text, '[m00002] answer', 'M63 标签加在正文前')
  eq(prefixedMessageWithLabel({ role: 'user', content: 'hello' }, 'm00003').content, '[m00003] hello', 'M64 字符串内容同样加标签')
  const imageResult = prefixedMessageWithLabel({ role: 'toolResult', content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }, 'm00004')
  ok(Array.isArray(imageResult.content) && imageResult.content[0].text.startsWith('[m00004]') && imageResult.content[1].type === 'image', 'M65 图片结果前插入文本标签且不破坏图片块')
  const refs = assignMessageRefs(msgs)
  eq(resolveMessageInputRef('m00002', refs, labels), refs[1], 'M66 标签可解析为规范哈希引用')
  eq(resolveMessageInputRef('[m00002]', refs, labels), refs[1], 'M67 带方括号标签也可解析')
  eq(resolveMessageInputRef(refs[1], refs, labels), refs[1], 'M68 原哈希引用继续可用')
  eq(resolveMessageInputRef('m-unknown', refs, labels), '', 'M69 未知引用返回空')
  const nudgeLabeled = renderNudgeText([{ startRef: refs[0], endRef: refs[1], tokens: 10, messageCount: 2, composition: {} }], { labels: new Map([[refs[0], 'm00001'], [refs[1], 'm00002']]) })
  ok(nudgeLabeled.includes('m00001..m00002') && !nudgeLabeled.includes(refs[0]), 'M70 提醒候选在开启标签时显示 mNNNNN')
}


if (extensionModule !== null) {
  const settingsPath = guardFile
  const large = 'T'.repeat(400)
  const baseP2 = {
    enabled: true, semanticFold: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20,
    archiveToolResultChars: 0, semanticGrowthTokens: 1000000, semanticMinFoldTokens: 1000000, semanticLowerBoundRatio: 1,
    semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000,
    protectedTools: ['ask_user'], protectedLatestTools: ['task_progress'], protectedUserPatterns: ['KEEP'], preserveRecentTools: ['read'], preserveRecentToolMessages: 4,
    promptPack: 'base', promptPacks: { base: { philosophy: 'BASE-PHIL' }, prov: { philosophy: 'PROV-PHIL', hygiene: 'PROV-HYG' }, mod: { nudge: 'MOD-NUDGE' } },
    providers: { p: { targetRatio: 0.6, promptPack: 'prov', protectedTools: ['provider_tool'] } },
    models: { 'p/m': { targetRatio: 0.7, protectedTools: ['model_tool'], promptPack: 'mod' } },
    messageRefLabels: false,
  }
  fs.writeFileSync(settingsPath, JSON.stringify(baseP2), 'utf8')
  const h = {}
  const commands = []
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: (name, options) => { commands.push({ name, options }) }, registerTool: () => {}, appendEntry: () => {} })

  const mOpts = { sections: {} }
  await h.before_agent_start({ systemPrompt: 'sys', systemPromptOptions: mOpts }, { model: { provider: 'p', id: 'm' } })
  ok(mOpts.sections[PHILOSOPHY_SECTION_NAME] === DEFAULT_PHILOSOPHY_TEXT, 'M71 model pack 缺 philosophy 段回退默认')
  eq(mOpts.sections[HYGIENE_SECTION_NAME], DEFAULT_HYGIENE_TEXT, 'M72 缺 hygiene 段回退默认卫生文本')
  const provOpts = { sections: {} }
  await h.before_agent_start({ systemPrompt: 'sys', systemPromptOptions: provOpts }, { model: { provider: 'p', id: 'other' } })
  ok(provOpts.sections[PHILOSOPHY_SECTION_NAME] === 'PROV-PHIL' && provOpts.sections[HYGIENE_SECTION_NAME] === 'PROV-HYG', 'M73 provider pack 同时覆盖 philosophy 与 hygiene')
  const globalOpts = { sections: {} }
  await h.before_agent_start({ systemPrompt: 'sys', systemPromptOptions: globalOpts }, { model: { provider: 'q', id: 'x' } })
  eq(globalOpts.sections[PHILOSOPHY_SECTION_NAME], 'BASE-PHIL', 'M74 未命中 provider/model 时使用全局 pack')

  const u = text => ({ role: 'user', content: [{ type: 'text', text }], timestamp: Math.random() })
  const a = text => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: Math.random() })
  const messages = [
    u('goal'),
    a('answer1 ' + large),
    u('second'),
    a('answer2 ' + large),
    u('third'),
    a('answer3 ' + large),
    u('fourth'),
    a('answer4 ' + large),
    u('KEEP constraint'),
    a('answer5 ' + large),
    u('tail'),
    a('tail answer'),
  ]
  const refs = assignMessageRefs(messages)
  const blockOutcome = planCompressBlock({
    messages, refs, entryIds: messages.map((_m, i) => 'm' + i), blocks: [],
    params: { startRef: refs[2], endRef: refs[3], summary: '摘要：第二段决定', topic: '第二段' },
    settings: baseP2, protectedFrom: 8, now: 20,
  })
  ok(blockOutcome.ok === true, 'M75 诊断测试块构造成功')
  const branch = [{ type: 'custom', customType: CONTEXT_BLOCK_ENTRY_TYPE, id: 'c1', data: { action: 'upsert', block: blockOutcome.block } }]
  const projection = { entries: messages.map((message, index) => ({ sourceEntry: { id: 'e' + index, type: 'message', message }, messages: [message] })) }
  const sessionManager = { getSessionId: () => 'sess-p2', getBranch: () => branch, buildSessionProjection: () => projection }
  const sample = {
    at: '2026-01-02T00:00:00.000Z', sessionId: 'sess-p2', modelKey: 'p/m', promptTokens: 6000, cacheRead: 4000, cacheWrite: 1000,
    input: 1000, output: 50, estimatedAfter: 4000, estimatedBefore: 10000, rawAfter: 5000, trimmed: true,
    assemblyFingerprint: { systemPrompt: 'a', tools: 'b' }, cacheHitRate: 0.6667, missTokens: 2000, attribution: 'trim-repay',
    releasedTokens: 6000, stages: { toolFold: 2, replies: 1 }, droppedTurns: 0,
  }
  appendUsageSampleSync(sample, { env, home: tmp })
  let reportText = ''
  const command = commands.find(item => item.name === extensionModule.GUARD_COMMAND)
  await command.options.handler('', {
    model: { provider: 'p', id: 'm', contextWindow: 100000, maxTokens: 2000 },
    sessionManager,
    ui: { editor: async (_title, text) => { reportText = text } },
  })
  for (const phrase of ['生效配置：', 'promptPack=mod', '块列表', '第二段', '可折叠区间', '保护项：', 'protectedTools=[model_tool]', 'protectedUserPatterns=[KEEP]', '折叠经济学：', '累计估算释放', '消息标签：关闭']) {
    ok(reportText.includes(phrase), 'M76 命令报告包含：' + phrase)
  }
  ok(reportText.includes('b1') && reportText.includes('tier-1') && reportText.includes('active'), 'M77 块列表含 id/tier/active')
  ok(reportText.includes('full ') && reportText.includes('preserve '), 'M78 保护项输出 full/preserve 计数')
  ok(reportText.includes('裁剪 1 次') && reportText.includes('净估算节省'), 'M79 折叠经济学输出裁剪次数与净节省')
}

if (extensionModule !== null) {
  const settingsPath = guardFile
  fs.writeFileSync(settingsPath, JSON.stringify({
    enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, semanticFold: false,
    messageRefLabels: true, protectedTools: [], protectedLatestTools: [], preserveRecentTools: [],
  }), 'utf8')
  const h = {}
  const appended = []
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {}, registerTool: () => {}, appendEntry: (type, data) => appended.push({ type, data }) })
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'why' }, { type: 'text', text: 'answer' }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'second' }], timestamp: 3 },
  ]
  const out = await h.context({ messages }, { model: { contextWindow: 1000000, maxTokens: 1000 }, sessionManager: { getSessionId: () => 'sess-labels', getBranch: () => [] } })
  ok(out !== null && Array.isArray(out.messages) && out.messages.length === 3, 'M80 开启标签后上下文仍返回完整消息')
  eq(out.messages[0].content[0].text, '[m00001] first', 'M81 第一条消息带 m00001 标签')
  eq(out.messages[1].content[0].type, 'thinking', 'M82 助手消息的 thinking 仍在最前')
  eq(out.messages[1].content[1].text, '[m00002] answer', 'M83 助手正文带 m00002 标签')
  eq(out.messages[2].content[0].text, '[m00003] second', 'M84 第三条消息带 m00003 标签')
  ok(!Object.getOwnPropertySymbols(out.messages[0]).some(symbol => String(symbol).includes('superpiContextMessageLabel')), 'M85 返回消息已清理内部标签符号')
  fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, semanticFold: false, messageRefLabels: false, protectedTools: [], protectedLatestTools: [], preserveRecentTools: [] }), 'utf8')
  const h2 = {}
  extensionModule.default({ on: (name, fn) => { h2[name] = fn }, registerCommand: () => {}, registerTool: () => {}, appendEntry: () => {} })
  const plain = await h2.context({ messages }, { model: { contextWindow: 1000000, maxTokens: 1000 }, sessionManager: { getSessionId: () => 'sess-labels', getBranch: () => [] } })
  eq(plain, undefined, 'M86 关闭标签时小会话保持零改动（与 0.78 行为一致）')
}


if (extensionModule !== null) {
  const settingsPath = guardFile
  fs.writeFileSync(settingsPath, JSON.stringify({
    enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, semanticFold: true,
    semanticGrowthTokens: 1000, semanticMinFoldTokens: 1000, semanticLowerBoundRatio: 0, semanticNudgeRegateTokens: 500,
    semanticMinRangeChars: 100, archiveToolResultChars: 0, protectedTools: [], protectedLatestTools: [], preserveRecentTools: [],
    promptPack: 'nudgeb', promptPacks: { nudgeb: { nudge: 'CUSTOM-NUDGE-INSTRUCTION' } },
  }), 'utf8')
  const h = {}
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {}, registerTool: () => {}, appendEntry: () => {} })
  const big = 'n'.repeat(3000)
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'goal' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'a1 ' + big }], timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'u2' }], timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'a2 ' + big }], timestamp: 4 },
    { role: 'user', content: [{ type: 'text', text: 'u3' }], timestamp: 5 },
    { role: 'assistant', content: [{ type: 'text', text: 'a3 ' + big }], timestamp: 6 },
    { role: 'user', content: [{ type: 'text', text: 'u4' }], timestamp: 7 },
    { role: 'assistant', content: [{ type: 'text', text: 'a4 ' + big }], timestamp: 8 },
    { role: 'user', content: [{ type: 'text', text: 'tail' }], timestamp: 9 },
    { role: 'assistant', content: [{ type: 'text', text: 'tail answer' }], timestamp: 10 },
  ]
  const ctx = { model: { provider: 'p', id: 'm', contextWindow: 100000, maxTokens: 1000 }, sessionManager: { getSessionId: () => 'sess-nudge-pack', getBranch: () => [] } }
  await h.context({ messages: messages.slice(0, 4) }, ctx)
  const nudged = await h.context({ messages }, ctx)
  ok(nudged !== null && nudged.messages.at(-1)?.customType === 'superpi-context-nudge', 'M87 增长门控提醒仍触发')
  const nudgeText = JSON.stringify(nudged.messages.at(-1))
  ok(nudgeText.includes('CUSTOM-NUDGE-INSTRUCTION') && !nudgeText.includes('调用 context_compress({ startRef'), 'M88 提醒使用解析后的 prompt pack nudge 段')
  ok(nudgeText.includes('tokens') && nudgeText.includes('..'), 'M89 pack 覆盖指令时仍保留候选区间与尺寸')
}


if (extensionModule !== null) {
  const settingsPath = guardFile
  fs.writeFileSync(settingsPath, JSON.stringify({
    enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, semanticFold: true,
    messageRefLabels: true, archiveToolResultChars: 0, protectedTools: [], protectedLatestTools: [], preserveRecentTools: [],
  }), 'utf8')
  const h = {}
  extensionModule.default({ on: (name, fn) => { h[name] = fn }, registerCommand: () => {}, registerTool: () => {}, appendEntry: () => {} })
  const big = 'w'.repeat(1200)
  const turns = []
  for (let i = 0; i < 12; i += 1) {
    turns.push({ role: 'user', content: [{ type: 'text', text: 'u' + i }], timestamp: i * 2 + 1 })
    turns.push({ role: 'assistant', content: [{ type: 'text', text: 'reply' + i + ' ' + big }], timestamp: i * 2 + 2 })
  }
  const out = await h.context({ messages: turns }, { model: { contextWindow: 4000, maxTokens: 100 }, sessionManager: { getSessionId: () => 'sess-labels-trim', getBranch: () => [] } })
  ok(out !== null && Array.isArray(out.messages) && out.messages.length > 0, 'M90 标签开启时裁剪仍返回消息')
  const flat = JSON.stringify(out.messages)
  ok(flat.includes('[m00001]') && out.messages[0].content[0].text.startsWith('[m00001]'), 'M91 首条 user 标签在裁剪后保留')
  const assistantTexts = out.messages.filter(message => message.role === 'assistant').map(message => (message.content || []).filter(block => block.type === 'text').map(block => block.text).join(''))
  ok(assistantTexts.some(text => text.startsWith('[m')), 'M92 被折叠的助手消息仍携带原始标签')
}


/* ═════════════════════════════════════════════════════ 收尾 */

try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
if (previousGuardEnv === undefined) delete process.env.SUPERPI_CONTEXT_GUARD
else process.env.SUPERPI_CONTEXT_GUARD = previousGuardEnv

if (failed === 0) {
  console.log('')
  console.log('PASS (' + String(checks) + ' checks)')
  process.exit(0)
}
console.error('')
console.error('FAIL (' + String(failed) + '/' + String(checks) + ')')
process.exit(1)
