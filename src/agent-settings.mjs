/**
 * src/agent-settings.mjs — SuperPi Agent 设置的共享读写层（0.76.0）。
 *
 * 为什么存在：
 *   命令行 TUI 的 `/settings` 与 `/scoped-models` 改的是 pi 自己的配置文件
 *   （`<agentDir>/settings.json` 与 `<agentDir>/models.json`）。面板要「让命令行里有的设置
 *   在插件上也能改」，唯一正确的做法是读写**同一份文件**，而不是另存一份面板私有副本 ——
 *   两份副本必然分叉，分叉后两端看到的值不一样，用户不知道哪边算数。
 *
 * 三条不可退让的规则：
 *   1. **只改目标键**：settings.json / models.json 里的未知字段、嵌套字段、`$schema` 一律保留，
 *      写回时按 2 空格缩进序列化（与 pi 自己的写盘格式一致）。
 *   2. **坏文件绝不覆盖**：解析失败或根不是对象时，读返回 `{ ok:false }`，写抛 409。
 *      把用户写坏的配置文件覆盖成 `{}` 等于毁掉他的全部设置。
 *   3. **原子写 + 串行**：tmp 文件 + rename；store 内部一条写队列，并发 POST 不互相覆盖。
 *
 * 与 pi 运行时的关系：
 *   - 走 RPC 实时生效的设置（auto-compaction / auto-retry / steering / follow-up / model /
 *     thinking）不经过这里 —— 它们由 pi 的 `set_*` 命令处理并自己落盘。
 *   - 这里管的是 RPC 面没有开关的设置：hideThinkingBlock / transport / cacheWarming /
 *     showCacheMissNotices / httpIdleTimeoutMs / images.* / enableSkillCommands /
 *     enabledModels / modelThinkingLevels，以及模型 token 上限（models.json）。
 *     其中绝大多数要等 pi 子进程**重连**后生效（pi 在启动时读入配置），面板保存后会明示这一点。
 *
 * 本文件只依赖 node 内建模块，host 直接 import。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  MAX_TOKEN_LIMIT,
  MIN_TOKEN_LIMIT,
  applyModelDelete,
  applyModelPatch,
  applyProviderDelete,
  applyProviderPatch,
  modelsDocumentViewOf,
  validateModelInput,
  validateProviderInput,
} from '../extensions/superpi-models.mjs'

export { MAX_TOKEN_LIMIT, MIN_TOKEN_LIMIT }

export const AGENT_SETTINGS_VERSION = 1

/** 与 pi 的 settings-manager / model-resolver 对齐的枚举。 */
export const TRANSPORTS = ['auto', 'sse', 'websocket', 'websocket-cached']
export const CACHE_WARMING_MODES = ['off', 'streaming', 'idle']
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * HTTP 空闲超时下拉选项。
 *
 * pi 自己的选择器是 30s / 1min / 2min / 5min / disabled；面板的下限不同：
 * host 的 `ensureHttpIdleTimeout` 会把未设置抬到 30 分钟（5 分钟会误杀长思考，见
 * src/http-idle-guard.mjs）。所以面板选项从 5 分钟起步、以 30 分钟为默认档，
 * 并保留「不设上限」（写入 "disabled"，与 pi 的 parseHttpIdleTimeoutMs 同语义）。
 */
export const HTTP_IDLE_TIMEOUT_OPTIONS = [
  { value: 300000, label: '5 分钟' },
  { value: 1800000, label: '30 分钟' },
  { value: 3600000, label: '1 小时' },
  { value: 7200000, label: '2 小时' },
  { value: 'disabled', label: '不设上限' },
]

/** pi 的默认值（settings-defaults.js）。面板据此显示「默认」而不是把缺省当成关闭。 */
export const AGENT_SETTINGS_DEFAULTS = Object.freeze({
  hideThinkingBlock: false,
  transport: 'auto',
  cacheWarming: 'idle',
  showCacheMissNotices: false,
  httpIdleTimeoutMs: 1800000,
  images: Object.freeze({ autoResize: true, blockImages: false }),
  enableSkillCommands: true,
  enabledModels: null,
  modelThinkingLevels: Object.freeze({}),
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function httpError(message, statusCode) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

export function agentSettingsPaths(agentDir) {
  const dir = typeof agentDir === 'string' && agentDir !== '' ? agentDir : ''
  return {
    agentDir: dir,
    settingsPath: dir === '' ? '' : path.join(dir, 'settings.json'),
    modelsPath: dir === '' ? '' : path.join(dir, 'models.json'),
  }
}

/**
 * 读一份 JSON 对象文件。
 * 不存在 → `{ exists:false, ok:true, value:{} }`；坏 JSON / 根不是对象 → `{ exists:true, ok:false, error }`。
 */
export function readJsonObject(filePath) {
  if (typeof filePath !== 'string' || filePath === '') {
    return { exists: false, ok: false, value: {}, error: '配置文件路径不可用（agentDir 未解析）' }
  }
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error !== null && error !== undefined && error.code === 'ENOENT') {
      return { exists: false, ok: true, value: {}, error: '' }
    }
    return { exists: false, ok: false, value: {}, error: String(error?.message ?? error) }
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!isPlainObject(parsed)) return { exists: true, ok: false, value: {}, error: '配置文件根节点不是对象' }
    return { exists: true, ok: true, value: parsed, error: '' }
  } catch (error) {
    return { exists: true, ok: false, value: {}, error: '配置文件不是合法 JSON：' + String(error?.message ?? error) }
  }
}

/** tmp + rename 原子写；目录不存在先建。 */
export function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.tmp-' + String(process.pid) + '-' + randomBytes(4).toString('hex')
  const body = JSON.stringify(value, null, 2) + '\n'
  try {
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* 清理失败不掩盖原始错误 */ }
    throw error
  }
}

/**
 * settings.json → 规范化视图（带默认值）。
 * `raw` 保留原始值（比如 httpIdleTimeoutMs 未设置时是 undefined），面板据此显示「默认」。
 */
export function settingsViewOf(document) {
  const doc = isPlainObject(document) ? document : {}
  const images = isPlainObject(doc.images) ? doc.images : {}
  const levels = isPlainObject(doc.modelThinkingLevels) ? doc.modelThinkingLevels : {}
  const enabled = Array.isArray(doc.enabledModels)
    ? doc.enabledModels.filter(item => typeof item === 'string' && item !== '')
    : null
  const rawIdle = doc.httpIdleTimeoutMs
  return {
    hideThinkingBlock: typeof doc.hideThinkingBlock === 'boolean' ? doc.hideThinkingBlock : AGENT_SETTINGS_DEFAULTS.hideThinkingBlock,
    transport: TRANSPORTS.includes(doc.transport) ? doc.transport : AGENT_SETTINGS_DEFAULTS.transport,
    cacheWarming: CACHE_WARMING_MODES.includes(doc.cacheWarming) ? doc.cacheWarming : AGENT_SETTINGS_DEFAULTS.cacheWarming,
    showCacheMissNotices: typeof doc.showCacheMissNotices === 'boolean' ? doc.showCacheMissNotices : AGENT_SETTINGS_DEFAULTS.showCacheMissNotices,
    httpIdleTimeoutMs: rawIdle === undefined ? AGENT_SETTINGS_DEFAULTS.httpIdleTimeoutMs : rawIdle,
    httpIdleTimeoutExplicit: rawIdle !== undefined,
    images: {
      autoResize: typeof images.autoResize === 'boolean' ? images.autoResize : AGENT_SETTINGS_DEFAULTS.images.autoResize,
      blockImages: typeof images.blockImages === 'boolean' ? images.blockImages : AGENT_SETTINGS_DEFAULTS.images.blockImages,
    },
    enableSkillCommands: typeof doc.enableSkillCommands === 'boolean' ? doc.enableSkillCommands : AGENT_SETTINGS_DEFAULTS.enableSkillCommands,
    enabledModels: enabled,
    modelThinkingLevels: Object.assign({}, levels),
  }
}

/**
 * models.json → 每个模型的 token 配置视图。
 * key 是 `provider/id`；`source` 说明值来自 models 条目还是 modelOverrides（两者都有时 override 优先）。
 */
export function modelsConfigViewOf(document) {
  const doc = isPlainObject(document) ? document : {}
  const providers = isPlainObject(doc.providers) ? doc.providers : {}
  const out = {}
  const put = (provider, id, patch) => {
    if (typeof provider !== 'string' || provider === '' || typeof id !== 'string' || id === '') return
    const key = provider + '/' + id
    const previous = out[key] === undefined ? {} : out[key]
    const next = Object.assign({}, previous)
    // 只覆盖「有值」的字段：modelOverrides 里只写了 contextWindow 时，maxTokens 必须保留
    // models 条目上的值，否则视图会把一个有效配置显示成空。
    if (patch.contextWindow !== undefined) next.contextWindow = patch.contextWindow
    if (patch.maxTokens !== undefined) next.maxTokens = patch.maxTokens
    next.source = patch.source
    out[key] = next
  }
  for (const [provider, config] of Object.entries(providers)) {
    if (!isPlainObject(config)) continue
    if (Array.isArray(config.models)) {
      for (const model of config.models) {
        if (!isPlainObject(model)) continue
        put(provider, model.id, {
          contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : undefined,
          maxTokens: typeof model.maxTokens === 'number' ? model.maxTokens : undefined,
          source: 'model',
        })
      }
    }
    if (isPlainObject(config.modelOverrides)) {
      for (const [id, override] of Object.entries(config.modelOverrides)) {
        if (!isPlainObject(override)) continue
        put(provider, id, {
          contextWindow: typeof override.contextWindow === 'number' ? override.contextWindow : undefined,
          maxTokens: typeof override.maxTokens === 'number' ? override.maxTokens : undefined,
          source: 'override',
        })
      }
    }
  }
  return out
}

/** 组合成 GET /agent-settings 的响应体。 */
export function buildAgentSettingsView({ settingsDoc, modelsDoc, agentDir }) {
  const paths = agentSettingsPaths(agentDir)
  const settings = settingsViewOf(settingsDoc)
  return {
    ok: true,
    version: AGENT_SETTINGS_VERSION,
    filePath: paths.settingsPath,
    modelsPath: paths.modelsPath,
    settings,
    models: modelsConfigViewOf(modelsDoc),
    registry: {
      transports: TRANSPORTS.slice(),
      cacheWarmingModes: CACHE_WARMING_MODES.slice(),
      thinkingLevels: THINKING_LEVELS.slice(),
      httpIdleTimeouts: HTTP_IDLE_TIMEOUT_OPTIONS.map(item => Object.assign({}, item)),
      minTokenLimit: MIN_TOKEN_LIMIT,
      maxTokenLimit: MAX_TOKEN_LIMIT,
    },
  }
}

/**
 * 校验 POST /agent-settings 的补丁。返回 `{ ok, patch, error }`：
 *   patch 是**只含合法键**的新对象，写盘时按它逐键合并。
 */
export function validateAgentSettingsPatch(input) {
  if (!isPlainObject(input)) return { ok: false, patch: {}, error: 'body 必须是 JSON 对象' }
  const allowed = new Set([
    'hideThinkingBlock', 'transport', 'cacheWarming', 'showCacheMissNotices',
    'httpIdleTimeoutMs', 'images', 'enableSkillCommands', 'enabledModels',
  ])
  const keys = Object.keys(input)
  if (keys.length === 0) return { ok: false, patch: {}, error: '补丁为空' }
  for (const key of keys) {
    if (!allowed.has(key)) return { ok: false, patch: {}, error: '不支持的设置项：' + key }
  }
  const patch = {}
  if (Object.prototype.hasOwnProperty.call(input, 'hideThinkingBlock')) {
    if (typeof input.hideThinkingBlock !== 'boolean') return { ok: false, patch: {}, error: 'hideThinkingBlock 必须是布尔值' }
    patch.hideThinkingBlock = input.hideThinkingBlock
  }
  if (Object.prototype.hasOwnProperty.call(input, 'showCacheMissNotices')) {
    if (typeof input.showCacheMissNotices !== 'boolean') return { ok: false, patch: {}, error: 'showCacheMissNotices 必须是布尔值' }
    patch.showCacheMissNotices = input.showCacheMissNotices
  }
  if (Object.prototype.hasOwnProperty.call(input, 'enableSkillCommands')) {
    if (typeof input.enableSkillCommands !== 'boolean') return { ok: false, patch: {}, error: 'enableSkillCommands 必须是布尔值' }
    patch.enableSkillCommands = input.enableSkillCommands
  }
  if (Object.prototype.hasOwnProperty.call(input, 'transport')) {
    if (!TRANSPORTS.includes(input.transport)) return { ok: false, patch: {}, error: 'transport 只能是 ' + TRANSPORTS.join(' / ') }
    patch.transport = input.transport
  }
  if (Object.prototype.hasOwnProperty.call(input, 'cacheWarming')) {
    if (!CACHE_WARMING_MODES.includes(input.cacheWarming)) return { ok: false, patch: {}, error: 'cacheWarming 只能是 ' + CACHE_WARMING_MODES.join(' / ') }
    patch.cacheWarming = input.cacheWarming
  }
  if (Object.prototype.hasOwnProperty.call(input, 'httpIdleTimeoutMs')) {
    const value = input.httpIdleTimeoutMs
    const validString = value === 'disabled'
    const validNumber = typeof value === 'number' && Number.isFinite(value) && value >= 0 && Math.floor(value) === value
    if (!validString && !validNumber) return { ok: false, patch: {}, error: 'httpIdleTimeoutMs 必须是非负整数或 "disabled"' }
    patch.httpIdleTimeoutMs = value
  }
  if (Object.prototype.hasOwnProperty.call(input, 'images')) {
    const images = input.images
    if (!isPlainObject(images)) return { ok: false, patch: {}, error: 'images 必须是对象' }
    const imageKeys = Object.keys(images)
    if (imageKeys.length === 0) return { ok: false, patch: {}, error: 'images 补丁为空' }
    const next = {}
    for (const key of imageKeys) {
      if (key !== 'autoResize' && key !== 'blockImages') return { ok: false, patch: {}, error: '不支持的图片设置：' + key }
      if (typeof images[key] !== 'boolean') return { ok: false, patch: {}, error: 'images.' + key + ' 必须是布尔值' }
      next[key] = images[key]
    }
    patch.images = next
  }
  if (Object.prototype.hasOwnProperty.call(input, 'enabledModels')) {
    const value = input.enabledModels
    if (value !== null) {
      if (!Array.isArray(value)) return { ok: false, patch: {}, error: 'enabledModels 必须是字符串数组或 null' }
      if (value.length > 200) return { ok: false, patch: {}, error: 'enabledModels 最多 200 项' }
      const seen = new Set()
      for (const item of value) {
        if (typeof item !== 'string' || item.trim() === '' || item.length > 256) return { ok: false, patch: {}, error: 'enabledModels 的每一项必须是非空字符串（≤256 字符）' }
        if (seen.has(item)) return { ok: false, patch: {}, error: 'enabledModels 含重复项：' + item }
        seen.add(item)
      }
    }
    patch.enabledModels = value === null ? null : value.slice()
  }
  return { ok: true, patch, error: '' }
}

/** 把已校验的补丁合并进 settings 文档（返回新对象，不改入参）。 */
export function applyAgentSettingsPatch(document, patch) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  if (Object.prototype.hasOwnProperty.call(patch, 'hideThinkingBlock')) next.hideThinkingBlock = patch.hideThinkingBlock
  if (Object.prototype.hasOwnProperty.call(patch, 'showCacheMissNotices')) next.showCacheMissNotices = patch.showCacheMissNotices
  if (Object.prototype.hasOwnProperty.call(patch, 'enableSkillCommands')) next.enableSkillCommands = patch.enableSkillCommands
  if (Object.prototype.hasOwnProperty.call(patch, 'transport')) next.transport = patch.transport
  if (Object.prototype.hasOwnProperty.call(patch, 'cacheWarming')) next.cacheWarming = patch.cacheWarming
  if (Object.prototype.hasOwnProperty.call(patch, 'httpIdleTimeoutMs')) next.httpIdleTimeoutMs = patch.httpIdleTimeoutMs
  if (Object.prototype.hasOwnProperty.call(patch, 'images')) {
    next.images = Object.assign({}, isPlainObject(next.images) ? next.images : {}, patch.images)
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'enabledModels')) {
    if (patch.enabledModels === null) delete next.enabledModels
    else next.enabledModels = patch.enabledModels.slice()
  }
  return next
}

/**
 * 校验 POST /model-config 的请求体。
 *   { provider, id, defaultThinkingLevel?: level|null, contextWindow?: number, maxTokens?: number }
 * 至少要有一项可写字段；defaultThinkingLevel: null 表示清除该模型的覆盖（回落到全局默认）。
 */
export function validateModelConfigInput(input) {
  if (!isPlainObject(input)) return { ok: false, error: 'body 必须是 JSON 对象' }
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (provider === '' || id === '') return { ok: false, error: 'provider 与 id 必填' }
  if (provider.length > 128 || id.length > 256) return { ok: false, error: 'provider 或 id 过长' }
  const out = { provider, id, defaultThinkingLevel: undefined, contextWindow: undefined, maxTokens: undefined }
  let touched = false
  if (Object.prototype.hasOwnProperty.call(input, 'defaultThinkingLevel')) {
    const value = input.defaultThinkingLevel
    if (value !== null && !THINKING_LEVELS.includes(value)) {
      return { ok: false, error: 'defaultThinkingLevel 只能是 ' + THINKING_LEVELS.join(' / ') + ' 或 null' }
    }
    out.defaultThinkingLevel = value
    touched = true
  }
  for (const field of ['contextWindow', 'maxTokens']) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue
    const value = input[field]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_TOKEN_LIMIT || value > MAX_TOKEN_LIMIT) {
      return { ok: false, error: field + ' 必须是 ' + MIN_TOKEN_LIMIT + '..' + MAX_TOKEN_LIMIT + ' 的整数' }
    }
    out[field] = value
    touched = true
  }
  if (!touched) return { ok: false, error: '没有可保存的字段（defaultThinkingLevel / contextWindow / maxTokens）' }
  return { ok: true, error: '', value: out }
}

/** settings.json 里的 modelThinkingLevels 更新（null = 删除该键；清空后删除整张表）。 */
export function applyModelThinkingLevel(document, provider, id, level) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const key = provider + '/' + id
  const table = Object.assign({}, isPlainObject(next.modelThinkingLevels) ? next.modelThinkingLevels : {})
  if (level === null) delete table[key]
  else table[key] = level
  if (Object.keys(table).length === 0) delete next.modelThinkingLevels
  else next.modelThinkingLevels = table
  return next
}

/**
 * models.json 的 token 上限更新：
 *   - 该 provider 的 models[] 里有同 id 条目 → 直接改它（自定义 provider 的模型都在这里）；
 *   - 否则写入 providers[provider].modelOverrides[id]（内置模型只能用 override 覆盖）。
 * 保留未知字段；provider 不存在时创建 `{ modelOverrides: { ... } }`。
 */
export function applyModelTokenLimits(document, provider, id, limits) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const providers = Object.assign({}, isPlainObject(next.providers) ? next.providers : {})
  const config = Object.assign({}, isPlainObject(providers[provider]) ? providers[provider] : {})
  const hasTokens = limits.contextWindow !== undefined || limits.maxTokens !== undefined
  if (hasTokens) {
    const list = Array.isArray(config.models) ? config.models.slice() : []
    let hit = -1
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i]
      if (isPlainObject(item) && item.id === id) { hit = i; break }
    }
    if (hit >= 0) {
      const updated = Object.assign({}, list[hit])
      if (limits.contextWindow !== undefined) updated.contextWindow = limits.contextWindow
      if (limits.maxTokens !== undefined) updated.maxTokens = limits.maxTokens
      list[hit] = updated
      config.models = list
    } else {
      const overrides = Object.assign({}, isPlainObject(config.modelOverrides) ? config.modelOverrides : {})
      const previous = isPlainObject(overrides[id]) ? overrides[id] : {}
      const updated = Object.assign({}, previous)
      if (limits.contextWindow !== undefined) updated.contextWindow = limits.contextWindow
      if (limits.maxTokens !== undefined) updated.maxTokens = limits.maxTokens
      overrides[id] = updated
      config.modelOverrides = overrides
    }
  }
  providers[provider] = config
  next.providers = providers
  return next
}

/**
 * 带串行写队列的存储。host 的 apply 作用域只建一次（所有请求共享同一条队列）。
 */
export function createAgentSettingsStore({ agentDir }) {
  const paths = agentSettingsPaths(agentDir)
  let queue = Promise.resolve()

  const enqueue = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  const readUnsafe = () => {
    const settingsDoc = readJsonObject(paths.settingsPath)
    if (!settingsDoc.ok) return { ok: false, error: 'settings.json 读取失败：' + settingsDoc.error, filePath: paths.settingsPath, modelsPath: paths.modelsPath }
    const modelsDoc = readJsonObject(paths.modelsPath)
    if (!modelsDoc.ok) return { ok: false, error: 'models.json 读取失败：' + modelsDoc.error, filePath: paths.settingsPath, modelsPath: paths.modelsPath }
    return buildAgentSettingsView({ settingsDoc: settingsDoc.value, modelsDoc: modelsDoc.value, agentDir: paths.agentDir })
  }

  /**
   * models.json 全量配置视图（Provider + API Key + 模型全部字段）。
   * 与命令行 `/superpi-models` 读同一份文件；坏的 providers 形态同样拒绝覆盖。
   */
  const modelsViewOf = (doc) => Object.assign({ ok: true }, modelsDocumentViewOf(doc), { filePath: paths.modelsPath })

  /** 在同一个串行写队列里读-改-写 models.json（与 /model-config 共享队列，避免并发覆盖）。 */
  const mutateModels = (fn, extra) => enqueue(() => {
    const modelsDoc = readJsonObject(paths.modelsPath)
    if (!modelsDoc.ok) throw httpError('models.json 不可写：' + modelsDoc.error, 409)
    if (modelsDoc.value.providers !== undefined && !isPlainObject(modelsDoc.value.providers)) {
      throw httpError('models.json 不可写：providers 必须是对象', 409)
    }
    const next = fn(modelsDoc.value)
    writeJsonAtomic(paths.modelsPath, next)
    const view = modelsViewOf(next)
    if (extra !== undefined) Object.assign(view, extra)
    return view
  })

  return {
    paths,
    /** 读视图。坏文件返回 `{ ok:false, error }`，不抛。 */
    async read() {
      return enqueue(() => readUnsafe())
    },
    /** 合并式补丁。校验失败 400，坏文件 409，写盘失败 500。 */
    async patch(input) {
      const checked = validateAgentSettingsPatch(input)
      if (!checked.ok) throw httpError(checked.error, 400)
      return enqueue(() => {
        const settingsDoc = readJsonObject(paths.settingsPath)
        if (!settingsDoc.ok) throw httpError('settings.json 不可写：' + settingsDoc.error, 409)
        const modelsDoc = readJsonObject(paths.modelsPath)
        if (!modelsDoc.ok) throw httpError('models.json 读取失败：' + modelsDoc.error, 409)
        const next = applyAgentSettingsPatch(settingsDoc.value, checked.patch)
        writeJsonAtomic(paths.settingsPath, next)
        return buildAgentSettingsView({ settingsDoc: next, modelsDoc: modelsDoc.value, agentDir: paths.agentDir })
      })
    },
    /** models.json 全量配置视图（只读不写盘）。 */
    async readModelsConfig() {
      return enqueue(() => {
        const modelsDoc = readJsonObject(paths.modelsPath)
        if (!modelsDoc.ok) return { ok: false, error: 'models.json 读取失败：' + modelsDoc.error, filePath: paths.modelsPath }
        if (modelsDoc.value.providers !== undefined && !isPlainObject(modelsDoc.value.providers)) {
          return { ok: false, error: 'models.json 读取失败：providers 必须是对象', filePath: paths.modelsPath }
        }
        return modelsViewOf(modelsDoc.value)
      })
    },
    /** 新建 / 更新 / 重命名 Provider（可写 API Key / baseUrl / api / headers / compat 等全部字段）。 */
    async saveProvider(input) {
      const checked = validateProviderInput(input)
      if (!checked.ok) throw httpError(checked.error, 400)
      const { id, previousId } = checked.value
      return mutateModels((doc) => {
        const providers = isPlainObject(doc.providers) ? doc.providers : {}
        if (previousId === '' && Object.prototype.hasOwnProperty.call(providers, id)) {
          throw httpError('Provider 已存在：' + id + '（请从列表编辑，避免覆盖已有配置）', 400)
        }
        if (previousId !== '' && previousId !== id) {
          if (Object.prototype.hasOwnProperty.call(providers, id)) throw httpError('目标 Provider id 已存在：' + id, 400)
          if (Object.prototype.hasOwnProperty.call(providers, previousId) === false) throw httpError('Provider 不存在：' + previousId, 400)
        }
        return applyProviderPatch(doc, checked.value)
      }, {
        saved: { kind: 'provider', id, ...(previousId !== '' && previousId !== id ? { previousId } : {}) },
      })
    },
    /** 删除整个 Provider（连同其 models / modelOverrides）。 */
    async deleteProvider(input) {
      if (!isPlainObject(input) || typeof input.id !== 'string' || input.id.trim() === '') throw httpError('Provider id 必填', 400)
      const id = input.id.trim()
      if (id.length > 128) throw httpError('Provider id 过长', 400)
      return mutateModels(doc => applyProviderDelete(doc, { id }), { deleted: { kind: 'provider', id } })
    },
    /** 新建 / 更新模型（models[]）或模型覆盖项（modelOverrides）。 */
    async saveModel(input) {
      const checked = validateModelInput(input)
      if (!checked.ok) throw httpError(checked.error, 400)
      let saved = null
      const view = await mutateModels((doc) => {
        const providers = isPlainObject(doc.providers) ? doc.providers : {}
        if (Object.prototype.hasOwnProperty.call(providers, checked.value.provider) === false) {
          throw httpError('Provider 不存在：' + checked.value.provider + '（请先创建 Provider）', 400)
        }
        const config = isPlainObject(providers[checked.value.provider]) ? providers[checked.value.provider] : {}
        const fromId = checked.value.previousId !== '' ? checked.value.previousId : checked.value.id
        if (checked.value.previousId === '' && checked.value.mode === 'model' && Array.isArray(config.models) && config.models.some(item => isPlainObject(item) && item.id === checked.value.id)) {
          throw httpError('模型已存在：' + checked.value.id + '（请从列表编辑，避免覆盖已有配置）', 400)
        }
        if (checked.value.previousId === '' && checked.value.mode === 'override' && isPlainObject(config.modelOverrides) && isPlainObject(config.modelOverrides[checked.value.id])) {
          throw httpError('覆盖项已存在：' + checked.value.id + '（请从列表编辑，避免覆盖已有配置）', 400)
        }
        let resolvedMode = checked.value.mode
        if (resolvedMode === 'auto') {
          const inModels = Array.isArray(config.models) && config.models.some(item => isPlainObject(item) && item.id === fromId)
          const inOverrides = isPlainObject(config.modelOverrides) && Object.prototype.hasOwnProperty.call(config.modelOverrides, fromId)
          resolvedMode = inModels ? 'model' : (inOverrides ? 'override' : 'override')
          const rechecked = validateModelInput(Object.assign({}, input, { mode: resolvedMode }))
          if (!rechecked.ok) throw httpError(rechecked.error, 400)
          checked.value = rechecked.value
        }
        if (resolvedMode === 'override') {
          const existingOverrides = isPlainObject(config.modelOverrides) ? config.modelOverrides : {}
          const existed = isPlainObject(existingOverrides[fromId])
          const hasValue = Object.keys(checked.value.fields).some(key => checked.value.fields[key] !== null && checked.value.fields[key] !== undefined)
          if (!existed && !hasValue) throw httpError('覆盖项不能为空（至少设置一个字段）', 400)
        }
        const value = Object.assign({}, checked.value, { mode: resolvedMode })
        saved = { kind: 'model', provider: value.provider, id: value.id, mode: resolvedMode }
        if (value.previousId !== '' && value.previousId !== value.id) saved.previousId = value.previousId
        return applyModelPatch(doc, value)
      })
      view.saved = saved
      return view
    },
    /** 删除模型（models[]）或模型覆盖项（modelOverrides）。 */
    async deleteModel(input) {
      if (!isPlainObject(input) || typeof input.provider !== 'string' || input.provider.trim() === '' || typeof input.id !== 'string' || input.id.trim() === '') {
        throw httpError('provider 与模型 id 必填', 400)
      }
      const provider = input.provider.trim()
      const id = input.id.trim()
      const mode = input.mode === undefined ? 'auto' : input.mode
      if (mode !== 'auto' && mode !== 'model' && mode !== 'override') throw httpError('mode 只能是 auto / model / override', 400)
      if (provider.length > 128 || id.length > 256) throw httpError('provider 或模型 id 过长', 400)
      return mutateModels(doc => applyModelDelete(doc, { provider, id, mode }), {
        deleted: { kind: 'model', provider, id, mode },
      })
    },
    /** 模型配置：默认思考等级写 settings.json，token 上限写 models.json。 */
    async setModelConfig(input) {
      const checked = validateModelConfigInput(input)
      if (!checked.ok) throw httpError(checked.error, 400)
      const value = checked.value
      return enqueue(() => {
        const settingsDoc = readJsonObject(paths.settingsPath)
        if (!settingsDoc.ok) throw httpError('settings.json 不可写：' + settingsDoc.error, 409)
        const modelsDoc = readJsonObject(paths.modelsPath)
        if (!modelsDoc.ok) throw httpError('models.json 不可写：' + modelsDoc.error, 409)
        let nextSettings = settingsDoc.value
        let nextModels = modelsDoc.value
        if (value.defaultThinkingLevel !== undefined) {
          nextSettings = applyModelThinkingLevel(nextSettings, value.provider, value.id, value.defaultThinkingLevel)
          writeJsonAtomic(paths.settingsPath, nextSettings)
        }
        if (value.contextWindow !== undefined || value.maxTokens !== undefined) {
          nextModels = applyModelTokenLimits(nextModels, value.provider, value.id, {
            contextWindow: value.contextWindow,
            maxTokens: value.maxTokens,
          })
          writeJsonAtomic(paths.modelsPath, nextModels)
        }
        const view = buildAgentSettingsView({ settingsDoc: nextSettings, modelsDoc: nextModels, agentDir: paths.agentDir })
        view.model = value.provider + '/' + value.id
        return view
      })
    },
  }
}
