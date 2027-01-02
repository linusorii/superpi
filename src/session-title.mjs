/**
 * 会话自动标题（0.76.4）：新会话默认标题「新会话(NN)」；用户发第一条消息时，
 * 用**当前会话的文本模型 + 最小思考档位**让模型把这条用户消息总结成短标题，替换默认标题。
 *
 * 为什么在 host 做：模型调用需要 provider 的 baseUrl / apiKey（pi 自己的 models.json），
 * 浏览器侧没有也不该有这些凭据；host 是唯一能拿到 pi 配置的地方。
 *
 * 三条约束：
 *  - 只读 `models.json`（坏 JSON 不覆盖、不崩溃，返回错误让面板保持默认标题）；
 *  - 只支持 openai-completions（当前 pi 配置里的 provider 全是这一类），其它 api 明确报错；
 *  - 错误信息绝不包含 apiKey。
 */
import fs from 'node:fs'
import path from 'node:path'

export const TITLE_MAX_CHARS = 24
export const TITLE_PROMPT_MAX_CHARS = 2000
export const DEFAULT_TITLE_PREFIX = '新会话'
export const TITLE_REQUEST_TIMEOUT_MS = 15000

/** 默认标题：`新会话(01)`、`新会话(02)`…（两位补零，超过 99 自然三位；prefix 可传英文 `New session`）。 */
export function defaultTitleOf(seq, prefix) {
  const n = Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 1
  return String(prefix === undefined ? DEFAULT_TITLE_PREFIX : prefix) + '(' + String(n).padStart(2, '0') + ')'
}

/** 是否是自动分配的默认标题（用于判断「首次对话时该不该自动总结标题」）。 */
export function isDefaultTitle(name) {
  return typeof name === 'string' && /^(新会话|New session)\(\d+\)$/.test(name)
}

/** 项目内已有会话名里「新会话(NN)」的最大号（没有则 0）。 */
export function maxDefaultTitleSeq(sessions) {
  let max = 0
  const list = Array.isArray(sessions) ? sessions : []
  for (const item of list) {
    const name = item !== null && typeof item === 'object' && typeof item.sessionName === 'string' ? item.sessionName : ''
    const m = /^(?:新会话|New session)\((\d+)\)$/.exec(name)
    if (m !== null) max = Math.max(max, Number(m[1]))
  }
  return max
}

/** 项目内已有会话名里「新会话(NN)」的最大号 + 1（host 建新会话时算默认标题用）。 */
export function nextDefaultTitleOf(sessions, prefix) {
  return defaultTitleOf(maxDefaultTitleSeq(sessions) + 1, prefix)
}

/** 会话文件是否已经有消息（header 之外还有记录）。空会话 / 文件不存在都算「没有消息」。 */
export function sessionFileHasMessages(file) {
  if (typeof file !== 'string' || file === '') return false
  try {
    const text = fs.readFileSync(file, 'utf8')
    let count = 0
    for (const line of text.split('\n')) {
      if (line.trim() !== '') count += 1
      if (count > 1) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * 清洗模型输出的标题：
 * 取第一行 → 去「标题：/会话标题：」前缀 → 去包裹引号与书名号 → 去结尾标点 → 压空白 → 截断到 TITLE_MAX_CHARS。
 * 清洗后为空返回 ''（调用方据此判定失败，保持默认标题）。
 */
export function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.replace(/\r/g, '').split('\n').map(line => line.trim()).find(line => line !== '') ?? ''
  text = text.replace(/^(会话)?标题\s*[:：]\s*/i, '')
  text = text.replace(/^["'“”‘’「」『』《》]+|["'“”‘’「」『』《》]+$/g, '')
  text = text.replace(/[。．.!！?？,，;；:：~～]+$/g, '')
  text = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(text)
  if (chars.length > TITLE_MAX_CHARS) text = chars.slice(0, TITLE_MAX_CHARS).join('')
  return text.trim()
}

export function buildTitlePrompt(message) {
  const text = Array.from(String(message).replace(/\r/g, '').trim()).slice(0, TITLE_PROMPT_MAX_CHARS).join('')
  return '请把下面这条用户消息总结成一个不超过 12 个字的简体中文会话标题。'
    + '只输出标题本身，不要引号、不要句号、不要解释。\n\n用户消息：\n' + text
}

/**
 * 从 pi 的 models.json 找 provider 的调用配置（baseUrl / api / apiKey / 模型条目）。
 * 只读；坏 JSON、缺字段、缺 provider 都返回 { ok:false, error }。
 */
export function readProviderForTitle(agentDir, provider, modelId) {
  if (typeof agentDir !== 'string' || agentDir === '') return { ok: false, error: 'agentDir missing' }
  if (typeof provider !== 'string' || provider === '') return { ok: false, error: 'provider missing' }
  if (typeof modelId !== 'string' || modelId === '') return { ok: false, error: 'modelId missing' }
  const file = path.join(agentDir, 'models.json')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return { ok: false, error: 'models.json unreadable: ' + String(error?.message ?? error) }
  }
  const providers = parsed !== null && typeof parsed === 'object' && parsed.providers !== null && typeof parsed.providers === 'object' ? parsed.providers : null
  const entry = providers === null ? null : providers[provider]
  if (entry === null || typeof entry !== 'object') return { ok: false, error: 'provider not found: ' + provider }
  const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.replace(/\/+$/, '') : ''
  const api = typeof entry.api === 'string' ? entry.api : ''
  const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : ''
  if (baseUrl === '') return { ok: false, error: 'provider baseUrl missing: ' + provider }
  if (api === '') return { ok: false, error: 'provider api missing: ' + provider }
  const models = Array.isArray(entry.models) ? entry.models : []
  const model = models.find(item => item !== null && typeof item === 'object' && item.id === modelId) ?? null
  return { ok: true, baseUrl, api, apiKey, model }
}

function extractContent(data) {
  const choice = data !== null && typeof data === 'object' && Array.isArray(data.choices) ? data.choices[0] : null
  const message = choice !== null && typeof choice === 'object' ? choice.message : null
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    }).join('')
  }
  return ''
}

/**
 * 用指定 provider / model 生成会话标题。
 * 最小思考档位：模型是 reasoning 时传 `reasoning_effort: 'minimal'`（OpenAI 兼容协议里的最低档），
 * 非 reasoning 模型不传该字段。返回 { ok:true, title } 或 { ok:false, error }。
 */
export async function generateSessionTitle(options = {}) {
  const { agentDir, provider, modelId, message } = options
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TITLE_REQUEST_TIMEOUT_MS
  if (typeof message !== 'string' || message.trim() === '') return { ok: false, error: 'message required' }
  const config = readProviderForTitle(agentDir, provider, modelId)
  if (config.ok !== true) return config
  if (config.api !== 'openai-completions') return { ok: false, error: 'unsupported api: ' + config.api }
  const body = {
    model: modelId,
    messages: [{ role: 'user', content: buildTitlePrompt(message) }],
    max_tokens: 512,
    temperature: 0.3,
    stream: false,
  }
  // 最小思考档位（minimal）。注意 max_tokens 必须给思考留足空间：实测 doubi 的 minimal 也会用掉
  // 64 个 reasoning token，max_tokens=64 时全部预算耗在 reasoning_content、content 为空（finish_reason=length）。
  if (config.model !== null && config.model.reasoning === true) body.reasoning_effort = 'minimal'
  const headers = { 'content-type': 'application/json' }
  if (config.apiKey !== '') headers.authorization = 'Bearer ' + config.apiKey
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(config.baseUrl + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal })
  } catch (error) {
    return { ok: false, error: 'request failed: ' + String(error?.name === 'AbortError' ? 'timeout' : (error?.message ?? error)) }
  } finally {
    clearTimeout(timer)
  }
  if (response === null || typeof response !== 'object' || typeof response.ok !== 'boolean') return { ok: false, error: 'invalid response' }
  let data = null
  try {
    data = await response.json()
  } catch {
    return { ok: false, error: 'response not json (status ' + String(response.status) + ')' }
  }
  if (response.ok !== true) {
    const detail = data !== null && typeof data === 'object' && data.error !== null && typeof data.error === 'object' && typeof data.error.message === 'string' ? data.error.message : ''
    return { ok: false, error: 'http ' + String(response.status) + (detail === '' ? '' : ': ' + detail.slice(0, 160)) }
  }
  const title = sanitizeTitle(extractContent(data))
  if (title === '') return { ok: false, error: 'empty title from model' }
  return { ok: true, title }
}
