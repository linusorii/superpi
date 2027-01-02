/**
 * superpi-models.mjs —— models.json（Provider 与模型全参数）的唯一模型层。
 *
 * 为什么放在 extensions/：
 *   面板（host 的 /models-config 路由）和命令行 TUI（`/superpi-models` 扩展）必须
 *   读写**同一份** `<agentDir>/models.json`，并且用**同一套**字段定义与校验规则。
 *   放在 extensions/ 后两端都能 import 这一份；扩展被原样复制到
 *   `<piAgentDir>/extensions/` 时相对引用仍指向同一内容，零复制、零分叉。
 *
 * 三条不可退让的规则（与 src/agent-settings.mjs 一致）：
 *   1. 只改目标键 —— 未知字段、嵌套未知字段、`$schema` 一律原样保留；
 *   2. 坏 JSON 绝不覆盖 —— 读返回 `{ ok:false }`，写抛 409；
 *   3. 原子写 + 串行 —— tmp + rename；store 内部一条写队列。
 *
 * 字段覆盖 pi 1.5.2 的 models.json 全部文档化字段（见
 * node_modules/@earendil-works/pi-coding-agent/docs/models-configuration.md）：
 *   Provider: name / baseUrl / apiKey / api / oauth / headers / compat / authHeader
 *   模型:     id / name / api / baseUrl / reasoning / thinkingLevelMap / input /
 *             inputLimits / cost / promptCache / contextWindow / maxTokens /
 *             samplingParams / samplingParamsByThinkingLevel / headers / compat
 *   Override: 除 id / api / baseUrl 之外的模型字段（+ cost 可部分字段）
 *
 * 本文件只依赖 node 内建模块：host 与 pi 扩展都能直接加载。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const MODELS_FILE_NAME = 'models.json'
export const SETTINGS_FILE_NAME = 'settings.json'

/** 模型输入模态（与 pi-ai 的 ModelInputModalitySchema 一致）。 */
export const MODEL_INPUT_MODALITIES = ['text', 'image']

/** thinkingLevelMap 的合法键（与 pi-ai 的 ThinkingLevelMapSchema 一致）。 */
export const THINKING_LEVEL_MAP_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** pi 文档列出的 API 协议；`api` 字段仍允许自定义字符串。 */
export const MODEL_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'bedrock-converse-stream',
  'mistral-conversations',
  'azure-openai-responses',
  'openai-codex-responses',
  'typesafe-system-one',
  'cloudflare-workers-ai-system-one',
]

export const MIN_TOKEN_LIMIT = 1
export const MAX_TOKEN_LIMIT = 10000000

/**
 * 字段元数据：面板表单与 TUI 字段菜单都按这里渲染。
 *
 * `type`：string | secret | boolean | enum | api | json | text-list | number
 * `jsonKind`：json 字段期望的 JSON 根类型（object / array / any）
 */
export const PROVIDER_FIELD_DEFS = Object.freeze([
  { key: 'name', type: 'string', label: { zh: '显示名称', en: 'Display name' }, hint: { zh: 'Provider 的显示名（可选）', en: 'Optional display name' } },
  { key: 'baseUrl', type: 'string', label: { zh: 'Base URL', en: 'Base URL' }, hint: { zh: 'API 基础地址，如 https://api.example.com/v1', en: 'API base URL, e.g. https://api.example.com/v1' } },
  { key: 'api', type: 'api', label: { zh: 'API 协议', en: 'API' }, options: MODEL_APIS, hint: { zh: 'openai-completions / openai-responses / anthropic-messages …', en: 'openai-completions / openai-responses / anthropic-messages …' } },
  { key: 'apiKey', type: 'secret', label: { zh: 'API Key', en: 'API Key' }, hint: { zh: '明文密钥，或 $ENV 环境变量，或 !命令输出', en: 'Literal key, $ENV interpolation, or !command output' } },
  { key: 'oauth', type: 'enum', options: ['radius'], label: { zh: 'OAuth 登录', en: 'OAuth' }, hint: { zh: '仅 radius（需要 baseUrl）', en: 'Only radius (requires baseUrl)' } },
  { key: 'authHeader', type: 'boolean', label: { zh: 'authHeader', en: 'authHeader' }, hint: { zh: '发送 Authorization: Bearer', en: 'Send Authorization: Bearer' } },
  { key: 'headers', type: 'json', jsonKind: 'object', label: { zh: '请求头（headers）', en: 'Headers' }, hint: { zh: 'JSON 对象；值支持 $ENV / !command', en: 'JSON object; values resolve like apiKey' } },
  { key: 'compat', type: 'json', jsonKind: 'object', label: { zh: '兼容项（compat）', en: 'Compat' }, hint: { zh: 'JSON 对象：Provider 级兼容覆盖', en: 'JSON object: provider-level compatibility overrides' } },
])

export const MODEL_FIELD_DEFS = Object.freeze([
  { key: 'id', type: 'string', required: true, label: { zh: '模型 ID', en: 'Model ID' }, hint: { zh: '发送给 API 的模型 ID（必填）', en: 'Model ID sent to the API (required)' } },
  { key: 'name', type: 'string', label: { zh: '显示名称', en: 'Display name' }, hint: { zh: '模型显示名（可选）', en: 'Optional display name' } },
  { key: 'api', type: 'api', label: { zh: 'API 协议覆盖', en: 'API override' }, options: MODEL_APIS, hint: { zh: '覆盖 Provider 的 api（可选）', en: 'Overrides provider api (optional)' } },
  { key: 'baseUrl', type: 'string', label: { zh: 'Base URL 覆盖', en: 'Base URL override' }, hint: { zh: '覆盖 Provider 的 baseUrl（可选）', en: 'Overrides provider baseUrl (optional)' } },
  { key: 'reasoning', type: 'boolean', label: { zh: '支持思考', en: 'Reasoning' }, hint: { zh: '模型是否支持 reasoning / thinking', en: 'Whether the model supports thinking' } },
  { key: 'thinkingLevelMap', type: 'json', jsonKind: 'object', label: { zh: '思考档位映射', en: 'Thinking level map' }, hint: { zh: 'JSON 对象：档位 → 发送值；null 表示该档位不支持', en: 'JSON object: level → provider value; null marks unsupported' } },
  { key: 'input', type: 'text-list', options: MODEL_INPUT_MODALITIES, label: { zh: '输入模态', en: 'Input modalities' }, hint: { zh: '模型声明支持的输入类型（默认 ["text"]）', en: 'Declared input modalities (default ["text"])' } },
  { key: 'contextWindow', type: 'number', label: { zh: '输入 token 上限', en: 'Input token limit' }, hint: { zh: '上下文窗口（token）；默认 128000', en: 'Context window in tokens; default 128000' } },
  { key: 'maxTokens', type: 'number', label: { zh: '输出 token 上限', en: 'Output token limit' }, hint: { zh: '最大输出 token；默认 16384', en: 'Maximum output tokens; default 16384' } },
  { key: 'cost', type: 'json', jsonKind: 'object', label: { zh: '费用（cost）', en: 'Cost' }, hint: { zh: 'JSON 对象：input / output / cacheRead / cacheWrite（USD / 百万 token），可含 tiers', en: 'JSON object: input / output / cacheRead / cacheWrite (USD per M tokens), optional tiers' } },
  { key: 'inputLimits', type: 'json', jsonKind: 'object', label: { zh: '输入限制（inputLimits）', en: 'Input limits' }, hint: { zh: 'JSON 对象：maxRequestBytes / images.resize / images.maxPerMessage 等', en: 'JSON object: maxRequestBytes / images.resize / images.maxPerMessage …' } },
  { key: 'promptCache', type: 'json', jsonKind: 'object', label: { zh: '提示缓存（promptCache）', en: 'Prompt cache' }, hint: { zh: 'JSON 对象：short / long 保留秒数', en: 'JSON object: short / long retention seconds' } },
  { key: 'samplingParams', type: 'json', jsonKind: 'object', label: { zh: '采样参数（samplingParams）', en: 'Sampling params' }, hint: { zh: 'JSON 对象：合并进每次请求体（仅 OpenAI 兼容 API）', en: 'JSON object merged into every request body' } },
  { key: 'samplingParamsByThinkingLevel', type: 'json', jsonKind: 'object', label: { zh: '按思考档位采样参数', en: 'Sampling params by thinking level' }, hint: { zh: 'JSON 对象：档位 → 采样参数，合并覆盖 samplingParams', en: 'JSON object: level → params, merged over samplingParams' } },
  { key: 'headers', type: 'json', jsonKind: 'object', label: { zh: '请求头（headers）', en: 'Headers' }, hint: { zh: 'JSON 对象；值支持 $ENV / !command', en: 'JSON object; values resolve like apiKey' } },
  { key: 'compat', type: 'json', jsonKind: 'object', label: { zh: '兼容项（compat）', en: 'Compat' }, hint: { zh: 'JSON 对象：模型级兼容覆盖（优先于 Provider）', en: 'JSON object: model-level compatibility overrides' } },
])

/** modelOverrides 支持字段：模型字段去掉 id / api / baseUrl（pi 的 ModelOverrideSchema）。 */
export const OVERRIDE_FIELD_DEFS = Object.freeze(
  MODEL_FIELD_DEFS.filter(def => def.key !== 'id' && def.key !== 'api' && def.key !== 'baseUrl'),
)

const PROVIDER_KEYS = new Set(['name', 'baseUrl', 'apiKey', 'api', 'oauth', 'headers', 'compat', 'authHeader', 'models', 'modelOverrides'])
const MODEL_KEYS = new Set(MODEL_FIELD_DEFS.map(def => def.key))
const OVERRIDE_KEYS = new Set(OVERRIDE_FIELD_DEFS.map(def => def.key))

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message, statusCode) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

function jsonSafe(value) {
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return { ok: false, error: '值无法序列化为 JSON' }
    return { ok: true, value: JSON.parse(encoded) }
  } catch (error) {
    return { ok: false, error: '值无法序列化为 JSON：' + String(error?.message ?? error) }
  }
}

function normalizeAgentDirInput(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text
}

/** 与 src/runtime-extensions.mjs 的 runtimeSessionOptions 同一套默认约定。 */
export function resolveAgentDir({ env = process.env, home = os.homedir() } = {}) {
  const explicit = env?.SUPERPI_CODING_AGENT_DIR || env?.PI_CODING_AGENT_DIR || ''
  if (explicit === '~') return home
  if (explicit !== '') return /^[~][\\/]/.test(explicit) ? path.join(home, explicit.slice(2)) : path.resolve(explicit)
  const configDir = env?.SUPERPI_CONFIG_DIR || env?.PI_CONFIG_DIR || '.pi'
  const base = path.isAbsolute(configDir) ? configDir : path.join(home, configDir)
  return path.join(base, 'agent')
}

export function resolveAgentSettingsPath({ agentDir, env = process.env, home = os.homedir() } = {}) {
  const dir = normalizeAgentDirInput(agentDir) || resolveAgentDir({ env, home })
  return path.join(dir, SETTINGS_FILE_NAME)
}

export function resolveModelsPath({ agentDir, env = process.env, home = os.homedir() } = {}) {
  const override = env?.SUPERPI_MODELS_PATH
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override)
  const dir = normalizeAgentDirInput(agentDir) || resolveAgentDir({ env, home })
  return path.join(dir, MODELS_FILE_NAME)
}

/** 与 src/agent-settings.mjs 的 readJsonObject 同一语义（TUI 扩展无法 import src/）。 */
export function readJsonObjectFile(filePath) {
  if (typeof filePath !== 'string' || filePath === '') {
    return { exists: false, ok: false, value: {}, error: '配置文件路径不可用' }
  }
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: true, value: {}, error: '' }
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

/** tmp + rename 原子写（保留 2 空格缩进与结尾换行，与 pi 自己的写盘格式一致）。 */
export function writeJsonFileAtomic(filePath, value) {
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

/* ------------------------------------------------------------ 校验基础 */

function validateString(value, label, { required = false, max = 4096 } = {}) {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false, error: label + ' 必须是字符串' }
  // pi 的 JSON Schema 对 name / baseUrl 这类可选字符串声明了 minLength: 1：
  // 写进去一个空串会让整个 models.json 校验失败（所有模型一起失效）。
  // 删除字段的语义是 null（见 apply*Patch 的 delete），空串一律拒绝。
  if (value.trim() === '') return { ok: false, error: label + ' 不能为空（删除该字段请用 null / 清空表单）' }
  if (value.length > max) return { ok: false, error: label + ' 过长（上限 ' + String(max) + ' 字符）' }
  return { ok: true, value }
}

function validateBooleanOrNull(value, label) {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'boolean') return { ok: false, error: label + ' 必须是布尔值' }
  return { ok: true, value }
}

function validateTokenLimit(value, label) {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_TOKEN_LIMIT || value > MAX_TOKEN_LIMIT) {
    return { ok: false, error: label + ' 必须是 ' + String(MIN_TOKEN_LIMIT) + '..' + String(MAX_TOKEN_LIMIT) + ' 的整数' }
  }
  return { ok: true, value }
}

function validateHeadersObject(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return { ok: false, error: label + '.' + key + ' 必须是字符串' }
  }
  return { ok: true, value: jsonSafe(value).value }
}

function validateThinkingLevelMap(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  const next = {}
  for (const [key, item] of Object.entries(value)) {
    if (!THINKING_LEVEL_MAP_KEYS.includes(key)) return { ok: false, error: label + ' 不支持档位：' + key + '（允许 ' + THINKING_LEVEL_MAP_KEYS.join(' / ') + '）' }
    if (item !== null && typeof item !== 'string') return { ok: false, error: label + '.' + key + ' 必须是字符串或 null' }
    next[key] = item
  }
  return { ok: true, value: next }
}

function validateInputModalities(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!Array.isArray(value)) return { ok: false, error: label + ' 必须是模态数组' }
  const seen = new Set()
  for (const item of value) {
    if (!MODEL_INPUT_MODALITIES.includes(item)) return { ok: false, error: label + ' 只能包含 ' + MODEL_INPUT_MODALITIES.join(' / ') }
    if (seen.has(item)) return { ok: false, error: label + ' 含重复项：' + item }
    seen.add(item)
  }
  return { ok: true, value: value.slice() }
}

function validateNumberField(object, key, label, { minimum = 0, exclusiveMinimum = false, integer = false } = {}) {
  if (!Object.prototype.hasOwnProperty.call(object, key)) return ''
  const value = object[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return label + '.' + key + ' 必须是数字'
  if (integer && !Number.isInteger(value)) return label + '.' + key + ' 必须是整数'
  if (exclusiveMinimum ? value <= minimum : value < minimum) return label + '.' + key + ' 必须大于 ' + String(minimum)
  return ''
}

function validateCostObject(value, label, { partial = false } = {}) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  const rates = ['input', 'output', 'cacheRead', 'cacheWrite']
  for (const rate of rates) {
    if (partial && Object.prototype.hasOwnProperty.call(value, rate) === false) continue
    if (Object.prototype.hasOwnProperty.call(value, rate) === false) {
      if (partial) continue
      return { ok: false, error: label + '.' + rate + ' 必填（USD / 百万 token）' }
    }
    const invalid = validateNumberField(value, rate, label)
    if (invalid !== '') return { ok: false, error: invalid }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'tiers') && value.tiers !== null) {
    if (!Array.isArray(value.tiers)) return { ok: false, error: label + '.tiers 必须是数组' }
    for (let index = 0; index < value.tiers.length; index += 1) {
      const tier = value.tiers[index]
      const tierLabel = label + '.tiers[' + String(index) + ']'
      if (!isPlainObject(tier)) return { ok: false, error: tierLabel + ' 必须是对象' }
      for (const requiredKey of ['inputTokensAbove', ...rates]) {
        if (Object.prototype.hasOwnProperty.call(tier, requiredKey) === false) return { ok: false, error: tierLabel + '.' + requiredKey + ' 必填' }
        const invalid = validateNumberField(tier, requiredKey, tierLabel)
        if (invalid !== '') return { ok: false, error: invalid }
      }
    }
  }
  return { ok: true, value: jsonSafe(value).value }
}

function validateInputLimits(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  if (Object.prototype.hasOwnProperty.call(value, 'maxRequestBytes')) {
    const item = value.maxRequestBytes
    if (!Number.isInteger(item) || item < 1) return { ok: false, error: label + '.maxRequestBytes 必须是正整数' }
  }
  if (Object.prototype.hasOwnProperty.call(value, 'images')) {
    const images = value.images
    if (!isPlainObject(images)) return { ok: false, error: label + '.images 必须是对象' }
    for (const key of ['maxPerMessage', 'maxPerRequest']) {
      if (Object.prototype.hasOwnProperty.call(images, key) && (!Number.isInteger(images[key]) || images[key] < 1)) {
        return { ok: false, error: label + '.images.' + key + ' 必须是正整数' }
      }
    }
    if (Object.prototype.hasOwnProperty.call(images, 'resize')) {
      const resize = images.resize
      if (!isPlainObject(resize)) return { ok: false, error: label + '.images.resize 必须是对象' }
      for (const key of ['maxWidth', 'maxHeight', 'maxBytes']) {
        if (Object.prototype.hasOwnProperty.call(resize, key) && (!Number.isInteger(resize[key]) || resize[key] < 1)) {
          return { ok: false, error: label + '.images.resize.' + key + ' 必须是正整数' }
        }
      }
      if (Object.prototype.hasOwnProperty.call(resize, 'jpegQuality') && (!Number.isInteger(resize.jpegQuality) || resize.jpegQuality < 1 || resize.jpegQuality > 100)) {
        return { ok: false, error: label + '.images.resize.jpegQuality 必须是 1..100 的整数' }
      }
    }
  }
  return { ok: true, value: jsonSafe(value).value }
}

function validatePromptCache(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  for (const key of ['short', 'long']) {
    if (Object.prototype.hasOwnProperty.call(value, key) && (typeof value[key] !== 'number' || !Number.isFinite(value[key]) || value[key] <= 0)) {
      return { ok: false, error: label + '.' + key + ' 必须大于 0' }
    }
  }
  return { ok: true, value: jsonSafe(value).value }
}

function validatePlainObject(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  return { ok: true, value: jsonSafe(value).value }
}

function validateSamplingParamsByLevel(value, label) {
  if (value === null) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: label + ' 必须是 JSON 对象' }
  for (const [key, item] of Object.entries(value)) {
    if (!THINKING_LEVEL_MAP_KEYS.includes(key)) return { ok: false, error: label + ' 不支持档位：' + key }
    if (!isPlainObject(item)) return { ok: false, error: label + '.' + key + ' 必须是 JSON 对象' }
  }
  return { ok: true, value: jsonSafe(value).value }
}

function validateFieldByDef(def, value, label, { partialCost = false } = {}) {
  if (value === undefined) return { ok: false, error: label + ' 缺失' }
  if (value === null) {
    if (def.required === true) return { ok: false, error: label + ' 不能为空' }
    return { ok: true, value: null }
  }
  switch (def.type) {
    case 'string': {
      const max = def.key === 'baseUrl' ? 4096 : 512
      return validateString(value, label, { required: false, max })
    }
    case 'secret': {
      if (typeof value !== 'string') return { ok: false, error: label + ' 必须是字符串' }
      if (value.trim() === '') return { ok: false, error: label + ' 不能为空（删除该字段请用 null / 清空表单）' }
      if (value.length > 8192) return { ok: false, error: label + ' 过长（上限 8192 字符）' }
      return { ok: true, value }
    }
    case 'api': {
      if (typeof value !== 'string') return { ok: false, error: label + ' 必须是字符串' }
      if (value.trim() === '') return { ok: false, error: label + ' 不能为空' }
      if (value.length > 128) return { ok: false, error: label + ' 过长（上限 128 字符）' }
      return { ok: true, value: value.trim() }
    }
    case 'enum': {
      if (!def.options.includes(value)) return { ok: false, error: label + ' 只能是 ' + def.options.join(' / ') }
      return { ok: true, value }
    }
    case 'boolean':
      return validateBooleanOrNull(value, label)
    case 'number':
      return validateTokenLimit(value, label)
    case 'text-list':
      return validateInputModalities(value, label)
    case 'json': {
      switch (def.key) {
        case 'thinkingLevelMap': return validateThinkingLevelMap(value, label)
        case 'cost': return validateCostObject(value, label, { partial: partialCost })
        case 'inputLimits': return validateInputLimits(value, label)
        case 'promptCache': return validatePromptCache(value, label)
        case 'headers': return validateHeadersObject(value, label)
        case 'samplingParamsByThinkingLevel': return validateSamplingParamsByLevel(value, label)
        default: return validatePlainObject(value, label)
      }
    }
    default:
      return { ok: false, error: label + ' 字段类型未知：' + def.type }
  }
}

/* -------------------------------------------------------------- Provider */

export function validateProviderInput(input) {
  if (!isPlainObject(input)) return { ok: false, error: 'body 必须是 JSON 对象' }
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (id === '') return { ok: false, error: 'Provider id 必填' }
  if (id.length > 128) return { ok: false, error: 'Provider id 过长（上限 128 字符）' }
  if (/[\\/]/.test(id)) return { ok: false, error: 'Provider id 不能包含 / 或 \\' }
  const previousId = typeof input.previousId === 'string' && input.previousId.trim() !== '' ? input.previousId.trim() : ''
  if (previousId !== '' && (previousId.length > 128 || /[\\/]/.test(previousId))) return { ok: false, error: 'previousId 非法' }
  const allowed = new Set(['id', 'previousId', ...PROVIDER_FIELD_DEFS.map(def => def.key)])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { ok: false, error: '不支持的 Provider 字段：' + key }
  }
  const fields = {}
  for (const def of PROVIDER_FIELD_DEFS) {
    if (Object.prototype.hasOwnProperty.call(input, def.key) === false) continue
    const checked = validateFieldByDef(def, input[def.key], def.label.zh)
    if (!checked.ok) return { ok: false, error: checked.error }
    fields[def.key] = checked.value
  }
  if (previousId === '' && Object.keys(fields).length === 0) {
    // 新建 Provider 允许只有 id（pi 里可以稍后补 baseUrl / api），但保留这条路径的合法性。
  }
  return { ok: true, error: '', value: { id, previousId, fields } }
}

export function applyProviderPatch(document, value) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const providers = Object.assign({}, isPlainObject(next.providers) ? next.providers : {})
  const { id, previousId, fields } = value
  const existingKey = previousId !== '' ? previousId : id
  const existing = isPlainObject(providers[existingKey]) ? providers[existingKey] : {}
  const updated = Object.assign({}, existing)
  for (const [key, raw] of Object.entries(fields)) {
    if (raw === null) delete updated[key]
    else updated[key] = raw
  }
  if (previousId !== '' && previousId !== id) {
    delete providers[previousId]
  }
  providers[id] = updated
  next.providers = providers
  return next
}

export function applyProviderDelete(document, { id }) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const providers = Object.assign({}, isPlainObject(next.providers) ? next.providers : {})
  if (!Object.prototype.hasOwnProperty.call(providers, id)) throw fail('Provider 不存在：' + id, 400)
  delete providers[id]
  next.providers = providers
  return next
}

/* ----------------------------------------------------------------- Model */

function modelFieldDefsFor(mode) {
  return mode === 'override' ? OVERRIDE_FIELD_DEFS : MODEL_FIELD_DEFS
}

export function validateModelInput(input) {
  if (!isPlainObject(input)) return { ok: false, error: 'body 必须是 JSON 对象' }
  const provider = typeof input.provider === 'string' ? input.provider.trim() : ''
  if (provider === '') return { ok: false, error: 'provider 必填' }
  if (provider.length > 128) return { ok: false, error: 'provider 过长' }
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (id === '') return { ok: false, error: '模型 id 必填' }
  if (id.length > 256) return { ok: false, error: '模型 id 过长（上限 256 字符）' }
  const previousId = typeof input.previousId === 'string' && input.previousId.trim() !== '' ? input.previousId.trim() : ''
  if (previousId.length > 256) return { ok: false, error: 'previousId 过长' }
  const modeRaw = input.mode === undefined ? 'auto' : input.mode
  if (modeRaw !== 'auto' && modeRaw !== 'model' && modeRaw !== 'override') {
    return { ok: false, error: 'mode 只能是 auto / model / override' }
  }
  const defs = modelFieldDefsFor(modeRaw === 'auto' ? 'model' : modeRaw)
  const allowedKeys = new Set(['provider', 'id', 'previousId', 'mode', ...defs.map(def => def.key)])
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) return { ok: false, error: '不支持的模型字段：' + key }
  }
  const fields = {}
  for (const def of defs) {
    if (def.key === 'id') continue
    if (Object.prototype.hasOwnProperty.call(input, def.key) === false) continue
    // auto 的最终落点要等读到文档才知道（models[] 命中 = model，否则 = override）；
    // cost 在 auto 下先按严格模型（必填四费率）校验，store 在解析成 override 后再按
    // Partial 语义复用一遍 validateModelInput —— 避免「模型里写进残缺 cost」。
    const checked = validateFieldByDef(def, input[def.key], def.label.zh, { partialCost: modeRaw === 'override' })
    if (!checked.ok) return { ok: false, error: checked.error }
    fields[def.key] = checked.value
  }
  return { ok: true, error: '', value: { provider, id, previousId, mode: modeRaw, fields } }
}

function resolveModelMode(config, id, requested) {
  if (requested !== 'auto') return requested
  const list = Array.isArray(config.models) ? config.models : []
  return list.some(item => isPlainObject(item) && item.id === id) ? 'model' : 'override'
}

export function applyModelPatch(document, value) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const providers = Object.assign({}, isPlainObject(next.providers) ? next.providers : {})
  if (!Object.prototype.hasOwnProperty.call(providers, value.provider)) {
    throw fail('Provider 不存在：' + value.provider + '（请先创建 Provider）', 400)
  }
  const config = Object.assign({}, isPlainObject(providers[value.provider]) ? providers[value.provider] : {})
  const mode = resolveModelMode(config, value.previousId !== '' ? value.previousId : value.id, value.mode)
  const fromId = value.previousId !== '' ? value.previousId : value.id
  if (mode === 'override') {
    for (const forbidden of ['api', 'baseUrl']) {
      if (value.fields[forbidden] !== undefined && value.fields[forbidden] !== null) {
        throw fail('modelOverrides 不支持字段：' + forbidden, 400)
      }
    }
    const overrides = Object.assign({}, isPlainObject(config.modelOverrides) ? config.modelOverrides : {})
    const existing = isPlainObject(overrides[fromId]) ? overrides[fromId] : {}
    const updated = Object.assign({}, existing)
    for (const [key, raw] of Object.entries(value.fields)) {
      if (raw === null) delete updated[key]
      else updated[key] = raw
    }
    if (fromId !== value.id) delete overrides[fromId]
    if (Object.keys(updated).length === 0) delete overrides[value.id]
    else overrides[value.id] = updated
    if (Object.keys(overrides).length === 0) delete config.modelOverrides
    else config.modelOverrides = overrides
  } else {
    const list = Array.isArray(config.models) ? config.models.slice() : []
    let hit = -1
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (isPlainObject(item) && (item.id === fromId || (value.previousId === '' && item.id === value.id))) { hit = index; break }
    }
    if (hit >= 0) {
      const existing = Object.assign({}, list[hit])
      const updated = Object.assign({}, existing)
      for (const [key, raw] of Object.entries(value.fields)) {
        if (raw === null) delete updated[key]
        else updated[key] = raw
      }
      updated.id = value.id
      list[hit] = updated
    } else {
      const created = { id: value.id }
      for (const [key, raw] of Object.entries(value.fields)) {
        if (raw === null) continue
        created[key] = raw
      }
      list.push(created)
    }
    config.models = list
  }
  providers[value.provider] = config
  next.providers = providers
  return next
}

export function applyModelDelete(document, { provider, id, mode = 'auto' }) {
  const next = Object.assign({}, isPlainObject(document) ? document : {})
  const providers = Object.assign({}, isPlainObject(next.providers) ? next.providers : {})
  const config = Object.assign({}, isPlainObject(providers[provider]) ? providers[provider] : {})
  if (!Object.prototype.hasOwnProperty.call(providers, provider)) throw fail('Provider 不存在：' + String(provider), 400)
  const resolved = resolveModelMode(config, id, mode)
  let removed = false
  if (resolved === 'override') {
    const overrides = Object.assign({}, isPlainObject(config.modelOverrides) ? config.modelOverrides : {})
    if (!Object.prototype.hasOwnProperty.call(overrides, id)) throw fail('覆盖项不存在：' + id, 400)
    delete overrides[id]
    removed = true
    if (Object.keys(overrides).length === 0) delete config.modelOverrides
    else config.modelOverrides = overrides
  } else {
    const list = Array.isArray(config.models) ? config.models.slice() : []
    const kept = list.filter(item => !(isPlainObject(item) && item.id === id))
    if (kept.length === list.length) throw fail('模型不存在：' + id, 400)
    removed = true
    config.models = kept
  }
  if (!removed) throw fail('模型不存在：' + id, 400)
  providers[provider] = config
  next.providers = providers
  return next
}

/* ------------------------------------------------------------------ 视图 */

function fieldValue(raw, key) {
  return raw !== null && raw !== undefined && Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : null
}

function modelViewOf(model, { override = false } = {}) {
  const out = {}
  for (const def of (override ? OVERRIDE_FIELD_DEFS : MODEL_FIELD_DEFS)) {
    if (def.key === 'id') continue
    out[def.key] = fieldValue(model, def.key)
  }
  return out
}

/** models.json → 完整配置视图（含 API Key；写回用）。 */
export function modelsDocumentViewOf(document) {
  const doc = isPlainObject(document) ? document : {}
  const providers = isPlainObject(doc.providers) ? doc.providers : {}
  const list = []
  for (const [id, raw] of Object.entries(providers)) {
    if (!isPlainObject(raw)) continue
    const models = Array.isArray(raw.models)
      ? raw.models.filter(isPlainObject).map(model => {
        const view = modelViewOf(model, { override: false })
        return Object.assign({ id: String(model.id ?? '') }, view)
      })
      : []
    const overrides = {}
    if (isPlainObject(raw.modelOverrides)) {
      for (const [modelId, override] of Object.entries(raw.modelOverrides)) {
        if (!isPlainObject(override)) continue
        overrides[modelId] = modelViewOf(override, { override: true })
      }
    }
    list.push({
      id,
      name: fieldValue(raw, 'name'),
      baseUrl: fieldValue(raw, 'baseUrl'),
      api: fieldValue(raw, 'api'),
      apiKey: fieldValue(raw, 'apiKey'),
      apiKeySet: typeof raw.apiKey === 'string' && raw.apiKey !== '',
      oauth: fieldValue(raw, 'oauth'),
      authHeader: fieldValue(raw, 'authHeader'),
      headers: fieldValue(raw, 'headers'),
      compat: fieldValue(raw, 'compat'),
      models,
      modelOverrides: overrides,
    })
  }
  return {
    filePath: '',
    providers: list,
    registry: {
      apis: MODEL_APIS.slice(),
      modalities: MODEL_INPUT_MODALITIES.slice(),
      thinkingLevelMapKeys: THINKING_LEVEL_MAP_KEYS.slice(),
      minTokenLimit: MIN_TOKEN_LIMIT,
      maxTokenLimit: MAX_TOKEN_LIMIT,
      providerFields: PROVIDER_FIELD_DEFS.map(def => Object.assign({}, def, { options: def.options ? def.options.slice() : undefined })),
      modelFields: MODEL_FIELD_DEFS.map(def => Object.assign({}, def, { options: def.options ? def.options.slice() : undefined })),
      overrideFields: OVERRIDE_FIELD_DEFS.map(def => Object.assign({}, def, { options: def.options ? def.options.slice() : undefined })),
    },
  }
}

/** 脱敏显示 API Key（绝不把完整 key 打进口令行界面）。 */
export function maskApiKey(value) {
  if (typeof value !== 'string' || value === '') return ''
  if (value.startsWith('$') || value.startsWith('!')) return value
  if (value.length <= 10) return value.slice(0, 2) + '…'
  return value.slice(0, 6) + '…' + value.slice(-4)
}

/* --------------------------------------------------------------- 落盘层 */

/**
 * models.json 的串行读写 store。
 * 所有 mutation 都在同一队列里，避免并发保存互相覆盖。
 */
export function createModelsConfigStore({ filePath, agentDir, env = process.env, home = os.homedir() } = {}) {
  const resolvedPath = typeof filePath === 'string' && filePath.trim() !== ''
    ? path.resolve(filePath)
    : resolveModelsPath({ agentDir, env, home })
  let queue = Promise.resolve()
  const enqueue = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  const viewOf = (doc) => {
    const view = modelsDocumentViewOf(doc)
    view.filePath = resolvedPath
    return view
  }
  const readDoc = () => {
    const read = readJsonObjectFile(resolvedPath)
    if (!read.ok) throw fail('models.json 不可写：' + read.error, 409)
    if (read.exists && read.value.providers !== undefined && !isPlainObject(read.value.providers)) {
      throw fail('models.json 的 providers 必须是对象', 409)
    }
    return read.value
  }
  const mutate = (fn, extra) => enqueue(() => {
    const doc = readDoc()
    const next = fn(doc)
    writeJsonFileAtomic(resolvedPath, next)
    const view = viewOf(next)
    if (extra !== undefined) Object.assign(view, extra)
    return Object.assign({ ok: true }, view)
  })

  return {
    filePath: resolvedPath,
    async read() {
      return enqueue(() => {
        const read = readJsonObjectFile(resolvedPath)
        if (!read.ok) return { ok: false, error: 'models.json 读取失败：' + read.error, filePath: resolvedPath }
        if (read.value.providers !== undefined && !isPlainObject(read.value.providers)) {
          return { ok: false, error: 'models.json 读取失败：providers 必须是对象', filePath: resolvedPath }
        }
        return Object.assign({ ok: true }, viewOf(read.value))
      })
    },
    async saveProvider(input) {
      const checked = validateProviderInput(input)
      if (!checked.ok) throw fail(checked.error, 400)
      return enqueue(() => {
        const doc = readDoc()
        const providers = isPlainObject(doc.providers) ? doc.providers : {}
        const { id, previousId } = checked.value
        if (previousId === '' && Object.prototype.hasOwnProperty.call(providers, id)) throw fail('Provider 已存在：' + id + '（请从列表编辑，避免覆盖已有配置）', 400)
        if (previousId !== '' && previousId !== id) {
          if (Object.prototype.hasOwnProperty.call(providers, id)) throw fail('目标 Provider id 已存在：' + id, 400)
          if (Object.prototype.hasOwnProperty.call(providers, previousId) === false) throw fail('Provider 不存在：' + previousId, 400)
        }
        // previousId === id 或留空都按 upsert 处理：内置 Provider 不在 models.json 里，
        // 编辑它等于新建一条覆盖配置（pi 文档：built-in provider ID changes that provider）。
        const next = applyProviderPatch(doc, checked.value)
        writeJsonFileAtomic(resolvedPath, next)
        const view = viewOf(next)
        view.saved = { kind: 'provider', id }
        if (previousId !== '' && previousId !== id) view.saved.previousId = previousId
        return Object.assign({ ok: true }, view)
      })
    },
    async deleteProvider(input) {
      if (!isPlainObject(input) || typeof input.id !== 'string' || input.id.trim() === '') throw fail('Provider id 必填', 400)
      const id = input.id.trim()
      return mutate(doc => applyProviderDelete(doc, { id }), { deleted: { kind: 'provider', id } })
    },
    async saveModel(input) {
      const checked = validateModelInput(input)
      if (!checked.ok) throw fail(checked.error, 400)
      return enqueue(() => {
        const doc = readDoc()
        const providers = isPlainObject(doc.providers) ? doc.providers : {}
        if (!Object.prototype.hasOwnProperty.call(providers, checked.value.provider)) {
          throw fail('Provider 不存在：' + checked.value.provider + '（请先创建 Provider）', 400)
        }
        const config = isPlainObject(providers[checked.value.provider]) ? providers[checked.value.provider] : {}
        const fromId = checked.value.previousId !== '' ? checked.value.previousId : checked.value.id
        if (checked.value.previousId === '' && checked.value.mode === 'model' && Array.isArray(config.models) && config.models.some(item => isPlainObject(item) && item.id === checked.value.id)) throw fail('模型已存在：' + checked.value.id + '（请从列表编辑，避免覆盖已有配置）', 400)
        if (checked.value.previousId === '' && checked.value.mode === 'override' && isPlainObject(config.modelOverrides) && isPlainObject(config.modelOverrides[checked.value.id])) throw fail('覆盖项已存在：' + checked.value.id + '（请从列表编辑，避免覆盖已有配置）', 400)
        let resolvedMode = checked.value.mode
        if (resolvedMode === 'auto') {
          const inModels = Array.isArray(config.models) && config.models.some(item => isPlainObject(item) && item.id === fromId)
          const inOverrides = isPlainObject(config.modelOverrides) && Object.prototype.hasOwnProperty.call(config.modelOverrides, fromId)
          resolvedMode = inModels ? 'model' : (inOverrides ? 'override' : 'override')
          // auto 解析成 override 后要按 override 的白名单重新校验（拒 api/baseUrl、
          // cost 允许多费率部分字段）。
          const rechecked = validateModelInput(Object.assign({}, input, { mode: resolvedMode }))
          if (!rechecked.ok) throw fail(rechecked.error, 400)
          checked.value = rechecked.value
        }
        if (resolvedMode === 'override') {
          const existingOverrides = isPlainObject(config.modelOverrides) ? config.modelOverrides : {}
          const existed = isPlainObject(existingOverrides[fromId])
          const hasValue = Object.keys(checked.value.fields).some(key => checked.value.fields[key] !== null && checked.value.fields[key] !== undefined)
          if (!existed && !hasValue) throw fail('覆盖项不能为空（至少设置一个字段）', 400)
        }
        const value = Object.assign({}, checked.value, { mode: resolvedMode })
        const next = applyModelPatch(doc, value)
        writeJsonFileAtomic(resolvedPath, next)
        const view = viewOf(next)
        view.saved = { kind: 'model', provider: value.provider, id: value.id, mode: resolvedMode }
        if (value.previousId !== '' && value.previousId !== value.id) view.saved.previousId = value.previousId
        return Object.assign({ ok: true }, view)
      })
    },
    async deleteModel(input) {
      if (!isPlainObject(input) || typeof input.provider !== 'string' || input.provider.trim() === '' || typeof input.id !== 'string' || input.id.trim() === '') {
        throw fail('provider 与模型 id 必填', 400)
      }
      const mode = input.mode === undefined ? 'auto' : input.mode
      if (mode !== 'auto' && mode !== 'model' && mode !== 'override') throw fail('mode 只能是 auto / model / override', 400)
      const provider = input.provider.trim()
      const id = input.id.trim()
      return mutate(doc => applyModelDelete(doc, { provider, id, mode }), { deleted: { kind: 'model', provider, id, mode } })
    },
  }
}

/* ------------------------------------------------------- 命令行 Skills 开关 */

/**
 * 切换 settings.json 的 enableSkillCommands（保留未知字段，坏 JSON 拒绝覆盖）。
 * 返回 `{ enabled, filePath }`；失败抛带 statusCode 的错误。
 */
export function setSkillCommandsEnabled(enabled, { filePath, agentDir, env = process.env, home = os.homedir() } = {}) {
  if (typeof enabled !== 'boolean') throw fail('enableSkillCommands 必须是布尔值', 400)
  const resolvedPath = typeof filePath === 'string' && filePath.trim() !== ''
    ? path.resolve(filePath)
    : resolveAgentSettingsPath({ agentDir, env, home })
  const read = readJsonObjectFile(resolvedPath)
  if (!read.ok) throw fail('settings.json 不可写：' + read.error, 409)
  const next = Object.assign({}, read.value, { enableSkillCommands: enabled })
  writeJsonFileAtomic(resolvedPath, next)
  return { enabled, filePath: resolvedPath }
}

export function readSkillCommandsEnabled({ filePath, agentDir, env = process.env, home = os.homedir() } = {}) {
  const resolvedPath = typeof filePath === 'string' && filePath.trim() !== ''
    ? path.resolve(filePath)
    : resolveAgentSettingsPath({ agentDir, env, home })
  const read = readJsonObjectFile(resolvedPath)
  if (!read.ok) return { enabled: true, filePath: resolvedPath, error: read.error }
  return { enabled: read.value.enableSkillCommands !== false, filePath: resolvedPath, error: '' }
}
