/**
 * 单向门扩展（0.81.0）：在 `tool_call` 单一执行点拦截不可逆操作。
 *
 * 纯模型在 `superpi-safety.mjs`；本文件只做接线：
 *   · allow → 不产生任何痕迹；
 *   · confirm → 有 UI 时用 `ctx.ui.confirm` 请用户确认，拒绝则 block；
 *   · 无 UI → 默认 block，不静默放行；
 *   · 每次确认/拒绝/异常都写本地审计日志（已脱敏，滚动 240 行）。
 *
 * 不 import `@earendil-works/*`：只依赖运行时参数，面板与命令行共用同一扩展。
 */
import os from 'node:os'
import {
  SAFETY_COMMAND,
  SAFETY_LOG_MAX_LINES,
  SAFETY_VERSION,
  appendSafetyLogSync,
  classifyToolCall,
  readSafetyLogSync,
  redactSecrets,
  resolveSafetyPath,
  summarizeSafetyLog,
} from './superpi-safety.mjs'

function detailText(verdict: any): string {
  try {
    const details = verdict?.details && typeof verdict.details === 'object' ? verdict.details : {}
    return redactSecrets(JSON.stringify(details)).slice(0, 600)
  } catch {
    return ''
  }
}

export default function safety(pi: any) {
  pi.on('tool_call', async (event: any, ctx: any) => {
    const cwd = typeof ctx?.cwd === 'string' && ctx.cwd !== '' ? ctx.cwd : process.cwd()
    let verdict: any
    try {
      verdict = classifyToolCall(event, { cwd, home: os.homedir() })
    } catch (error: any) {
      // 判据异常时放行，避免一次分类器 bug 锁死全部工具；异常本身写审计，不向对话抛。
      try {
        appendSafetyLogSync({
          level: 'error',
          tool: typeof event?.toolName === 'string' ? event.toolName : '',
          detail: String(error?.message ?? error),
        })
      } catch { /* 审计失败不能影响工具执行 */ }
      return undefined
    }
    if (verdict.action === 'allow') return undefined
    const toolCallId = typeof event?.toolCallId === 'string' ? event.toolCallId : ''
    let record: any
    let message = ''
    try {
      const detail = detailText(verdict)
      message = String(verdict.reason || '该操作属于单向门，需要人工确认。') +
        (verdict.category ? '\n类别：' + String(verdict.category) : '') +
        (detail !== '' ? '\n\n详情：' + detail : '')
      record = {
        tool: typeof event?.toolName === 'string' ? event.toolName : '',
        category: verdict.category,
        detail,
        toolCallId,
      }
      if (ctx?.hasUI && ctx?.ui && typeof ctx.ui.confirm === 'function') {
        let approved: boolean
        try {
          approved = await ctx.ui.confirm('需要确认：单向门操作', message)
        } catch (error: any) {
          const reason = String(error?.message ?? error)
          appendSafetyLogSync({ ...record, level: 'confirm-error', detail: (record.detail ? record.detail + ' · ' : '') + reason })
          return { block: true, reason: '已阻止（确认界面异常，无法取得人工确认）：' + message + '\n错误：' + redactSecrets(reason) }
        }
        appendSafetyLogSync({ ...record, level: approved ? 'approved' : 'denied' })
        if (approved) return undefined
        return { block: true, reason: '已阻止（用户拒绝）：' + message }
      }
      appendSafetyLogSync({ ...record, level: 'blocked_no_ui' })
      return { block: true, reason: '已阻止（当前会话没有交互界面，无法确认单向门操作）：' + message }
    } catch (error: any) {
      // 已判定为 confirm 的操作在确认流程中发生异常时必须 fail-closed，不能静默放行。
      try {
        appendSafetyLogSync({
          level: 'error',
          tool: typeof event?.toolName === 'string' ? event.toolName : '',
          detail: String(error?.message ?? error),
        })
      } catch { /* 审计失败不能影响阻止结果 */ }
      return { block: true, reason: '已阻止（单向门确认流程异常，无法确认操作安全）：' + redactSecrets(String(error?.message ?? error)) + (message ? '\n' + message : '') }
    }
  })

  pi.registerCommand(SAFETY_COMMAND, {
    description: '查看单向门安全状态、审计日志与最近确认记录',
    handler: async (_args: any, ctx: any) => {
      try {
        const path = resolveSafetyPath()
        const rows = readSafetyLogSync({ limit: SAFETY_LOG_MAX_LINES })
        const stats = summarizeSafetyLog(rows)
        const lines: string[] = []
        lines.push('版本 ' + SAFETY_VERSION)
        lines.push('日志：' + path)
        lines.push('累计（最近 ' + String(rows.length) + ' 条）：确认/阻止 ' + String(stats.total) + ' 次')
        const levels = Object.keys(stats.byLevel)
        if (levels.length > 0) lines.push('按结果：' + levels.map(level => level + '×' + String(stats.byLevel[level])).join(' · '))
        const categories = Object.keys(stats.byCategory)
        if (categories.length > 0) lines.push('按类别：' + categories.map(category => category + '×' + String(stats.byCategory[category])).join(' · '))
        if (rows.length === 0) {
          lines.push('还没有单向门记录 —— 干净。')
        } else {
          lines.push('最近 5 条：')
          for (const row of rows.slice(-5)) {
            lines.push('  ' + String(row?.at ?? '?') + ' · ' + String(row?.level ?? '?') + ' · ' +
              String(row?.tool ?? '?') + ' · ' + String(row?.category ?? '?') +
              (typeof row?.detail === 'string' && row.detail !== '' ? ' · ' + row.detail.slice(0, 180) : ''))
          }
        }
        const text = lines.join('\n')
        if (ctx?.ui?.editor !== undefined) await ctx.ui.editor('单向门安全', text)
        else if (ctx?.ui?.notify !== undefined) ctx.ui.notify(text, 'info')
      } catch {
        // 命令面板失败也不能影响会话。
      }
    },
  })
}
