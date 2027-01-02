#!/usr/bin/env node
/**
 * Agent 设置（0.76.0）门禁：`src/agent-settings.mjs` 的纯函数、落盘 store 与 host 路由。
 *
 * 为什么需要它：
 *   面板的设置弹窗与模型配置页写的是 **pi 自己的** `settings.json` / `models.json`。
 *   写错一个字段、覆盖未知键、坏文件被当成 `{}` 覆盖掉 —— 都会直接毁掉用户在命令行里
 *   积累的配置。所以这里盯住四件事：
 *     ① 纯函数（校验 / 合并 / 模型覆盖）逐分支覆盖；
 *     ② 临时目录真实落盘：保留未知字段、原子写、坏文件 409 不覆盖、并发串行；
 *     ③ HTTP 面：GET /agent-settings、POST /agent-settings、POST /model-config；
 *     ④ 接线：index.js 的 SELF_FILES 与 apply 里真的创建并注入了 store。
 *
 * 跑法：node test/agent-settings.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
  const same = actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object'
    ? JSON.stringify(actual) === JSON.stringify(expected)
    : actual === expected
  ok(same, `${message} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

const mod = await import(pathToFileURL(path.join(root, 'src', 'agent-settings.mjs')).href)
const modelsMod = await import(pathToFileURL(path.join(root, 'extensions', 'superpi-models.mjs')).href)
const {
  AGENT_SETTINGS_DEFAULTS,
  HTTP_IDLE_TIMEOUT_OPTIONS,
  MAX_TOKEN_LIMIT,
  MIN_TOKEN_LIMIT,
  TRANSPORTS,
  CACHE_WARMING_MODES,
  THINKING_LEVELS,
  agentSettingsPaths,
  applyAgentSettingsPatch,
  applyModelThinkingLevel,
  applyModelTokenLimits,
  buildAgentSettingsView,
  createAgentSettingsStore,
  modelsConfigViewOf,
  readJsonObject,
  settingsViewOf,
  validateAgentSettingsPatch,
  validateModelConfigInput,
  writeJsonAtomic,
} = mod

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-agent-settings-'))
function freshDir(name) {
  const dir = path.join(tmp, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/* ═════════════════════════════════════════════════════ A. 路径与视图 */

section('A. 路径与视图')

eq(agentSettingsPaths('C:/agent'), { agentDir: 'C:/agent', settingsPath: path.join('C:/agent', 'settings.json'), modelsPath: path.join('C:/agent', 'models.json') }, '路径由 agentDir 推导')
eq(agentSettingsPaths('').settingsPath, '', '空 agentDir 不拼出相对路径')

const defaults = settingsViewOf({})
eq(defaults.hideThinkingBlock, AGENT_SETTINGS_DEFAULTS.hideThinkingBlock, '默认 hideThinkingBlock')
eq(defaults.transport, 'auto', '默认 transport = auto')
eq(defaults.cacheWarming, 'idle', '默认 cacheWarming = idle')
eq(defaults.httpIdleTimeoutMs, 1800000, '默认 httpIdleTimeoutMs = 30 分钟')
eq(defaults.httpIdleTimeoutExplicit, false, '未显式设置时 explicit = false')
eq(defaults.images, { autoResize: true, blockImages: false }, '默认 images')
eq(defaults.enableSkillCommands, true, '默认 enableSkillCommands')
eq(defaults.enabledModels, null, '默认 enabledModels = null（全部）')
eq(defaults.modelThinkingLevels, {}, '默认 modelThinkingLevels = {}')

const parsed = settingsViewOf({
  hideThinkingBlock: true,
  transport: 'websocket',
  cacheWarming: 'streaming',
  showCacheMissNotices: true,
  httpIdleTimeoutMs: 'disabled',
  images: { autoResize: false, blockImages: true },
  enableSkillCommands: false,
  enabledModels: ['doubi/m1', '', 42, 'openai/m2'],
  modelThinkingLevels: { 'doubi/m1': 'max' },
  unknownField: { keep: true },
})
eq(parsed.hideThinkingBlock, true, '读取 hideThinkingBlock')
eq(parsed.transport, 'websocket', '读取 transport')
eq(parsed.cacheWarming, 'streaming', '读取 cacheWarming')
eq(parsed.showCacheMissNotices, true, '读取 showCacheMissNotices')
eq(parsed.httpIdleTimeoutMs, 'disabled', '读取 httpIdleTimeoutMs = disabled')
eq(parsed.httpIdleTimeoutExplicit, true, '显式设置时 explicit = true')
eq(parsed.images, { autoResize: false, blockImages: true }, '读取 images')
eq(parsed.enableSkillCommands, false, '读取 enableSkillCommands')
eq(parsed.enabledModels, ['doubi/m1', 'openai/m2'], 'enabledModels 过滤非字符串项')
eq(parsed.modelThinkingLevels, { 'doubi/m1': 'max' }, '读取 modelThinkingLevels')

const invalidEnum = settingsViewOf({ transport: 'carrier-pigeon', cacheWarming: 'always' })
eq(invalidEnum.transport, 'auto', '非法 transport 回落默认')
eq(invalidEnum.cacheWarming, 'idle', '非法 cacheWarming 回落默认')

const modelsView = modelsConfigViewOf({
  providers: {
    doubi: {
      models: [
        { id: 'm1', contextWindow: 1000000, maxTokens: 384000 },
        { id: 'm2', contextWindow: 128000 },
      ],
    },
    openai: {
      modelOverrides: { 'gpt-4': { contextWindow: 64000, maxTokens: 8192 } },
    },
  },
})
eq(modelsView['doubi/m1'], { contextWindow: 1000000, maxTokens: 384000, source: 'model' }, 'models[] 的 token 配置进入视图')
eq(modelsView['doubi/m2'], { contextWindow: 128000, maxTokens: undefined, source: 'model' }, '缺省 maxTokens 为 undefined')
eq(modelsView['openai/gpt-4'], { contextWindow: 64000, maxTokens: 8192, source: 'override' }, 'modelOverrides 的 token 配置进入视图')

const overrideWins = modelsConfigViewOf({
  providers: {
    doubi: {
      models: [{ id: 'm1', contextWindow: 1000, maxTokens: 500 }],
      modelOverrides: { m1: { contextWindow: 2000 } },
    },
  },
})
eq(overrideWins['doubi/m1'].contextWindow, 2000, '同模型同时在 models 与 modelOverrides 时 override 优先')
eq(overrideWins['doubi/m1'].maxTokens, 500, 'override 没写的字段保留 models 的值')
eq(overrideWins['doubi/m1'].source, 'override', '来源标为 override')

const view = buildAgentSettingsView({ settingsDoc: {}, modelsDoc: {}, agentDir: 'C:/agent' })
ok(view.ok === true && view.settings !== undefined && view.models !== undefined && view.registry !== undefined, 'buildAgentSettingsView 结构完整')
eq(view.registry.transports, TRANSPORTS, 'registry.transports')
eq(view.registry.cacheWarmingModes, CACHE_WARMING_MODES, 'registry.cacheWarmingModes')
eq(view.registry.thinkingLevels, THINKING_LEVELS, 'registry.thinkingLevels')
eq(view.registry.httpIdleTimeouts, HTTP_IDLE_TIMEOUT_OPTIONS, 'registry.httpIdleTimeouts')
eq(view.filePath, path.join('C:/agent', 'settings.json'), '视图带 settings 路径')
eq(view.modelsPath, path.join('C:/agent', 'models.json'), '视图带 models 路径')

/* ═════════════════════════════════════════════════════ B. 补丁校验 */

section('B. validateAgentSettingsPatch / applyAgentSettingsPatch')

for (const [label, input] of [
  ['非对象', 'x'],
  ['数组', []],
  ['空补丁', {}],
  ['未知键', { foo: 1 }],
  ['hideThinkingBlock 非布尔', { hideThinkingBlock: 'yes' }],
  ['showCacheMissNotices 非布尔', { showCacheMissNotices: 1 }],
  ['enableSkillCommands 非布尔', { enableSkillCommands: 'true' }],
  ['transport 非法', { transport: 'udp' }],
  ['cacheWarming 非法', { cacheWarming: 'sometimes' }],
  ['httpIdleTimeoutMs 负数', { httpIdleTimeoutMs: -1 }],
  ['httpIdleTimeoutMs 小数', { httpIdleTimeoutMs: 1.5 }],
  ['httpIdleTimeoutMs 字符串', { httpIdleTimeoutMs: '5min' }],
  ['images 非对象', { images: true }],
  ['images 空对象', { images: {} }],
  ['images 未知键', { images: { flip: true } }],
  ['images 非布尔', { images: { autoResize: 1 } }],
  ['enabledModels 非数组', { enabledModels: 'doubi/m1' }],
  ['enabledModels 含空串', { enabledModels: [''] }],
  ['enabledModels 含重复', { enabledModels: ['a/b', 'a/b'] }],
  ['enabledModels 含非字符串', { enabledModels: [1] }],
]) {
  const result = validateAgentSettingsPatch(input)
  ok(result.ok === false && result.error !== '', '非法补丁被拒：' + label)
}
ok(validateAgentSettingsPatch({ enabledModels: 'x'.repeat(300) }).ok === false, 'enabledModels 项过长被拒')
ok(validateAgentSettingsPatch({ enabledModels: new Array(201).fill(0).map((_, i) => 'p/m' + i) }).ok === false, 'enabledModels 超过 200 项被拒')

const good = validateAgentSettingsPatch({
  hideThinkingBlock: true,
  transport: 'sse',
  cacheWarming: 'off',
  showCacheMissNotices: true,
  httpIdleTimeoutMs: 'disabled',
  images: { autoResize: false },
  enableSkillCommands: false,
  enabledModels: ['doubi/m1'],
})
ok(good.ok === true, '合法补丁通过')
eq(good.patch.hideThinkingBlock, true, '合法补丁 hideThinkingBlock')
eq(good.patch.transport, 'sse', '合法补丁 transport')
eq(good.patch.cacheWarming, 'off', '合法补丁 cacheWarming')
eq(good.patch.showCacheMissNotices, true, '合法补丁 showCacheMissNotices')
eq(good.patch.httpIdleTimeoutMs, 'disabled', '合法补丁 httpIdleTimeoutMs')
eq(good.patch.images, { autoResize: false }, '合法补丁 images')
eq(good.patch.enableSkillCommands, false, '合法补丁 enableSkillCommands')
eq(good.patch.enabledModels, ['doubi/m1'], '合法补丁 enabledModels')
ok(validateAgentSettingsPatch({ httpIdleTimeoutMs: 0 }).ok === true, 'httpIdleTimeoutMs = 0 合法（与 pi 的 disabled 同语义）')

const merged = applyAgentSettingsPatch({
  unknownTop: { keep: 1 },
  images: { custom: 'keep', autoResize: true },
  enabledModels: ['a/b'],
  transport: 'auto',
}, good.patch)
eq(merged.unknownTop, { keep: 1 }, '合并保留未知顶层字段')
eq(merged.images, { custom: 'keep', autoResize: false }, 'images 嵌套合并保留未知子键')
eq(merged.enabledModels, ['doubi/m1'], 'enabledModels 被替换')
eq(merged.transport, 'sse', 'transport 被替换')

const cleared = applyAgentSettingsPatch({ enabledModels: ['a/b'], other: 1 }, { enabledModels: null })
ok(Object.prototype.hasOwnProperty.call(cleared, 'enabledModels') === false, 'enabledModels = null 删除该键（= 全部启用）')
eq(cleared.other, 1, '删除 enabledModels 不动其它字段')

/* ═════════════════════════════════════════════════════ C. 模型配置 */

section('C. 模型配置校验与合并')

for (const [label, input] of [
  ['非对象', null],
  ['缺 provider', { id: 'm1', contextWindow: 100 }],
  ['缺 id', { provider: 'p', contextWindow: 100 }],
  ['无字段', { provider: 'p', id: 'm1' }],
  ['defaultThinkingLevel 非法', { provider: 'p', id: 'm1', defaultThinkingLevel: 'turbo' }],
  ['contextWindow 0', { provider: 'p', id: 'm1', contextWindow: 0 }],
  ['contextWindow 小数', { provider: 'p', id: 'm1', contextWindow: 1.5 }],
  ['contextWindow 超上限', { provider: 'p', id: 'm1', contextWindow: MAX_TOKEN_LIMIT + 1 }],
  ['maxTokens 字符串', { provider: 'p', id: 'm1', maxTokens: '100' }],
]) {
  ok(validateModelConfigInput(input).ok === false, '非法模型配置被拒：' + label)
}
const goodModel = validateModelConfigInput({ provider: 'p', id: 'm1', defaultThinkingLevel: 'max', contextWindow: 1000, maxTokens: 200 })
ok(goodModel.ok === true, '合法模型配置通过')
eq(goodModel.value, { provider: 'p', id: 'm1', defaultThinkingLevel: 'max', contextWindow: 1000, maxTokens: 200 }, '模型配置值')
ok(validateModelConfigInput({ provider: 'p', id: 'm1', defaultThinkingLevel: null }).ok === true, 'defaultThinkingLevel = null 合法（清除覆盖）')
ok(validateModelConfigInput({ provider: 'p', id: 'm1', contextWindow: MIN_TOKEN_LIMIT }).ok === true, '下限值合法')
ok(validateModelConfigInput({ provider: 'p', id: 'm1', contextWindow: MAX_TOKEN_LIMIT }).ok === true, '上限值合法')

const withLevel = applyModelThinkingLevel({ keep: 1 }, 'doubi', 'm1', 'high')
eq(withLevel.modelThinkingLevels, { 'doubi/m1': 'high' }, '写入 modelThinkingLevels["provider/id"]')
eq(withLevel.keep, 1, '写默认思考等级不动其它字段')
const withTwo = applyModelThinkingLevel(withLevel, 'openai', 'gpt-4', 'low')
eq(withTwo.modelThinkingLevels, { 'doubi/m1': 'high', 'openai/gpt-4': 'low' }, '追加第二个模型')
const removed = applyModelThinkingLevel(withTwo, 'doubi', 'm1', null)
eq(removed.modelThinkingLevels, { 'openai/gpt-4': 'low' }, 'null 删除该模型覆盖')
const removedAll = applyModelThinkingLevel(removed, 'openai', 'gpt-4', null)
ok(Object.prototype.hasOwnProperty.call(removedAll, 'modelThinkingLevels') === false, '清空后删除整张表（与 pi 的 removeModelThinkingLevel 一致）')

const customModels = { providers: { doubi: { name: 'Doubi', baseUrl: 'https://x', api: 'openai-completions', models: [{ id: 'm1', contextWindow: 100, maxTokens: 10, custom: 'keep' }] } } }
const updatedModels = applyModelTokenLimits(customModels, 'doubi', 'm1', { contextWindow: 2000, maxTokens: 300 })
eq(updatedModels.providers.doubi.models[0], { id: 'm1', contextWindow: 2000, maxTokens: 300, custom: 'keep' }, 'models[] 命中时直接更新并保留未知字段')
eq(updatedModels.providers.doubi.baseUrl, 'https://x', '不改 provider 其它字段')
eq(customModels.providers.doubi.models[0].contextWindow, 100, '纯函数不修改入参')

const builtinOverride = applyModelTokenLimits({ $schema: 'x', providers: {} }, 'openai', 'gpt-4', { contextWindow: 64000 })
eq(builtinOverride.providers.openai.modelOverrides['gpt-4'], { contextWindow: 64000 }, '内置模型写入 modelOverrides')
eq(builtinOverride.$schema, 'x', '保留 $schema')
const builtinBoth = applyModelTokenLimits(builtinOverride, 'openai', 'gpt-4', { maxTokens: 8192 })
eq(builtinBoth.providers.openai.modelOverrides['gpt-4'], { contextWindow: 64000, maxTokens: 8192 }, 'modelOverrides 合并已有字段')

/* ═════════════════════════════════════════════════════ D. 落盘与坏文件 */

section('D. 读盘 / 原子写 / 坏文件不覆盖')

{
  const dir = freshDir('io')
  const missing = readJsonObject(path.join(dir, 'nope.json'))
  eq({ exists: missing.exists, ok: missing.ok, value: missing.value }, { exists: false, ok: true, value: {} }, '文件不存在 → 空对象且 ok')
  const badPath = path.join(dir, 'bad.json')
  fs.writeFileSync(badPath, '{坏', 'utf8')
  const bad = readJsonObject(badPath)
  eq(bad.ok, false, '坏 JSON → ok:false')
  ok(bad.error.includes('合法 JSON'), '坏 JSON 错误信息说明原因')
  const arrayPath = path.join(dir, 'arr.json')
  fs.writeFileSync(arrayPath, '[1,2]', 'utf8')
  eq(readJsonObject(arrayPath).ok, false, '根是数组 → ok:false')
  const target = path.join(dir, 'nested', 'out.json')
  writeJsonAtomic(target, { a: 1, b: { c: 2 } })
  eq(fs.readFileSync(target, 'utf8'), '{\n  "a": 1,\n  "b": {\n    "c": 2\n  }\n}\n', '原子写 2 空格缩进 + 结尾换行')
  eq(fs.readdirSync(path.dirname(target)).filter(name => name.includes('.tmp-')), [], '原子写不残留 tmp 文件')
  const bomPath = path.join(dir, 'bom.json')
  fs.writeFileSync(bomPath, '\uFEFF{"a":1}', 'utf8')
  eq(readJsonObject(bomPath).value, { a: 1 }, '容忍 UTF-8 BOM')
}

/* ═════════════════════════════════════════════════════ E. store */

section('E. createAgentSettingsStore')

{
  const dir = freshDir('store')
  const settingsPath = path.join(dir, 'settings.json')
  const modelsPath = path.join(dir, 'models.json')
  fs.writeFileSync(settingsPath, JSON.stringify({ unknownTop: { keep: true }, transport: 'auto', images: { custom: 1 } }, null, 2), 'utf8')
  fs.writeFileSync(modelsPath, JSON.stringify({ providers: { doubi: { models: [{ id: 'm1', contextWindow: 100, maxTokens: 10 }] } } }, null, 2), 'utf8')
  const store = createAgentSettingsStore({ agentDir: dir })

  const initial = await store.read()
  eq(initial.ok, true, 'read 正常文件 → ok')
  eq(initial.settings.transport, 'auto', 'read 初始 transport')
  eq(initial.models['doubi/m1'].contextWindow, 100, 'read 初始模型配置')

  const patched = await store.patch({ hideThinkingBlock: true, images: { blockImages: true } })
  eq(patched.ok, true, 'patch → ok')
  eq(patched.settings.hideThinkingBlock, true, 'patch 返回新视图')
  eq(patched.settings.images.blockImages, true, 'images 补丁生效')
  const disk = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  eq(disk.unknownTop, { keep: true }, '落盘保留未知顶层字段')
  eq(disk.images, { custom: 1, blockImages: true }, '落盘保留 images 未知子键')
  eq(disk.transport, 'auto', '未改字段保持不变')

  // 非法补丁：400，不落盘
  const before = fs.readFileSync(settingsPath, 'utf8')
  let status = 0
  try { await store.patch({ transport: 'udp' }) } catch (error) { status = error.statusCode }
  eq(status, 400, '非法补丁抛 400')
  eq(fs.readFileSync(settingsPath, 'utf8'), before, '非法补丁不写盘')

  // 并发串行：两个补丁同时发出，最终都保留
  await Promise.all([store.patch({ transport: 'sse' }), store.patch({ cacheWarming: 'streaming' })])
  const both = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  eq(both.transport, 'sse', '并发补丁 A 保留')
  eq(both.cacheWarming, 'streaming', '并发补丁 B 保留')

  // 模型配置：默认思考等级 + token 上限
  const modelSaved = await store.setModelConfig({ provider: 'doubi', id: 'm1', defaultThinkingLevel: 'max', contextWindow: 2000, maxTokens: 300 })
  eq(modelSaved.ok, true, 'setModelConfig → ok')
  eq(modelSaved.model, 'doubi/m1', '返回 model 标识')
  eq(modelSaved.settings.modelThinkingLevels, { 'doubi/m1': 'max' }, '默认思考等级写入 settings.json')
  eq(modelSaved.models['doubi/m1'], { contextWindow: 2000, maxTokens: 300, source: 'model' }, 'token 上限写入 models.json 的 models[]')
  const settingsOnDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  const modelsOnDisk = JSON.parse(fs.readFileSync(modelsPath, 'utf8'))
  eq(settingsOnDisk.modelThinkingLevels, { 'doubi/m1': 'max' }, 'settings.json 落盘 modelThinkingLevels')
  eq(modelsOnDisk.providers.doubi.models[0].contextWindow, 2000, 'models.json 落盘 contextWindow')
  eq(settingsOnDisk.unknownTop, { keep: true }, '模型配置不丢 settings 其它字段')

  const clearedLevel = await store.setModelConfig({ provider: 'doubi', id: 'm1', defaultThinkingLevel: null })
  eq(clearedLevel.settings.modelThinkingLevels, {}, '清除唯一覆盖后视图里 modelThinkingLevels 为空')
  ok(Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), 'modelThinkingLevels') === false, '清除唯一覆盖后 settings.json 删除 modelThinkingLevels 键')

  const builtinSaved = await store.setModelConfig({ provider: 'openai', id: 'gpt-4', contextWindow: 64000, maxTokens: 8192 })
  eq(builtinSaved.models['openai/gpt-4'], { contextWindow: 64000, maxTokens: 8192, source: 'override' }, '内置模型走 modelOverrides')
  eq(JSON.parse(fs.readFileSync(modelsPath, 'utf8')).providers.openai.modelOverrides['gpt-4'], { contextWindow: 64000, maxTokens: 8192 }, 'modelOverrides 落盘')

  let badModelStatus = 0
  try { await store.setModelConfig({ provider: 'doubi', id: 'm1', contextWindow: -5 }) } catch (error) { badModelStatus = error.statusCode }
  eq(badModelStatus, 400, '非法模型配置抛 400')
}

{
  // 坏文件：read → ok:false；写 → 409 且文件原样
  const dir = freshDir('corrupt')
  const settingsPath = path.join(dir, 'settings.json')
  fs.writeFileSync(settingsPath, '{坏掉', 'utf8')
  const store = createAgentSettingsStore({ agentDir: dir })
  const read = await store.read()
  eq(read.ok, false, '坏 settings.json → read ok:false')
  ok(typeof read.error === 'string' && read.error !== '', '坏 settings.json → 带错误原因')
  let status = 0
  try { await store.patch({ transport: 'sse' }) } catch (error) { status = error.statusCode }
  eq(status, 409, '坏 settings.json → patch 409')
  eq(fs.readFileSync(settingsPath, 'utf8'), '{坏掉', '坏 settings.json 绝不被覆盖')
  status = 0
  try { await store.setModelConfig({ provider: 'p', id: 'm', contextWindow: 10 }) } catch (error) { status = error.statusCode }
  eq(status, 409, '坏 settings.json → setModelConfig 409')
}

{
  // 坏 models.json：patch 也拒绝（读视图需要 models，写前校验不放过）
  const dir = freshDir('corrupt-models')
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}', 'utf8')
  fs.writeFileSync(path.join(dir, 'models.json'), 'not json', 'utf8')
  const store = createAgentSettingsStore({ agentDir: dir })
  eq((await store.read()).ok, false, '坏 models.json → read ok:false')
  let status = 0
  try { await store.patch({ transport: 'sse' }) } catch (error) { status = error.statusCode }
  eq(status, 409, '坏 models.json → patch 409')
  status = 0
  try { await store.setModelConfig({ provider: 'p', id: 'm', contextWindow: 10 }) } catch (error) { status = error.statusCode }
  eq(status, 409, '坏 models.json → setModelConfig 409')
  eq(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'), 'not json', '坏 models.json 绝不被覆盖')
}

/* ═════════════════════════════════════════════════════ F. HTTP 面 */

section('F. HTTP 面（createHandler + 真 http server）')

const plugin = await import(pathToFileURL(path.join(root, 'index.js')).href)
{
  const dir = freshDir('http')
  const store = createAgentSettingsStore({ agentDir: dir })
  const handler = plugin.createHandler({ log() {}, agentSettingsStore: store })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + String(server.address().port) + '/api/superpi'
  const request = (routePath, { method = 'GET', body, contentType = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const target = new URL(base + routePath)
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: payload === null ? {} : { 'content-type': contentType, 'content-length': payload.length },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = text
        try { parsed = JSON.parse(text) } catch { /* 原样 */ }
        resolve({ status: res.statusCode, body: parsed })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
  try {
    const fresh = await request('/agent-settings')
    eq(fresh.status, 200, 'GET /agent-settings → 200')
    eq(fresh.body.ok, true, 'GET /agent-settings → ok')
    eq(fresh.body.settings.transport, 'auto', 'GET 回默认 transport')
    eq(fresh.body.filePath, path.join(dir, 'settings.json'), 'GET 回真实 settings 路径')
    eq(fresh.body.modelsPath, path.join(dir, 'models.json'), 'GET 回真实 models 路径')
    ok(Array.isArray(fresh.body.registry.httpIdleTimeouts) && fresh.body.registry.httpIdleTimeouts.length >= 4, 'GET 回注册表')
    eq(fs.existsSync(path.join(dir, 'settings.json')), false, 'GET 不写盘')

    const posted = await request('/agent-settings', { method: 'POST', body: { hideThinkingBlock: true, transport: 'sse' } })
    eq(posted.status, 200, 'POST /agent-settings → 200')
    eq(posted.body.settings.hideThinkingBlock, true, 'POST 返回更新后的视图')
    eq(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).transport, 'sse', 'POST 真的落盘')

    eq((await request('/agent-settings', { method: 'POST', body: { transport: 'udp' } })).status, 400, 'POST 非法值 → 400')
    eq((await request('/agent-settings', { method: 'POST', body: { nope: 1 } })).status, 400, 'POST 未知键 → 400')
    eq((await request('/agent-settings', { method: 'POST', body: { transport: 'sse' }, contentType: 'text/plain' })).status, 415, 'POST 非 JSON → 415')

    const modelRes = await request('/model-config', { method: 'POST', body: { provider: 'doubi', id: 'm1', defaultThinkingLevel: 'high', contextWindow: 4096, maxTokens: 1024 } })
    eq(modelRes.status, 200, 'POST /model-config → 200')
    eq(modelRes.body.settings.modelThinkingLevels['doubi/m1'], 'high', 'model-config 写默认思考等级')
    eq(modelRes.body.models['doubi/m1'].contextWindow, 4096, 'model-config 写输入 token 上限')
    eq((await request('/model-config', { method: 'POST', body: { provider: 'doubi', id: 'm1', contextWindow: 0 } })).status, 400, 'model-config 非法 token → 400')
    eq((await request('/model-config', { method: 'POST', body: { provider: 'doubi', id: 'm1', contextWindow: 10 }, contentType: 'text/plain' })).status, 415, 'model-config 非 JSON → 415')

    // 坏文件：GET 200 + ok:false；POST 409
    fs.writeFileSync(path.join(dir, 'settings.json'), '{坏', 'utf8')
    const badRead = await request('/agent-settings')
    eq(badRead.status, 200, '坏文件 GET 仍 200')
    eq(badRead.body.ok, false, '坏文件 GET → ok:false')
    eq((await request('/agent-settings', { method: 'POST', body: { transport: 'sse' } })).status, 409, '坏文件 POST → 409')
    eq(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{坏', '坏文件不被覆盖')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

/* ═══════════════════════════════════════════════ H. 模型全参数配置（0.77.0） */

section('H. models.json 全参数校验 / 合并 / 落盘（共享模块）')

{
  const {
    MODEL_FIELD_DEFS,
    OVERRIDE_FIELD_DEFS,
    PROVIDER_FIELD_DEFS,
    applyModelDelete,
    applyModelPatch,
    applyProviderDelete,
    applyProviderPatch,
    createModelsConfigStore,
    maskApiKey,
    modelsDocumentViewOf,
    readSkillCommandsEnabled,
    resolveModelsPath,
    setSkillCommandsEnabled,
    validateModelInput,
    validateProviderInput,
  } = modelsMod

  const providerKeys = PROVIDER_FIELD_DEFS.map(def => def.key)
  ok(providerKeys.includes('apiKey') && providerKeys.includes('baseUrl') && providerKeys.includes('api') && providerKeys.includes('headers') && providerKeys.includes('compat'), 'PROVIDER_FIELD_DEFS 覆盖全部 Provider 字段（含 apiKey）')
  const modelKeys = MODEL_FIELD_DEFS.map(def => def.key)
  for (const key of ['id', 'name', 'api', 'baseUrl', 'reasoning', 'thinkingLevelMap', 'input', 'inputLimits', 'cost', 'promptCache', 'contextWindow', 'maxTokens', 'samplingParams', 'samplingParamsByThinkingLevel', 'headers', 'compat']) {
    ok(modelKeys.includes(key), 'MODEL_FIELD_DEFS 覆盖模型字段：' + key)
  }
  ok(!OVERRIDE_FIELD_DEFS.some(def => def.key === 'id' || def.key === 'api' || def.key === 'baseUrl'), 'OVERRIDE_FIELD_DEFS 排除 id / api / baseUrl')
  eq(maskApiKey('sk-1234567890abcdef'), 'sk-123…cdef', 'API Key 脱敏只露前缀与尾 4 位')
  eq(maskApiKey('$MY_KEY'), '$MY_KEY', '$ENV 引用原样显示')
  eq(resolveModelsPath({ agentDir: 'C:/agent' }), path.join('C:/agent', 'models.json'), 'resolveModelsPath 走 agentDir')
  eq(resolveModelsPath({ env: { SUPERPI_MODELS_PATH: 'C:/x/m.json' } }), path.resolve('C:/x/m.json'), 'SUPERPI_MODELS_PATH 可覆盖路径')

  for (const [label, input] of [
    ['非对象', null],
    ['空 id', { id: '' }],
    ['id 含斜杠', { id: 'a/b' }],
    ['未知字段', { id: 'p', foo: 1 }],
    ['apiKey 空串', { id: 'p', apiKey: '' }],
    ['apiKey 非字符串', { id: 'p', apiKey: 42 }],
    ['baseUrl 非字符串', { id: 'p', baseUrl: 1 }],
    ['api 非字符串', { id: 'p', api: 1 }],
    ['oauth 非法', { id: 'p', oauth: 'other' }],
    ['authHeader 非布尔', { id: 'p', authHeader: 'yes' }],
    ['headers 值非字符串', { id: 'p', headers: { X: 1 } }],
    ['compat 非对象', { id: 'p', compat: [] }],
  ]) {
    ok(validateProviderInput(input).ok === false, '非法 Provider 输入被拒：' + label)
  }
  const goodProvider = validateProviderInput({ id: 'doubi', previousId: 'doubi', name: 'Doubi', baseUrl: 'https://doubi.help/v1', api: 'openai-completions', apiKey: 'sk-secret-123456', oauth: 'radius', authHeader: true, headers: { 'X-Test': '1' }, compat: { supportsStore: false } })
  ok(goodProvider.ok === true, '合法 Provider 输入通过（含全部字段）')
  eq(goodProvider.value.fields.apiKey, 'sk-secret-123456', 'Provider 输入保留 API Key')
  eq(validateProviderInput({ id: 'p', apiKey: null }).value.fields.apiKey, null, 'apiKey=null 表示删除')
  eq(validateProviderInput({ id: 'p', baseUrl: null }).ok, true, 'baseUrl=null 表示删除')

  const baseDoc = { $schema: 's', providers: { doubi: { name: 'Old', customProvider: { keep: true }, models: [{ id: 'm1', contextWindow: 100, customModel: 'keep' }] } }, customTop: 1 }
  const patchedProvider = applyProviderPatch(baseDoc, goodProvider.value)
  eq(patchedProvider.providers.doubi.apiKey, 'sk-secret-123456', 'applyProviderPatch 写入 API Key')
  eq(patchedProvider.providers.doubi.baseUrl, 'https://doubi.help/v1', 'applyProviderPatch 写入 baseUrl')
  eq(patchedProvider.providers.doubi.customProvider, { keep: true }, 'applyProviderPatch 保留 Provider 未知字段')
  eq(patchedProvider.providers.doubi.models[0].customModel, 'keep', 'applyProviderPatch 保留模型未知字段')
  eq(patchedProvider.$schema, 's', 'applyProviderPatch 保留 $schema')
  eq(patchedProvider.customTop, 1, 'applyProviderPatch 保留顶层未知字段')
  eq(baseDoc.providers.doubi.name, 'Old', 'applyProviderPatch 不修改入参')

  const removedField = applyProviderPatch(baseDoc, validateProviderInput({ id: 'doubi', apiKey: null }).value)
  ok(Object.prototype.hasOwnProperty.call(removedField.providers.doubi, 'apiKey') === false, 'Provider 字段 null → 删除该字段')
  const renamed = applyProviderPatch({ providers: { old: { name: 'A' } } }, validateProviderInput({ id: 'new', previousId: 'old', name: 'B' }).value)
  eq(Object.keys(renamed.providers), ['new'], 'Provider 改名移动整个条目')
  eq(renamed.providers.new.name, 'B', 'Provider 改名写入新字段')
  let thrown = null
  try { applyProviderDelete({ providers: {} }, { id: 'nope' }) } catch (error) { thrown = error }
  eq(thrown !== null && thrown.statusCode, 400, '删除不存在的 Provider → 400')

  for (const [label, input] of [
    ['非对象', null],
    ['缺 provider', { id: 'm' }],
    ['缺 id', { provider: 'p' }],
    ['mode 非法', { provider: 'p', id: 'm', mode: 'x' }],
    ['未知字段', { provider: 'p', id: 'm', foo: 1 }],
    ['reasoning 非布尔', { provider: 'p', id: 'm', reasoning: 'yes' }],
    ['input 非法项', { provider: 'p', id: 'm', input: ['audio'] }],
    ['input 重复', { provider: 'p', id: 'm', input: ['text', 'text'] }],
    ['thinkingLevelMap 非法键', { provider: 'p', id: 'm', thinkingLevelMap: { turbo: 'x' } }],
    ['thinkingLevelMap 非法值', { provider: 'p', id: 'm', thinkingLevelMap: { max: 1 } }],
    ['contextWindow 0', { provider: 'p', id: 'm', contextWindow: 0 }],
    ['maxTokens 小数', { provider: 'p', id: 'm', maxTokens: 1.5 }],
    ['cost 缺字段', { provider: 'p', id: 'm', cost: { input: 1 } }],
    ['cost 负数', { provider: 'p', id: 'm', cost: { input: -1, output: 1, cacheRead: 0, cacheWrite: 0 } }],
    ['cost.tiers 非法', { provider: 'p', id: 'm', cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 10 }] } }],
    ['inputLimits jpegQuality 越界', { provider: 'p', id: 'm', inputLimits: { images: { resize: { jpegQuality: 101 } } } }],
    ['promptCache 负数', { provider: 'p', id: 'm', promptCache: { short: -1 } }],
    ['samplingParamsByThinkingLevel 非法键', { provider: 'p', id: 'm', samplingParamsByThinkingLevel: { turbo: {} } }],
    ['headers 值非字符串', { provider: 'p', id: 'm', headers: { X: 1 } }],
    ['compat 非对象', { provider: 'p', id: 'm', compat: 'x' }],
  ]) {
    ok(validateModelInput(input).ok === false, '非法模型输入被拒：' + label)
  }
  const fullModelInput = {
    provider: 'doubi', id: 'm1', previousId: 'm1', mode: 'model',
    name: 'Model One', api: 'openai-completions', baseUrl: 'https://doubi.help/v1',
    reasoning: true, thinkingLevelMap: { max: 'max', minimal: null }, input: ['text', 'image'],
    contextWindow: 1000000, maxTokens: 384000,
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2, tiers: [{ inputTokensAbove: 100000, input: 2, output: 3, cacheRead: 0.2, cacheWrite: 0.3 }] },
    inputLimits: { maxRequestBytes: 100000, images: { maxPerMessage: 4, resize: { maxWidth: 2000, jpegQuality: 80 } } },
    promptCache: { short: 300, long: 3600 },
    samplingParams: { temperature: 0.2 },
    samplingParamsByThinkingLevel: { high: { temperature: 0.5 } },
    headers: { 'X-Model': '1' },
    compat: { thinkingFormat: 'deepseek', supportsStore: false },
  }
  const fullModel = validateModelInput(fullModelInput)
  ok(fullModel.ok === true, '合法模型输入通过（全部文档化字段）')
  eq(fullModel.value.fields.cost.tiers.length, 1, '模型输入保留 cost.tiers')
  eq(fullModel.value.fields.input, ['text', 'image'], '模型输入保留 input')

  const withModel = applyModelPatch(baseDoc, fullModel.value)
  const updatedModel = withModel.providers.doubi.models[0]
  eq(updatedModel.contextWindow, 1000000, 'applyModelPatch 更新 contextWindow')
  eq(updatedModel.maxTokens, 384000, 'applyModelPatch 更新 maxTokens')
  eq(updatedModel.reasoning, true, 'applyModelPatch 更新 reasoning')
  eq(updatedModel.input, ['text', 'image'], 'applyModelPatch 更新 input')
  eq(updatedModel.thinkingLevelMap, { max: 'max', minimal: null }, 'applyModelPatch 更新 thinkingLevelMap')
  eq(updatedModel.compat, { thinkingFormat: 'deepseek', supportsStore: false }, 'applyModelPatch 更新 compat')
  eq(updatedModel.headers, { 'X-Model': '1' }, 'applyModelPatch 更新 headers')
  eq(updatedModel.samplingParams, { temperature: 0.2 }, 'applyModelPatch 更新 samplingParams')
  eq(updatedModel.samplingParamsByThinkingLevel, { high: { temperature: 0.5 } }, 'applyModelPatch 更新 samplingParamsByThinkingLevel')
  eq(updatedModel.customModel, 'keep', 'applyModelPatch 保留模型未知字段')
  eq(baseDoc.providers.doubi.models[0].customModel, 'keep', 'applyModelPatch 不修改入参')

  ok(validateModelInput({ provider: 'p', id: 'm', mode: 'override', api: 'x' }).ok === false, 'override 拒绝 api 字段')
  ok(validateModelInput({ provider: 'p', id: 'm', mode: 'override', apiKey: 'x' }).ok === false, 'override 拒绝未知字段 apiKey')
  ok(validateModelInput({ provider: 'p', id: 'm', mode: 'override', cost: { input: 1 } }).ok === true, 'override 允许部分 cost 字段')
  const overrideDoc = applyModelPatch(baseDoc, validateModelInput({ provider: 'doubi', id: 'm1', mode: 'override', contextWindow: 64000, name: 'Over' }).value)
  eq(overrideDoc.providers.doubi.modelOverrides.m1.contextWindow, 64000, 'applyModelPatch override 写入 modelOverrides')
  eq(overrideDoc.providers.doubi.models[0].contextWindow, 100, 'override 不动 models[] 原条目')
  const clearedModel = applyModelDelete(overrideDoc, { provider: 'doubi', id: 'm1', mode: 'model' })
  eq(clearedModel.providers.doubi.models.length, 0, 'applyModelDelete 删除模型')
  ok(clearedModel.providers.doubi.modelOverrides.m1 !== undefined, '删除 models[] 条目不动 modelOverrides')
  const clearedOverride = applyModelDelete(overrideDoc, { provider: 'doubi', id: 'm1', mode: 'override' })
  ok(Object.prototype.hasOwnProperty.call(clearedOverride.providers.doubi, 'modelOverrides') === false, '删除最后一个 override 后移除 modelOverrides 键')
  thrown = null
  try { applyModelPatch({ providers: {} }, validateModelInput({ provider: 'missing', id: 'm', mode: 'model' }).value) } catch (error) { thrown = error }
  eq(thrown !== null && thrown.statusCode, 400, '向不存在的 Provider 保存模型 → 400')

  const modelsView = modelsDocumentViewOf({ providers: { doubi: { apiKey: 'sk-secret', custom: 1, models: [{ id: 'm1', reasoning: true, contextWindow: 10 }], modelOverrides: { m1: { contextWindow: 20 } } } } })
  eq(modelsView.providers[0].apiKey, 'sk-secret', '完整视图返回 API Key（面板 / TUI 编辑需要）')
  eq(modelsView.providers[0].models[0].reasoning, true, '完整视图含模型全部字段')
  eq(modelsView.providers[0].modelOverrides.m1.contextWindow, 20, '完整视图含 modelOverrides')
  ok(Array.isArray(modelsView.registry.providerFields) && Array.isArray(modelsView.registry.modelFields), '完整视图带字段定义 registry')

  const dir = freshDir('models-store')
  const mPath = path.join(dir, 'models.json')
  const tuiStore = createModelsConfigStore({ filePath: mPath })
  eq((await tuiStore.read()).ok, true, 'TUI store 读不存在文件 → 空配置 ok')
  const created = await tuiStore.saveProvider({ id: 'doubi', previousId: '', apiKey: 'sk-old-key-123456' })
  eq(created.ok, true, 'TUI store 保存 Provider')
  let duplicateProvider = null
  try { await tuiStore.saveProvider({ id: 'doubi', previousId: '', name: 'Should Not Overwrite' }) } catch (error) { duplicateProvider = error }
  eq(duplicateProvider !== null && duplicateProvider.statusCode, 400, 'TUI store 拒绝用新建覆盖已有 Provider')
  eq(JSON.parse(fs.readFileSync(mPath, 'utf8')).providers.doubi.apiKey, 'sk-old-key-123456', '拒绝覆盖后已有 API Key 未被清空')
  const modelCreated = await tuiStore.saveModel({ provider: 'doubi', id: 'm1', mode: 'model', contextWindow: 1000, compat: { thinkingFormat: 'deepseek' } })
  eq(modelCreated.ok, true, 'TUI store 保存模型')
  let duplicateModel = null
  try { await tuiStore.saveModel({ provider: 'doubi', id: 'm1', mode: 'model' }) } catch (error) { duplicateModel = error }
  eq(duplicateModel !== null && duplicateModel.statusCode, 400, 'TUI store 拒绝用新建覆盖已有模型')
  const modelPatched = await tuiStore.saveModel({ provider: 'doubi', previousId: 'm1', id: 'm1', mode: 'model', maxTokens: 200 })
  eq(modelPatched.ok, true, 'TUI store 合并式更新模型字段')
  eq(JSON.parse(fs.readFileSync(mPath, 'utf8')).providers.doubi.models[0].contextWindow, 1000, 'TUI store 未提供字段保持不变')
  let overrideErr = null
  try { await tuiStore.saveModel({ provider: 'doubi', id: 'm1', mode: 'override' }) } catch (error) { overrideErr = error }
  eq(overrideErr !== null && overrideErr.statusCode, 400, 'TUI store 拒绝空覆盖项')
  const overrideSaved = await tuiStore.saveModel({ provider: 'doubi', id: 'm1', mode: 'override', contextWindow: 64000 })
  eq(overrideSaved.providers[0].modelOverrides.m1.contextWindow, 64000, 'TUI store 写入覆盖项')
  let duplicateOverride = null
  try { await tuiStore.saveModel({ provider: 'doubi', id: 'm1', mode: 'override', maxTokens: 1 }) } catch (error) { duplicateOverride = error }
  eq(duplicateOverride !== null && duplicateOverride.statusCode, 400, 'TUI store 拒绝用新建覆盖已有覆盖项')
  await Promise.all([tuiStore.saveProvider({ id: 'doubi', previousId: 'doubi', name: 'N1' }), tuiStore.saveProvider({ id: 'doubi', previousId: 'doubi', baseUrl: 'https://b' })])
  const diskAfterConcurrent = JSON.parse(fs.readFileSync(mPath, 'utf8'))
  eq(diskAfterConcurrent.providers.doubi.name, 'N1', 'TUI store 并发写 A 保留')
  eq(diskAfterConcurrent.providers.doubi.baseUrl, 'https://b', 'TUI store 并发写 B 保留')
  fs.writeFileSync(mPath, '{坏', 'utf8')
  eq((await tuiStore.read()).ok, false, 'TUI store 坏 JSON → read ok:false')
  let badWrite = null
  try { await tuiStore.saveProvider({ id: 'p', previousId: '', baseUrl: 'https://x' }) } catch (error) { badWrite = error }
  eq(badWrite !== null && badWrite.statusCode, 409, 'TUI store 坏 JSON 写入 → 409')
  eq(fs.readFileSync(mPath, 'utf8'), '{坏', 'TUI store 坏 JSON 不覆盖')

  const sPath = path.join(dir, 'settings.json')
  fs.writeFileSync(sPath, JSON.stringify({ keep: 1, enableSkillCommands: true }), 'utf8')
  const toggledOff = setSkillCommandsEnabled(false, { filePath: sPath })
  eq(toggledOff.enabled, false, 'setSkillCommandsEnabled 切换关闭')
  eq(JSON.parse(fs.readFileSync(sPath, 'utf8')).keep, 1, 'setSkillCommandsEnabled 保留 settings 未知字段')
  eq(readSkillCommandsEnabled({ filePath: sPath }).enabled, false, 'readSkillCommandsEnabled 读回 false')
  let badSkill = null
  try { setSkillCommandsEnabled('nope', { filePath: sPath }) } catch (error) { badSkill = error }
  eq(badSkill !== null && badSkill.statusCode, 400, 'setSkillCommandsEnabled 非布尔 → 400')
  fs.writeFileSync(sPath, '{坏', 'utf8')
  badSkill = null
  try { setSkillCommandsEnabled(true, { filePath: sPath }) } catch (error) { badSkill = error }
  eq(badSkill !== null && badSkill.statusCode, 409, 'setSkillCommandsEnabled 坏 JSON → 409')
  eq(fs.readFileSync(sPath, 'utf8'), '{坏', '坏 settings.json 不被覆盖')
}

/* ══════════════════════════════════════════════ I. HTTP /models-config 全参数 */

section('I. HTTP 面：GET /models-config 与 POST /models-config/provider|model')

{
  const dir = freshDir('http-models')
  fs.writeFileSync(path.join(dir, 'settings.json'), '{}', 'utf8')
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
    $schema: 'https://pi.dev/schemas/models.schema.json',
    unknownTop: { keep: true },
    providers: {
      doubi: {
        name: 'Doubi',
        baseUrl: 'https://doubi.help/v1',
        api: 'openai-completions',
        apiKey: 'sk-old-000000000000',
        unknownProvider: 'keep',
        models: [{ id: 'deepseek-v4-1-flash-1214', name: 'Old', contextWindow: 1000000, maxTokens: 384000, compat: { thinkingFormat: 'deepseek' }, unknownModel: 'keep' }],
      },
    },
  }, null, 2), 'utf8')
  const store = createAgentSettingsStore({ agentDir: dir })
  const handler = plugin.createHandler({ log() {}, agentSettingsStore: store })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + String(server.address().port) + '/api/superpi'
  const request = (routePath, { method = 'GET', body, contentType = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const target = new URL(base + routePath)
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname + target.search, method,
      headers: payload === null ? {} : { 'content-type': contentType, 'content-length': payload.length },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = text
        try { parsed = JSON.parse(text) } catch { /* 原样 */ }
        resolve({ status: res.statusCode, body: parsed })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
  try {
    const read = await request('/models-config')
    eq(read.status, 200, 'GET /models-config → 200')
    eq(read.body.ok, true, 'GET /models-config → ok')
    eq(read.body.providers[0].apiKey, 'sk-old-000000000000', 'GET 返回真实 API Key（供面板编辑）')
    ok(read.body.registry.providerFields.some(def => def.key === 'apiKey'), 'GET registry 含 providerFields')
    ok(read.body.registry.modelFields.some(def => def.key === 'contextWindow'), 'GET registry 含 modelFields')
    ok(read.body.registry.overrideFields.some(def => def.key === 'compat'), 'GET registry 含 overrideFields')

    const savedProvider = await request('/models-config/provider', { method: 'POST', body: {
      id: 'doubi', previousId: 'doubi', name: 'Doubi New', baseUrl: 'https://doubi.help/v2', api: 'openai-completions',
      apiKey: 'sk-new-key-abcdefghij', authHeader: false, headers: { 'X-Provider': 'yes' }, compat: { supportsStore: false },
    } })
    eq(savedProvider.status, 200, 'POST /models-config/provider 保存 → 200')
    eq(savedProvider.body.saved.kind, 'provider', '返回 saved.kind = provider')
    eq(savedProvider.body.providers[0].apiKey, 'sk-new-key-abcdefghij', 'API Key 写入并回显')
    eq(savedProvider.body.providers[0].headers, { 'X-Provider': 'yes' }, 'headers 写入并回显')
    let disk = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'))
    eq(disk.providers.doubi.unknownProvider, 'keep', '保存 Provider 保留未知字段')
    eq(disk.providers.doubi.models[0].unknownModel, 'keep', '保存 Provider 不动模型未知字段')
    eq(disk.unknownTop, { keep: true }, '保存 Provider 保留顶层未知字段')
    eq(disk.$schema, 'https://pi.dev/schemas/models.schema.json', '保存 Provider 保留 $schema')

    const savedModel = await request('/models-config/model', { method: 'POST', body: {
      provider: 'doubi', previousId: 'deepseek-v4-1-flash-1214', id: 'deepseek-v4-1-flash-1214', mode: 'model',
      name: 'DeepSeek V4.1 Flash', api: 'openai-completions', baseUrl: 'https://doubi.help/v2',
      reasoning: true, thinkingLevelMap: { max: 'max', minimal: null }, input: ['text', 'image'],
      contextWindow: 1000000, maxTokens: 384000,
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      inputLimits: { maxRequestBytes: 100000, images: { maxPerMessage: 4 } },
      promptCache: { short: 300 },
      samplingParams: { temperature: 0.2 },
      samplingParamsByThinkingLevel: { high: { temperature: 0.5 } },
      headers: { 'X-Model': '1' },
      compat: { thinkingFormat: 'deepseek', supportsStore: false },
    } })
    eq(savedModel.status, 200, 'POST /models-config/model 保存全部字段 → 200')
    eq(savedModel.body.providers[0].models[0].maxTokens, 384000, '模型全参数写入 maxTokens')
    eq(savedModel.body.providers[0].models[0].input, ['text', 'image'], '模型全参数写入 input')
    eq(savedModel.body.providers[0].models[0].cost.input, 1, '模型全参数写入 cost')
    eq(savedModel.body.providers[0].models[0].samplingParamsByThinkingLevel.high.temperature, 0.5, '模型全参数写入 samplingParamsByThinkingLevel')
    eq(savedModel.body.providers[0].models[0].headers, { 'X-Model': '1' }, '模型全参数写入 headers')
    eq(savedModel.body.providers[0].models[0].compat, { thinkingFormat: 'deepseek', supportsStore: false }, '模型全参数写入 compat')
    disk = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'))
    eq(disk.providers.doubi.models[0].unknownModel, 'keep', '更新模型保留磁盘未知字段')
    eq(disk.providers.doubi.models[0].inputLimits, { maxRequestBytes: 100000, images: { maxPerMessage: 4 } }, 'models.json 落盘 inputLimits')
    eq(disk.providers.doubi.models[0].promptCache, { short: 300 }, 'models.json 落盘 promptCache')

    eq((await request('/models-config/provider', { method: 'POST', body: { id: 'p', apiKey: 'sk-x' }, contentType: 'text/plain' })).status, 415, 'POST /models-config/provider 非 JSON → 415')
    eq((await request('/models-config/provider', { method: 'POST', body: { id: 'p', unknownField: 1 } })).status, 400, 'POST /models-config/provider 未知字段 → 400')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'm', contextWindow: 0 } })).status, 400, 'POST /models-config/model 非法数值 → 400')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'missing', id: 'm', mode: 'model' } })).status, 400, 'POST /models-config/model Provider 不存在 → 400')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'x', mode: 'override' } })).status, 400, 'POST /models-config/model 空覆盖项 → 400')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'x', mode: 'override', api: 'x' } })).status, 400, 'POST /models-config/model 覆盖项拒绝 api → 400')

    const dupProvider = await request('/models-config/provider', { method: 'POST', body: { id: 'doubi', name: 'Should Not Overwrite' } })
    eq(dupProvider.status, 400, 'POST /models-config/provider previousId 为空且 id 已存在 → 400（不覆盖已有 API Key）')
    const dupModel = await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'deepseek-v4-1-flash-1214', mode: 'model' } })
    eq(dupModel.status, 400, 'POST /models-config/model previousId 为空且模型已存在 → 400')
    const savedOverride = await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'builtin-x', mode: 'override', contextWindow: 64000, compat: { supportsStore: false } } })
    eq(savedOverride.status, 200, '覆盖项保存 → 200')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'doubi', id: 'builtin-x', mode: 'override', maxTokens: 1 } })).status, 400, '新建覆盖项已存在 → 400')
    eq(savedOverride.body.providers[0].modelOverrides['builtin-x'].contextWindow, 64000, '覆盖项写入并回显')
    eq(savedOverride.body.providers[0].modelOverrides['builtin-x'].compat, { supportsStore: false }, '覆盖项写入 compat')
    eq((await request('/models-config/model', { method: 'POST', body: { action: 'delete', provider: 'doubi', id: 'builtin-x', mode: 'override' } })).status, 200, '删除覆盖项 → 200')
    eq((await request('/models-config/model', { method: 'POST', body: { action: 'delete', provider: 'doubi', id: 'nope', mode: 'model' } })).status, 400, '删除不存在的模型 → 400')

    const createdProvider = await request('/models-config/provider', { method: 'POST', body: { id: 'prim', apiKey: 'sk-prim', baseUrl: 'https://p', api: 'openai-completions' } })
    eq(createdProvider.status, 200, '新建 Provider → 200')
    eq((await request('/models-config/provider', { method: 'POST', body: { id: 'renamed', previousId: 'prim', name: 'Renamed' } })).status, 200, 'Provider 改名 → 200')
    eq((await request('/models-config/provider', { method: 'POST', body: { action: 'delete', id: 'renamed' } })).status, 200, '删除 Provider → 200')
    eq((await request('/models-config/provider', { method: 'POST', body: { action: 'delete', id: 'renamed' } })).status, 400, '删除不存在 Provider → 400')

    fs.writeFileSync(path.join(dir, 'models.json'), '{坏', 'utf8')
    const badRead = await request('/models-config')
    eq(badRead.status, 200, '坏 models.json GET 仍 200')
    eq(badRead.body.ok, false, '坏 models.json GET → ok:false')
    eq((await request('/models-config/provider', { method: 'POST', body: { id: 'p', apiKey: 'sk' } })).status, 409, '坏 models.json POST provider → 409')
    eq((await request('/models-config/model', { method: 'POST', body: { provider: 'p', id: 'm', mode: 'model' } })).status, 409, '坏 models.json POST model → 409')
    eq(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'), '{坏', '坏 models.json 不被覆盖')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}


/* ═════════════════════════════════════════════════════ G. 接线 */

section('G. 接线（index.js）')
{
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  ok(source.includes("import { createAgentSettingsStore } from './src/agent-settings.mjs'"), 'index.js import createAgentSettingsStore')
  ok(source.includes("{ rel: 'src/agent-settings.mjs', runtime: true }"), 'SELF_FILES 登记 src/agent-settings.mjs（runtime:true）')
  ok(source.includes('const agentSettingsStore = createAgentSettingsStore({'), 'apply 里创建 store')
  ok(source.includes('agentSettingsStore,'), 'deps 注入 agentSettingsStore')
  ok(source.includes("routePath === '/agent-settings'") && source.includes("routePath === '/model-config'"), '路由 /agent-settings 与 /model-config 已注册')
  ok(source.includes("routePath === '/models-config'") && source.includes("routePath === '/models-config/provider'") && source.includes("routePath === '/models-config/model'"), '路由 /models-config 与全参数保存端点已注册')
  ok(source.includes("rel: 'extensions/superpi-models.mjs', runtime: true") && source.includes("rel: 'extensions/superpi-models.ts', runtime: false") && source.includes("rel: 'extensions/superpi-skills.ts', runtime: false"), 'SELF_FILES 登记模型配置共享层与两个命令行扩展')
  const runtimeExt = fs.readFileSync(path.join(root, 'src', 'runtime-extensions.mjs'), 'utf8')
  ok(runtimeExt.includes("['models-module', 'superpi-models.mjs']") && runtimeExt.includes("['models', 'superpi-models.ts']") && runtimeExt.includes("['skills', 'superpi-skills.ts']"), 'EXTENSION_FILES 登记模型模块 / 模型扩展 / Skills 扩展')
  ok(source.includes('agentDir: runtimeSessionOptions({ packageDir: PLUGIN_ROOT, cwd: detected.workspace }).agentDir'), 'agentDir 复用 runtimeSessionOptions')
}

try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
