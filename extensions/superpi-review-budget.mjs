/**
 * 审查预算计算（0.83.4/0.83.5）：纯函数，不依赖 pi 包。
 * 供独立审查扩展与门禁测试共用，避免门禁在干净环境里被 pi 依赖解析阻断。
 */
export const REQUEST_LIMIT = 12
const REQUEST_LIMIT_MAX = 48
const REQUEST_EVIDENCE_FREE = 50_000
const REQUEST_EVIDENCE_STEP = 20_000
export const REQUEST_SCOPE_ALLOWANCE = 3

/** 单次审查输入上限：小窗口模型仍按窗口一半收紧，≥1M 窗口按 75% 取且封顶 750KB。 */
export const REVIEW_INPUT_CAP = 750_000
export function reviewInputBudget(contextWindow) {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0
  if (window === 0) return 100_000
  const byWindow = window >= 1_000_000 ? Math.floor(window * 0.75) : Math.floor(window / 2)
  return Math.min(REVIEW_INPUT_CAP, byWindow)
}

/**
 * 报告输出上限：非推理请求只输出小型结构化报告（8K）；推理模型的思考与报告共享同一输出上限，
 * 截断思考会直接丢失报告，所以沿用模型自身的输出上限（由模型配置约束）。
 */
export const REVIEW_REPORT_CAP = 8_192
export function reviewReportTokens(model, reasoning = false) {
  const max = Number.isFinite(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 4_096
  return reasoning ? max : Math.min(max, REVIEW_REPORT_CAP)
}

/** 请求预算：小审查保持 12 次；证据超过 50KB 后每 20KB 增加 1 次，分片审查每个范围预留 3 次，上限 48。 */
export function reviewRequestLimit(inputBytes = 0, scopes = 0) {
  const extra = Math.ceil(Math.max(0, inputBytes - REQUEST_EVIDENCE_FREE) / REQUEST_EVIDENCE_STEP)
  return Math.min(REQUEST_LIMIT_MAX, Math.max(REQUEST_LIMIT, REQUEST_LIMIT + extra, scopes * REQUEST_SCOPE_ALLOWANCE))
}
