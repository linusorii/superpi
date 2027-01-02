/**
 * 摩擦报告模型（0.83.0）：把任务收尾的卡点、上下文废话与环境改进沉淀为本地记录。
 *
 * 边界：
 *   · 原始记录只写本地会话私有区 `<home>/.superpi/friction.log.jsonl`（SUPERPI_FRICTION 可覆盖）；
 *   · 不自动写入仓库公共文档；公共晋升由人确认后写 `docs/friction/`；
 *   · 每项必须同时有 summary 与 evidence，禁止空泛描述；
 *   · 任何读写异常都不向主对话抛出。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendBoundedJsonlSync, redactSecrets } from './superpi-safety.mjs'

export const FRICTION_VERSION = '0.83.14'
export const FRICTION_DIR_NAME = '.superpi'
export const FRICTION_LOG_NAME = 'friction.log.jsonl'
export const FRICTION_LOG_MAX_LINES = 240
export const FRICTION_ENV = 'SUPERPI_FRICTION'
export const FRICTION_COMMAND = 'superpi-friction'
export const FRICTION_TOOL = 'friction_report'
export const FRICTION_CATEGORIES = Object.freeze(['stuck', 'contextWaste', 'improvements'])

const MAX_GOAL = 1000
const MAX_SUMMARY = 500
const MAX_EVIDENCE = 1000
const MAX_ITEMS = 20

export function resolveFrictionPath({ env = process.env, home = os.homedir() } = {}) {
  const override = typeof env?.[FRICTION_ENV] === 'string' ? env[FRICTION_ENV].trim() : ''
  if (override !== '') return path.resolve(override)
  const base = typeof home === 'string' && home !== '' ? home : os.homedir()
  return path.join(base, FRICTION_DIR_NAME, FRICTION_LOG_NAME)
}

function cleanText(value, max) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text === '' || text.length > max) return ''
  return text
}

function normalizeItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
  const summary = cleanText(item.summary, MAX_SUMMARY)
  const evidence = cleanText(item.evidence, MAX_EVIDENCE)
  if (summary === '' || evidence === '') return null
  return { summary, evidence }
}

/**
 * 校验并归一化一次摩擦报告输入。
 * @returns {{ok:true, value:{goal:string,stuck:object[],contextWaste:object[],improvements:object[]}}|{ok:false,error:string}}
 */
export function validateFrictionInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '摩擦报告必须是对象' }
  }
  const goal = cleanText(input.goal, MAX_GOAL)
  if (goal === '') return { ok: false, error: 'goal 必须是非空字符串且不超过 ' + String(MAX_GOAL) + ' 字符' }
  const value = { goal, stuck: [], contextWaste: [], improvements: [] }
  let total = 0
  for (const category of FRICTION_CATEGORIES) {
    const raw = input[category]
    if (raw === undefined) continue
    if (!Array.isArray(raw)) return { ok: false, error: category + ' 必须是数组' }
    if (raw.length > MAX_ITEMS) return { ok: false, error: category + ' 最多 ' + String(MAX_ITEMS) + ' 项' }
    for (let index = 0; index < raw.length; index += 1) {
      const item = normalizeItem(raw[index])
      if (item === null) {
        return { ok: false, error: category + '[' + String(index) + '] 必须同时有非空 summary（≤' + String(MAX_SUMMARY) + '）与 evidence（≤' + String(MAX_EVIDENCE) + '）' }
      }
      value[category].push(item)
      total += 1
    }
  }
  if (total === 0) return { ok: false, error: 'stuck / contextWaste / improvements 至少一项非空' }
  return { ok: true, value }
}

function redactItem(item) {
  return { summary: redactSecrets(item.summary), evidence: redactSecrets(item.evidence) }
}

function redactRecord(record) {
  return {
    goal: redactSecrets(record.goal),
    stuck: record.stuck.map(redactItem),
    contextWaste: record.contextWaste.map(redactItem),
    improvements: record.improvements.map(redactItem),
  }
}

export function appendFrictionSync(input, options = {}) {
  const file = options.path || resolveFrictionPath(options)
  const maxLines = Number.isSafeInteger(options.maxLines) && options.maxLines > 0 ? options.maxLines : FRICTION_LOG_MAX_LINES
  try {
    const validated = validateFrictionInput(input)
    if (validated.ok === false) return { ok: false, path: file, error: validated.error }
    const record = {
      schema: 1,
      version: FRICTION_VERSION,
      at: typeof options.at === 'string' && options.at !== '' ? options.at : new Date().toISOString(),
      ...redactRecord(validated.value),
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    appendBoundedJsonlSync(file, JSON.stringify(record), maxLines, { lockTimeoutMs: options.lockTimeoutMs })
    return { ok: true, path: file, record, summary: summarizeFriction([record]) }
  } catch (error) {
    return { ok: false, path: file, error: String(error?.message ?? error) }
  }
}

export function readFrictionSync(options = {}) {
  const file = options.path || resolveFrictionPath(options)
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 20
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const entries = []
    for (const line of lines) {
      try {
        const item = JSON.parse(line)
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) entries.push(item)
      } catch {
        // 坏行忽略，不让一条坏记录拖垮整个命令。
      }
    }
    return entries.slice(-limit)
  } catch {
    return []
  }
}

export function summarizeFriction(entries) {
  const rows = Array.isArray(entries) ? entries.filter(item => item !== null && typeof item === 'object') : []
  const counts = { stuck: 0, contextWaste: 0, improvements: 0 }
  const improvements = []
  for (const row of rows) {
    for (const category of FRICTION_CATEGORIES) {
      const list = Array.isArray(row[category]) ? row[category] : []
      counts[category] += list.length
      if (category === 'improvements') {
        for (const item of list) {
          if (item !== null && typeof item === 'object') {
            improvements.push({ at: row.at ?? '', goal: row.goal ?? '', summary: item.summary ?? '', evidence: item.evidence ?? '' })
          }
        }
      }
    }
  }
  return {
    total: rows.length,
    empty: rows.length === 0,
    counts,
    recent: rows.slice(-5).map(row => ({ at: row.at ?? '', goal: row.goal ?? '', version: row.version ?? 0 })),
    improvements: improvements.slice(-20),
  }
}

export function formatFrictionSummary(summary, file = '') {
  const lines = []
  if (file !== '') lines.push('日志：' + file)
  if (summary.total === 0) {
    lines.push('还没有摩擦记录。')
    return lines.join('\n')
  }
  lines.push('记录数：' + String(summary.total))
  lines.push('卡点：' + String(summary.counts.stuck) + ' · 上下文废话：' + String(summary.counts.contextWaste) + ' · 改进项：' + String(summary.counts.improvements))
  if (summary.recent.length > 0) {
    lines.push('最近记录：')
    for (const row of summary.recent) {
      lines.push('  ' + String(row.at) + ' · ' + String(row.goal).slice(0, 120))
    }
  }
  if (summary.improvements.length > 0) {
    lines.push('待晋升改进项：')
    for (const item of summary.improvements) {
      lines.push('  · ' + String(item.summary) + '（证据：' + String(item.evidence).slice(0, 160) + '）')
    }
  }
  return lines.join('\n')
}
