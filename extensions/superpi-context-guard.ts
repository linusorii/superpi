/**
 * superpi-context-guard.ts —— 把「请求前窗口化」接到 pi 的 `context` 事件上。
 *
 * 装法：`npm run superpi:editor`（与输入框、规则扩展一起装到 `<piAgentDir>/extensions/`）
 *
 * ---------------------------------------------------------------------------
 * 为什么必须挂 `context` 事件
 *
 * `context` 在**每次 LLM 调用前**触发，拿到的是 messages 的深拷贝（不含系统提示），
 * 返回值直接决定这一次请求发什么。它不写 session、不改历史、不消耗 token —— 正是
 * 「超限时唯一还能成功执行的动作」：压缩要调模型（模型正是被超限挡住的），重试要重发
 * 同样内容（同样超限），而裁剪是本地的、确定性的、必然成功。
 *
 * 两端一致：TUI 与 RPC 共用同一个 agent loop，这个事件**两边都触发**，所以不需要为
 * 面板与命令行各写一套（AGENTS.md 第 3 节的 100% 对齐在这里是结构性成立的，不是靠人守）。
 *
 * ---------------------------------------------------------------------------
 * 刻意不做的事
 *  - 不 import `@earendil-works/*`：只依赖 `pi.on` / `pi.registerCommand` / `ctx.*`，
 *    多份 pi 副本都能加载，也能在 `test/context-guard.mjs` 里用假 pi 单测。
 *  - 不改 pi 任何文件、不碰 node_modules、不写 session。
 *  - 任何异常都吞掉：守护失效最多是"没裁剪"，绝不能让一轮对话因为守护本身而失败。
 *  - 未发生裁剪时返回 `undefined`（不是 `{ messages: same }`）：保持 pi 原有的
 *    系统提示重放行为，避免无谓的 prompt cache 变更。
 */

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Type } from 'typebox'
import {
  DEFAULT_GUARD_SETTINGS,
  GUARD_VERSION,
  CONTEXT_BLOCK_ENTRY_TYPE,
  appendGuardLogSync,
  applyHygieneToOptions,
  applyPhilosophyToOptions,
  applyMeterToOptions,
  activeBlocks,
  archiveImageBlockSync,
  archiveOversizedToolText,
  assignMessageRefs,
  breakdownMessages,
  buildFoldCandidates,
  calibratedSettings,
  computeCalibration,
  computeContextBudget,
  computeUsageRecord,
  estimateMessagesTokens,
  fingerprintAssembly,
  formatRestoreItems,
  goalFromMessages,
  imagePlaceholder,
  limitImagesForWrite,
  messageDisplayText,
  normalizeGuardSettings,
  normalizeToolHistory,
  outputHeadroomTokens,
  planCompressBlock,
  planContextWindow,
  projectCompletedWrites,
  protectionStartIndex,
  readGuardLogSync,
  readGuardSettingsSync,
  readUsageSamplesSync,
  replayBlockEntries,
  renderNudgeText,
  renderWithBlocks,
  resetMeterMemo,
  resolveContextStoreDir,
  resolveGuardPath,
  resolveUsageLogPath,
  resolveGuardSettingsForModel,
  resolveGuardSettingsForModelWithLayers,
  resolvePromptPackText,
  summarizeFoldEconomics,
  protectedMessageInfo,
  assignMessageLabels,
  prefixedMessageWithLabel,
  resolveMessageInputRef,
  measureMessageLabelOverhead,
  searchArchiveSync,
  searchContextItems,
  summarizeUsageLog,
  appendUsageSampleSync,
  usageModelKey,
  protectedFromIndex,
} from './superpi-context-guard.mjs'
import {
  allowedModalities,
  filterMessagesByModalities,
  overridesFor,
  readModalitiesStateSync,
} from './superpi-modalities.mjs'
import { hasThinkingPrefixBinding } from './superpi-model-capabilities.mjs'

export const GUARD_COMMAND = 'superpi-context'

const MESSAGE_LABEL_SYMBOL = Symbol('superpiContextMessageLabel')

/** 模型没声明 contextWindow 时的兜底（当前上游实测上限 1048576）。 */
export const FALLBACK_WINDOW_TOKENS = 1048576

/** 同一会话内两次日志之间的最小间隔（一次 agent loop 可能调用多次 LLM）。 */
const LOG_THROTTLE_MS = 5000

function formatTokens(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (number >= 1000000) return (number / 1000000).toFixed(2) + 'M'
  if (number >= 1000) return Math.round(number / 1000) + 'k'
  return String(number)
}

function resolveWindowTokens(ctx, settings) {
  const fromModel = Number(ctx?.model?.contextWindow)
  if (Number.isFinite(fromModel) && fromModel > 0) return Math.round(fromModel)
  if (settings.windowTokens > 0) return settings.windowTokens
  return FALLBACK_WINDOW_TOKENS
}

function summarize(stats) {
  const parts = []
  if (stats.stages.images > 0) parts.push(stats.stages.images + ' 条含图消息改为占位')
  if (stats.stages.thinking > 0) parts.push(stats.stages.thinking + ' 条思考已丢弃')
  if (stats.prefixCheckThinkingDropped > 0) parts.push('前缀绑定：' + stats.prefixCheckThinkingDropped + ' 条失效思考已移除')
  if (stats.stages.toolText > 0) parts.push(stats.stages.toolText + ' 条工具结果已截断')
  if (stats.stages.replies > 0) parts.push(stats.stages.replies + ' 条旧回复已折叠')
  return parts.length === 0 ? '无需裁剪' : parts.join('，')
}

export default function contextGuard(pi) {
  const cache = { path: '', mtimeMs: 0, size: 0, settings: normalizeGuardSettings(DEFAULT_GUARD_SETTINGS) }
  const modalityCache = { path: '', mtimeMs: 0, size: 0, state: null }
  let lastLoggedAt = 0
  let lastStats = null
  /** 最近一次 before_agent_start 的装配指纹（0.70.0）；随观测日志一起落盘。 */
  let lastAssemblyFingerprint = null
  /**
   * 上一轮请求的「仪表素材」（0.15.0）。
   *
   * 由 `context` 事件写入、`before_agent_start` 读取 —— 因为前者有 messages、
   * 后者有 systemPromptOptions，两者都不具备对方的输入（见 types.d.ts:738-760）。
   * 初值 null 表示"还没有过一次请求"，此时 `before_agent_start` 不注入仪表
   * （宁缺勿造：窗口未知时算出来的百分比会是假的）。
   */
  let lastMeterSnapshot: null | {
    settings: ReturnType<typeof normalizeGuardSettings>
    windowTokens: number
    breakdown: { text: number; thinking: number; toolResult: number; toolCallArgs: number; images: number; total: number }
    reservedOverhead: number
    goal: string
    afterTokens: number
  } = null

  /**
   * 写入时图片限额的累计状态（0.17.0）。
   *
   * ── 为什么必须是进程内状态 ────────────────────────────────
   *
   * `tool_result` 的 event **不含会话历史**（只有当前这一条工具结果），
   * pi 也**没有**提供改写历史的 API。而「本会话已经留下几张图」正是需要跨
   * 多次 `tool_result` 共享的事实，只能由扩展自己记账。
   *
   * ── 为什么第一版做错了（记下来，避免重犯）───────────────
   *
   * 第一版按「单条消息内的图片数」限额，实测**收益为 0**：真实会话是
   * **118 条消息各含 1 张图**，不是 1 条含 118 张 —— 每条都没超限额，一条都不改。
   * 这个错误是被 `_scratch/probe-write-limit-gain.mjs` 当场抓出来的，
   * 不是靠推理发现的。所以「先写探针量收益」这一步不能省。
   *
   * ── 为什么要在会话切换时清零 ──────────────────────────────
   *
   * `kept` 的语义是「当前这棵会话树里还留着的图片数」。`/new`、`switch_session`、
   * `fork`、`clone` 会在**同一进程**内换掉整棵会话树；不清零就会把旧会话的
   * 记账带进新会话，导致新会话一开始就"额度已满、一张图都不留"——
   * 那是比不限额更糟的静默失效。
   */
  const writeImageCounter = { kept: 0, dropped: 0 }
  // The transcript can keep a bounded set of bitmaps. Later images still reach the active model
  // through short-lived references to exact tool results. Re-reading a path obtains fresh bytes.
  const liveImages = new Map<string, { toolCallId: string; image: { type: 'image'; mimeType: string; data: string } }>()

  let lastRequestSnapshot = null
  let previousUsage = null
  let memoryBlocks = []
  const semanticState = { sessionId: '', baselineIndex: 0, initialized: false, lastNudgeGrowth: -1, lastBlockCount: 0 }
  const usageCache = { path: '', mtimeMs: -1, size: -1, samples: [] }

  const sessionIdOf = ctx => {
    try {
      return typeof ctx?.sessionManager?.getSessionId === 'function' ? String(ctx.sessionManager.getSessionId() ?? '') : ''
    } catch { return '' }
  }

  const readUsageSamples = () => {
    const filePath = resolveUsageLogPath()
    try {
      const stat = fs.statSync(filePath)
      if (usageCache.path === filePath && usageCache.mtimeMs === stat.mtimeMs && usageCache.size === stat.size) return usageCache.samples
      const samples = readUsageSamplesSync()
      usageCache.path = filePath
      usageCache.mtimeMs = stat.mtimeMs
      usageCache.size = stat.size
      usageCache.samples = samples
      return samples
    } catch {
      usageCache.path = filePath
      usageCache.mtimeMs = -1
      usageCache.size = -1
      usageCache.samples = []
      return []
    }
  }

  const appendUsage = sample => {
    if (sample === null) return
    appendUsageSampleSync(sample)
    usageCache.mtimeMs = -1
    usageCache.size = -1
  }

  const readBlocks = ctx => {
    try {
      const branch = ctx?.sessionManager?.getBranch?.()
      if (Array.isArray(branch)) return replayBlockEntries(branch)
    } catch { /* 分支不可读时退回内存状态 */ }
    return memoryBlocks.slice()
  }

  const appendBlockUpdates = updates => {
    for (const block of Array.isArray(updates) ? updates : []) {
      try { pi.appendEntry?.(CONTEXT_BLOCK_ENTRY_TYPE, { action: 'upsert', block }) } catch { /* 状态持久化失败不影响内存态 */ }
      const index = memoryBlocks.findIndex(item => item.id === block.id)
      if (index >= 0) memoryBlocks[index] = block
      else memoryBlocks.push(block)
    }
  }

  const restoreLiveImages = (messages, limit) => {
    while (liveImages.size > limit) liveImages.delete(liveImages.keys().next().value!)
    if (liveImages.size === 0) return messages
    const calls = new Set(Array.from(liveImages.values(), item => item.toolCallId))
    let restored = messages
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      if (message?.role !== 'toolResult' || !calls.has(message.toolCallId) || !Array.isArray(message.content)) continue
      const content = message.content.map(block => block?.type === 'text' ? liveImages.get(block.text)?.image ?? block : block)
      if (content.every((block, i) => block === message.content[i])) continue
      if (restored === messages) restored = messages.slice()
      restored[index] = { ...message, content }
    }
    return restored
  }

  pi.on('context', (event, ctx) => {
    try {
      const messages = Array.isArray(event?.messages) ? event.messages : []
      if (messages.length === 0) return undefined

      // ① 模态开关先于窗口化：关掉的模态本来就不该发出去。
      const modalityState = readModalitiesStateSync({ cache: modalityCache })
      const model = ctx?.model
      const allowed = allowedModalities(model, overridesFor(modalityState, model))
      const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), model)
      const input = settings.enabled && allowed.has('image') ? restoreLiveImages(messages, settings.keepRecentImagesPerTurn) : messages
      const filtered = filterMessagesByModalities(input, allowed)

      // ② 窗口化（可独立停用）；启用时叠加语义块渲染、真实用量校准与增长门控提醒。
      let next
      if (settings.enabled === true) {
        const windowTokens = resolveWindowTokens(ctx, settings)
        const sessionId = sessionIdOf(ctx)
        const modelKey = usageModelKey(model ?? {})
        const calibration = computeCalibration(readUsageSamples(), modelKey)
        const outputReserveTokens = outputHeadroomTokens(model, windowTokens, settings)
        const labelsEnabled = settings.messageRefLabels === true
        const rawLabels = labelsEnabled ? assignMessageLabels(filtered) : null
        const conversation = labelsEnabled
          ? filtered.map((message, index) => {
            if (message === null || typeof message !== 'object') return message
            const tagged = { ...message }
            Object.defineProperty(tagged, MESSAGE_LABEL_SYMBOL, { value: rawLabels[index], enumerable: true, configurable: true, writable: true })
            return tagged
          })
          : filtered
        const blocks = settings.semanticFold === true ? readBlocks(ctx) : []
        const rendered = settings.semanticFold === true
          ? renderWithBlocks(conversation, blocks)
          : { messages: conversation, refs: assignMessageRefs(conversation), changed: false }
        const planned = planContextWindow(rendered.messages, {
          windowTokens,
          settings,
          calibration,
          outputReserveTokens,
          thinkingPrefixBinding: hasThinkingPrefixBinding(ctx?.model),
        })
        next = labelsEnabled
          ? planned.messages.map(message => {
            const label = message !== null && typeof message === 'object' ? message[MESSAGE_LABEL_SYMBOL] : undefined
            if (typeof label !== 'string' || label === '') return message
            const labeled = prefixedMessageWithLabel(message, label)
            delete labeled[MESSAGE_LABEL_SYMBOL]
            return labeled
          })
          : planned.messages
        lastStats = planned.stats
        lastRequestSnapshot = {
          window: windowTokens,
          estimatedBefore: planned.stats.before,
          estimatedAfter: planned.stats.after,
          rawAfter: planned.stats.rawAfter ?? planned.stats.after,
          reservedOverhead: planned.stats.reservedOverhead,
          outputReserve: planned.stats.outputReserve ?? outputReserveTokens,
          trimmed: planned.stats.trimmed === true,
          assemblyFingerprint: lastAssemblyFingerprint,
          sessionId,
          modelKey,
          stages: planned.stats.stages,
          droppedTurns: planned.stats.droppedTurns,
        }
        lastMeterSnapshot = {
          settings,
          windowTokens,
          breakdown: breakdownMessages(filtered, settings),
          reservedOverhead: planned.stats.reservedOverhead,
          goal: goalFromMessages(filtered),
          afterTokens: planned.stats.after,
        }
        if (settings.semanticFold === true && windowTokens > 0) {
          if (semanticState.sessionId !== sessionId || semanticState.initialized !== true) {
            semanticState.sessionId = sessionId
            semanticState.baselineIndex = filtered.length
            semanticState.initialized = true
            semanticState.lastNudgeGrowth = -1
            semanticState.lastBlockCount = blocks.length
          }
          if (semanticState.baselineIndex > filtered.length) semanticState.baselineIndex = filtered.length
          const budgetPlan = computeContextBudget({ windowTokens, settings, calibration, outputReserveTokens })
          const calibrated = calibratedSettings(settings, calibration)
          const protectedFrom = protectionStartIndex(filtered, calibrated, windowTokens, budgetPlan.budget)
          const foldInfo = buildFoldCandidates(filtered, { settings, refs: rendered.refs, protectedFrom, blocks })
          const growthTokens = estimateMessagesTokens(filtered.slice(semanticState.baselineIndex), calibrated)
          const totalTokens = planned.stats.after + planned.stats.reservedOverhead
          const ratio = totalTokens / windowTokens
          const nudgeCandidates = foldInfo.candidates.filter(candidate => candidate.chars >= settings.semanticMinRangeChars)
          const rearmed = semanticState.lastNudgeGrowth < 0 ||
            growthTokens >= semanticState.lastNudgeGrowth + settings.semanticNudgeRegateTokens ||
            blocks.length !== semanticState.lastBlockCount
          if (ratio >= settings.semanticLowerBoundRatio && growthTokens >= settings.semanticGrowthTokens &&
              foldInfo.totalFoldableTokens >= settings.semanticMinFoldTokens && nudgeCandidates.length > 0 && rearmed) {
            const labelByRef = new Map()
            if (labelsEnabled) for (let i = 0; i < rendered.refs.length && i < rawLabels.length; i += 1) labelByRef.set(rendered.refs[i], rawLabels[i])
            next = [...next, {
              role: 'custom',
              customType: 'superpi-context-nudge',
              content: [{ type: 'text', text: renderNudgeText(nudgeCandidates.slice(0, 4), { instructions: resolvePromptPackText(settings, 'nudge'), labels: labelsEnabled ? labelByRef : null }) }],
              display: false,
              timestamp: Date.now(),
            }]
            semanticState.lastNudgeGrowth = growthTokens
            semanticState.lastBlockCount = blocks.length
          }
        }
        if (planned.stats.trimmed === true) {
          const now = Date.now()
          if (now - lastLoggedAt >= LOG_THROTTLE_MS) {
            lastLoggedAt = now
            appendGuardLogSync({
              ...planned.stats,
              sessionId,
              ...(lastAssemblyFingerprint === null ? {} : { assemblyFingerprint: lastAssemblyFingerprint }),
            })
          }
        }
      } else {
        next = normalizeToolHistory(filtered)
      }

      if (next === messages) return undefined
      return { messages: next }
    } catch {
      // 守护是"止损"，不是"必经"：任何异常都退回 pi 的原始行为。
      return undefined
    }
  })

  /**
   * 把「图片用完即弃」送进系统提示。
   *
   * 只裁剪不说，模型不知道自己的图已经被换成占位 —— 它会以为图还在，于是反复 read
   * 同一张图，继续制造大块内容。这条把「生产端」也管住：模型自己知道看完就该写结论、
   * 该把中间产物归档，而不是等扩展每次都帮它收拾。
   *
   * 用 sections（不是 systemPrompt）：pi 会对 section 做 diff，只有变化的段才作为补丁
   * 发出；返回整份 prompt 会走 forceSystemPrompt，每轮一次缓存 miss。
   */
  /**
   * 写入时图片限额（0.17.0）—— 在图片**进入历史那一刻**就换成路径占位。
   *
   * ── 为什么这一条不能省（取证见 docs/context-overload.md）──────────
   *
   * 上面的 `context` 监听是**读时**钩子，pi 对它的契约是
   * "Modify messages **non-destructively**"：每轮从完整历史重算。
   * 实测一个真实会话的 240 轮裁剪日志：
   *
   *   · `before` 恒定 2,849,944 ~ 2,919,604 tokens（几乎不涨）
   *   · `imagesDropped` **只有一个取值：117**（总图 118，只留 1 张）
   *   · 压缩比恒定 4.40x
   *
   * 两个"恒定"= 每轮重算同一件事。压到 65 万发出去，历史本体仍是 285 万，
   * 下轮从头再切。裁剪本身没错（它保证了不超限），但它**改不动历史**，
   * 所以永远无法降低 `before`。
   *
   * `tool_result` 是 pi 唯一在「工具执行结束、最终 toolResult 写入之前」触发的钩子，
   * 且明确 "Can modify result"（docs/extensions.md:1040）。在这里处置，
   * 图片根本不会以位图形式进入历史。
   *
   * 更新图片块时显式传回已有的 structuredContent。Pi 在 content 被替换时会丢弃
   * 未随变更提供的结构化值。details 和 isError 沿用原工具的结果。
   * 无需改动时返回 `undefined`（不是 `{ content }`），避免无谓补丁。
   */
  pi.on('tool_result', (event, ctx) => {
    try {
      const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
      if (settings.enabled !== true) return undefined
      const input = event?.input
      const filePath = input !== undefined && input !== null && typeof input.path === 'string' ? input.path : ''
      const sessionId = sessionIdOf(ctx)
      const nextImages = limitImagesForWrite(event?.content, filePath, settings, writeImageCounter, (location, image) => {
        let archivePath = ''
        let sha256 = ''
        try {
          const archived = archiveImageBlockSync(image, { sessionId, filePath: location.filePath })
          if (archived !== null) { archivePath = archived.archivePath; sha256 = archived.sha256 }
        } catch { /* 归档失败仍可保留原路径占位 */ }
        const placeholder = imagePlaceholder({ ...location, archivePath, sha256 })
        if (settings.keepRecentImagesPerTurn === 0) return placeholder
        const reference = placeholder + ' (image ' + randomUUID() + ')'
        liveImages.set(reference, { toolCallId: event.toolCallId, image })
        if (liveImages.size > settings.keepRecentImagesPerTurn) liveImages.delete(liveImages.keys().next().value!)
        return reference
      })
      const afterImages = nextImages === null ? event?.content : nextImages
      const archivedText = archiveOversizedToolText(afterImages, {
        toolName: typeof event?.toolName === 'string' ? event.toolName : '',
        settings,
        sessionId,
      })
      const next = archivedText !== null ? archivedText : nextImages
      if (next === null) return undefined
      // Replacing content otherwise drops Pi's structured result, even when it has no image data.
      const structuredContent = event?.structuredContent
      return structuredContent === undefined ? { content: next } : { content: next, structuredContent }
    } catch {
      // 与其它钩子同一原则：守护失效最多是"没限额"，绝不能让一轮对话因此失败。
      return undefined
    }
  })

  pi.on('message_end', (event, ctx) => {
    try {
      const message = event?.message
      if (message?.role !== 'assistant' || lastRequestSnapshot === null) return undefined
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined
      const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
      if (settings.enabled !== true) return undefined
      const sample = computeUsageRecord({
        snapshot: lastRequestSnapshot,
        usage: message.usage,
        previous: previousUsage,
        model: ctx?.model ?? null,
        modelKey: lastRequestSnapshot.modelKey || usageModelKey(ctx?.model ?? {}),
        sessionId: lastRequestSnapshot.sessionId || sessionIdOf(ctx),
        now: Date.now(),
      })
      if (sample !== null) {
        appendUsage(sample)
        previousUsage = sample
      }
      return undefined
    } catch { return undefined }
  })

  /**
   * 单一压缩器所有权（0.78.0）：guard 启用时它负责窗口化，原生阈值压缩不参与。
   * 这就是 2026-12-29 实测存在的 context_edit 失效路径：存在 context_edit 时
   * pi 放弃真实 usage、改用投影原始估算；guard 只发 62% 请求时它仍会在 98% 触发。
   * manual（/compact）与 overflow（真正的兜底）继续放行。
   */
  pi.on('session_before_compact', (event, ctx) => {
    try {
      const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
      if (settings.enabled === true && event?.reason === 'threshold') return { cancel: true }
      return undefined
    } catch { return undefined }
  })

  pi.on('turn_end', (event, ctx) => {
    const { toolResults, outcome } = event
    if (outcome !== 'completed' || toolResults.length === 0) return undefined
    const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
    if (!settings.enabled) return undefined
    return projectCompletedWrites(event)
  })

  pi.on('before_agent_start', (event, ctx) => {
    try {
      /**
       * 装配指纹（0.70.0）：只记 system prompt + 工具声明，排除消息历史。
       * 在改 sections 之前取 —— 它描述的是 pi 装配出来的那一份（本扩展的 hygiene / meter
       * 是确定性文本，不构成「装配抖动」的变量）。
       */
      lastAssemblyFingerprint = fingerprintAssembly({
        systemPrompt: event?.systemPrompt,
        selectedTools: event?.systemPromptOptions?.selectedTools,
        toolSnippets: event?.systemPromptOptions?.toolSnippets,
      })
      const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
      // ① 行为准则（该怎么做）+ 静态压缩哲学（质量裁决标准）
      const hygiene = applyHygieneToOptions(event?.systemPromptOptions, settings)
      const philosophy = applyPhilosophyToOptions(event?.systemPromptOptions, settings)
      /**
       * ② 状态事实（现在什么情况）：目标 + 上下文占用；≥50% 时给按类拆解。
       *
       * 为什么必须进系统提示：模型看不见自己的上下文规模，只能在"感觉快满了"时
       * 才想起整理 —— 而那时往往已经撞墙（本会话实测到过 77.6%，距 1M 硬墙仅 22%）。
       * 把仪表每轮摆在它面前，它才能在还来得及的时候自己决定"少制造大块内容 / 先收尾"。
       *
       * 数据来源：`context` 事件写下的 `lastMeterSnapshot`（那个事件才有 messages）。
       * 没有快照就不注入 —— 不编造一个假的百分比。
       */
      const snapshot = lastMeterSnapshot
      // 停用（enabled=false）时两段都不注入：用户的开关必须是彻底的，
      // 不能"准则注不进但仪表还在" —— 那会让「关掉守卫」变成一个半真的状态。
      if (settings.enabled !== true) {
        // 顺手清掉先前可能注入过的仪表段（用户是中途关的）。
        const stale = applyMeterToOptions(event?.systemPromptOptions, { settings, windowTokens: 0 })
        if (hygiene === null && philosophy === null && stale === null) return undefined
        return {}
      }
      const meter = snapshot === null
        ? null
        : applyMeterToOptions(event?.systemPromptOptions, {
          settings: snapshot.settings,
          windowTokens: snapshot.windowTokens,
          breakdown: snapshot.breakdown,
          reservedOverhead: snapshot.reservedOverhead,
          goal: snapshot.goal,
          afterTokens: snapshot.afterTokens,
        })
      if (hygiene === null && philosophy === null && meter === null) return undefined
      return {}
    } catch {
      return undefined
    }
  })

  /**
   * 会话切换时清掉上一轮的统计与仪表快照（0.15.0）。
   *
   * 为什么必须清：`lastStats` / `lastMeterSnapshot` 是本进程级的缓存，
   * 而 `/new`、`switch_session`、`fork` 会在**同一个进程**里换掉整棵会话树。
   * 不清的话新会话第一轮就会显示旧会话的占用（实测过的串台形态），
   * 而模型会据此误判"我已经很满了"，进而做出保守/错误的决策。
   *
   * 只清缓存，不动设置与日志 —— 设置是用户的，日志是观测记录。
   */
  const buildBranchItems = (ctx, blocks) => {
    const branch = (() => { try { return ctx?.sessionManager?.getBranch?.() ?? [] } catch { return [] } })()
    const entryRef = new Map()
    for (const block of blocks) {
      const ids = Array.isArray(block.directEntryIds) ? block.directEntryIds : []
      const refs = Array.isArray(block.directMessageIds) ? block.directMessageIds : []
      for (let i = 0; i < ids.length && i < refs.length; i += 1) if (typeof ids[i] === 'string' && ids[i] !== '') entryRef.set(ids[i], refs[i])
    }
    const covered = new Set()
    for (const block of activeBlocks(blocks)) {
      for (const ref of block.effectiveMessageIds ?? []) covered.add(ref)
    }
    const dropped = new Set()
    const rawItems = []
    for (const entry of branch) {
      if (entry?.type === 'context_edit' && entry.replacement === null) dropped.add(entry.targetId)
      if (entry?.type === 'message' && entry.message && entry.message.role !== 'system') {
        rawItems.push({ entryId: entry.id, message: entry.message, role: entry.message.role })
      } else if (entry?.type === 'custom_message') {
        rawItems.push({ entryId: entry.id, role: 'custom', message: { role: 'custom', customType: entry.customType, content: entry.content, display: entry.display, details: entry.details, timestamp: entry.timestamp } })
      } else if (entry?.type === 'compaction' && typeof entry.summary === 'string') {
        rawItems.push({ entryId: entry.id, role: 'compactionSummary', message: { role: 'compactionSummary', summary: entry.summary, timestamp: entry.timestamp } })
      }
    }
    const refs = assignMessageRefs(rawItems.map(item => item.message))
    return rawItems.map((item, index) => {
      const ref = entryRef.get(item.entryId) ?? refs[index]
      const folded = covered.has(ref) || dropped.has(item.entryId)
      const block = blocks.find(candidate => {
        if (Array.isArray(candidate.effectiveEntryIds) && candidate.effectiveEntryIds.includes(item.entryId)) return true
        return Array.isArray(candidate.effectiveMessageIds) && candidate.effectiveMessageIds.includes(ref)
      })
      return { ref, entryId: item.entryId, role: item.role, text: messageDisplayText(item.message), folded, blockId: block?.id }
    })
  }

  const buildProjectionItems = ctx => {
    const projection = (() => { try { return ctx?.sessionManager?.buildSessionProjection?.() ?? null } catch { return null } })()
    const rawItems = []
    for (const entry of Array.isArray(projection?.entries) ? projection.entries : []) {
      const source = entry?.sourceEntry
      for (const message of Array.isArray(entry?.messages) ? entry.messages : []) {
        if (message === null || typeof message !== 'object' || message.role === 'system') continue
        rawItems.push({ entryId: source?.id ?? '', message })
      }
    }
    const refs = assignMessageRefs(rawItems.map(item => item.message))
    return {
      messages: rawItems.map(item => item.message),
      refs,
      entryIds: rawItems.map(item => item.entryId),
      labels: assignMessageLabels(rawItems.map(item => item.message)),
    }
  }

  const makeSummaryItems = blocks => activeBlocks(blocks).map(block => ({
    ref: 'block:' + String(block.id),
    blockId: block.id,
    role: 'block',
    topic: block.topic ?? '',
    summary: block.summary ?? '',
    text: String(block.topic ?? '') + String.fromCharCode(10) + String(block.summary ?? ''),
    folded: true,
  }))

  const restoreBlockItems = (block, branchItems, projection) => {
    const wantedEntries = new Set(Array.isArray(block.effectiveEntryIds) ? block.effectiveEntryIds : [])
    const wantedRefs = new Set(Array.isArray(block.effectiveMessageIds) ? block.effectiveMessageIds : [])
    const picked = []
    const seen = new Set()
    for (const item of branchItems) {
      if ((item.entryId !== '' && wantedEntries.has(item.entryId)) || wantedRefs.has(item.ref)) {
        if (seen.has(item.ref)) continue
        seen.add(item.ref)
        picked.push(item)
      }
    }
    if (picked.length === 0 && projection !== null) {
      for (let i = 0; i < projection.refs.length; i += 1) {
        if (!wantedRefs.has(projection.refs[i])) continue
        picked.push({ ref: projection.refs[i], entryId: projection.entryIds[i], role: projection.messages[i]?.role ?? '', text: messageDisplayText(projection.messages[i]), folded: true })
      }
    }
    return picked
  }

  const toolText = text => ({ content: [{ type: 'text', text }] })
  const toolError = (text, details) => ({ content: [{ type: 'text', text }], isError: true, ...(details === undefined ? {} : { details }) })

  if (typeof pi.registerTool === 'function' && (() => { const raw = readGuardSettingsSync({ cache }); return raw.semanticFold === true || Object.values(raw.providers).some(item => item?.semanticFold === true) || Object.values(raw.models).some(item => item?.semanticFold === true) })()) {
    pi.registerTool({
      name: 'context_search',
      label: 'Search context',
      description: 'Search the original session messages (including folded blocks), summary blocks, and archived tool output by keyword, message ref, entry id, or block id.',
      promptSnippet: 'Search folded context and archives by keyword, message ref, or block id.',
      promptGuidelines: ['Use context_search when folded or archived context may contain the exact detail you need; then use context_restore with a ref or blockId to read the original text.'],
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 500 }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      }, { additionalProperties: false }),
      executionMode: 'sequential',
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
          if (settings.enabled !== true) return toolError('上下文守卫已停用。')
          const query = String(params.query ?? '').trim()
          const limit = Math.max(1, Math.min(20, Number(params.limit) || 8))
          const blocks = readBlocks(ctx)
          const projection = buildProjectionItems(ctx)
          const labelByRef = new Map()
          for (let i = 0; i < projection.refs.length; i += 1) labelByRef.set(projection.refs[i], projection.labels[i])
          const items = [...makeSummaryItems(blocks), ...buildBranchItems(ctx, blocks)]
          const messageMatches = searchContextItems(items, query, limit)
          const archiveMatches = searchArchiveSync({ query, sessionId: sessionIdOf(ctx), limit })
          const lines = ['context_search: ' + String(messageMatches.length + archiveMatches.length) + ' 条结果（query=' + query + '）']
          for (const match of messageMatches) {
            const shownRef = labelByRef.get(match.ref) ?? match.ref
            lines.push('- [' + String(shownRef) + '] ' + String(match.role) + (match.folded ? ' · folded' + (match.blockId ? ' · ' + String(match.blockId) : '') : '') + '：' + String(match.snippet))
          }
          for (const match of archiveMatches) {
            lines.push('- [archive ' + String(match.sha256 ?? '').slice(0, 12) + '] ' + String(match.toolName ?? '') + ' · ' + String(match.chars ?? 0) + ' chars · ' + String(match.archivePath ?? '') + '：' + String(match.snippet ?? ''))
          }
          if (messageMatches.length + archiveMatches.length === 0) lines.push('没有找到匹配内容；可以换关键词，或用 context_restore 按 blockId/ref 取回整块原文。')
          return toolText(lines.join(String.fromCharCode(10)))
        } catch (error) {
          return toolError('context_search 执行失败：' + (error instanceof Error ? error.message : String(error)))
        }
      },
    })

    pi.registerTool({
      name: 'context_restore',
      label: 'Restore context',
      description: 'Return the original messages for a folded summary block (blockId) or message range (ref / startRef..endRef), with honest truncation at maxChars.',
      promptSnippet: 'Restore original folded context by blockId or message ref.',
      promptGuidelines: ['Use context_restore after context_search when you need the exact original text that was folded into a summary block.'],
      parameters: Type.Object({
        blockId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        ref: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        startRef: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        endRef: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        maxChars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 200000 })),
      }, { additionalProperties: false }),
      executionMode: 'sequential',
      annotations: { readOnlyHint: true },
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
          if (settings.enabled !== true) return toolError('上下文守卫已停用。')
          const blocks = readBlocks(ctx)
          const projection = buildProjectionItems(ctx)
          const branchItems = buildBranchItems(ctx, blocks)
          const maxChars = Math.max(1000, Math.min(200000, Number(params.maxChars) || 60000))
          const blockId = typeof params.blockId === 'string' ? params.blockId.trim() : ''
          if (blockId !== '') {
            const block = blocks.find(candidate => candidate.id === blockId)
            if (!block) return toolError('找不到摘要块：' + blockId)
            const items = restoreBlockItems(block, branchItems, projection)
            if (items.length === 0) return toolError('该摘要块没有可恢复的原文条目：' + blockId)
            const restored = formatRestoreItems(items, {
              maxChars,
              header: '[context restore block ' + block.id + ' · tier-' + String(block.tier ?? 1) + ']' + String.fromCharCode(10) + '主题：' + String(block.topic ?? '') + String.fromCharCode(10) + '摘要：' + String(block.summary ?? ''),
            })
            return toolText(restored.text)
          }
          const byRef = new Map()
          for (const item of branchItems) byRef.set(item.ref, item)
          for (let i = 0; i < projection.refs.length; i += 1) {
            const ref = projection.refs[i]
            if (!byRef.has(ref)) byRef.set(ref, { ref, entryId: projection.entryIds[i], role: projection.messages[i]?.role ?? '', text: messageDisplayText(projection.messages[i]), folded: false })
          }
          const resolveInput = value => {
            const raw = typeof value === 'string' ? value.trim() : ''
            if (raw === '') return ''
            return resolveMessageInputRef(raw, projection.refs, projection.labels) || raw
          }
          const ref = resolveInput(params.ref)
          const startRef = resolveInput(params.startRef)
          const endRef = resolveInput(params.endRef)
          let items = []
          if (ref !== '') {
            const item = byRef.get(ref)
            if (!item) return toolError('找不到消息引用：' + ref)
            items = [item]
          } else if (startRef !== '' && endRef !== '') {
            const startItem = byRef.get(startRef)
            const endItem = byRef.get(endRef)
            if (!startItem || !endItem) return toolError('引用不在当前对话中：' + (!startItem ? startRef : endRef))
            const order = new Map()
            branchItems.forEach((item, index) => order.set(item.ref, index))
            const a = order.get(startRef)
            const b = order.get(endRef)
            if (a !== undefined && b !== undefined && a <= b) {
              items = branchItems.slice(a, b + 1)
            } else if (a !== undefined && b !== undefined && a > b) {
              return toolError('范围顺序相反：startRef 在 endRef 之后。')
            } else {
              const startIndex = projection.refs.indexOf(startRef)
              const endIndex = projection.refs.indexOf(endRef)
              if (startIndex < 0 || endIndex < 0) return toolError('引用不在当前对话范围中。')
              if (startIndex > endIndex) return toolError('范围顺序相反：startRef 在 endRef 之后。')
              for (let i = startIndex; i <= endIndex; i += 1) {
                const item = byRef.get(projection.refs[i])
                if (item) items.push(item)
              }
            }
          } else {
            return toolError('需要提供 blockId、ref 或 startRef/endRef。')
          }
          const restored = formatRestoreItems(items, { maxChars, header: '[context restore range]' })
          return toolText(restored.text)
        } catch (error) {
          return toolError('context_restore 执行失败：' + (error instanceof Error ? error.message : String(error)))
        }
      },
    })
  }

  if (typeof pi.registerTool === 'function' && (() => { const raw = readGuardSettingsSync({ cache }); return raw.semanticFold === true || Object.values(raw.providers).some(item => item?.semanticFold === true) || Object.values(raw.models).some(item => item?.semanticFold === true) })()) {
    pi.registerTool({
      name: 'context_compress',
      label: 'Compress context',
      description: 'Fold an already-consumed message range (startRef..endRef) or existing summary blocks (blockIds) into a summary block. Preserves original session entries for context_search/context_restore.',
      promptSnippet: 'Fold an already-consumed context range into a reversible summary block.',
      promptGuidelines: [
        'Use context_compress only when the selected range is no longer needed for the current task step; refusing a nudge is fine.',
        'Keep user goals, constraints, decisions with reasons, exact errors, paths with line numbers, and open questions in the summary.',
      ],
      parameters: Type.Object({
        startRef: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        endRef: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        summary: Type.String({ minLength: 1, maxLength: 100000 }),
        topic: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        blockIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 24 })),
      }, { additionalProperties: false }),
      executionMode: 'sequential',
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const settings = resolveGuardSettingsForModel(readGuardSettingsSync({ cache }), ctx?.model)
          if (settings.enabled !== true || settings.semanticFold !== true) return toolError('语义折叠未启用。')
          const projection = buildProjectionItems(ctx)
          const blocks = readBlocks(ctx)
          const windowTokens = resolveWindowTokens(ctx, settings)
          const modelKey = usageModelKey(ctx?.model ?? {})
          const calibration = computeCalibration(readUsageSamples(), modelKey)
          const outputReserveTokens = outputHeadroomTokens(ctx?.model, windowTokens, settings)
          const budgetPlan = computeContextBudget({ windowTokens, settings, calibration, outputReserveTokens })
          const calibrated = calibratedSettings(settings, calibration)
          const protectedFrom = protectionStartIndex(projection.messages, calibrated, windowTokens, budgetPlan.budget)
          const labels = assignMessageLabels(projection.messages)
          const resolvedStart = resolveMessageInputRef(params.startRef, projection.refs, labels)
          const resolvedEnd = resolveMessageInputRef(params.endRef, projection.refs, labels)
          const effectiveParams = {
            ...params,
            ...(resolvedStart !== '' ? { startRef: resolvedStart } : {}),
            ...(resolvedEnd !== '' ? { endRef: resolvedEnd } : {}),
          }
          const outcome = planCompressBlock({
            messages: projection.messages,
            refs: projection.refs,
            entryIds: projection.entryIds,
            blocks,
            params: effectiveParams,
            settings,
            protectedFrom,
            now: Date.now(),
          })
          if (!outcome.ok) return toolError('context_compress 被拒绝：' + outcome.error)
          appendBlockUpdates(outcome.updates)
          if (outcome.block?.sourceRange !== null && outcome.block?.sourceRange !== undefined && Number.isFinite(outcome.block.sourceRange.endIndex)) {
            semanticState.baselineIndex = Math.max(semanticState.baselineIndex, outcome.block.sourceRange.endIndex + 1)
          }
          semanticState.lastNudgeGrowth = -1
          semanticState.lastBlockCount = -1
          const summaryTokens = Math.ceil(String(outcome.block.summary ?? '').length / Math.max(1, calibrated.charsPerToken))
          const sourceTokens = Number(outcome.sourceTokens) || 0
          const saved = Math.max(0, sourceTokens - summaryTokens)
          const lines = [
            '已折叠为摘要块 ' + String(outcome.block.id) + '（tier-' + String(outcome.block.tier) + '）',
            '覆盖引用：' + (outcome.block.effectiveMessageIds ?? []).join(', '),
            '摘要字符：' + String(outcome.block.summary.length) + ' · 估算释放：' + String(saved) + ' tokens',
            '原文仍保留在会话记录中；可用 context_search / context_restore 取回。',
          ]
          return { content: [{ type: 'text', text: lines.join(String.fromCharCode(10)) }], details: { superpiContextCompress: true, blockId: outcome.block.id } }
        } catch (error) {
          return toolError('context_compress 执行失败：' + (error instanceof Error ? error.message : String(error)))
        }
      },
    })
  }

  const resetSessionCaches = () => {
    lastStats = null
    lastMeterSnapshot = null
    lastLoggedAt = 0
    lastAssemblyFingerprint = null
    lastRequestSnapshot = null
    previousUsage = null
    memoryBlocks = []
    semanticState.sessionId = ''
    semanticState.baselineIndex = 0
    semanticState.initialized = false
    semanticState.lastNudgeGrowth = -1
    semanticState.lastBlockCount = 0
    // 仪表记忆也必须清：新会话的系统提示是全新的，
    // 留着旧文本会让它误判"已经写过同样内容"而跳过注入。
    resetMeterMemo()
    /**
     * 写入时图片额度也必须清零（0.17.0）。
     *
     * `kept` 记的是「当前这棵会话树里还留着几张图」。`/new`、`switch_session`、
     * `fork`、`clone` 在同一进程里换掉整棵树，不清零就会把旧会话的记账带过去，
     * 让新会话一开始就"额度已满、一张图都不留" —— 比不限额更糟的静默失效。
     */
    writeImageCounter.kept = 0
    writeImageCounter.dropped = 0
    liveImages.clear()
  }
  pi.on('session_start', resetSessionCaches)
  pi.on('session_switch', resetSessionCaches)

  pi.registerCommand(GUARD_COMMAND, {    description: '查看上下文窗口化状态（真实占用 / 已释放多少 / 保留多少轮）',
    handler: async (args, ctx) => {
      try {
        const rawSettings = readGuardSettingsSync({ cache })
        const resolved = resolveGuardSettingsForModelWithLayers(rawSettings, ctx?.model ?? null)
        const settings = resolved.settings
        const lines = []
        lines.push('版本 ' + GUARD_VERSION + ' · ' + (settings.enabled ? '已启用' : '已停用'))
        lines.push('设置文件：' + resolveGuardPath())
        lines.push('生效配置：层 ' + resolved.layers.applied.join(' → ') +
          ' · provider ' + (resolved.layers.provider || '-') +
          ' · model ' + (resolved.layers.model || '-') +
          ' · 命中 provider=' + String(resolved.layers.providerMatched) +
          ' / model=' + (resolved.layers.modelMatchedBy || '-') +
          ' · promptPack=' + (settings.promptPack || '默认'))
        lines.push('消息标签：' + (settings.messageRefLabels ? '已开启（mNNNNN，opt-in）' : '关闭（默认；避免额外 token 与前缀变化）'))
        if (lastAssemblyFingerprint !== null) {
          lines.push('装配指纹：system ' + lastAssemblyFingerprint.systemPrompt + ' · tools ' + lastAssemblyFingerprint.tools)
        }
        lines.push('目标预算：窗口的 ' + Math.round(settings.targetRatio * 100) + '% · 保留最近 ' +
          settings.keepRecentTurns + ' 轮 / ' + settings.keepRecentImages + ' 张图')
        if (lastStats !== null) {
          lines.push('最近一次请求：' + formatTokens(lastStats.before) + ' → ' + formatTokens(lastStats.after) +
            '（窗口 ' + formatTokens(lastStats.window) + '）· ' + summarize(lastStats))
          if (lastStats.overBudget === true) {
            lines.push('注意：已裁到最狠仍超预算，建议 /compact 或换更大窗口的模型。')
          }
        } else {
          lines.push('本次进程还没有发出过请求。')
        }
        const log = readGuardLogSync({ limit: 3 })
        if (log.length > 0) {
          const last = log[log.length - 1]
          lines.push('观测日志最近一行：' + formatTokens(last.before) + ' → ' + formatTokens(last.after))
        }
        const modelKey = usageModelKey(ctx?.model ?? {})
        const samples = readUsageSamples()
        const report = summarizeUsageLog(samples, { modelKey, limit: 20 })
        if (report.samples > 0 && report.latest !== null) {
          const latest = report.latest
          const hitPct = report.cache.hitRate === null ? '未知' : String(Math.round(report.cache.hitRate * 1000) / 10) + '%'
          lines.push('真实用量（最近 ' + String(report.samples) + ' 次）：prompt ' + formatTokens(report.cache.promptTokens) +
            '（缓存读 ' + formatTokens(report.cache.cacheRead) + ' · 命中 ' + hitPct + '）· 输出 ' + formatTokens(report.cache.output) +
            ' · 最近估算 ' + formatTokens(latest.estimatedAfter) + ' vs 真实 ' + formatTokens(latest.promptTokens))
          const calibration = report.calibration
          lines.push('校准：开销 ' + (calibration.overheadTokens === null ? '未校准' : formatTokens(calibration.overheadTokens)) +
            '（设置 ' + formatTokens(settings.reservedOverheadTokens) + '）· 消息缩放 ' + String(calibration.messageScale) +
            ' · 样本 ' + String(calibration.samples))
          const attr = report.attribution
          lines.push('未命中归因：新增内容 ' + String(attr['new-content'].count) + ' 次/' + formatTokens(attr['new-content'].tokens) +
            ' · 裁剪重付 ' + String(attr['trim-repay'].count) + ' 次/' + formatTokens(attr['trim-repay'].tokens) +
            ' · 空闲过期 ' + String(attr['idle-ttl'].count) + ' 次/' + formatTokens(attr['idle-ttl'].tokens) +
            ' · 装配变化 ' + String(attr['assembly-change'].count) + ' 次/' + formatTokens(attr['assembly-change'].tokens))
          const full = typeof args === 'string' && (args.includes('full') || args.includes('--full'))
          if (full) {
            for (const sample of samples.filter(item => item.modelKey === modelKey).slice(-8)) {
              lines.push('  · ' + String(sample.at) + ' prompt ' + formatTokens(sample.promptTokens) +
                ' · 估算 ' + formatTokens(sample.estimatedAfter) + ' · 命中 ' + String(Math.round((Number(sample.cacheHitRate) || 0) * 1000) / 10) +
                '% · 归因 ' + String(sample.attribution) + ' · trimmed=' + String(sample.trimmed === true))
            }
          }
        } else {
          lines.push('真实用量：暂无样本（provider 未返回 usage 或守卫尚未发请求）。')
        }
        if (lastStats !== null && lastStats.stages !== undefined) {
          const stages = lastStats.stages
          lines.push('分阶段释放：图片 ' + String(stages.images ?? 0) + ' · 截断 ' + String(stages.toolText ?? 0) +
            ' · 折工具结果 ' + String(stages.toolFold ?? 0) + ' · 折参数 ' + String(stages.toolCallArgs ?? 0) +
            ' · 折回复 ' + String(stages.replies ?? 0) + ' · 删思考 ' + String(stages.thinking ?? 0) +
            ' · 丢整轮 ' + String(lastStats.droppedTurns ?? 0))
        }
        const blocks = readBlocks(ctx)
        const active = activeBlocks(blocks)
        lines.push('摘要块：' + String(active.length) + ' 个 active / ' + String(blocks.length) + ' 个总块 · 归档目录：' + resolveContextStoreDir({ sessionId: sessionIdOf(ctx) }))
        if (blocks.length === 0) {
          lines.push('块列表：无摘要块')
        } else {
          const sortedBlocks = blocks.slice().sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.id).localeCompare(String(b.id)))
          lines.push('块列表（共 ' + String(sortedBlocks.length) + ' 个）：')
          for (const block of sortedBlocks.slice(0, 20)) {
            const refs = Array.isArray(block.effectiveMessageIds) ? block.effectiveMessageIds : []
            const range = refs.length > 0 ? refs[0] + '..' + refs[refs.length - 1] : (Array.isArray(block.directBlockIds) ? block.directBlockIds.join(', ') : '')
            lines.push('  · ' + String(block.id) + ' · tier-' + String(block.tier ?? 1) + ' · ' + (block.active === false ? '停用' : 'active') +
              ' · ' + String(block.topic ?? '') + ' · 覆盖 ' + String(refs.length) + ' 条' + (range !== '' ? '（' + range + '）' : '') +
              ' · 摘要 ' + String(block.summary ?? '').length + ' 字符')
          }
          if (sortedBlocks.length > 20) lines.push('  · …还有 ' + String(sortedBlocks.length - 20) + ' 个块未列出')
        }
        const projectionReadable = typeof ctx?.sessionManager?.buildSessionProjection === 'function'
        const projection = projectionReadable ? buildProjectionItems(ctx) : null
        const windowTokens = resolveWindowTokens(ctx, settings)
        const calibration = computeCalibration(samples, modelKey)
        const outputReserveTokens = outputHeadroomTokens(ctx?.model ?? null, windowTokens, settings)
        const budgetPlan = computeContextBudget({ windowTokens, settings, calibration, outputReserveTokens })
        const calibrated = calibratedSettings(settings, calibration)
        const protectedFrom = projection !== null && projection.messages.length > 0
          ? protectionStartIndex(projection.messages, calibrated, windowTokens, budgetPlan.budget)
          : 0
        lines.push('保护项：protectedTools=[' + settings.protectedTools.join(', ') + ']' +
          ' · protectedLatestTools=[' + settings.protectedLatestTools.join(', ') + ']' +
          ' · protectedUserPatterns=[' + settings.protectedUserPatterns.join(', ') + ']' +
          ' · preserveRecentTools=[' + settings.preserveRecentTools.join(', ') + ']' +
          ' · preserveRecentToolMessages=' + String(settings.preserveRecentToolMessages))
        lines.push('内置保护：首条 user · 最近 ' + String(settings.keepRecentTurns) + ' 轮 / ' + String(settings.keepRecentMessages) +
          ' 条 / 预算 ' + String(Math.round(settings.protectedTokenRatio * 100)) + '% · 最后 user · 本轮图片 ' + String(settings.keepRecentImagesPerTurn) + ' 张')
        if (projection !== null && projection.messages.length > 0) {
          const info = protectedMessageInfo(projection.messages, settings, null, protectedFrom)
          lines.push('当前受保护消息：full ' + String(info.full.size) + ' 条 / preserve ' + String(info.preserve.size) + ' 条' +
            ((info.full.size + info.preserve.size) > 0 ? ' · 引用 ' + [...info.full, ...info.preserve].sort((a, b) => a - b).slice(0, 8).map(index => projection.refs[index]).join(', ') : ''))
        }
        if (projection !== null && projection.messages.length > 0) {
          const labels = settings.messageRefLabels ? assignMessageLabels(projection.messages) : null
          const refLabel = ref => labels !== null ? (labels[projection.refs.indexOf(ref)] ?? ref) : ref
          const foldInfo = buildFoldCandidates(projection.messages, { settings, refs: projection.refs, protectedFrom, blocks })
          if (foldInfo.candidates.length === 0) {
            lines.push('可折叠区间：无（受保护内容/最近轮次不计入）')
          } else {
            lines.push('可折叠区间（总计 ' + String(foldInfo.totalFoldableTokens) + ' tokens / ' + String(foldInfo.totalFoldableChars) + ' 字符）：')
            for (const candidate of foldInfo.candidates.slice(0, 8)) {
              const bd = candidate.composition ?? {}
              const total = Math.max(1, Number(bd.total) || Number(candidate.tokens) || 1)
              const pct = value => String(Math.round((Number(value) || 0) / total * 100)) + '%'
              lines.push('  · ' + refLabel(candidate.startRef) + '..' + refLabel(candidate.endRef) +
                ' · ' + String(candidate.tokens) + ' tokens / ' + String(candidate.messageCount) + ' 条' +
                ' · 工具 ' + pct(bd.toolResult) + ' / 文本 ' + pct((bd.text || 0) + (bd.toolCallArgs || 0) + (bd.images || 0)) + ' / 思考 ' + pct(bd.thinking) +
                ' · ' + String(candidate.preview || '').slice(0, 80))
            }
            if (foldInfo.candidates.length > 8) lines.push('  · …还有 ' + String(foldInfo.candidates.length - 8) + ' 个候选未列出')
          }
          if (settings.messageRefLabels) {
            const labelOverhead = measureMessageLabelOverhead(projection.messages, settings)
            lines.push('消息标签开销估算：' + String(labelOverhead.messages) + ' 条消息 +' + String(labelOverhead.charsAdded) + ' 字符 ≈ +' + String(labelOverhead.tokensAdded) + ' tokens/请求')
          }
        } else {
          lines.push('可折叠区间：当前会话投影不可读（无 sessionManager 投影）')
        }
        if (report.samples > 0) {
          const eco = report.economics ?? summarizeFoldEconomics(samples.filter(item => item.modelKey === modelKey))
          const pctText = value => value === null || value === undefined ? '未知' : String(Math.round(Number(value) * 1000) / 10) + '%'
          lines.push('折叠经济学：样本 ' + String(eco.samples) + ' · 裁剪 ' + String(eco.trimmedRequests) + ' 次 / 未裁剪 ' + String(eco.untrimmedRequests) + ' 次' +
            ' · 累计估算释放 ' + formatTokens(eco.releasedTokens) + ' tokens' +
            ' · 裁剪重付 ' + formatTokens(eco.trimRepayTokens) +
            ' · 净估算节省 ' + formatTokens(eco.netEstimatedSaved) +
            ' · 平均降幅 ' + pctText(eco.averageReductionRatio) +
            ' · 缓存命中(裁剪 ' + pctText(eco.trimmedCacheHitRate) + ' / 未裁剪 ' + pctText(eco.untrimmedCacheHitRate) + ')' +
            ' · 阶段 ' + Object.entries(eco.stages).filter(([, value]) => value > 0).map(([key, value]) => key + '=' + String(value)).join(', '))
        } else {
          lines.push('折叠经济学：暂无样本')
        }
        const text = lines.join('\n')
        if (ctx?.ui?.editor !== undefined) {
          await ctx.ui.editor('上下文窗口化', text)
        } else if (ctx?.ui?.notify !== undefined) {
          ctx.ui.notify(text, 'info')
        }
      } catch {
        // 命令面板失败也不能影响会话。
      }
    },
  })
}

/** 供测试使用：不启动 pi 也能算「受保护边界」。 */
export { protectedFromIndex, estimateMessagesTokens }
