/**
 * 摩擦报告扩展（0.83.0）：注册 `friction_report` 工具与 `/superpi-friction` 命令。
 *
 * 原始记录只落本地会话私有区；不自动写仓库公共文档。任何异常都不影响主对话。
 */
import {
  FRICTION_COMMAND,
  FRICTION_LOG_MAX_LINES,
  FRICTION_TOOL,
  appendFrictionSync,
  formatFrictionSummary,
  readFrictionSync,
  resolveFrictionPath,
  summarizeFriction,
} from './superpi-friction.mjs'

const itemSchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', minLength: 1, maxLength: 500, description: '一句话说明卡点/废话/改进项' },
    evidence: { type: 'string', minLength: 1, maxLength: 1000, description: '可核对证据：工具名、命令、文件路径、耗时或错误' },
  },
  required: ['summary', 'evidence'],
  additionalProperties: false,
}

const parameters = {
  type: 'object',
  properties: {
    goal: { type: 'string', minLength: 1, maxLength: 1000, description: '本次任务目标' },
    stuck: { type: 'array', items: itemSchema, maxItems: 20, description: '刚才哪一步卡住了' },
    contextWaste: { type: 'array', items: itemSchema, maxItems: 20, description: '加载进上下文的信息里哪些是废话' },
    improvements: { type: 'array', items: itemSchema, maxItems: 20, description: '怎么改文档/脚本/门禁/提示词' },
  },
  required: ['goal'],
  additionalProperties: false,
}

export default function friction(pi: any) {
  pi.registerTool({
    name: FRICTION_TOOL,
    label: 'Friction report',
    description: '记录本次任务收尾的摩擦报告：卡点、上下文废话与环境改进。每项必须带摘要与可核对证据；原始记录只写本地会话私有区。',
    promptSnippet: 'Record task friction locally when a task ends: stuck steps, wasted context, and concrete environment improvements.',
    promptGuidelines: [
      'At task completion, call friction_report when there was a real blocker, wasted context, or a concrete improvement to docs/scripts/gates.',
      'Every item must include both summary and evidence (tool, command, path, duration, or error). Do not write vague complaints.',
      'Friction reports stay in local session-private storage; only a human-approved improvement may be promoted into repository docs.',
    ],
    parameters,
    executionMode: 'sequential',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async execute(_toolCallId: string, params: any) {
      try {
        const result = appendFrictionSync(params)
        if (result.ok === false) {
          return {
            content: [{ type: 'text' as const, text: '摩擦报告未记录：' + String(result.error ?? '未知错误') }],
            details: { ok: false, error: result.error, path: result.path },
            isError: true,
          }
        }
        const text = '摩擦报告已记录到本地：' + result.path + '\n\n' + formatFrictionSummary(result.summary, result.path)
        return {
          content: [{ type: 'text' as const, text }],
          details: { ok: true, path: result.path, record: result.record },
        }
      } catch (error: any) {
        return {
          content: [{ type: 'text' as const, text: '摩擦报告未记录：' + String(error?.message ?? error) }],
          details: { ok: false, error: String(error?.message ?? error) },
          isError: true,
        }
      }
    },
  })

  pi.registerCommand(FRICTION_COMMAND, {
    description: '查看本地摩擦报告汇总：记录数、卡点/上下文废话/改进项与待晋升改进项',
    handler: async (_args: any, ctx: any) => {
      try {
        const path = resolveFrictionPath()
        const rows = readFrictionSync({ limit: FRICTION_LOG_MAX_LINES })
        const text = formatFrictionSummary(summarizeFriction(rows), path)
        if (ctx?.ui?.editor !== undefined) await ctx.ui.editor('摩擦报告', text)
        else if (ctx?.ui?.notify !== undefined) ctx.ui.notify(text, 'info')
      } catch {
        // 命令失败不影响会话。
      }
    },
  })
}
