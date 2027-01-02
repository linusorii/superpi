/**
 * superpi-context-guard.mjs —— 上下文窗口化的唯一模型层（纯函数 + 落盘读取）。
 *
 * ---------------------------------------------------------------------------
 * 它治的是什么病（一句话）
 *
 * 「历史里的大块内容没有生命周期」：一张 read 进来的 PNG 会以 base64 常驻**之后每一次请求**，
 * 一次会话读十张图，上下文就永久多出几十万 token；等到某次请求超限，pi 给出 400，
 * 会话就**没有任何本地手段能救回来** —— 压缩要把同一份超限历史再发一次（同样 400），
 * 重试只是重发同样请求（同样 400）。这是「用超限的资源去解决超限」的自指死锁。
 *
 * ---------------------------------------------------------------------------
 * 为什么在「扩展的 context 事件」里治，而不是别处
 *
 * | 位置 | 能否治本 | 原因 |
 * | --- | --- | --- |
 * | 改 pi 源码 / node_modules | 否（且违规） | 升级即丢；且病根不是 pi 的 bug，是「内容无生命周期」 |
 * | 改上游错误文案识别表 | 否 | 只是让 pi 认得这个错，压缩输入仍然超限 → 照样失败 |
 * | 面板/host 拦截 | 否 | 面板看不到**即将发出的 messages**，只有事后事件 |
 * | **`pi.on('context')`** | **是** | 每次 LLM 调用前拿到 messages 的深拷贝，可非破坏性改写；不写 session、不耗 token |
 *
 * ---------------------------------------------------------------------------
 * 三条不可退让的设计约束
 *
 * ① **非破坏性**：只改这一次请求的副本。session 文件原样保留，关掉扩展即恢复，
 *    用户仍能回看全部历史（面板/`pi` 的 transcript 不受影响）。
 * ② **单调**：裁剪边界只随会话增长向后移动，同一张图一旦被占位就永远占位。
 *    因此被裁掉的前缀在两次请求之间保持一致，**prompt cache 不会被反复击穿**。
 * ③ **确定性**：不调模型、不联网、不做摘要。同样的输入必得同样的输出，
 *    因此可以单测、可以在超限的瞬间**必然成功**（这是解除死锁的关键：压缩依赖模型，
 *    而模型正是超限的那一方）。
 *
 * ---------------------------------------------------------------------------
 * 裁剪顺序 = 按「信息价值 / 成本」排序（先裁最不该常驻的）
 *
 *   1. 旧图片 → 一行占位（模型已"看过"并写成结论，需要时可再 read）
 *   2. 旧 thinking → 直接丢弃（过程性内容，后续轮次不需要重读自己的思考）
 *   3. 超大工具结果 → 头尾保留 + 省略说明（保留"看了什么"，丢掉全量正文）
 *   4. 更早的回复正文 → 折叠成首行（最后手段）
 *
 * 用户输入**永不裁剪**，最近 `keepRecentTurns` 轮**永不裁剪**。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { scanTextBytes } from './superpi-text-bytes.mjs'

export const GUARD_VERSION = 1

/** 设置文件路径覆盖（与 `SUPERPI_UI_PREFS` / `SUPERPI_RULES` 同风格）。 */
export const GUARD_ENV = 'SUPERPI_CONTEXT_GUARD'
export const GUARD_DIR_NAME = '.superpi'
export const GUARD_FILE_NAME = 'context-guard.json'
export const GUARD_LOG_FILE_NAME = 'context-guard.log.jsonl'

/** 日志最多留多少行（面板要读它显示真实占用；无限增长会变成新的垃圾）。 */
export const GUARD_LOG_LIMIT = 240

/** 真实用量样本日志：观测/校准用，与守卫裁剪日志分开滚动。 */
export const USAGE_LOG_FILE_NAME = 'context-usage.jsonl'
export const USAGE_LOG_LIMIT = 500
export const USAGE_CALIBRATION_SAMPLES = 5

/** 内容寻址归档目录（<guard 同目录>/context-store/<session>/<hash>.<ext>）。 */
export const CONTEXT_STORE_DIR_NAME = 'context-store'

/** 块状态在 pi 自定义条目里的 customType（不进入模型上下文，只做分支状态持久化）。 */
export const CONTEXT_BLOCK_ENTRY_TYPE = 'superpi-context-block'

/** 压缩哲学的独立 section 名（与卫生准则、仪表分开）。 */
export const PHILOSOPHY_SECTION_NAME = 'superpi_context_philosophy'

/**
 * 压缩哲学（静态文本，0.78.0）。
 *
 * 直接对齐 billion-context 的五部分：两种失败模式、唯一判据、受保护内容、
 * KEEP/DROP 规则、预算紧张时的优先级。**必须保持静态**：这里不能出现任何每轮
 * 变化的数字（占用比例、目标、时间），否则 pi 的 sections diff 会每轮往历史里
 * 追加一条 system 消息（见 AGENTS.md §5.0.3）。
 */
export const DEFAULT_PHILOSOPHY_TEXT = [
  '## 上下文压缩哲学（最高质量裁决标准）',
  '',
  '### 两种失败模式',
  '- 过压：把后续步骤仍需要的细节折掉，任务质量下降。',
  '- 欠压：把冗长日志与重复输出留在上下文里，检索质量下降并更快撞窗。',
  '- 两种错误都不占优；目标是平衡，不是尽量少压或尽量多压。',
  '',
  '### 唯一判据',
  '- 当且仅当某段内容**不再被当前任务步骤需要**时才压缩它。',
  '- 不是“旧”才压，不是“大”才压，也不是“预算紧”才压；判断依据是对当前任务是否还需要。',
  '- 在任务步骤之间折叠，不要在调试/重构/验证进行到一半时折掉正在使用的内容。',
  '',
  '### 受保护内容（不可丢失）',
  '- 用户的原始目标、约束、偏好、未决问题；最新一条用户消息永远是当前任务。',
  '- 文件路径与行号、签名与承重代码行、精确错误串、精确数值。',
  '- 带理由的决策（为什么选它、放弃了什么），不要只留结论。',
  '- 压缩工具调用本身、当前正在处理的工作集与最近原文窗口。',
  '',
  '### KEEP / DROP 规则',
  '- KEEP（逐字或等价保留）：目标演化、带理由的决策、用户约束、精确错误、路径与行号、关键数值、可复制的命令、试过并失败的路（保留教训）。',
  '- DROP（可压缩为结论）：冗长的原始日志、重复读取的同一内容、过程叙述、已完成的死胡同探索的过程细节。',
  '- 摘要里保留消息引用与来源，让后续能用 context_search / context_restore 取回原文。',
  '',
  '### 预算紧张时的优先级',
  '- 目标 > 决策与理由 > 工件 > 结论 > 教训（工件指路径/签名/精确值）。',
  '- 优先折叠大体量、低密度、且已被任务消费过的工具输出；不要先删思考或用户约束。',
  '',
  '### 工具',
  '- 当某段已消费区间对当前步骤不再需要时，可调用 context_compress(startRef, endRef, summary) 把它折成摘要块；不合适时可以直接忽略提醒，稍后再压。',
  '- context_search 在折叠区、摘要与归档中检索；context_restore 按块或引用取回原文。',
].join('\n')

/**
 * 上游对一张大 PNG 的计费口径与字符数**无关**（按分辨率算视觉 token），
 * 而 pi 自己的 `estimateTokens` 把图片记成 4800 chars ≈ 1200 tokens —— 实测低估十几倍。
 * 取 12000 作为保守上限：宁可多释放一张旧图，也不要"以为还有余量"地发出去。
 */
export const DEFAULT_IMAGE_TOKENS = 12000

/**
 * 每 token 对应多少字符。英文 ≈ 4，中文 ≈ 1~1.5。取 3 是在两者之间的保守值：
 * 中文场景下不会低估，英文场景下略高估（只会让我们更早裁剪，不会更晚）。
 */
export const DEFAULT_CHARS_PER_TOKEN = 3

export const DEFAULT_GUARD_SETTINGS = {
  version: GUARD_VERSION,
  enabled: true,
  /**
   * **最终总占用的上限**（占模型窗口的比例），含固定开销。
   *
   * 0.15.1 修正语义：这个值现在是「实际发送总量 / 窗口」的上限，
   * **不再**是「messages 占窗口」的比例。旧语义让预算算不准 ——
   * 因为固定开销（160k）不在这 72% 里面，于是「targetRatio=72%」实际发出去是 71.5%+
   * 也仍然可能越线，而模型的真实压力取决于总量。
   *
   * ---------------------------------------------------------------------------
   * 为什么从 0.72 降到 0.62（这是一次实测驱动的修正，不是保守）
   *
   * 一个真实会话里，`stopReason` 与 `usage.totalTokens` 的联合分布给出了
   * **一条极干净的能力退化曲线**（n=1993 次 assistant 调用）：
   *
   * | 上下文占用 | 调用数 | 模型输出畸形工具调用(DSML)的比例 |
   * | --- | --- | --- |
   * | 0%~68% | 1574 | **0.0%** |
   * | 74%~76% | 40 | 0.0% |
   * | **76%~78%** | 264 | **12.9%** ← 34 次全部落在这里，具体是 77.8~77.9% |
   * | 78%+ | 98 | 0.0%（守卫已裁回） |
   *
   * 也就是说：占用到 77.8% 时，模型开始把工具调用写成 DeepSeek 的原生 DSML 语法
   * （`<｜｜DSML｜｜ invoke>`），而不是 pi 要求的 JSON 结构；pi 认不出来，
   * 把它当普通文本收尾（`stopReason: stop`），这一轮就结束了 ——
   * **用户看到的就是「会话中断」**。
   *
   * 这不是"上限撞墙"，而是**远早于上限的能力退化**。旧值 0.72 只留了 4 个百分点
   * 的余量（实测发送 71.5%），恰好卡在退化区边缘。
   * 取 0.62 留 14 个百分点：既在退化线（~74%）以下，又不至于无谓砍掉会话历史。
   */
  targetRatio: 0.62,
  /**
   * **不可裁剪的固定开销**（token）：系统提示 + 工具定义 + 模型模板包装。
   *
   * 为什么必须显式扣掉（0.15.0 实测）：守卫只估 `messages`，而 provider 的
   * `usage.totalTokens` 还包含系统提示与全部工具声明。一个真实长会话里两者相差
   * **157,128 tokens（15.0 个百分点）** —— 守卫算 62.6% 认为安全，实际已是 77.6%，
   * 再走几轮就撞 1,048,576 硬墙。历史 2 次 `CONTEXT_OVERFLOW` 正是这么发生的：
   * **守卫以为达标，其实已经超了**。
   *
   * 取 160k 而不是 157k：留一点余量给「换了工具集更多的新版本」。这个值只能靠实测校准，
   * 所以门禁里有一条断言把它与真会话的偏差锁住（超过 20k 就红，提醒重新校准）。
   */
  reservedOverheadTokens: 160000,
  /** 最近多少轮完整保留（一轮 = 一条 user 消息及其后的 assistant/toolResult）。 */
  keepRecentTurns: 6,
  /**
   * 保护区最多多少条消息。**必须有这条**：长 agent 会话里「一轮」可能包含上百次工具调用，
   * 只按轮次保护会让保护区自己就吃掉整个窗口（实测 17 轮里 10 轮 = 2413 条中的 2000+ 条）。
   */
  keepRecentMessages: 120,
  /** 保护区最多占窗口多少（与上面两条取最严格者，防止保护区本身超预算）。 */
  protectedTokenRatio: 0.3,
  /**
   * 最近多少张**历史**图片原样保留（其余所占的 toolResult 整条不动，只换图片块）。
   * 只看「最后一条 user 之前」的图片；本轮的图片由 keepRecentImagesPerTurn 管。
   */
  keepRecentImages: 1,
  /**
   * 本轮（最后一条 user 之后）最多原样保留多少张图片。
   *
   * 为什么必须有这条上限：视觉迭代类任务（渲染 → 截图 → 比对）会在**同一轮内**连续
   * 产图。实测一个真实会话里，最后一条 user 之后有 678 条消息 / 733k tokens，
   * 其中 48 张图 × 12000 = 576k —— 单这一项就吃掉整个预算的 80%。而旧的
   * 「本轮一律不动」规则让这 80% 永久免疫裁剪，于是守卫裁到最狠仍超预算 71%，
   * overBudget 恒为 true、彻底失去区分度（症状见 docs/performance-acceptance.md §2.1）。
   *
   * 保留最近 N 张而不是全留：模型真正正在看的是**最新**那几张；更早的图它已经看过并
   * 写成了结论。占位文本带路径，需要时按路径重新 read —— 能力不损失，只损失
   * 「同时盯着 48 张图」这个本就不该有的特权。
   */
  keepRecentImagesPerTurn: 4,
  /** 单条历史工具结果文本超过多少字符才截断。 */
  maxTextChars: 20000,
  charsPerToken: DEFAULT_CHARS_PER_TOKEN,
  imageTokens: DEFAULT_IMAGE_TOKENS,
  /** 0 = 跟随当前模型的 contextWindow。 */
  windowTokens: 0,
  /** 是否把「图片用完即弃」这类行为准则注入系统提示（让模型自己不再制造大块内容）。 */
  hygiene: true,
  /** 是否注入静态压缩哲学（0.78.0）。 */
  philosophy: true,
  /** 超大工具结果到达时归档阈值（字符；0 = 关闭文本归档）。 */
  archiveToolResultChars: 20000,
  /** 归档占位里的头部预览字符数。 */
  archivePreviewChars: 1200,
  /** 输出预留上限（占窗口比例；0 = 不预留；仅模型声明 maxTokens 时生效）。 */
  outputHeadroomPct: 0.25,
  /** 永不折叠/丢弃的工具（模式支持尾部 *）。 */
  protectedTools: ['ask_user', 'skill'],
  /** 只保护每个模式匹配到的最新实例（累积快照型工具）。 */
  protectedLatestTools: ['task_progress'],
  /** user 文本包含任一子串即永不裁剪/丢弃。 */
  protectedUserPatterns: [],
  /** 在保护区之前多留一段的最近工具（默认 read，避免折掉→重读循环）。 */
  preserveRecentTools: ['read'],
  /** preserveRecentTools 的额外保护消息条数（保护区之前再往前数）。 */
  preserveRecentToolMessages: 24,
  /** 模型驱动的语义折叠（0.78.0）：默认开启；关闭后不注册语义工具也不注入提醒。 */
  semanticFold: true,
  /** 增长门控：自上次折叠/基线以来新增估算达到多少 token 才提醒。 */
  semanticGrowthTokens: 50000,
  /** 可折叠候选总量的有效下限（token）。 */
  semanticMinFoldTokens: 22500,
  /** 上下文总占用的资格下限（比例）；低于它只观察不提醒。 */
  semanticLowerBoundRatio: 0.45,
  /** 模型拒绝后再次提醒所需的额外增长（token）。 */
  semanticNudgeRegateTokens: 25000,
  /** 可折叠区间的最小字符数。 */
  semanticMinRangeChars: 5000,
  /** 摘要最大字符数。 */
  semanticMaxSummaryChars: 8000,
  /** 可恢复的畸形回复默认自动续跑一次。 */
  autoRetryOnMalformed: true,
  /** 两次自动重发的最小间隔（毫秒）。 */
  autoRetryCooldownMs: 30000,
  /** 空转检测（0.69.0）：同一动作/结果反复出现时给模型一次系统提醒。 */
  runawayGuard: true,
  /** 提示包定义：名称 → { philosophy?, hygiene?, nudge? }（0.79.0）。 */
  promptPacks: {},
  /** 选中的提示包名称（空串 = 使用默认文本）（0.79.0）。 */
  promptPack: '',
  /** provider 级配置覆盖（稀疏；0.79.0；只覆盖显式字段）。 */
  providers: {},
  /** model 级配置覆盖（键为 provider/id 或裸 id；0.79.0；只覆盖显式字段）。 */
  models: {},
  /** 稳定消息引用标签 mNNNNN（0.79.0）：默认关闭（有 token/前缀成本，opt-in）。 */
  messageRefLabels: false,
}

/** 图片被释放后的占位文本。带路径与归档引用（可逆）。 */
export function imagePlaceholder({ filePath = '', kilobytes = 0, archivePath = '', sha256 = '' } = {}) {
  const size = kilobytes > 0 ? ` (${kilobytes}KB)` : ''
  const where = filePath !== '' ? `: ${filePath}` : ''
  const archive = archivePath !== '' ? `; archive=${archivePath}${sha256 !== '' ? ' #' + sha256 : ''}` : ''
  const reopen = filePath !== '' ? '; re-read the file if you need it again' : (archivePath !== '' ? '; read the archive file to view it again' : '')
  return `[image omitted${where}${size}${archive} — released from context to stay under the model window${reopen}]`
}

/* ---------------------------------------------- 内容寻址归档（0.78.0） */

const ARCHIVE_SKIP_TOOLS = new Set(['context_search', 'context_restore', 'context_compress'])
const ARCHIVE_MIME_EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
}

export function imageExtensionForMime(mimeType) {
  const key = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : ''
  return ARCHIVE_MIME_EXTENSIONS[key] ?? '.img'
}

function appendArchiveIndexSync(entry, { sessionId = '', env = process.env, home = os.homedir() } = {}) {
  try {
    const dir = resolveContextStoreDir({ sessionId, env, home })
    const indexFile = path.join(dir, 'index.jsonl')
    const preview = entry.preview ?? ''
    const row = {
      sha256: entry.sha256,
      extension: entry.extension,
      bytes: entry.bytes,
      chars: entry.chars,
      lines: entry.lines,
      toolName: entry.toolName,
      archivePath: entry.archivePath,
      preview,
      at: new Date().toISOString(),
    }
    fs.appendFileSync(indexFile, JSON.stringify(row) + '\n', 'utf8')
  } catch {
    // 观测索引失败不影响归档文件本身。
  }
}

/**
 * 把原始内容按 sha256 落到 `<store>/<session>/<sha>.<ext>`。
 * 同一内容幂等复用文件；返回归档元数据（含绝对路径）。
 */
export function archiveContentSync(content, { sessionId = '', extension = '.txt', toolName = '', preview = '', env = process.env, home = os.homedir() } = {}) {
  const dir = resolveContextStoreDir({ sessionId, env, home })
  fs.mkdirSync(dir, { recursive: true })
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const ext = typeof extension === 'string' && /^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension : '.txt'
  const archivePath = path.join(dir, sha256 + ext)
  let existed = false
  try { existed = fs.existsSync(archivePath) } catch { existed = false }
  if (!existed) {
    const tmp = archivePath + '.' + String(process.pid) + '.' + Math.random().toString(36).slice(2) + '.tmp'
    fs.writeFileSync(tmp, buffer)
    try { fs.renameSync(tmp, archivePath) } catch {
      try { if (!fs.existsSync(archivePath)) fs.copyFileSync(tmp, archivePath) } finally {
        try { fs.rmSync(tmp, { force: true }) } catch { /* 清理失败不影响归档 */ }
      }
    }
  }
  const text = ext === '.txt' ? buffer.toString('utf8') : ''
  const entry = {
    sha256,
    extension: ext,
    bytes: buffer.length,
    chars: text.length,
    lines: text === '' ? 0 : text.split('\n').length,
    toolName: typeof toolName === 'string' ? toolName : '',
    archivePath,
    preview: text !== '' ? text.slice(0, 240) : '',
  }
  if (!existed) appendArchiveIndexSync({ ...entry, preview }, { sessionId, env, home })
  return entry
}

export function archiveImageBlockSync(block, { sessionId = '', filePath = '', env = process.env, home = os.homedir() } = {}) {
  const data = typeof block?.data === 'string' ? block.data : (typeof block?.source?.data === 'string' ? block.source.data : '')
  if (data === '') return null
  const mimeType = block?.mimeType ?? block?.source?.mediaType ?? ''
  const buffer = Buffer.from(data, 'base64')
  return archiveContentSync(buffer, {
    sessionId,
    extension: imageExtensionForMime(mimeType),
    toolName: 'image',
    preview: filePath !== '' ? 'image: ' + filePath : '',
    env,
    home,
  })
}

/** 文本归档占位：稳定、确定性（不含时间戳），带头部预览、尺寸、sha256 与归档路径。 */
export function archivePlaceholder({ toolName = '', text = '', archive = null, previewChars = 1200 } = {}) {
  const source = typeof text === 'string' ? text : ''
  const head = source.slice(0, Math.max(1, Math.round(previewChars))).replace(/\s+$/, '')
  const lines = source === '' ? 0 : source.split('\n').length
  const sha = archive?.sha256 ?? ''
  const archivePath = archive?.archivePath ?? ''
  const label = toolName !== '' ? toolName : 'tool'
  return [
    `[tool output archived — tool: ${label} · chars: ${source.length} · lines: ${lines} · sha256: ${sha} · archive: ${archivePath}]`,
    '--- head preview ---',
    head,
    '--- end preview ---',
    'The complete original output is preserved at the archive path. Use context_search to locate lines or read the archive file directly.',
  ].join('\n')
}

/**
 * 到达时治理：把超阈值文本块归档并替换为稳定占位。
 * 纯函数式的入参检查；文件落盘由 archiveContentSync 完成。返回 null 表示无需改动。
 */
export function archiveOversizedToolText(content, { toolName = '', settings = DEFAULT_GUARD_SETTINGS, sessionId = '', env = process.env, home = os.homedir() } = {}) {
  if (!Array.isArray(content)) return null
  const normalized = normalizeGuardSettings(settings)
  const threshold = normalized.archiveToolResultChars
  if (!(threshold > 0) || ARCHIVE_SKIP_TOOLS.has(toolName)) return null
  let changed = false
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') { out.push(block); continue }
    if (block.text.length <= threshold || block.text.startsWith('[tool output archived —')) { out.push(block); continue }
    const archive = archiveContentSync(block.text, { sessionId, extension: '.txt', toolName, preview: block.text.slice(0, 240), env, home })
    changed = true
    out.push({ ...block, text: archivePlaceholder({ toolName, text: block.text, archive, previewChars: normalized.archivePreviewChars }) })
  }
  return changed ? out : null
}

function archiveIndexEntries({ sessionId = '', env = process.env, home = os.homedir() } = {}) {
  try {
    const dir = resolveContextStoreDir({ sessionId, env, home })
    const lines = fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').split('\n').filter(text => text.trim() !== '')
    const out = []
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        if (row !== null && typeof row === 'object' && typeof row.sha256 === 'string') out.push(row)
      } catch { /* 坏行跳过 */ }
    }
    return out
  } catch {
    return []
  }
}

function snippetAround(text, query, radius = 120) {
  const lower = text.toLowerCase()
  const at = lower.indexOf(query.toLowerCase())
  if (at < 0) return ''
  const start = Math.max(0, at - radius)
  const end = Math.min(text.length, at + query.length + radius)
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
}

/** 在当前会话归档中检索关键词/哈希/工具名；返回片段与归档路径。 */
export function searchArchiveSync({ query = '', sessionId = '', limit = 8, env = process.env, home = os.homedir() } = {}) {
  const needle = typeof query === 'string' ? query.trim() : ''
  if (needle === '') return []
  const max = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)))
  const results = []
  for (const row of archiveIndexEntries({ sessionId, env, home })) {
    if (results.length >= max) break
    const haystack = [row.sha256, row.toolName, row.archivePath, row.preview].join(' ')
    let snippet = ''
    if (row.extension === '.txt') {
      try {
        const text = fs.readFileSync(row.archivePath, 'utf8')
        snippet = snippetAround(text, needle)
      } catch { snippet = '' }
    }
    if (snippet === '' && haystack.toLowerCase().includes(needle.toLowerCase())) {
      snippet = String(row.preview ?? '').slice(0, 240)
    }
    if (snippet === '' && !haystack.toLowerCase().includes(needle.toLowerCase())) continue
    results.push({
      kind: 'archive',
      sha256: row.sha256,
      toolName: row.toolName ?? '',
      chars: row.chars ?? 0,
      bytes: row.bytes ?? 0,
      archivePath: row.archivePath ?? '',
      snippet,
    })
  }
  return results
}

/**
 * 写入时图片限额：把**累计**超过 `keepRecentImagesPerTurn` 的图片换成路径占位（0.17.0）。
 *
 * ── 为什么必须按「累计」而不是「单条消息」───────────────
 *
 * 第一版实现按「单条 toolResult 内的图片数」限额，实测**收益为 0**：
 * 真实会话的形状是 **118 条消息各含 1 张图**，而不是 1 条消息含 118 张。
 * 每条都没超限额，于是一条都不改。这个错误是靠探针
 * （`_scratch/probe-write-limit-gain.mjs`）抓到的，不是靠推理。
 *
 * ── 为什么必须由调用方传累计状态 ───────────────────────────
 *
 * `tool_result` 的 event **不含会话历史**（只有当前这一条结果），
 * pi 也**没有**提供改写历史的 API。所以「当前已经留下几张图」这个事实
 * 只能由扩展自己在进程内累计。本函数保持纯函数：由调用方传入并更新计数。
 *
 * ── 为什么在**写入时**做（而不是继续靠 context 层）─────────
 *
 * `context` 的契约是 "Modify messages **non-destructively**"：每轮从完整历史重算。
 * 实测 240 轮裁剪日志：`before` 恒定 2,849,944~2,919,604、`imagesDropped` 恒为 117、
 * 压缩比恒定 4.40x —— 两个"恒定"= 每轮重算同一件事，**历史本体永不被改**。
 * 想在根上降低 `before`，只能在图片进入历史那一刻处置。
 *
 * ── 语义 ────────────────────────────────────────────────
 *
 * 累计保留**最近** `limit` 张（模型正在看的是最新那几张；更早的它已写成结论）。
 * 超出部分全部置换为带路径的占位，模型需要时可重新 `read`（可逆）。
 *
 * 纯函数：不改入参、不读盘、不看时钟。
 *
 * @param {Array} content      toolResult 的 content 数组
 * @param {string} filePath    该结果对应的文件路径（可为空）
 * @param {object} settings    归一化后的守卫设置
 * @param {object} counter     累计状态 `{ kept: number }`；**会被就地更新**
 * @returns {Array|null}       需要替换时返回新 content，否则 null
 */
export function limitImagesForWrite(content, filePath = '', settings = DEFAULT_GUARD_SETTINGS, counter = { kept: 0 }, reference = imagePlaceholder) {
  if (Array.isArray(content) === false) return null
  const normalized = normalizeGuardSettings(settings)
  const limit = Math.max(0, normalized.keepRecentImagesPerTurn)

  const imageIndexes = []
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (block !== null && typeof block === 'object' && block.type === 'image') imageIndexes.push(i)
  }
  if (imageIndexes.length === 0) return null

  /**
   * 决定这一条里哪几张能留下。
   *
   * `counter.kept` 是「本会话已经写入历史且尚未被置换的图片数」。
   * 从**后往前**分配剩余额度：最新的图最可能仍被需要，所以先给它们。
   * 一旦额度用尽，同一条里更早的图也要置换 —— 这就是"累计"与"单条"的差别。
   */
  const keep = new Set()
  let remaining = limit - (Number(counter.kept) || 0)
  for (let k = imageIndexes.length - 1; k >= 0; k -= 1) {
    if (remaining <= 0) break
    keep.add(imageIndexes[k])
    remaining -= 1
  }

  // 全部都能留下 → 无需改动，只更新计数
  if (keep.size === imageIndexes.length) {
    counter.kept = (Number(counter.kept) || 0) + imageIndexes.length
    return null
  }

  const out = []
  let dropped = 0
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    const isImage = block !== null && typeof block === 'object' && block.type === 'image'
    if (isImage === false || keep.has(i) === true) { out.push(block); continue }
    dropped += 1
    // 写入时拿不到可靠的体积（data 已是 base64，长度换算会误导），
    // 所以只带路径 —— 报一个错数比不报更糟。
    out.push({ type: 'text', text: reference({ filePath: String(filePath ?? '') }, block) })
  }
  counter.kept = (Number(counter.kept) || 0) + keep.size
  if (dropped > 0) counter.dropped = (Number(counter.dropped) || 0) + dropped
  return out
}

/* ---------------------------------------------------- 上下文卫生（行为准则） */

/** 注入 pi 系统提示的 section 名（与规则扩展的 `user_defined_rules` 并列，互不覆盖）。 */
export const HYGIENE_SECTION_NAME = 'superpi_context_hygiene'

/**
 * 为什么这条要进**系统提示**而不是只在扩展里偷偷裁剪：
 *
 * 裁剪只能保证「这次请求不炸」，模型并不知道自己的图被换成了占位 —— 它会以为图还在，
 * 于是反复 read 同一张图、或者在结论里引用一个已经不在上下文里的细节。把「用完即弃」
 * 变成模型的显式行为准则，才能让它**自己**停止制造大块内容（这才是治生产，不是治库存）。
 *
 * 边界写死在文案里：只允许清理本次任务**自己生成的**中间产物；用户给的原始文件、
 * 被引用的素材一律不动 —— 否则「省上下文」会变成「误删素材」。
 */
export const DEFAULT_HYGIENE_TEXT = [
  '## 上下文卫生（SuperPi 上下文守卫）',
  '- 截图 / 渲染图这类中间产物，看完把结论写下来就够了：**不要反复 read 同一张图**。',
  '- 历史里的图片会在请求前被释放成占位 `[image omitted: 路径]`，这是正常现象；需要再看时按路径重新 read。',
  '- 任务收尾时，把自己生成的临时图片从工作目录移到归档目录（例如 `_scratch/archive/`），不要一直堆在 `_scratch/` 根下。',
  '- **只清理本次任务自己生成的中间产物**；用户提供的原始文件、被引用的素材一律不动，也不要删除任何未经确认的文件。',
  '- 写阶段总结 / 交接摘要时：保留**可复制的命令**与真实成功过的做法（而不是复述「做了什么」），并记录**试过并失败的路**，以免下一个会话重试。',
  '- 计划 / 待办状态不要写进摘要：它由任务状态单独维护，摘要只放事实与结论。',
].join('\n')

/** 渲染卫生块：停用时返回空串（pi 收到的提示与没装扩展完全一致）。 */
export function renderHygieneBlock(settings = DEFAULT_GUARD_SETTINGS) {
  const normalized = normalizeGuardSettings(settings)
  if (normalized.enabled !== true || normalized.hygiene !== true) return ''
  const packText = resolvePromptPackText(normalized, 'hygiene')
  return packText !== '' ? packText : DEFAULT_HYGIENE_TEXT
}

/** 把卫生块合并进系统提示（就地改 sections，避免 pi 整份重放提示）。 */
export function applyHygieneToOptions(systemPromptOptions, settings = DEFAULT_GUARD_SETTINGS) {
  const block = renderHygieneBlock(settings)
  if (block === '') return null
  if (systemPromptOptions === null || typeof systemPromptOptions !== 'object') return null
  const sections = systemPromptOptions.sections !== null && typeof systemPromptOptions.sections === 'object'
    ? systemPromptOptions.sections
    : {}
  if (sections[HYGIENE_SECTION_NAME] === block) return null
  sections[HYGIENE_SECTION_NAME] = block
  systemPromptOptions.sections = sections
  return {}
}

/** 渲染静态压缩哲学：停用或缺省时返回空串（提示与没装扩展一致）。 */
export function renderPhilosophyBlock(settings = DEFAULT_GUARD_SETTINGS) {
  const normalized = normalizeGuardSettings(settings)
  if (normalized.enabled !== true || normalized.philosophy !== true) return ''
  const packText = resolvePromptPackText(normalized, 'philosophy')
  return packText !== '' ? packText : DEFAULT_PHILOSOPHY_TEXT
}

/** 把压缩哲学合并进系统提示（独立 section；静态文本，同输入逐字节稳定）。 */
export function applyPhilosophyToOptions(systemPromptOptions, settings = DEFAULT_GUARD_SETTINGS) {
  const block = renderPhilosophyBlock(settings)
  if (block === '') return null
  if (systemPromptOptions === null || typeof systemPromptOptions !== 'object') return null
  const sections = systemPromptOptions.sections !== null && typeof systemPromptOptions.sections === 'object'
    ? systemPromptOptions.sections
    : {}
  if (sections[PHILOSOPHY_SECTION_NAME] === block) return null
  sections[PHILOSOPHY_SECTION_NAME] = block
  systemPromptOptions.sections = sections
  return {}
}

/* --------------------------------------------------------- 上下文仪表（0.15.0） */

/** 仪表注入的 section 名（与卫生准则分开：一个是行为约束，一个是状态事实）。 */
export const METER_SECTION_NAME = 'superpi_context_meter'

/**
 * 占用达到这个比例才给「详细拆解」；低于它只给一行紧凑格式。
 *
 * 取 50%：用户明确要求「每次对话都带上当前任务目标和系统上下文占用比例」，
 * 但每轮都塞一段十几行的拆解是纯浪费 —— 50% 以下还远没到需要模型自我整理的程度，
 * 一行足矣；过了 50% 才是真该做决策的时候（这份拆解就是决策依据）。
 */
export const METER_DETAIL_RATIO = 0.5

/** 字符 → token（与 estimateMessageTokens 同一口径，避免两处数字打架）。 */
function estimateTokensFromChars(chars, settings) {
  const per = settings.charsPerToken > 0 ? settings.charsPerToken : DEFAULT_CHARS_PER_TOKEN
  return Math.ceil(chars / per)
}

/**
 * 按类别拆解一组消息的 token 占用。
 *
 * 五类划分对应守卫的五个可裁剪阶段，所以它同时回答两个问题：
 * 「现在被谁占着」与「真需要时能砍掉谁」。只报总数不报构成，
 * 模型就只能说"要整理了"，说不出"该整理什么"。
 */
export function breakdownMessages(messages, settings = DEFAULT_GUARD_SETTINGS) {
  const normalized = normalizeGuardSettings(settings)
  const list = Array.isArray(messages) ? messages : []
  const out = { text: 0, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0, total: 0 }
  for (const message of list) {
    const content = contextContent(message)
    if (typeof content === 'string') {
      out.text += estimateTokensFromChars(content.length, normalized)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'image') { out.images += normalized.imageTokens; continue }
      if (block.type === 'thinking') { out.thinking += estimateTokensFromChars(String(block.thinking ?? '').length, normalized); continue }
      if (block.type === 'text') {
        const chars = String(block.text ?? '').length
        if (message?.role === 'toolResult') out.toolResult += estimateTokensFromChars(chars, normalized)
        else out.text += estimateTokensFromChars(chars, normalized)
        continue
      }
      if (block.type === 'toolCall') {
        let size = 0
        try { size = JSON.stringify(block.arguments ?? {}).length } catch { size = 0 }
        out.toolCallArgs += estimateTokensFromChars(size, normalized)
      }
    }
  }
  out.total = out.text + out.thinking + out.toolResult + out.toolCallArgs + out.images
  return out
}

/** 从最近一条 user 里取任务目标（首行，截断）。 */
export function goalFromMessages(messages, maxChars = 120) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== 'user') continue
    const text = firstTextLine(list[i]).trim()
    if (text === '') continue
    return text.length > maxChars ? text.slice(0, maxChars) + '…' : text
  }
  return ''
}

/** token 数简写：1234 → 1.2k，1234567 → 1.2M。 */
function shortCount(value) {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

/**
 * 渲染仪表块。
 *
 * 两条硬约束：
 *  ① **只陈述事实**，不给"必须整理"之类的指令 —— 模型据此自己决定要不要整理；
 *  ② 拆解只在 ≥50% 时给，且**必须**同时给「哪一类最贵」，否则等于让模型自己算。
 */
export function renderMeterBlock(options = {}) {
  const settings = normalizeGuardSettings(options.settings ?? DEFAULT_GUARD_SETTINGS)
  if (settings.enabled !== true || settings.meter === false) return ''
  const windowTokens = Number.isFinite(options.windowTokens) && options.windowTokens > 0 ? Math.round(options.windowTokens) : 0
  if (windowTokens === 0) return ''
  const breakdown = options.breakdown ?? breakdownMessages(options.messages, settings)
  const overhead = Number.isFinite(options.reservedOverhead) ? options.reservedOverhead : settings.reservedOverheadTokens
  /**
   * **两个数字都必须报**（0.15.0 修正）。
   *
   * 踩过的坑：第一版只报"裁剪前"的规模。实测一个会话裁剪前 96%、裁剪后 69.5% ——
   * 于是模型每轮都看到"已接近硬上限"的警告，而实际上守卫已经把那 26 个百分点
   * 折掉了。这是**用吓人的数字制造假警报**，属于 docs/anti-product-patterns.md 的 D1
   * （指标失真：报表难看/好看与实际不符）。
   *
   * 正确的语义是两句话都要：
   *   · 「实际发送 X%」—— 这是这次请求真实的规模，模型该以它为准；
   *   · 「原始内容 Y%（守卫已折叠 Z）」—— 这是"不守会是多少"，让模型知道自己的
   *     生产行为是否失控（否则它会以为上下文很空，继续堆大块内容）。
   */
  const rawUsed = Math.max(0, breakdown.total) + Math.max(0, overhead)
  const sentUsed = Number.isFinite(options.afterTokens) ? Math.max(0, options.afterTokens) + Math.max(0, overhead) : rawUsed
  const rawRatio = rawUsed / windowTokens
  const sentRatio = sentUsed / windowTokens
  /**
   * **量化到档位，不报精确值**（0.15.2 关键修正）。
   *
   * ---------------------------------------------------------------------------
   * 为什么必须量化（这是一次真实事故换来的）
   *
   * pi 的系统提示是**结构化 sections + diff**：每轮把 `buildSystemPromptSections(options)`
   * 与「当前那条 system 的 sections」做 diff，有变化就**追加一条 `role:"system"` 进历史**
   * （`agent-session.js:1392` `_preparePromptAndToolLoadout`）。
   * 那是合理的增量协议 —— 缓存因此能满血工作（实测 cacheRead 813k、cacheWrite 仅 ~200）。
   *
   * 但仪表第一版报的是**精确百分比**（`53.4%` → `54.4%` → `55.3%`…），
   * 几乎每一轮文本都不同 → **每一轮都产生 diff → 每一轮都追加一条 system 进历史**。
   * 后果是请求体持续变大，直到某次 provider 直接判 `400 invalid JSON request body`
   * （实测触发点：历史里累积到 9 条 system、其中一条 45KB 的 project_context）。
   *
   * 换句话说：**我把一个高频变化的值放进了设计为"低频稳定"的通道。**
   * 这是架构错位，不是参数问题。
   *
   * ---------------------------------------------------------------------------
   * 为什么选"量化"而不是"改走 forceSystemPrompt"
   *
   * `forceSystemPrompt`（返回 `systemPrompt`）确实不写历史，但它要求**每轮整份重放系统提示**，
   * 会直接击穿上面那个 cacheRead 813k 的缓存 —— 每轮变成全量 cacheWrite，
   * 成本上升一个量级。那属于"为了修一个问题而引入更贵的问题"，是 C 类反模式。
   *
   * 量化后：占用从 53.4% 走到 54.4% 时文本**完全不变**，不产生 diff；
   * 只有跨过 5% 档位（50% → 55%）才更新一次。信息价值保留（模型仍知道自己在哪一档），
   * 而历史增长从"每轮"降到"每 5 个百分点一次"。
   */
  const pctStep = (value) => Math.round(value * 20) / 20 // 5% 一档
  const sentPct = Math.round(pctStep(sentRatio) * 100)
  // token 数也量化到 10k 档，否则同一档位内 token 变化仍会改文本。
  const bucketTokens = (value) => Math.round(value / 10000) * 10000
  // 目标优先取调用方显式给的（`context` 事件里算好存快照），
  // 其次才从 messages 现推 —— 因为 `before_agent_start` 阶段拿不到 messages。
  const goal = typeof options.goal === 'string' ? options.goal : goalFromMessages(options.messages)

  const lines = []
  /**
   * **不注入「当前目标」**（0.15.2 真机测出的关键修正）。
   *
   * 用户要求「每次对话都带上当前任务目标」，第一版照做了。真机 5 轮实测：
   * 系统提示里每轮都新增一条 system，原因就是这一行 —— 目标取的是「最近一条 user 的首行」，
   * 而它**每轮必然不同**（回复 ok1 → 回复 ok2 → 回复 ok3）。
   * 一个每轮必变的值放进系统提示 = 每轮一次 section diff = 每轮一条 system 进历史
   * = 请求体持续膨胀 → 400 invalid JSON（真机已复现）。
   *
   * 更要紧的是：**它本来就没有信息价值**。模型刚读完用户那条消息，不需要系统提示
   * 再复述一遍「当前目标是 X」；它真正缺的是「我还剩多少空间」（那个仍保留，且已量化）。
   * 所以删掉它不是妥协，是去掉一个「零收益、高成本」的字段。
   *
   * 目标信息改由面板 / Working 行呈现给人看 —— 那才是真正需要它的一方。
   */
  void goal
  /**
   * 只报**档位百分比**，不报绝对 token 数。
   *
   * 试过报 `720.0k / 1.0M tokens`，结果同一 5% 档内 token 每涨 10k 文本就变一次
   * （实测 20 轮里变了 19 次）—— 量化了个寂寞。绝对量对模型的决策没有额外价值：
   * 它需要知道的是"我有多满、该不该收手"，那是百分比；具体多少 token 是面板给人看的。
   */
  lines.push('- 上下文占用 **' + String(sentPct) + '%**（窗口 ' + shortCount(windowTokens) + ' tokens）')
  const trimmedTokens = rawUsed - sentUsed
  // 折叠量同样只报到 10 万档：它是量级信息，不是精确账。
  if (trimmedTokens > 0 && Math.round(pctStep(rawRatio) * 100) > sentPct) {
    // 原始值只报到 **25% 一档**：它是量级信息（'约 3 倍窗口'），越粗越稳定。
    // 用 5% 档时，一个 295% 的会话会在 295/300/305 之间频繁跳，又把 diff 带回来了。
    const coarsePct = Math.round(rawRatio * 4) * 25
    lines.push('- 原始内容约 ' + String(coarsePct) + '%；守卫已折叠到上面那个数字')  }

  if (sentRatio >= METER_DETAIL_RATIO) {
    const parts = [
      ['工具输出', breakdown.toolResult],
      ['对话文本', breakdown.text],
      ['图片', breakdown.images],
      ['工具参数', breakdown.toolCallArgs],
      ['思考', breakdown.thinking],
    ].filter(item => item[1] > 0).sort((a, b) => b[1] - a[1])
    const base = Math.max(1, breakdown.total)
    // 构成比例量化到 10% 一档：这一类内部的细微波动不该改写系统提示。
    const bucketPct = (value) => Math.round(value / base * 10) * 10
    lines.push('- 原始构成：' + parts.map(item => item[0] + ' ' + String(bucketPct(item[1])) + '%').join(' · '))
    if (parts.length > 0) {
      lines.push('- 最贵的是**' + parts[0][0] + '**；需要腾空间时优先处理它（守卫会自动折叠旧内容，但你可以少制造新的）')
    }
    if (sentRatio >= 0.85) {
      lines.push('- **已接近硬上限**（实际发送已达窗口的 85% 以上）。若要继续做长任务，建议先收尾当前子目标，或提示用户开新会话。')
    }
  }
  return lines.join('\n')
}

/**
 * 上一次写入的仪表文本（模块级记忆，0.15.2）。
 *
 * ---------------------------------------------------------------------------
 * 为什么必须自己记（这是真机测出来的）
 *
 * 原本以为 `systemPromptOptions.sections` 会带着上一轮的值，所以能靠
 * `sections[METER_SECTION_NAME] === block` 判断"没变就不写"。
 * 真机实测（5 轮 RPC 会话）发现：**每轮都新增一条 `superpi_context_meter` 的
 * system 消息（10 条 / 5 轮）**。
 *
 * 原因在 `runner.js:1130`：`emitBeforeAgentStart` 每次都用
 * `normalizeBuildSystemPromptOptions(systemPromptOptions)` **重建** options，
 * 拿到的 sections 是"当前系统提示的构成"，**不含上一轮扩展临时塞进去的 key**。
 * 于是 `sections[METER_SECTION_NAME]` 永远是 undefined，「值相同就不写」的短路
 * 一次都不会命中 —— 每轮都当成"新内容"写一遍，pi 就每轮追加一条 system 进历史。
 *
 * 解法：把上次写的内容记在模块级，与历史里那条 system 的 meter 值对账。
 * 文本已量化到 5% 档（见 `renderMeterBlock`），所以只要占用没跨档就完全相同，
 * 真机上从「5 轮 8 条」降到「跨档才写」。
 */
let lastMeterText = ''

/** 把仪表块合并进系统提示（就地改 sections，避免 pi 整份重放提示）。 */
/**
 * 把仪表块合并进系统提示。
 *
 * **只在文本真正变化时才写**（0.15.2）。判据是模块级 `lastMeterText` 而不是
 * `sections[METER_SECTION_NAME]` —— 后者每轮都会丢（见 `lastMeterText` 的注释）。
 *
 * 为什么这件事如此重要：pi 用 sections **diff** 决定是否往历史里追加一条
 * `role:"system"`（`agent-session.js:1392`）。无谓的重写 = 每轮一条 system
 * = 请求体持续膨胀 = 最终 `400 invalid JSON request body`（真机已复现）。
 *
 * 反过来，**该写时必须写**：占用跨档了却不更新，模型就会拿着过期数字做决策。
 * 所以这里不是"尽量少写"，而是"值变了才写、值没变绝不写"。
 */
export function applyMeterToOptions(systemPromptOptions, options = {}) {
  if (systemPromptOptions === null || typeof systemPromptOptions !== 'object') return null
  const block = renderMeterBlock(options)
  const sections = systemPromptOptions.sections !== null && typeof systemPromptOptions.sections === 'object'
    ? systemPromptOptions.sections
    : {}
  if (block === '') {
    /**
     * 条件不再满足（窗口未知 / 停用 / `meter:false`）。
     *
     * 这里**必须只看调用方给的 sections 里有没有残留**，不能看 `lastMeterText`：
     * 停用是"回到什么都没做"的状态（pi 收到的提示与没装扩展完全一致），
     * 若因为模块级记忆里还留着上一轮的文本就返回 `{}`，等于"停用了但还在动提示"。
     * 真机上这会表现为「关掉守卫之后 system 里仍多出一条 meter」。
     */
    if (sections[METER_SECTION_NAME] === undefined) {
      lastMeterText = ''
      return null
    }
    lastMeterText = ''
    delete sections[METER_SECTION_NAME]
    systemPromptOptions.sections = sections
    return {}
  }
  // 文本没变 → 不写。这一条就是"不往历史里追加 system"的开关。
  if (block === lastMeterText) return null
  lastMeterText = block
  sections[METER_SECTION_NAME] = block
  systemPromptOptions.sections = sections
  return {}
}

/** 会话切换时重置仪表记忆（否则新会话会误以为"已经写过同样的内容"）。 */
export function resetMeterMemo() {
  lastMeterText = ''
}

/* ------------------------------------------------------- 装配指纹（0.70.0） */

function hash16(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 16)
}

/**
 * 装配指纹 —— 只对 provider 可见、与缓存相关的装配面取指纹：
 * system prompt + 工具声明（名字 + 一行描述）。**故意排除消息历史** ——
 * 正常循环增长不该被误判成「装配抖动」。
 *
 * 为什么需要：pi 的系统提示是 sections + diff 的增量协议（AGENTS.md §5.0.3），
 * 装配一旦每轮漂移，prompt cache 会持续击穿，而这件事在请求侧没有任何信号。
 * 把指纹写进观测日志后，「同一装配是否稳定」变成可查的事实。
 */
export function fingerprintAssembly(input = {}) {
  const systemPrompt = typeof input.systemPrompt === 'string' ? input.systemPrompt : ''
  const selectedTools = Array.isArray(input.selectedTools) ? input.selectedTools.map(String) : []
  const snippets = input.toolSnippets !== null && typeof input.toolSnippets === 'object' ? input.toolSnippets : {}
  const snippetEntries = Object.keys(snippets).sort().map(key => [key, typeof snippets[key] === 'string' ? snippets[key] : ''])
  const canonicalTools = JSON.stringify({ tools: selectedTools, snippets: snippetEntries })
  return {
    systemPrompt: hash16(systemPrompt),
    tools: hash16(canonicalTools),
  }
}

/**
 * 对已由 Pi 回合边界确认可恢复的回复，按用户设置和冷却时间决定是否自动续跑。
 *
 * @param {{ autoRetryOnMalformed?: boolean, autoRetryCooldownMs?: number }} settings
 * @param {{ lastAutoRetryAt?: number, now?: number }} state
 * @returns {{ retry: boolean, reason: string }}
 */
export function shouldAutoRetryOnMalformed(settings = DEFAULT_GUARD_SETTINGS, state = {}) {
  const normalized = normalizeGuardSettings(settings)
  if (normalized.autoRetryOnMalformed !== true) return { retry: false, reason: 'disabled' }
  const now = Number.isFinite(state.now) ? state.now : Date.now()
  const last = Number.isFinite(state.lastAutoRetryAt) ? state.lastAutoRetryAt : 0
  const cooldown = normalized.autoRetryCooldownMs
  if (cooldown > 0 && last > 0 && now - last < cooldown) {
    return { retry: false, reason: 'cooldown' }
  }
  return { retry: true, reason: 'ok' }
}

export function thinkingPlaceholder() {
  return '[thinking omitted]'
}

export function replyPlaceholder(firstLine) {
  const text = typeof firstLine === 'string' ? firstLine.trim() : ''
  const head = text.length > 160 ? text.slice(0, 160) + '…' : text
  return head !== '' ? `[earlier reply omitted: ${head}]` : '[earlier reply omitted]'
}

/* ------------------------------------------------------------ 设置归一化 */

const clamp = (value, min, max, fallback) => {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * 把任意来源的设置夹紧成合法值。**必须幂等**：面板每次读都要过这里，
 * 不幂等会让「保存一次就变一点」的漂移出现（rules 的 checksum 就是被这个坑过）。
 */
function normalizePatternList(raw, fallback, maxItems = 32) {
  if (!Array.isArray(raw)) return fallback.slice()
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (value === '' || value.length > 200 || seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeGuardBase(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const base = DEFAULT_GUARD_SETTINGS
  return {
    version: GUARD_VERSION,
    enabled: source.enabled === undefined ? base.enabled : source.enabled === true,
    targetRatio: clamp(source.targetRatio, 0.3, 0.95, base.targetRatio),
    // 固定开销：0 = 不预留（老配置兼容），上限不超过窗口本身（由 budget 计算再夹一次）。
    reservedOverheadTokens: Math.round(clamp(source.reservedOverheadTokens, 0, 2000000, base.reservedOverheadTokens)),
    keepRecentTurns: Math.round(clamp(source.keepRecentTurns, 1, 200, base.keepRecentTurns)),
    keepRecentMessages: Math.round(clamp(source.keepRecentMessages, 20, 5000, base.keepRecentMessages)),
    protectedTokenRatio: clamp(source.protectedTokenRatio, 0.05, 0.9, base.protectedTokenRatio),
    keepRecentImages: Math.round(clamp(source.keepRecentImages, 0, 20, base.keepRecentImages)),
    keepRecentImagesPerTurn: Math.round(clamp(source.keepRecentImagesPerTurn, 0, 200, base.keepRecentImagesPerTurn)),
  maxTextChars: Math.round(clamp(source.maxTextChars, 2000, 200000, base.maxTextChars)),
  charsPerToken: clamp(source.charsPerToken, 1.5, 6, base.charsPerToken),
  imageTokens: Math.round(clamp(source.imageTokens, 500, 200000, base.imageTokens)),
  windowTokens: Math.round(clamp(source.windowTokens, 0, 100000000, base.windowTokens)),
  hygiene: source.hygiene === undefined ? base.hygiene : source.hygiene === true,
  philosophy: source.philosophy === undefined ? base.philosophy : source.philosophy === true,
  archiveToolResultChars: Math.round(clamp(source.archiveToolResultChars, 0, 2000000, base.archiveToolResultChars)),
  archivePreviewChars: Math.round(clamp(source.archivePreviewChars, 200, 4000, base.archivePreviewChars)),
  outputHeadroomPct: clamp(source.outputHeadroomPct, 0, 1, base.outputHeadroomPct),
  protectedTools: normalizePatternList(source.protectedTools, base.protectedTools),
  protectedLatestTools: normalizePatternList(source.protectedLatestTools, base.protectedLatestTools),
  protectedUserPatterns: normalizePatternList(source.protectedUserPatterns, base.protectedUserPatterns),
  preserveRecentTools: normalizePatternList(source.preserveRecentTools, base.preserveRecentTools),
  preserveRecentToolMessages: Math.round(clamp(source.preserveRecentToolMessages, 0, 500, base.preserveRecentToolMessages)),
  semanticFold: source.semanticFold === undefined ? base.semanticFold : source.semanticFold === true,
  semanticGrowthTokens: Math.round(clamp(source.semanticGrowthTokens, 1000, 1000000, base.semanticGrowthTokens)),
  semanticMinFoldTokens: Math.round(clamp(source.semanticMinFoldTokens, 0, 1000000, base.semanticMinFoldTokens)),
  semanticLowerBoundRatio: clamp(source.semanticLowerBoundRatio, 0, 1, base.semanticLowerBoundRatio),
  semanticNudgeRegateTokens: Math.round(clamp(source.semanticNudgeRegateTokens, 0, 1000000, base.semanticNudgeRegateTokens)),
  semanticMinRangeChars: Math.round(clamp(source.semanticMinRangeChars, 100, 1000000, base.semanticMinRangeChars)),
  semanticMaxSummaryChars: Math.round(clamp(source.semanticMaxSummaryChars, 100, 100000, base.semanticMaxSummaryChars)),
  /** 自动续跑开关。恢复扩展先按失败回复的调用和结果判断是否具备续跑条件。 */
  autoRetryOnMalformed: source.autoRetryOnMalformed === undefined ? base.autoRetryOnMalformed : source.autoRetryOnMalformed === true,
  /**
   * 自动重发的冷却（毫秒）：同一会话内两次自动重发至少间隔这么久。
   *
   * 为什么需要：若模型连续多次畸形输出（例如模型侧持续故障），
   * 无冷却的重发会变成**快速循环烧钱**。默认 30 秒 —— 比一次正常轮次略长，
   * 足以避免"背靠背重试"，又不至于让用户等太久。
   */
  autoRetryCooldownMs: Math.round(clamp(source.autoRetryCooldownMs, 0, 600000, base.autoRetryCooldownMs)),
  /** 空转检测（0.69.0）：与其它守卫行为同一份设置文件（一个决策一个真源）。 */
  runawayGuard: source.runawayGuard === undefined ? base.runawayGuard : source.runawayGuard === true,
  promptPack: typeof source.promptPack === 'string' ? source.promptPack.trim().slice(0, 80) : base.promptPack,
  messageRefLabels: source.messageRefLabels === undefined ? base.messageRefLabels : source.messageRefLabels === true,
}
}

const GUARD_BOOLEAN_KEYS = new Set(['enabled', 'hygiene', 'philosophy', 'semanticFold', 'autoRetryOnMalformed', 'runawayGuard', 'messageRefLabels'])
const GUARD_ARRAY_KEYS = new Set(['protectedTools', 'protectedLatestTools', 'protectedUserPatterns', 'preserveRecentTools'])
const GUARD_OVERRIDE_KEYS = [
  'enabled', 'targetRatio', 'reservedOverheadTokens', 'keepRecentTurns', 'keepRecentMessages', 'protectedTokenRatio',
  'keepRecentImages', 'keepRecentImagesPerTurn', 'maxTextChars', 'charsPerToken', 'imageTokens', 'windowTokens',
  'hygiene', 'philosophy', 'archiveToolResultChars', 'archivePreviewChars', 'outputHeadroomPct',
  'protectedTools', 'protectedLatestTools', 'protectedUserPatterns', 'preserveRecentTools', 'preserveRecentToolMessages',
  'semanticFold', 'semanticGrowthTokens', 'semanticMinFoldTokens', 'semanticLowerBoundRatio', 'semanticNudgeRegateTokens',
  'semanticMinRangeChars', 'semanticMaxSummaryChars', 'autoRetryOnMalformed', 'autoRetryCooldownMs', 'runawayGuard',
  'promptPack', 'messageRefLabels',
]

function validOverrideValue(key, value) {
  if (key === 'promptPack') return typeof value === 'string'
  if (GUARD_BOOLEAN_KEYS.has(key)) return typeof value === 'boolean'
  if (GUARD_ARRAY_KEYS.has(key)) return Array.isArray(value)
  return Number.isFinite(Number(value))
}

/** 稀疏覆盖对象：只保留显式出现且类型合法的字段，数组整体替换（空数组可显式清空）。 */
export function normalizeGuardOverride(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const normalized = normalizeGuardBase(raw)
  const out = {}
  for (const key of GUARD_OVERRIDE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    if (!validOverrideValue(key, raw[key])) continue
    out[key] = normalized[key]
  }
  return out
}

function normalizeGuardLayerMap(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    const name = typeof key === 'string' ? key.trim() : ''
    if (name === '' || name.length > 160) continue
    const override = normalizeGuardOverride(value)
    if (Object.keys(override).length === 0) continue
    out[name] = override
  }
  return out
}

export function normalizePromptPacks(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    const name = typeof key === 'string' ? key.trim() : ''
    if (name === '' || name.length > 80 || value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const pack = {}
    for (const field of ['philosophy', 'hygiene', 'nudge']) {
      if (typeof value[field] !== 'string') continue
      const text = value[field].slice(0, 50000)
      if (text.trim() === '') continue
      pack[field] = text
    }
    if (Object.keys(pack).length > 0) out[name] = pack
  }
  return out
}

export function normalizeGuardSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const base = normalizeGuardBase(source)
  return {
    ...base,
    promptPacks: normalizePromptPacks(source.promptPacks),
    providers: normalizeGuardLayerMap(source.providers),
    models: normalizeGuardLayerMap(source.models),
  }
}

/** 全局 → provider → model 三层合并（0.79.0）；返回生效设置与命中层（供诊断）。 */
export function resolveGuardSettingsForModelWithLayers(rawOrSettings, model = null) {
  const base = normalizeGuardSettings(rawOrSettings)
  const provider = typeof model?.provider === 'string' ? model.provider.trim() : ''
  const id = typeof model?.id === 'string' ? model.id.trim() : (typeof model?.model === 'string' ? model.model.trim() : '')
  const fullKey = provider !== '' && id !== '' ? provider + '/' + id : id
  let settings = { ...base }
  let providerMatched = false
  let modelMatchedBy = ''
  if (provider !== '' && base.providers[provider] !== undefined) {
    settings = { ...settings, ...normalizeGuardOverride(base.providers[provider]) }
    providerMatched = true
  }
  if (fullKey !== '' && base.models[fullKey] !== undefined) {
    settings = { ...settings, ...normalizeGuardOverride(base.models[fullKey]) }
    modelMatchedBy = fullKey
  } else if (id !== '' && base.models[id] !== undefined) {
    settings = { ...settings, ...normalizeGuardOverride(base.models[id]) }
    modelMatchedBy = id
  }
  return {
    settings,
    layers: {
      provider, model: id, fullKey,
      providerMatched,
      modelMatchedBy,
      promptPack: settings.promptPack || '',
      applied: ['global', ...(providerMatched ? ['provider'] : []), ...(modelMatchedBy !== '' ? ['model'] : [])],
    },
  }
}

export function resolveGuardSettingsForModel(rawOrSettings, model = null) {
  return resolveGuardSettingsForModelWithLayers(rawOrSettings, model).settings
}

export function resolvePromptPackText(settings = DEFAULT_GUARD_SETTINGS, section = '') {
  const normalized = normalizeGuardSettings(settings)
  const name = normalized.promptPack
  if (name === '' || !['philosophy', 'hygiene', 'nudge'].includes(section)) return ''
  const pack = normalized.promptPacks[name]
  if (!pack || typeof pack[section] !== 'string') return ''
  return pack[section].trim() === '' ? '' : pack[section]
}

export function resolveGuardPath({ env = process.env, home = os.homedir() } = {}) {
  const fromEnv = typeof env?.[GUARD_ENV] === 'string' ? env[GUARD_ENV].trim() : ''
  if (fromEnv !== '') return path.resolve(fromEnv)
  const base = typeof home === 'string' && home.trim() !== '' ? home : os.homedir()
  return path.join(base, GUARD_DIR_NAME, GUARD_FILE_NAME)
}

export function resolveGuardLogPath({ env = process.env, home = os.homedir() } = {}) {
  return path.join(path.dirname(resolveGuardPath({ env, home })), GUARD_LOG_FILE_NAME)
}

export function resolveUsageLogPath({ env = process.env, home = os.homedir() } = {}) {
  return path.join(path.dirname(resolveGuardPath({ env, home })), USAGE_LOG_FILE_NAME)
}

/** 归档根目录：与守卫设置同目录（SUPERPI_CONTEXT_GUARD 也会把归档重定向到测试临时目录）。 */
export function resolveContextStoreRoot({ env = process.env, home = os.homedir() } = {}) {
  return path.join(path.dirname(resolveGuardPath({ env, home })), CONTEXT_STORE_DIR_NAME)
}

export function sanitizeSessionKey(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId.trim() : ''
  const safe = text.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120)
  return safe !== '' ? safe : 'default'
}

export function resolveContextStoreDir({ sessionId = '', env = process.env, home = os.homedir() } = {}) {
  return path.join(resolveContextStoreRoot({ env, home }), sanitizeSessionKey(sessionId))
}

/**
 * 读设置（**永不抛**）。文件坏了就用默认值 —— 上下文守护失效最多是"没裁剪"，
 * 绝不能让一轮对话因为一个 JSON 语法错误而起不来。
 *
 * `cache` 传一个对象即可复用（扩展里每轮调用一次，避免高频读盘）。
 */
export function readGuardSettingsSync({ env = process.env, home = os.homedir(), cache = null } = {}) {
  const filePath = resolveGuardPath({ env, home })
  try {
    const stat = fs.statSync(filePath)
    if (cache !== null && typeof cache === 'object' && cache.path === filePath &&
      cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return cache.settings
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const settings = normalizeGuardSettings(parsed)
    if (cache !== null && typeof cache === 'object') {
      cache.path = filePath
      cache.mtimeMs = stat.mtimeMs
      cache.size = stat.size
      cache.settings = settings
    }
    return settings
  } catch {
    return normalizeGuardSettings(DEFAULT_GUARD_SETTINGS)
  }
}

/* ------------------------------------------------------ 真实用量与校准 */

function round4(value) {
  return Math.round(value * 10000) / 10000
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** 模型稳定键：provider/id（样本与校准都按它归组）。 */
export function usageModelKey(model = {}) {
  const provider = typeof model?.provider === 'string' ? model.provider.trim() : ''
  const id = typeof model?.id === 'string' ? model.id.trim() : (typeof model?.model === 'string' ? model.model.trim() : '')
  if (id === '') return ''
  return provider === '' ? id : provider + '/' + id
}

/** 追加一条真实 usage 样本（滚动上限，任何异常都吞掉 —— 观测不能影响主流程）。 */
export function appendUsageSampleSync(sample, { env = process.env, home = os.homedir(), limit = USAGE_LOG_LIMIT } = {}) {
  try {
    const filePath = resolveUsageLogPath({ env, home })
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    let lines = []
    try {
      lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(text => text.trim() !== '')
    } catch {
      lines = []
    }
    lines.push(JSON.stringify(sample))
    const cap = Math.max(1, Math.round(Number(limit) || USAGE_LOG_LIMIT))
    if (lines.length > cap) lines = lines.slice(lines.length - cap)
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

export function readUsageSamplesSync({ env = process.env, home = os.homedir(), limit = USAGE_LOG_LIMIT } = {}) {
  try {
    const filePath = resolveUsageLogPath({ env, home })
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(text => text.trim() !== '')
    const slice = lines.slice(Math.max(0, lines.length - Math.max(1, Math.round(Number(limit) || USAGE_LOG_LIMIT))))
    const parsed = []
    for (const line of slice) {
      try {
        const row = JSON.parse(line)
        if (row !== null && typeof row === 'object') parsed.push(row)
      } catch {
        // 单行坏掉不影响其它样本（日志是观测面）。
      }
    }
    return parsed
  } catch {
    return []
  }
}

/** 输出预留：min(maxTokens, pct × window)；模型没声明 maxTokens 时不凭空预留。 */
export function outputHeadroomTokens(model, windowTokens, settings = DEFAULT_GUARD_SETTINGS) {
  const normalized = normalizeGuardSettings(settings)
  const window = Number(windowTokens)
  const maxTokens = Number(model?.maxTokens)
  if (!(window > 0) || !(maxTokens > 0) || normalized.outputHeadroomPct <= 0) return 0
  return Math.max(0, Math.round(Math.min(maxTokens, normalized.outputHeadroomPct * window)))
}

/**
 * 按模型计算校准值（只取最近 USAGE_CALIBRATION_SAMPLES 条有效样本）：
 *  - overheadTokens：真实 prompt 与守卫估算之差的中位数（系统提示 + 工具定义 + 模板）
 *  - messageScale：扣除开销后的真实/估算比（只对足够大的样本计算，夹在 [0.5, 2]）
 * 没有任何有效样本时返回 `{ samples: 0, overheadTokens: null, messageScale: 1 }`，
 * 让调用方与旧行为逐字节一致。
 */
export function computeCalibration(samples = [], modelKey = '') {
  const list = (Array.isArray(samples) ? samples : []).filter(sample =>
    sample !== null && typeof sample === 'object' &&
    (modelKey === '' || sample.modelKey === modelKey) &&
    Number.isFinite(sample.promptTokens) && sample.promptTokens > 0 &&
    Number.isFinite(sample.estimatedAfter) && sample.estimatedAfter > 0)
  const recent = list.slice(-USAGE_CALIBRATION_SAMPLES)
  if (recent.length === 0) return { samples: 0, overheadTokens: null, messageScale: 1 }
  const overheads = recent.map(sample => Math.min(2000000, Math.max(0, sample.promptTokens - sample.estimatedAfter)))
  const overhead = Math.round(median(overheads))
  const scales = recent
    .filter(sample => sample.estimatedAfter >= 1000)
    .map(sample => {
      const ratio = (sample.promptTokens - overhead) / sample.estimatedAfter
      return Number.isFinite(ratio) ? Math.min(2, Math.max(0.5, ratio)) : 1
    })
  return {
    samples: recent.length,
    overheadTokens: overhead,
    messageScale: scales.length > 0 ? round4(median(scales)) : 1,
  }
}

/** 把一次 provider 真实 usage 与守卫估算合成一条样本（纯函数）。 */
export function computeUsageRecord({ snapshot, usage, previous = null, model = null, modelKey = '', sessionId = '', now = Date.now() } = {}) {
  if (usage === null || typeof usage !== 'object' || snapshot === null || typeof snapshot !== 'object') return null
  const input = Number(usage.input) || 0
  const output = Number(usage.output) || 0
  const cacheRead = Number(usage.cacheRead) || 0
  const cacheWrite = Number(usage.cacheWrite) || 0
  const promptTokens = input + cacheRead + cacheWrite
  if (!(promptTokens > 0)) return null
  const estimate = Number(snapshot.estimatedAfter) || 0
  if (!(estimate > 0)) return null
  const estimatedBefore = Number(snapshot.estimatedBefore) || estimate
  const rawAfter = Number(snapshot.rawAfter) || estimate
  const hitRate = cacheRead / promptTokens
  const missTokens = Math.max(0, promptTokens - cacheRead)
  const previousAt = previous !== null && typeof previous.at === 'string' ? Date.parse(previous.at) : Number.NaN
  const gapMs = Number.isFinite(previousAt) ? Math.max(0, now - previousAt) : null
  let kind = 'new-content'
  const fingerprintChanged = previous !== null && snapshot.assemblyFingerprint !== undefined && previous.assemblyFingerprint !== undefined &&
    JSON.stringify(snapshot.assemblyFingerprint) !== JSON.stringify(previous.assemblyFingerprint)
  const expectedNew = previous !== null ? Math.max(0, promptTokens - (Number(previous.promptTokens) || 0)) : 0
  if (fingerprintChanged) kind = 'assembly-change'
  else if (snapshot.trimmed === true && (previous === null || missTokens > Math.max(2000, expectedNew * 1.5))) kind = 'trim-repay'
  else if (gapMs !== null && gapMs > 5 * 60 * 1000 && missTokens > 2000) kind = 'idle-ttl'
  return {
    at: new Date(now).toISOString(),
    sessionId,
    modelKey,
    provider: typeof model?.provider === 'string' ? model.provider : '',
    model: typeof model?.id === 'string' ? model.id : (typeof model?.model === 'string' ? model.model : ''),
    window: Number(snapshot.window) || 0,
    input, output, cacheRead, cacheWrite,
    promptTokens,
    totalTokens: Number(usage.totalTokens) || promptTokens + output,
    estimatedBefore,
    estimatedAfter: estimate,
    estimatedRawAfter: rawAfter,
    reservedOverhead: Number(snapshot.reservedOverhead) || 0,
    outputReserve: Number(snapshot.outputReserve) || 0,
    trimmed: snapshot.trimmed === true,
    assemblyFingerprint: snapshot.assemblyFingerprint,
    cacheHitRate: round4(hitRate),
    missTokens,
    attribution: kind,
    gapMs,
    releasedTokens: Math.max(0, estimatedBefore - estimate),
    stages: snapshot.stages !== null && typeof snapshot.stages === 'object' ? { ...snapshot.stages } : {},
    droppedTurns: Math.max(0, Math.round(Number(snapshot.droppedTurns) || 0)),
  }
}

/** 汇总最近样本：真实用量 vs 估算、缓存命中、未命中归因与校准值（纯函数）。 */
export function summarizeFoldEconomics(samples = []) {
  const list = (Array.isArray(samples) ? samples : []).filter(sample => sample !== null && typeof sample === 'object')
  const trimmed = list.filter(sample => sample.trimmed === true)
  const untrimmed = list.filter(sample => sample.trimmed !== true)
  const sumOf = (rows, pick) => rows.reduce((sum, row) => sum + (Number(pick(row)) || 0), 0)
  const hitRate = rows => {
    const prompt = sumOf(rows, row => row.promptTokens)
    return prompt > 0 ? round4(sumOf(rows, row => row.cacheRead) / prompt) : null
  }
  const releasedTokens = sumOf(trimmed, row => Number.isFinite(Number(row.releasedTokens))
    ? Number(row.releasedTokens) : Math.max(0, (Number(row.estimatedBefore) || 0) - (Number(row.estimatedAfter) || 0)))
  const trimRepayTokens = sumOf(list.filter(row => row.attribution === 'trim-repay'), row => row.missTokens)
  const beforeTrim = sumOf(trimmed, row => row.estimatedBefore)
  const afterTrim = sumOf(trimmed, row => row.estimatedAfter)
  const stages = { images: 0, thinking: 0, toolText: 0, toolFold: 0, toolCallArgs: 0, replies: 0 }
  for (const row of trimmed) {
    const rowStages = row.stages !== null && typeof row.stages === 'object' ? row.stages : {}
    for (const key of Object.keys(stages)) stages[key] += Number(rowStages[key]) || 0
  }
  return {
    samples: list.length,
    trimmedRequests: trimmed.length,
    untrimmedRequests: untrimmed.length,
    releasedTokens,
    trimRepayTokens,
    netEstimatedSaved: Math.max(0, releasedTokens - trimRepayTokens),
    averageReductionRatio: beforeTrim > 0 ? round4((beforeTrim - afterTrim) / beforeTrim) : 0,
    trimmedCacheHitRate: hitRate(trimmed),
    untrimmedCacheHitRate: hitRate(untrimmed),
    stages,
  }
}

export function summarizeUsageLog(samples = [], { modelKey = '', limit = 20 } = {}) {
  const all = (Array.isArray(samples) ? samples : []).filter(sample => sample !== null && typeof sample === 'object')
  const list = (modelKey === '' ? all : all.filter(sample => sample.modelKey === modelKey)).slice(-Math.max(1, Math.round(Number(limit) || 20)))
  const latest = list.length > 0 ? list[list.length - 1] : null
  const totals = { promptTokens: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0, missTokens: 0 }
  const attribution = {
    'new-content': { count: 0, tokens: 0 },
    'trim-repay': { count: 0, tokens: 0 },
    'idle-ttl': { count: 0, tokens: 0 },
    'assembly-change': { count: 0, tokens: 0 },
  }
  for (const sample of list) {
    totals.promptTokens += Number(sample.promptTokens) || 0
    totals.cacheRead += Number(sample.cacheRead) || 0
    totals.cacheWrite += Number(sample.cacheWrite) || 0
    totals.input += Number(sample.input) || 0
    totals.output += Number(sample.output) || 0
    totals.missTokens += Number(sample.missTokens) || 0
    const kind = typeof sample.attribution === 'string' && attribution[sample.attribution] ? sample.attribution : 'new-content'
    attribution[kind].count += 1
    attribution[kind].tokens += Number(sample.missTokens) || 0
  }
  return {
    samples: list.length,
    latest,
    cache: {
      ...totals,
      hitRate: totals.promptTokens > 0 ? round4(totals.cacheRead / totals.promptTokens) : null,
    },
    attribution,
    calibration: computeCalibration(all, modelKey),
    economics: summarizeFoldEconomics(list),
  }
}

/* ---------------------------------------------------------------- 估算 */

function textTokensOf(chars, settings) {
  return chars > 0 ? Math.ceil(chars / settings.charsPerToken) : 0
}

function contextContent(message) {
  if (message?.role === 'compactionSummary' || message?.role === 'branchSummary') return message.summary
  if (message?.role === 'bashExecution') {
    return message.excludeFromContext ? '' : (message.command ?? '') + '\n' + (message.output ?? '')
  }
  return message?.content
}

function contentChars(content) {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') chars += block.text.length
    else if (block.type === 'thinking' && typeof block.thinking === 'string') chars += block.thinking.length
    else if (block.type === 'toolCall' && block.arguments !== undefined) chars += safeJsonLength(block.arguments)
  }
  return chars
}

function safeJsonLength(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.length : 0
  } catch {
    return 0
  }
}

/** 数一条消息里有多少张图片（不含已占位的）。 */
export function countImages(message) {
  const content = message?.content
  if (!Array.isArray(content)) return 0
  let count = 0
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'image') count += 1
  }
  return count
}

function imageBytes(message) {
  const content = message?.content
  if (!Array.isArray(content)) return 0
  let bytes = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'image') continue
    const data = typeof block.data === 'string' ? block.data : (typeof block.source?.data === 'string' ? block.source.data : '')
    bytes += data.length
  }
  return bytes
}

/**
 * 单条消息的 token 估算。与 pi 的口径**刻意不同**：图片按 `imageTokens` 而不是 4800 chars，
 * 因为上游按视觉分辨率计费，用 pi 的口径会低估十几倍（实测 3.7% vs 实际超限）。
 */
export function estimateMessageTokens(message, settings = DEFAULT_GUARD_SETTINGS) {
  if (message === null || typeof message !== 'object') return 0
  const role = message.role
  if (role === 'assistant') {
    let tokens = textTokensOf(contentChars(message.content), settings)
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block !== null && typeof block === 'object' && block.type === 'image') tokens += settings.imageTokens
    }
    return tokens
  }
  if (role === 'system') {
    let chars = contentChars(message.content)
    if (message.sections !== null && typeof message.sections === 'object') {
      for (const section of Object.values(message.sections)) {
        if (typeof section === 'string') chars += section.length
      }
    }
    if (message.toolsAdded !== undefined) chars += safeJsonLength(message.toolsAdded)
    return textTokensOf(chars, settings)
  }
  // user / toolResult / custom
  let tokens = textTokensOf(contentChars(contextContent(message)), settings)
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block !== null && typeof block === 'object' && block.type === 'image') tokens += settings.imageTokens
  }
  return tokens
}

export function estimateMessagesTokens(messages, settings = DEFAULT_GUARD_SETTINGS) {
  let total = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    total += estimateMessageTokens(message, settings)
  }
  return total
}

/* ---------------------------------------------------------------- 裁剪 */

/**
 * 受保护的起点：最近 `keepRecentTurns` 条 user 消息中最早那条的下标。
 * 该下标之后的内容一律不动 —— 模型正在用它干活。
 */
export function protectedFromIndex(messages, keepRecentTurns) {
  let seen = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      seen += 1
      if (seen >= keepRecentTurns) return i
    }
  }
  return 0
}

/**
 * 保护区起点 = 三个约束里**最靠后**的那个（保护范围取最小）。
 *
 * 只按轮次是不够的：一次「轮」里模型可能连续跑上百次工具调用，实测 17 轮的会话里
 * 「最近 10 轮」覆盖了 2413 条消息中的 2000+ 条 —— 保护区自己就把窗口吃光了。
 * 所以再压两条硬上限：消息条数与 token 数。
 *
 * ---------------------------------------------------------------------------
 * **token 上限的基准必须是「预算」而不是「窗口」**（0.15.4 修正，这是真 bug）
 *
 * 旧实现：`tokenLimit = windowTokens * protectedTokenRatio`（= 窗口的 30%）
 * 而预算 = `窗口 × targetRatio − 固定开销`（= 46.7%）。
 * 两个口径的**分母不同**，于是保护区吃掉了预算的 **64%**，只剩 36% 可自由分配。
 *
 * 实测后果（构造 200/250/300 轮三组）：
 *   200 轮 → 裁剪后占预算 **90.2%**（正常）
 *   250 轮 → 裁剪后占预算 **6.6%**（断崖）
 * 从 90% 直接掉到 6.6%：因为非保护区不够用时，`dropOldestTurns` 只能一路丢到
 * 保护区边界，而边界离起点太近 —— **模型瞬间失去几乎全部历史**。
 * 上下文被掏空后模型开始输出畸形工具调用（DSML），用户看到的就是「会话中断」。
 *
 * 所以 `budget` 参数要传进来，保护区按**预算**的比例算，让两个口径同源。
 * 不传 budget 时退回旧行为（仅为兼容既有单测的调用方式），但门禁会断言
 * 生产路径必须传 budget。
 */
export function protectionStartIndex(messages, settings = DEFAULT_GUARD_SETTINGS, windowTokens = 0, budget = 0) {
  const list = Array.isArray(messages) ? messages : []
  const byTurns = protectedFromIndex(list, settings.keepRecentTurns)
  const byCount = Math.max(0, list.length - settings.keepRecentMessages)
  // 基准优先用 budget（与裁剪预算同源）；没有就退回窗口比例（兼容旧调用）。
  const base = budget > 0 ? budget : (windowTokens > 0 ? windowTokens : 0)
  const tokenLimit = base > 0 ? Math.floor(base * settings.protectedTokenRatio) : 0
  let byTokens = 0
  if (tokenLimit > 0) {
    let accumulated = 0
    byTokens = 0
    for (let i = list.length - 1; i >= 0; i -= 1) {
      accumulated += estimateMessageTokens(list[i], settings)
      if (accumulated > tokenLimit) {

        byTokens = i + 1
        break
      }
    }
  }
  return Math.max(byTurns, byCount, byTokens)
}

/** toolCallId → { name, args }，用于给占位文本找回文件路径。 */
function indexToolCalls(messages) {
  const map = new Map()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'toolCall' || typeof block.id !== 'string') continue
      map.set(block.id, { name: block.name, args: block.arguments })
    }
  }
  return map
}

function patternToRegExp(pattern) {
  const text = String(pattern ?? '')
  const escaped = text.replace(/[.+?^$`{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  try { return new RegExp('^' + escaped + '$') } catch { return null }
}

/** 工具名模式匹配：精确名，或含 `*` 的简单通配（如 `skill/*`、`write*`）。 */
export function matchesToolPattern(name, patterns = []) {
  if (typeof name !== 'string' || name === '' || !Array.isArray(patterns)) return false
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern === '') continue
    if (pattern === name) return true
    if (pattern.includes('*')) {
      const re = patternToRegExp(pattern)
      if (re !== null && re.test(name)) return true
    }
  }
  return false
}

function userTextOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') out += block.text + '\n'
  }
  return out
}

function toolNameOfMessage(message, callIndex = null) {
  if (message?.role === 'toolResult') {
    if (typeof message.toolName === 'string' && message.toolName !== '') return message.toolName
    return callIndex?.get?.(message.toolCallId)?.name ?? ''
  }
  return ''
}

function pairedIndexes(messages, callIds, callIndex) {
  const out = new Set()
  if (callIds.size === 0) return out
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'toolResult' && callIds.has(message.toolCallId)) { out.add(index); continue }
    if (message?.role === 'assistant' && Array.isArray(message.content) &&
        message.content.some(block => block?.type === 'toolCall' && callIds.has(block.id))) out.add(index)
  }
  return out
}

/**
 * 保护规则（0.78.0）：protectedTools / protectedLatestTools / protectedUserPatterns /
 * preserveRecentTools。返回在折叠与兜底丢弃阶段都必须跳过/保留的下标集合。
 *
 * `full`：任何阶段都不动（含图片替换与整轮丢弃）。
 * `preserve`：preserveRecentTools 在保护区之前额外多留的一段（同样不折/不丢）。
 */
export function protectedMessageInfo(messages, settings = DEFAULT_GUARD_SETTINGS, callIndex = null, protectedFrom = 0) {
  const list = Array.isArray(messages) ? messages : []
  const normalized = normalizeGuardSettings(settings)
  const index = callIndex ?? indexToolCalls(list)
  const full = new Set()
  const preserve = new Set()

  if (normalized.protectedUserPatterns.length > 0) {
    for (let i = 0; i < list.length; i += 1) {
      const message = list[i]
      if (message?.role !== 'user') continue
      const text = userTextOf(message)
      if (text !== '' && normalized.protectedUserPatterns.some(pattern => text.includes(pattern))) full.add(i)
    }
  }

  if (normalized.protectedTools.length > 0) {
    const ids = new Set()
    for (let i = 0; i < list.length; i += 1) {
      const message = list[i]
      if (message?.role === 'assistant' && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type === 'toolCall' && matchesToolPattern(block.name, normalized.protectedTools)) {
            full.add(i)
            if (typeof block.id === 'string') ids.add(block.id)
          }
        }
      }
      if (message?.role === 'toolResult' && matchesToolPattern(toolNameOfMessage(message, index), normalized.protectedTools)) {
        full.add(i)
        if (typeof message.toolCallId === 'string') ids.add(message.toolCallId)
      }
    }
    for (const i of pairedIndexes(list, ids, index)) full.add(i)
  }

  if (normalized.protectedLatestTools.length > 0) {
    for (const pattern of normalized.protectedLatestTools) {
      let foundIndex = -1
      const ids = new Set()
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const message = list[i]
        if (message?.role === 'assistant' && Array.isArray(message.content)) {
          const matched = message.content.filter(block => block?.type === 'toolCall' && matchesToolPattern(block.name, [pattern]))
          if (matched.length > 0) {
            foundIndex = i
            const last = matched[matched.length - 1]
            if (typeof last.id === 'string') ids.add(last.id)
            break
          }
        }
        if (message?.role === 'toolResult' && matchesToolPattern(toolNameOfMessage(message, index), [pattern])) {
          foundIndex = i
          if (typeof message.toolCallId === 'string') ids.add(message.toolCallId)
          break
        }
      }
      if (foundIndex >= 0) {
        full.add(foundIndex)
        for (const i of pairedIndexes(list, ids, index)) full.add(i)
      }
    }
  }

  if (normalized.preserveRecentTools.length > 0 && normalized.preserveRecentToolMessages > 0) {
    const bandStart = Math.max(0, Math.round(protectedFrom) - normalized.preserveRecentToolMessages)
    const bandEnd = Math.max(0, Math.min(list.length, Math.round(protectedFrom)))
    const ids = new Set()
    for (let i = bandStart; i < bandEnd; i += 1) {
      const message = list[i]
      if (message?.role === 'toolResult' && matchesToolPattern(toolNameOfMessage(message, index), normalized.preserveRecentTools)) {
        preserve.add(i)
        if (typeof message.toolCallId === 'string') ids.add(message.toolCallId)
      }
      if (message?.role === 'assistant' && Array.isArray(message.content) &&
          message.content.some(block => block?.type === 'toolCall' && matchesToolPattern(block.name, normalized.preserveRecentTools))) {
        preserve.add(i)
        for (const block of message.content) if (block?.type === 'toolCall' && typeof block.id === 'string') ids.add(block.id)
      }
    }
    for (const i of pairedIndexes(list, ids, index)) {
      if (i >= bandStart && i < bandEnd) preserve.add(i)
    }
  }

  return { full, preserve }
}

function filePathOfCall(call) {
  const args = call?.args
  if (args === null || typeof args !== 'object') return ''
  for (const key of ['path', 'file_path', 'filePath', 'target']) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function replaceImages(message, callIndex, keepNewest = 0) {
  const content = Array.isArray(message.content) ? message.content : null
  if (content === null) return null
  let toReplace = countImages(message) - keepNewest
  if (toReplace <= 0) return null
  const call = typeof message.toolCallId === 'string' ? callIndex.get(message.toolCallId) : undefined
  const filePath = filePathOfCall(call)
  const kilobytes = Math.round(imageBytes(message) / 1024)
  const blocks = content.map(block => {
    if (block?.type !== 'image' || toReplace <= 0) return block
    toReplace -= 1
    return { type: 'text', text: imagePlaceholder({ filePath, kilobytes }) }
  })
  return { ...message, content: blocks }
}

function recentImageAllowance(messages, start, end, remaining) {
  const allowed = new Map()
  for (let index = end - 1; index >= start && remaining > 0; index -= 1) {
    const kept = Math.min(remaining, countImages(messages[index]))
    if (kept > 0) allowed.set(index, kept)
    remaining -= kept
  }
  return allowed
}

function dropThinking(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return null
  const kept = message.content.filter(block => block?.type !== 'thinking')
  if (kept.length === message.content.length) return null
  return { ...message, content: kept.length === 0 ? [{ type: 'text', text: thinkingPlaceholder() }] : kept }
}

function truncateToolText(message, maxChars) {
  if (message?.role !== 'toolResult' || !Array.isArray(message.content)) return null
  let changed = false
  const blocks = message.content.map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length <= maxChars) return block
    changed = true
    const headLength = Math.floor(maxChars * 0.75)
    const tailLength = Math.floor(maxChars * 0.2)
    const omitted = block.text.length - headLength - tailLength
    const head = block.text.slice(0, headLength)
    const tail = tailLength > 0 ? block.text.slice(block.text.length - tailLength) : ''
    return { ...block, text: `${head}\n…[${omitted} characters omitted from tool output]…\n${tail}` }
  })
  if (!changed) return null
  return { ...message, content: blocks }
}

/**
 * 把旧工具结果折叠成「一行摘要」。
 *
 * 这是**真正的降量大头**：长会话里 1000+ 条工具结果占掉一半以上的上下文，
 * 而模型对已完成轮次的正文几乎没有再读的必要（需要时会重新执行工具）。
 * 保留首行 + 明确的「已省略」标记，模型仍知道"当时做过什么"。
 */
function foldToolResult(message) {
  if (message?.role !== 'toolResult' || !Array.isArray(message.content)) return null
  let changed = false
  const blocks = message.content.map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length <= 400) return block
    changed = true
    const firstLine = block.text.split('\n').find(line => line.trim() !== '') ?? ''
    const head = firstLine.length > 160 ? firstLine.slice(0, 160) + '…' : firstLine
    return { ...block, text: '[tool output omitted to free context: ' + head + ']' }
  })
  if (!changed) return null
  return { ...message, content: blocks }
}

const ARG_FOLD_TOOLS = new Set(['write', 'edit', 'patch', 'apply_patch', 'multiedit', 'multi_edit'])
const ARG_FOLD_MIN_CHARS = 1200
const TOOL_EVIDENCE = 'superpi-tool-evidence'
const LEGACY_DENIAL = 'SuperPi rejected these arguments before execution. See the tool result for the reason. Regenerate the input before retrying.'

function completedFileNote(block) {
  const file = filePathOfCall({ args: block.arguments })
  return file !== '' && scanTextBytes(file).clean ?
    `${block.name} completed for ${JSON.stringify(file)}. Read the file for its current contents.` :
    `${block.name} completed. The original call is in the session record.`
}

function summarizeCompletedWrite(block, result) {
  if (!ARG_FOLD_TOOLS.has(block.name) || result.isError !== false || safeJsonLength(block.arguments) < ARG_FOLD_MIN_CHARS) return
  return completedFileNote(block)
}

function summarizeLegacyCall(block, result) {
  if (!ARG_FOLD_TOOLS.has(block.name)) return
  const denied = result.isError === true && block.arguments?.note === LEGACY_DENIAL
  if (!denied && block.arguments?._omitted !== true) return
  if (result.isError === false) return completedFileNote(block)
  const diagnostic = result.content?.find(part => part.type === 'text')?.text
  const detail = typeof diagnostic === 'string' ? (denied ? diagnostic : diagnostic.split(/\r?\n/, 1)[0]) : ''
  return `${block.name} did not complete. ${scanTextBytes(detail).clean ? detail : ''}`.trim()
}

function projectToolBatch(content, toolResults, summarize) {
  const byCall = new Map(toolResults.map(result => [result.toolCallId, result]))
  const outcomes = new Map()
  const retained = content.filter(block => {
    if (block?.type !== 'toolCall') return true
    const result = byCall.get(block.id)
    if (!result || result.toolName !== block.name) return true
    const outcome = summarize(block, result)
    if (!outcome) return true
    outcomes.set(block.id, outcome)
    return false
  })
  return outcomes.size ? { content: retained, outcomes } : null
}

function evidenceText(outcomes) {
  return 'Recorded tool outcomes.\n' + [...outcomes.values()].join('\n')
}

/** Replace a proposal and its confirmed result together. Pi retains both raw session entries. */
export function projectTurnToolEvidence(event, summarize) {
  const { message, messageEntryId, entries, toolResults, toolResultEntryIds } = event
  if (message?.role !== 'assistant' || !messageEntryId || toolResults.length !== toolResultEntryIds?.length) return
  const index = entries.findLastIndex(entry => entry.type === 'context_edit' && entry.targetId === messageEntryId)
  const previous = entries[index]?.replacement
  if (previous === null) return
  const content = previous?.content ?? message.content
  if (!Array.isArray(content)) return
  const projected = projectToolBatch(content, toolResults, summarize)
  if (!projected) return
  const draft = { type: 'context_edit', targetId: messageEntryId,
    replacement: projected.content.length ? { content: projected.content } : null }
  const next = entries.slice()
  if (index < 0) next.push(draft)
  else next[index] = draft
  for (const [i, result] of toolResults.entries()) {
    if (projected.outcomes.has(result.toolCallId)) {
      next.push({ type: 'context_edit', targetId: toolResultEntryIds[i], replacement: null })
    }
  }
  const evidenceIndex = next.findLastIndex(entry => entry.type === 'custom_message' && entry.customType === TOOL_EVIDENCE)
  const prior = evidenceIndex < 0 ? null : next.splice(evidenceIndex, 1)[0]
  const evidence = prior ? prior.content + '\n' + [...projected.outcomes.values()].join('\n') : evidenceText(projected.outcomes)
  // Pi persists the drafts one by one. Persist the evidence first so any later prefix can be replayed.
  // In message order it still comes after the real tool results from this turn.
  next.splice(next.indexOf(draft), 0, { type: 'custom_message', customType: TOOL_EVIDENCE, content: evidence, display: false,
    details: { assistantTimestamp: message.timestamp, toolCallIds: [...(prior?.details?.toolCallIds ?? []), ...projected.outcomes.keys()] } })
  return { entries: next }
}

export function projectCompletedWrites(event) {
  return projectTurnToolEvidence(event, (block, result) =>
    block.name === 'write' || block.name === 'edit' ? summarizeCompletedWrite(block, result) : undefined)
}

function projectHistoricalToolEvidence(messages, before, summarize, shouldProtect = null) {
  const projected = []
  let changed = 0
  for (let i = 0; i < before;) {
    const assistantIndex = i
    const message = messages[i++]
    if (message?.role !== 'assistant' || !Array.isArray(message.content) || messages[i]?.role !== 'toolResult') {
      projected.push(message)
      continue
    }
    const start = i
    while (i < before && messages[i]?.role === 'toolResult') i += 1
    const results = messages.slice(start, i)
    if (typeof shouldProtect === 'function' &&
        (shouldProtect(assistantIndex, message) || results.some((result, offset) => shouldProtect(start + offset, result)))) {
      projected.push(message, ...results)
      continue
    }
    // A batch crossing the protected boundary must stay complete.
    const batch = messages[i]?.role === 'toolResult' ? null : projectToolBatch(message.content, results, summarize)
    if (!batch) {
      projected.push(message, ...results)
      continue
    }
    if (batch.content.length) projected.push({ ...message, content: batch.content })
    for (const result of results) if (!batch.outcomes.has(result.toolCallId)) projected.push(result)
    projected.push({ role: 'custom', customType: TOOL_EVIDENCE, content: evidenceText(batch.outcomes),
      display: false, timestamp: results.at(-1).timestamp })
    changed += 1
  }
  return { messages: changed ? projected.concat(messages.slice(before)) : messages, before: projected.length, changed }
}

export function normalizeToolHistory(messages) {
  const removed = new Set()
  let repaired = messages
  for (let i = 1; i < messages.length; i += 1) {
    const receipt = messages[i]
    if (receipt?.role !== 'custom' || receipt.customType !== TOOL_EVIDENCE) continue
    const { assistantTimestamp, toolCallIds } = receipt.details ?? {}
    if (!Number.isFinite(assistantTimestamp) || !Array.isArray(toolCallIds)) continue
    const ids = new Set(toolCallIds)
    let cursor = i - 1
    while (messages[cursor]?.role === 'toolResult') {
      const result = messages[cursor]
      if (ids.has(result.toolCallId) && result.timestamp >= assistantTimestamp) removed.add(cursor)
      cursor -= 1
    }
    const assistant = messages[cursor]
    if (assistant?.role !== 'assistant' || assistant.timestamp !== assistantTimestamp || !Array.isArray(assistant.content)) continue
    const retained = assistant.content.filter(block => block?.type !== 'toolCall' || !ids.has(block.id))
    if (retained.length === assistant.content.length) continue
    if (!retained.length) removed.add(cursor)
    else {
      if (repaired === messages) repaired = messages.slice()
      repaired[cursor] = { ...assistant, content: retained }
    }
  }
  if (removed.size) repaired = repaired.filter((_message, index) => !removed.has(index))
  if (!repaired.some(message => message?.role === 'assistant' && Array.isArray(message.content) &&
    message.content.some(block => block?.type === 'toolCall' &&
      (block.arguments?._omitted === true || block.arguments?.note === LEGACY_DENIAL)))) return repaired
  return projectHistoricalToolEvidence(repaired, repaired.length, summarizeLegacyCall).messages
}

/**
 * 兜底：按整轮（user 边界）丢弃最旧的轮次，直到回到预算以内。
 *
 * 为什么需要它：裁到最狠仍超预算时，旧实现只把 `overBudget: true` 写进日志。
 * 于是日志连续上百行全是 true，这个信号失去了所有区分度 —— 既不能告警也不能解释。
 * 兜底之后，`overBudget: true` 重新表示「这个会话真的没救了，必须 /compact 或新建」。
 *
 * 三条不可退让的保留：
 *  ① 所有 system 消息（工具声明与系统提示没了，模型就不知道能干什么）；
 *  ② 首条 user 消息（任务目标不能丢，丢了这轮就是"没有需求的执行"）；
 *  ③ 最近 keepRecentTurns 轮（正在干的活不能丢）。
 * 找不到可丢的边界就停（不无限循环），返回原数组由调用方诚实报 overBudget。
 */
/**
 * 兜底：按整轮（user 边界）丢弃最旧的轮次，直到回到预算以内。
 *
 * 三条不可退让的保留：首条 user（任务目标）、最近 keepRecentTurns 轮（正在干的活）、
 * 所有 system（系统提示）。
 *
 * 0.15.0 修一个索引失效缺陷：旧实现把 `protectionStartIndex(...)` 算出的**绝对下标**
 * 存进 `guardFrom`，但每丢一轮都要 `current.slice(cut)`，数组变短而 `guardFrom` 没跟着变 ——
 * 第二轮循环时 `i >= guardFrom` 立刻成立、`cut` 保持 -1、直接 break。
 * 结果就是「明明还有 80 轮可丢，却 `droppedTurns` 恒为 0」。
 * 现在改成**每轮重新找边界**（相对结构，不存绝对下标）。
 */
/**
 * 兜底：按整轮（user 边界）丢弃最旧的轮次，直到回到预算以内。
 *
 * 三条不可退让的保留：首条 user（任务目标）、最近 keepRecentTurns 轮（正在干的活）、
 * 所有 system（系统提示）。
 *
 * ---------------------------------------------------------------------------
 * 0.15.0 修两个叠加缺陷，它们让兜底**从来没有生效过**（`droppedTurns` 恒为 0）：
 *
 * ① **索引失效**：旧实现把 `protectionStartIndex(...)` 的**绝对下标**存进 `guardFrom`，
 *    但每丢一轮都 `current.slice(cut)`，数组变短而 `guardFrom` 没跟着变 ——
 *    第二轮循环 `i >= guardFrom` 立刻成立、`cut` 保持 -1、直接 break。
 *    现在改成每轮**重新计算**边界，不存任何绝对下标。
 *
 * ② **长度防御误判（真正的死锁点）**：旧实现用 `merged.length >= current.length` 防死循环，
 *    但 `merged` 里把 system 消息**拼回去了**，于是「丢掉一轮」和「补回 system」
 *    在长度上互相抵消 —— 长度恒相等，第一次迭代就 break。
 *    现在用 `droppedTurns` 的推进 + 剩余**消息条数**双重判据，且比较的是
 *    「切出去的那段是否为空」，而不是总数。
 */
function dropOldestTurns(messages, { settings, windowTokens, budget, estimate, rawSettings = settings }) {
  const list = Array.isArray(messages) ? messages : []
  const firstUserIndex = list.findIndex(message => message?.role === 'user')
  if (firstUserIndex < 0) return { messages: list, droppedTurns: 0 }

  /**
   * 不可动前缀 = 所有 system + **首条 user**（任务目标）。
   *
   * 为什么必须显式切成「前缀 / 可丢区 / 保护区」三段：旧写法用 `slice(1, cut)` 表达
   * "丢掉中间那段"，但 cut 一旦落在第二条 user 上，第一条 user 自己也被包进被丢区间 ——
   * 实测 `dropped:9` 之后剩余消息从「轮9」开始，**任务目标（轮0）被丢了**。
   * 丢任务目标比超限更糟：会话还在，但已经不知道要干什么。
   */
  const prefix = list.slice(0, firstUserIndex + 1)
  let current = list
  let droppedTurns = 0
  let total = estimate(current, settings)

  /**
   * 每轮丢「一条完整轮次」= 从可丢区第一条 user 起，到**下一条 user** 之前。
   *
   * 关键：切点必须是「下一条 user」，不是「第一条 user」。
   * 踩过两次同一个坑：cut 落在可丢区的第一条 user 上时 `slice(start, cut)` 是空数组，
   * 防御判据立刻 break —— 兜底看起来"跑了"，实际一条都没删（`droppedTurns` 恒 0 或恒 1）。
   */
  while (total > budget) {
    // 与 planContextWindow 同基准（budget），否则保护区边界算得靠前，一丢就塌。
    const protectFrom = protectionStartIndex(current, settings, windowTokens, budget)
    const bodyStart = prefix.length
    const info = protectedMessageInfo(current, rawSettings, indexToolCalls(current), protectFrom)
    const turnProtected = (start, end) => {
      for (let i = start; i < end; i += 1) if (info.full.has(i) || info.preserve.has(i)) return true
      return false
    }
    // 可丢区里的第一条 user（= 要丢的那一轮的开头）；受保护的整轮跳过，不丢。
    let turnStart = -1
    let turnEnd = -1
    let scan = bodyStart
    while (scan < current.length && scan < protectFrom) {
      if (current[scan]?.role !== 'user') { scan += 1; continue }
      let end = -1
      for (let i = scan + 1; i < current.length && i < protectFrom; i += 1) {
        if (current[i]?.role === 'user') { end = i; break }
      }
      if (end < 0) break
      if (turnProtected(scan, end)) { scan = end; continue }
      turnStart = scan
      turnEnd = end
      break
    }
    // 找不到可丢的完整轮次（含保护区边界/受保护轮）—— 停手。
    if (turnStart < 0 || turnEnd < 0) break
    current = [...current.slice(0, turnStart), ...current.slice(turnEnd)]
    droppedTurns += 1
    total = estimate(current, settings)
  }
  return { messages: droppedTurns > 0 ? current : list, droppedTurns }
}

function firstTextLine(message) {
  const content = message?.content
  if (typeof content === 'string') return content.split('\n')[0]
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text.split('\n')[0]
  }
  return ''
}

function foldReply(message) {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return null
  let changed = false
  const blocks = message.content.map(block => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length <= 240) return block
    changed = true
    return { ...block, text: replyPlaceholder(firstTextLine({ content: [block] })) }
  })
  if (!changed) return null
  return { ...message, content: blocks }
}

/**
 * 找出 `next` 相对 `original` 的第一个被改动位置（0.68.0）。
 *
 * 前置：裁剪的每个阶段都只返回新对象、不改原对象（`replaceImages` / `dropThinking` /
 * `truncateToolText` / `foldToolResult` / `foldReply` 都是 `{ ...message, ... }`），
 * 所以引用比较是可靠的。长度不同（丢了最旧的轮次）时改动点视为 0。
 * 返回 -1 表示完全没变。
 */
function firstChangedIndex(original, next) {
  const length = Math.min(original.length, next.length)
  for (let i = 0; i < length; i += 1) {
    if (original[i] !== next[i]) return i
  }
  return original.length === next.length ? -1 : length
}

/**
 * 按阶段裁剪，每阶段后重算，达标即停。
 *
 * 返回 `{ messages, stats }`。`stats.overBudget === true` 表示「已经裁到最狠仍超预算」——
 * 这是**诚实信号**：那说明该会话需要真正压缩（/compact）或换更大窗口的模型，
 * 面板据此提示用户，而不是假装已经解决。
 */
/** 按校准值缩放后的估算设置（无校准时返回原设置，保持旧行为逐字节一致）。 */
export function calibratedSettings(settings = DEFAULT_GUARD_SETTINGS, calibration = null) {
  const normalized = normalizeGuardSettings(settings)
  const scale = calibration !== null && typeof calibration === 'object' && Number.isFinite(calibration.messageScale)
    ? Math.min(2, Math.max(0.5, calibration.messageScale)) : 1
  if (scale === 1) return normalized
  return {
    ...normalized,
    charsPerToken: Math.max(0.5, normalized.charsPerToken / scale),
    imageTokens: Math.max(1, Math.round(normalized.imageTokens * scale)),
  }
}

/** 预算计算（与 planContextWindow 同一份公式，扩展与单测共用）。 */
export function computeContextBudget({ windowTokens = 0, settings = DEFAULT_GUARD_SETTINGS, calibration = null, outputReserveTokens = 0 } = {}) {
  const normalized = normalizeGuardSettings(settings)
  const window = Math.max(0, Math.round(Number(windowTokens) || normalized.windowTokens || 0))
  const targetBudget = window > 0 ? Math.floor(window * normalized.targetRatio) : 0
  const calibratedOverhead = calibration !== null && typeof calibration === 'object' && Number.isFinite(calibration.overheadTokens)
    ? calibration.overheadTokens : normalized.reservedOverheadTokens
  const overheadSetting = Math.max(0, Math.round(calibratedOverhead))
  const overheadApplies = window > 0 && overheadSetting > 0 && window * normalized.targetRatio > overheadSetting * 1.25
  const reservedOverhead = overheadApplies ? overheadSetting : 0
  const rawFloor = window > 0 ? Math.floor(window * 0.3) : 0
  const floorBudget = Math.min(rawFloor, targetBudget)
  const requestedOutput = Math.max(0, Math.round(Number(outputReserveTokens) || 0))
  const outputReserve = window > 0 ? Math.min(requestedOutput, Math.max(0, targetBudget)) : 0
  const budget = window > 0
    ? Math.min(targetBudget, Math.max(floorBudget, targetBudget - reservedOverhead - outputReserve))
    : 0
  return { window, targetBudget, floorBudget, reservedOverhead, outputReserve, budget }
}

export function planContextWindow(messages, options = {}) {
  const list = Array.isArray(messages) ? normalizeToolHistory(messages) : []
  const rawSettings = normalizeGuardSettings(options.settings ?? DEFAULT_GUARD_SETTINGS)
  const calibration = options.calibration !== null && typeof options.calibration === 'object' ? options.calibration : null
  const settings = calibratedSettings(rawSettings, calibration)
  /**
   * 模型是否对 thinking 做前缀绑定（0.68.0）。
   * 由调用方按 `hasThinkingPrefixBinding(ctx.model)` 传入；默认 false，行为与改造前逐字节一致。
   * 为真时本函数有两条不同的策略（见下方「prefix 段」）：
   *   ① 没超预算就**不动任何消息**（改动即让改动点之后的 thinking 失效）；
   *   ② 一旦裁剪改动过前缀，**移除改动点之后的全部 thinking**（官方修法）。
   */
  const thinkingPrefixBinding = options.thinkingPrefixBinding === true
  const windowTokens = Math.round(clamp(options.windowTokens, 0, 100000000, settings.windowTokens))
  /**
   * 预算 = 窗口 × targetRatio − 不可裁剪的固定开销。
   *
   * 为什么要减（0.15.0 实测）：守卫只估 messages，provider 的 totalTokens 还含
   * 系统提示 + 工具定义。真实长会话里两者相差 **157,128 tokens（15 个百分点）** ——
   * 不减的话「守卫算 62.6% 安全」对应「实际 77.6%」，再走几轮就撞硬墙。
   *
   * 三条边界，缺一条都会造成新的病：
   *  ① **只有窗口足够大才扣**：overhead 是「系统提示 + 全部工具声明」的实测值（160k），
   *     它在小窗口（如 100k）里可能比整个窗口还大。此时扣掉等于把预算压到 0，
   *     守卫会疯狂削内容 —— 那是用「更早的降级」换「更晚的溢出」，属于
   *     docs/anti-product-patterns.md 的 C5。所以只在 `window > overhead / targetRatio`
   *     时生效（即系统提示占比 < targetRatio 才有意义）。
   *  ② **扣完不低于窗口的 40%**：真正的下限保护，确保守卫不会把会话削成骨架。
   *  ③ 统计里记 `reservedOverhead` 实际扣了多少（0 = 没扣），观测与门禁都靠它。
   */
  /**
   * messages 预算 = 窗口 × targetRatio − 固定开销。
   *
   * 语义（0.15.1 起）：`targetRatio` 约束的是**最终总占用**（messages + 开销），
   * 所以 messages 的预算必须先扣掉开销。旧实现把 targetRatio 当成 messages 的上限，
   * 于是「72%」发出去是 71.5%+，而模型真正感到压力的是总量 —— 两套口径对不上。
   *
   * 两个夹取，防止边界情况把守卫逼疯：
   *  ① 小窗口不扣开销（160k 可能比整个窗口还大，扣了预算就成负数）；
   *  ② 预算不低于窗口 30% —— 但**同时不得高于 targetRatio**，否则下限会反过来
   *     突破上限（0.62 target 配 0.4 floor 在极端小窗口下会变成 0.4 > 0.62−overhead，
   *     那样"保护会话"就变成了"允许越线"）。
   */
  const budgetPlan = computeContextBudget({ windowTokens, settings: rawSettings, calibration, outputReserveTokens: options.outputReserveTokens })
  const targetBudget = budgetPlan.targetBudget
  const overhead = budgetPlan.reservedOverhead
  const floorBudget = budgetPlan.floorBudget
  const outputReserve = budgetPlan.outputReserve
  const budget = budgetPlan.budget
  const before = estimateMessagesTokens(list, settings)
  const rawBefore = estimateMessagesTokens(list, rawSettings)
  const emptyStats = {
    version: GUARD_VERSION,
    at: new Date().toISOString(),
    window: windowTokens,
    budget,
    /** 从预算里扣掉的固定开销（系统提示 + 工具定义）。0 = 没扣。 */
    reservedOverhead: overhead,
    /** 从预算里扣除的输出预留（min(maxTokens, pct × window)，0 = 未启用/未声明 maxTokens）。 */
    outputReserve,
    before,
    rawBefore,
    after: before,
    rawAfter: rawBefore,
    trimmed: false,
    overBudget: false,
    stages: { images: 0, thinking: 0, toolText: 0, toolFold: 0, replies: 0 },
    imagesDropped: 0,
    imagesKept: 0,
    /** 兜底阶段丢掉了几个最旧的轮次（0 = 不需要兜底）。 */
    droppedTurns: 0,
    /**
     * thinking 前缀绑定模型（0.68.0）：裁剪改动了前缀之后，被移除的 thinking 条数。
     * 0 = 没发生裁剪，或模型不跑 prefix check。见 planContextWindow 的 prefix 段。
     */
    prefixCheckThinkingDropped: 0,
  }
  if (settings.enabled !== true) return { messages: list, stats: { ...emptyStats, disabled: true } }
  if (budget <= 0) return { messages: list, stats: { ...emptyStats, noWindow: true } }
  /**
   * 提前返回只在「没有无条件规则要执行」时才成立。
   *
   * `keepRecentImagesPerTurn`（本轮图片限额）是**与预算无关的硬规则**：
   * 一个视觉迭代任务会在同一轮里堆几十张图（实测 48 张 = 576k tokens），
   * 哪怕总量没超预算也要裁到限额 —— 否则「当前轮不受裁剪」会让图片无限堆积。
   *
   * 0.15.4 踩过：把渐进折叠接进来时，这里仍然是无条件 `return`，
   * 于是「没超预算」时图片限额整段被跳过，门禁 C2 立刻红（10 张 / 限额 4）。
   * 所以判断要看「是否真的无事可做」，而不是只看 token。
   */
  const lastUser = list.findLastIndex(message => message?.role === 'user')
  const lastUserIndex = lastUser < 0 ? list.length : lastUser
  const hasTurnImageOverflow = (() => {
    let seen = 0
    for (let i = list.length - 1; i >= lastUserIndex; i -= 1) {
      seen += countImages(list[i])
    }
    return seen > settings.keepRecentImagesPerTurn
  })()
  /**
   * 提前返回的分叉（0.68.0）。
   * 默认（非前缀绑定模型）：只要「没超预算且本轮图片没超限额」就原样返回。
   * thinking 前缀绑定模型：**只要没超预算就原样返回** —— 任何改动（含无条件的图片占位）
   * 都会让改动点之后的 thinking 失效（官方 prefix check），而没超预算时这笔代价纯亏。
   */
  if (before <= budget && (thinkingPrefixBinding === true || hasTurnImageOverflow !== true)) {
    return { messages: list, stats: emptyStats }
  }

  // budget 必须传：保护区的 token 上限要以「预算」为基准（与裁剪同源），
  // 否则保护区会吃掉预算的 64%，一触发兜底就塌到 6%（见 protectionStartIndex 注释）。
  let protectedFrom = protectionStartIndex(list, settings, windowTokens, budget)
  const callIndex = indexToolCalls(list)
  let protectedInfo = protectedMessageInfo(list, rawSettings, callIndex, protectedFrom)
  let current = list.slice()
  const stats = { ...emptyStats, protectedFrom, stages: { images: 0, thinking: 0, toolText: 0, toolFold: 0, replies: 0, toolCallArgs: 0 } }
  const isProtectedIndex = (index, includePreserve = true) => protectedInfo.full.has(index) || (includePreserve && protectedInfo.preserve.has(index))

  // 本轮（最后一条 user 之后）的图片**不是一律保留**，而是保留最近 N 张。
  //
  // 旧实现写的是「本轮的图片一律保留」，理由是模型还没"看过"。但视觉迭代任务会在
  // 同一轮里连续产图（渲染→截图→比对），一个真实会话的本轮就堆了 48 张 = 576k tokens，
  // 永久免疫裁剪 → 守卫裁到最狠仍超预算 71%。模型真正在看的是**最新**那几张，
  // 更早的它已经写成结论了；占位带路径可重读，所以按最近 N 张保留即可。
  // Count image blocks. A single tool result can carry several screenshots.
  const historicalImages = recentImageAllowance(list, 0, lastUserIndex, settings.keepRecentImages)
  const turnImages = recentImageAllowance(list, lastUserIndex, list.length, settings.keepRecentImagesPerTurn)

  /**
   * 分批渐进折叠（0.15.4 核心修正）。
   *
   * ---------------------------------------------------------------------------
   * 旧实现是「一刀切」：对保护区之前的**全部**消息执行某个阶段，然后看是否达标。
   * 问题在**粒度 vs 预算的错配**：一个阶段一旦启动就作用于所有历史消息，
   * 于是经常出现「我只超了一点，但它把全部思考都删了、全部工具结果都折了」。
   *
   * 实测断崖（构造 250 轮、预算 490117）：
   *   after = 32268 = **预算的 6.6%**，而 droppedTurns = 0
   * 即：它明明有 93% 的预算没用，却把上下文掏空了。
   * 模型拿到一个「只剩骨架」的历史，于是开始吐畸形工具调用（DSML）——
   * 用户看到的就是「会话又中断了」。
   *
   * ---------------------------------------------------------------------------
   * 改成按**从旧到新的批次**推进：每批只处理 chunkSize 条消息，
   * 处理完立刻估算；一达标就停手，保留尽可能多的原始信息。
   *
   * 为什么从旧往新：旧消息的信息价值低（模型早已写成结论），先动它们
   * 对答案质量影响最小；同时保持「前缀只会后退」的单调性，prompt cache 不被击穿。
   */
  const CHUNK = 24
  const progressApply = (stage, transform, wholeList = false, includePreserve = true) => {
    let touchedTotal = 0
    const end = wholeList ? current.length : protectedFrom
    /**
     * `wholeList` 的阶段（只有 images）必须**跑完全部批次**，不允许"达标就停"。
     *
     * 为什么：本轮图片限额 `keepRecentImagesPerTurn` 是**与预算无关的硬规则**。
     * 一个视觉迭代任务会在同一轮堆几十张图（实测 48 张 = 576k tokens）；
     * 若按"达标就停"，总量没超预算时它只裁掉前面几张就收手 ——
     * 实测 48 张只裁到 25 张，而限额是 4（门禁 C2 因此红）。
     * 图片是付费与带宽最贵的一类，必须无条件压到限额。
     */
    /**
     * 两类阶段，判据不同（0.15.4 的架构性区分）：
     *
     * **① 无条件规则类（mustComplete）** —— 与预算无关，必须跑完全部批次。
     *    判据是「留着它有独立的价值损害」，不是「token 够不够」：
     *    · `images`：图片是付费与带宽最贵的一类；本轮几十张图会让上下文无限堆积，
     *      哪怕总量没超预算也要压到 `keepRecentImagesPerTurn`。
     *    · `toolCallArgs`：write/edit 的正文**已经落盘**，上下文里留副本零价值
     *      （需要时重新 read 文件即可）。留着它只是在为同一份内容付两次 token。
     *
     * **② 预算救急类（其余）** —— 纯粹为了不超限，能少动就少动：
     *    thinking / toolText / toolFold / replies 都是「有信息价值但可降级」的内容，
     *    一旦达标就该立刻停手，否则会重演 0.15.4 之前的"一刀切把上下文掏空"。
     *
     * 为什么必须区分：实测两类混在一起的后果是**双向出错**——
     * 预算救急类被全量执行 → 250 轮塌到预算的 6.6%（模型失去全部历史 → 吐 DSML）；
     * 无条件规则类被"达标就停" → 48 张图只裁到 25 张（超限额 6 倍）。
     */
    const mustComplete = wholeList === true
    for (let start = 0; start < end; start += CHUNK) {
      const stop = Math.min(start + CHUNK, end)
      let touched = 0
      for (let i = start; i < stop; i += 1) {
        if (isProtectedIndex(i, includePreserve)) continue
        const next = transform(current[i], i)
        if (next !== null) {
          current[i] = next
          touched += 1
        }
      }
      touchedTotal += touched
      if (touched === 0) continue
      stats.stages[stage] += touched
      stats.after = estimateMessagesTokens(current, settings)
      // 达标就立刻停，不再继续啃后面的批次 —— 但 mustComplete 的阶段除外。
      if (mustComplete !== true && stats.after <= budget) return true
    }
    return stats.after <= budget
  }

  /**
   * 裁剪顺序（0.15.5 按「单位损失换来的空间」重排）。
   *
   * ---------------------------------------------------------------------------
   * 旧顺序把 `thinking` 排第 2，实测后果很刺眼：预算很宽松（594,974，只需 592,582）
   * 时 **thinking 仍被删掉 294 条**，而 `toolFold` 只折 6 条就达标了 ——
   * 也就是"先牺牲了最不该牺牲的东西，然后马上就够了"。
   *
   * 量化依据（真实会话实测）：
   *   单条 thinking 消息     ≈   206 tokens
   *   单条 toolResult 消息   ≈ 2,000 tokens   ← 是前者的 **9.7 倍**
   *
   * 也就是说：折一条 toolResult 换来的空间，相当于删掉近 10 条 thinking。
   * 而 toolResult 折叠后仍保留首行摘要（"当时跑了什么、结果是什么"的线索），
   * thinking 删掉则是彻底消失。**先动大块且可降级的，才对。**
   *
   * ---------------------------------------------------------------------------
   * 最终顺序（每一步都是"还能读回/还能推断"→"彻底丢失"）：
   *   1. images       （无条件；占位带路径，可重读，最贵）
   *   2. toolText     （超长工具结果截头尾，保留关键中间段）
   *   3. toolFold     （旧工具结果折首行，大块且低成本）
   *   4. toolCallArgs （无条件；已落盘正文，留副本零价值）
   *   5. replies      （旧回复折叠，仍有结论线索）
   *   6. thinking     （最后才动；一旦删就是彻底消失，信息损失最高）
   */
  const projectOldWrites = () => {
    const shouldProtect = (index) => index < protectedFrom && isProtectedIndex(index)
    const evidence = projectHistoricalToolEvidence(current, protectedFrom, summarizeCompletedWrite, shouldProtect)
    if (evidence.changed) {
      current = evidence.messages
      protectedFrom = evidence.before
      protectedInfo = protectedMessageInfo(current, rawSettings, indexToolCalls(current), protectedFrom)
      stats.stages.toolCallArgs += evidence.changed
      stats.after = estimateMessagesTokens(current, settings)
    }
    return stats.after <= budget
  }
  const done = () =>
    // 前缀绑定模型：images 不再无条件（wholeList=false），与其它阶段一样「达标即停」。
    // 无条件的图片占位会在没超预算时也改前缀，白白让 thinking 失效（0.68.0）。
    progressApply('images', (message, index) => replaceImages(message, callIndex,
      historicalImages.get(index) ?? turnImages.get(index) ?? 0), thinkingPrefixBinding !== true, false) ||
    progressApply('toolText', message => truncateToolText(message, settings.maxTextChars)) ||
    progressApply('toolFold', message => foldToolResult(message)) ||
    projectOldWrites() ||
    progressApply('replies', message => foldReply(message)) ||
    // thinking 放最后：信息损失最高的一类，只有前面都不够时才牺牲它。
    progressApply('thinking', message => dropThinking(message))

  done()

  // 五阶段跑完仍超预算 → 兜底：按整轮丢弃最旧的轮次。
  // 只标记 overBudget 而不动手，会让这个信号永远为 true、彻底失去区分度
  // （实测日志连续上百行全是 overBudget:true）。
  if (stats.after > budget) {
    const reaped = dropOldestTurns(current, { settings, rawSettings, windowTokens, budget, estimate: estimateMessagesTokens })
    if (reaped.messages !== current) {
      current = reaped.messages
      stats.droppedTurns = reaped.droppedTurns
      stats.after = estimateMessagesTokens(current, settings)
    }
  }

  /**
   * prefix 段（0.68.0）—— thinking 前缀绑定模型裁剪后的必做动作。
   *
   * 官方（preserved-thinking/prefix-checks）：「Trims, collapses, or summarizes older turns,
   * and keeps the latest ones unchanged」→「remove the kept turns' thinking」。
   * 判据：prefix check 比较的是发出去的 `system` / `tools` / 每一条更早消息 ——
   * 只要改动点在索引 `k`，索引 `>= k` 的消息里的 thinking 全部失效（含同一消息内
   * thinking 之前的文本被改的情况）。改动点之前（`< k`）的消息没变，它们的 thinking 保留。
   *
   * 不这样做会怎样：官方「可能 400」—— 失败的 block 会被 API 拒绝或静默丢弃。
   */
  if (thinkingPrefixBinding === true) {
    const firstChanged = firstChangedIndex(list, current)
    if (firstChanged !== -1) {
      let dropped = 0
      const prefixProtected = protectedMessageInfo(current, rawSettings, indexToolCalls(current), protectedFrom)
      for (let i = firstChanged; i < current.length; i += 1) {
        if (prefixProtected.full.has(i) || prefixProtected.preserve.has(i)) continue
        const next = dropThinking(current[i])
        if (next !== null) { current[i] = next; dropped += 1 }
      }
      stats.prefixCheckThinkingDropped = dropped
      stats.after = estimateMessagesTokens(current, settings)
    }
  }

  stats.trimmed = stats.after < before
  stats.overBudget = stats.after > budget
  stats.after = estimateMessagesTokens(current, settings)
  stats.rawAfter = estimateMessagesTokens(current, rawSettings)
  stats.imagesKept = current.reduce((sum, message) => sum + countImages(message), 0)
  stats.imagesDropped = Math.max(0, list.reduce((sum, message) => sum + countImages(message), 0) - stats.imagesKept)
  return { messages: current, stats }
}

/* ------------------------------------------------ 可逆摘要块（0.78.0） */

function stableValue(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[cyclic]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => stableValue(item, seen))
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key], seen)
  return out
}

function safeJson(value, maxChars = 200000) {
  return stableJson(value, maxChars)
}

function stableJson(value, maxChars = 200000) {
  let text
  try { text = JSON.stringify(stableValue(value)) } catch { text = String(value) }
  return typeof text === 'string' && text.length <= maxChars ? text : String(text ?? '').slice(0, maxChars)
}

/** 稳定消息引用：role + content + timestamp 的 sha256 前 8 位；重复内容加序号后缀。 */
export function messageRef(message, occurrence = 0) {
  const payload = stableJson({
    role: message?.role ?? '',
    content: contextContent(message) ?? message?.content ?? message?.summary ?? '',
    timestamp: message?.timestamp ?? null,
    toolCallId: message?.toolCallId ?? null,
    toolName: message?.toolName ?? null,
  })
  const hash = createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 8)
  return 'm' + hash + (occurrence > 0 ? '-' + String(occurrence) : '')
}

export function assignMessageRefs(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  const seen = new Map()
  const refs = []
  for (const message of list) {
    const base = messageRef(message, 0)
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    refs.push(occurrence > 0 ? messageRef(message, occurrence) : base)
  }
  return refs
}

/** 稳定消息标签 m00001…（0.79.0，opt-in）：按当前原始消息顺序生成。 */
export function assignMessageLabels(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  return list.map((_message, index) => 'm' + String(index + 1).padStart(5, '0'))
}

/** 在消息内容前加 [mNNNNN] 标签；保留 thinking 块在前的约束（Anthropic prefix check）。 */
export function prefixedMessageWithLabel(message, label) {
  if (message === null || typeof message !== 'object') return message
  const prefix = label.startsWith('[') ? label + ' ' : '[' + label + '] '
  const content = message.content
  if (typeof content === 'string') return { ...message, content: prefix + content }
  if (!Array.isArray(content)) return message
  const blocks = content.slice()
  let insertAt = 0
  while (insertAt < blocks.length && blocks[insertAt]?.type === 'thinking') insertAt += 1
  if (insertAt < blocks.length && blocks[insertAt]?.type === 'text' && typeof blocks[insertAt].text === 'string') {
    blocks[insertAt] = { ...blocks[insertAt], text: prefix + blocks[insertAt].text }
  } else {
    blocks.splice(insertAt, 0, { type: 'text', text: prefix.trimEnd() })
  }
  return { ...message, content: blocks }
}

/** 把模型输入的标签/哈希引用统一成规范哈希引用；不识别返回空串。 */
export function resolveMessageInputRef(input, refs = [], labels = []) {
  let text = typeof input === 'string' ? input.trim() : ''
  if (text.length >= 2 && text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1).trim()
  if (text === '') return ''
  const labelIndex = Array.isArray(labels) ? labels.indexOf(text) : -1
  if (labelIndex >= 0 && labelIndex < refs.length) return refs[labelIndex]
  return Array.isArray(refs) && refs.includes(text) ? text : ''
}

/** 估算给当前消息加标签的固定开销（供命令诊断与测试）。 */
export function measureMessageLabelOverhead(messages = [], settings = DEFAULT_GUARD_SETTINGS) {
  const list = Array.isArray(messages) ? messages : []
  const normalized = normalizeGuardSettings(settings)
  const labels = assignMessageLabels(list)
  let charsAdded = 0
  for (let i = 0; i < list.length; i += 1) {
    const before = contentChars(contextContent(list[i]))
    const after = contentChars(contextContent(prefixedMessageWithLabel(list[i], labels[i])))
    if (after > before) charsAdded += after - before
  }
  return {
    messages: list.length,
    charsAdded,
    tokensAdded: Math.ceil(charsAdded / Math.max(1, normalized.charsPerToken)),
  }
}

/** 从当前分支重放块状态（custom entry：{action:'upsert', block} 或快照）。 */
export function replayBlockEntries(entries = []) {
  const byId = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.type !== 'custom' || entry.customType !== CONTEXT_BLOCK_ENTRY_TYPE) continue
    const data = entry.data
    if (data && Array.isArray(data.blocks)) {
      byId.clear()
      for (const block of data.blocks) if (block && typeof block.id === 'string') byId.set(block.id, block)
      continue
    }
    if (data && data.action === 'upsert' && data.block && typeof data.block.id === 'string') {
      byId.set(data.block.id, { ...data.block })
    }
  }
  return Array.from(byId.values())
}

export function activeBlocks(blocks = []) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter(block => block && block.active !== false)
    .slice()
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.id).localeCompare(String(b.id)))
}

export function blockRenderText(block) {
  const refs = Array.isArray(block.effectiveMessageIds) ? block.effectiveMessageIds : []
  const range = refs.length > 0 ? refs[0] + '..' + refs[refs.length - 1] : (Array.isArray(block.directBlockIds) ? block.directBlockIds.join(', ') : '')
  const tier = Number(block.tier) || 1
  return [
    '[SuperPi 上下文摘要块 ' + String(block.id) + ' · tier-' + String(tier) + ' · 覆盖 ' + String(refs.length) + ' 条消息' + (range ? '（' + range + '）' : '') + ']',
    '可用 context_search / context_restore 按引用或块 id 取回原文。',
    block.topic ? '主题：' + String(block.topic) : '',
    '摘要：',
    String(block.summary ?? ''),
  ].filter(line => line !== '').join(String.fromCharCode(10))
}

export function renderWithBlocks(messages = [], blocks = []) {
  const raw = Array.isArray(messages) ? messages : []
  const refs = assignMessageRefs(raw)
  const active = activeBlocks(blocks)
  const covered = new Set()
  for (const block of active) {
    for (const ref of Array.isArray(block.effectiveMessageIds) ? block.effectiveMessageIds : []) covered.add(ref)
  }
  const successfulCompress = new Set()
  for (const message of raw) {
    if (message?.role !== 'toolResult' || message.toolName !== 'context_compress' || message.isError === true) continue
    if (message.details?.superpiContextCompress === true) successfulCompress.add(message.toolCallId)
  }
  const kept = []
  let changed = false
  for (let i = 0; i < raw.length; i += 1) {
    const message = raw[i]
    if (covered.has(refs[i])) { changed = true; continue }
    if (message?.role === 'toolResult' && message.toolName === 'context_compress' && successfulCompress.has(message.toolCallId)) { changed = true; continue }
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      const filtered = message.content.filter(block => !(block?.type === 'toolCall' && block.name === 'context_compress' && successfulCompress.has(block.id)))
      if (filtered.length !== message.content.length) {
        changed = true
        if (filtered.length === 0) continue
        kept.push({ ...message, content: filtered })
        continue
      }
    }
    kept.push(message)
  }
  if (!changed && active.length === 0) return { messages: raw, refs, changed: false, covered }
  const blockMessages = active.map(block => ({
    role: 'custom', customType: CONTEXT_BLOCK_ENTRY_TYPE, content: [{ type: 'text', text: blockRenderText(block) }],
    display: false, timestamp: Number(block.createdAt) || 0,
  }))
  return { messages: [...blockMessages, ...kept], refs, changed: true, covered }
}

export function buildFoldCandidates(messages = [], { settings = DEFAULT_GUARD_SETTINGS, refs = null, protectedFrom = 0, blocks = [], maxRangeTokens = 60000 } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const normalized = normalizeGuardSettings(settings)
  const rs = Array.isArray(refs) && refs.length === list.length ? refs : assignMessageRefs(list)
  const covered = new Set()
  for (const block of activeBlocks(blocks)) for (const ref of block.effectiveMessageIds ?? []) covered.add(ref)
  const info = protectedMessageInfo(list, normalized, indexToolCalls(list), protectedFrom)
  const firstUserIndex = list.findIndex(message => message?.role === 'user')
  const limit = protectedFrom > 0 ? Math.min(list.length, protectedFrom) : list.length
  const turns = []
  let i = 0
  while (i < limit) {
    if (list[i]?.role !== 'user') { i += 1; continue }
    let end = i + 1
    while (end < limit && list[end]?.role !== 'user') end += 1
    let skip = firstUserIndex >= i && firstUserIndex < end
    for (let k = i; k < end && !skip; k += 1) {
      if (list[k]?.role === 'system' || info.full.has(k) || info.preserve.has(k) || covered.has(rs[k])) { skip = true; break }
    }
    if (!skip) {
      const slice = list.slice(i, end)
      const bd = breakdownMessages(slice, normalized)
      const chars = slice.reduce((sum, m) => sum + messageSourceChars(m), 0)
      turns.push({ startIndex: i, endIndex: end - 1, messageCount: end - i, tokens: bd.total, chars, composition: bd, preview: firstTextLine(list[i]).slice(0, 120), startRef: rs[i], endRef: rs[end - 1] })
    }
    i = end
  }
  const candidates = []
  let totalTokens = 0
  let totalChars = 0
  let group = null
  const emptyComp = () => ({ text: 0, thinking: 0, toolResult: 0, toolCallArgs: 0, images: 0 })
  for (const turn of turns) {
    totalTokens += turn.tokens
    totalChars += turn.chars
    if (group && group.tokens + turn.tokens > maxRangeTokens) { candidates.push(group); group = null }
    if (!group) group = { startRef: turn.startRef, endRef: turn.endRef, startIndex: turn.startIndex, endIndex: turn.endIndex, messageCount: 0, tokens: 0, chars: 0, composition: emptyComp(), preview: turn.preview }
    group.endRef = turn.endRef
    group.endIndex = turn.endIndex
    group.messageCount += turn.messageCount
    group.tokens += turn.tokens
    group.chars += turn.chars
    for (const key of Object.keys(group.composition)) group.composition[key] += Number(turn.composition[key]) || 0
  }
  if (group) candidates.push(group)
  return { candidates: candidates.filter(c => c.messageCount > 0 && c.chars > 0), totalFoldableTokens: totalTokens, totalFoldableChars: totalChars }
}

export function renderNudgeText(candidates = [], options = {}) {
  const labels = options && typeof options === 'object' && options.labels instanceof Map ? options.labels : null
  const display = ref => labels !== null && labels.has(ref) ? labels.get(ref) : ref
  const defaultInstruction = '调用 context_compress({ startRef, endRef, summary, topic? })。摘要必须保留：用户目标与约束、带理由的决策、精确错误串、文件路径与行号、未决问题；丢弃冗长日志与重复读取。折叠后可随时用 context_search / context_restore 取回原文。'
  const instruction = options && typeof options === 'object' && typeof options.instructions === 'string' && options.instructions.trim() !== ''
    ? options.instructions.trim() : defaultInstruction
  const lines = [
    '<system-reminder>',
    '上下文效率提醒（不是溢出警告）。如果下面这些已消费内容对当前任务步骤不再需要，你可以调用 context_compress 把它们折叠成摘要；不合适时可以直接忽略，稍后再处理。',
    '可用折叠区间（真实尺寸）：',
  ]
  for (const candidate of candidates) {
    const bd = candidate.composition ?? {}
    const total = Math.max(1, Number(bd.total) || Number(candidate.tokens) || 1)
    const pct = value => String(Math.round((Number(value) || 0) / total * 100)) + '%'
    lines.push('- ' + display(candidate.startRef) + '..' + display(candidate.endRef) + '：' + String(candidate.tokens) + ' tokens / ' + String(candidate.messageCount) + ' 条消息（工具 ' + pct(bd.toolResult) + ' · 文本 ' + pct((bd.text || 0) + (bd.toolCallArgs || 0) + (bd.images || 0)) + ' · 思考 ' + pct(bd.thinking) + '）；线索：' + String(candidate.preview || '').replace(/\s+/g, ' ').slice(0, 100))
  }
  lines.push(instruction)
  lines.push('</system-reminder>')
  return lines.join(String.fromCharCode(10))
}

function messageSourceChars(message) {
  let chars = contentChars(contextContent(message))
  if (typeof message?.summary === 'string') chars += message.summary.length
  return chars
}

function nextBlockId(blocks = []) {
  let max = 0
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const id = typeof block?.id === 'string' ? block.id : ''
    if (!id.startsWith('b')) continue
    const number = Number(id.slice(1))
    if (Number.isFinite(number) && number > max) max = number
  }
  return 'b' + String(max + 1)
}

function normalizeEntryIds(entryIds, length) {
  if (!Array.isArray(entryIds)) return new Array(length).fill('')
  return Array.from({ length }, (_item, index) => typeof entryIds[index] === 'string' ? entryIds[index] : '')
}

export function planCompressBlock({ messages = [], refs = null, entryIds = null, blocks = [], params = {}, settings = DEFAULT_GUARD_SETTINGS, protectedFrom = 0, now = Date.now() } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const rs = Array.isArray(refs) && refs.length === list.length ? refs : assignMessageRefs(list)
  const eids = normalizeEntryIds(entryIds, list.length)
  const normalized = normalizeGuardSettings(settings)
  const existing = Array.isArray(blocks) ? blocks : []
  const active = activeBlocks(existing)
  const summary = typeof params?.summary === 'string' ? params.summary.trim() : ''
  if (summary === '') return { ok: false, error: '摘要不能为空。' }
  if (summary.length > normalized.semanticMaxSummaryChars) return { ok: false, error: '摘要超过上限 ' + String(normalized.semanticMaxSummaryChars) + ' 字符。' }
  if (list.length === 0) return { ok: false, error: '当前没有可折叠的消息。' }
  const id = nextBlockId(existing)
  const createdAt = Number.isFinite(now) ? now : Date.now()
  const topicRaw = typeof params?.topic === 'string' ? params.topic.trim() : ''
  const topic = (topicRaw || summary.split(String.fromCharCode(10))[0] || '').trim().slice(0, 80)

  if (Array.isArray(params?.blockIds) && params.blockIds.length > 0) {
    const sourceIds = []
    for (const raw of params.blockIds) {
      if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: 'blockIds 必须是非空字符串数组。' }
      if (sourceIds.includes(raw.trim())) return { ok: false, error: 'blockIds 不能重复：' + raw }
      sourceIds.push(raw.trim())
    }
    const sources = []
    for (const sourceId of sourceIds) {
      const source = existing.find(block => block?.id === sourceId)
      if (!source) return { ok: false, error: '找不到摘要块：' + sourceId }
      if (source.active === false) return { ok: false, error: '摘要块已停用：' + sourceId }
      sources.push(source)
    }
    const sourceSummaryChars = sources.reduce((sum, block) => sum + String(block.summary ?? '').length, 0)
    if (summary.length >= Math.max(sourceSummaryChars, 200)) return { ok: false, error: '多代摘要必须短于来源摘要之和。' }
    const maxTier = Math.max(...sources.map(block => Number(block.tier) || 1))
    const effectiveMessageIds = [...new Set(sources.flatMap(block => Array.isArray(block.effectiveMessageIds) ? block.effectiveMessageIds : []))]
    const effectiveEntryIds = [...new Set(sources.flatMap(block => Array.isArray(block.effectiveEntryIds) ? block.effectiveEntryIds : []))]
    const block = {
      id, tier: Math.min(3, maxTier + 1), topic, summary, active: true,
      directMessageIds: [], effectiveMessageIds,
      directEntryIds: [], effectiveEntryIds,
      directBlockIds: sourceIds, sourceRange: null, createdAt,
    }
    return { ok: true, block, updates: [block, ...sources.map(source => ({ ...source, active: false }))] }
  }

  const startRef = typeof params?.startRef === 'string' ? params.startRef.trim() : ''
  const endRef = typeof params?.endRef === 'string' ? params.endRef.trim() : ''
  if (startRef === '' || endRef === '') return { ok: false, error: '需要提供 startRef/endRef，或提供 blockIds。' }
  const startIndex = rs.indexOf(startRef)
  const endIndex = rs.indexOf(endRef)
  if (startIndex < 0 || endIndex < 0) return { ok: false, error: '引用不在当前对话中：' + (startIndex < 0 ? startRef : endRef) }
  if (startIndex > endIndex) return { ok: false, error: '范围顺序相反：startRef 在 endRef 之后。' }
  const limit = protectedFrom > 0 ? Math.min(list.length, protectedFrom) : list.length
  if (endIndex >= limit) return { ok: false, error: '范围包含保护区或最近消息，不能折叠。' }
  const firstUser = list.findIndex(message => message?.role === 'user')
  const lastUser = list.findLastIndex(message => message?.role === 'user')
  if (firstUser >= startIndex && firstUser <= endIndex) return { ok: false, error: '不能折叠首条 user 消息（任务目标）。' }
  if (lastUser >= startIndex && lastUser <= endIndex) return { ok: false, error: '不能折叠最后一条 user 消息（当前任务）。' }
  const info = protectedMessageInfo(list, normalized, indexToolCalls(list), limit)
  const activeRefs = new Set()
  const activeEntries = new Set()
  for (const block of active) {
    for (const ref of block.effectiveMessageIds ?? []) activeRefs.add(ref)
    for (const entryId of block.effectiveEntryIds ?? []) activeEntries.add(entryId)
  }
  const slice = list.slice(startIndex, endIndex + 1)
  const rangeRefs = rs.slice(startIndex, endIndex + 1)
  const rangeEntries = eids.slice(startIndex, endIndex + 1)
  const calls = new Set()
  const results = new Set()
  let sourceChars = 0
  for (let index = startIndex; index <= endIndex; index += 1) {
    const message = list[index]
    if (message?.role === 'system') return { ok: false, error: '范围包含 system 消息，不能折叠。' }
    if (info.full.has(index) || info.preserve.has(index)) return { ok: false, error: '范围包含受保护消息（引用 ' + rs[index] + '），不能折叠。' }
    if (activeRefs.has(rs[index]) || (eids[index] !== '' && activeEntries.has(eids[index]))) return { ok: false, error: '范围包含已折叠消息（引用 ' + rs[index] + '），不能重复折叠。' }
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) if (part?.type === 'toolCall' && typeof part.id === 'string') calls.add(part.id)
    }
    if (message?.role === 'toolResult' && typeof message.toolCallId === 'string') results.add(message.toolCallId)
  }
  sourceChars = slice.reduce((sum, message) => sum + messageSourceChars(message), 0)
  if (sourceChars < normalized.semanticMinRangeChars) return { ok: false, error: '折叠范围太短（' + String(sourceChars) + ' 字符，最少 ' + String(normalized.semanticMinRangeChars) + '）。' }
  if (summary.length >= sourceChars) return { ok: false, error: '摘要必须短于被折叠原文（' + String(sourceChars) + ' 字符）。' }
  if (calls.size !== results.size || [...calls].some(callId => !results.has(callId))) return { ok: false, error: '范围拆开了工具调用与结果配对，必须整对包含或整对排除。' }
  if (calls.size === 0 && slice.some(message => message?.role === 'toolResult')) return { ok: false, error: '范围包含没有调用的工具结果。' }
  const block = {
    id, tier: 1, topic, summary, active: true,
    directMessageIds: rangeRefs, effectiveMessageIds: rangeRefs,
    directEntryIds: rangeEntries, effectiveEntryIds: rangeEntries,
    directBlockIds: [],
    sourceRange: { startRef, endRef, startIndex, endIndex, messageCount: endIndex - startIndex + 1 },
    createdAt,
  }
  return { ok: true, block, updates: [block], sourceTokens: estimateMessagesTokens(slice, normalized), sourceChars }
}

export function messageDisplayText(message) {
  if (message === null || typeof message !== 'object') return ''
  const role = String(message.role ?? '')
  const content = contextContent(message)
  const parts = []
  if (typeof content === 'string') parts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block.type === 'thinking' && typeof block.thinking === 'string') parts.push('[thinking]' + String.fromCharCode(10) + block.thinking)
      else if (block.type === 'toolCall') parts.push('[toolCall ' + String(block.name ?? '') + ' ' + String(block.id ?? '') + '] ' + safeJson(block.arguments ?? {}, 20000))
      else if (block.type === 'image') parts.push('[image block' + (block.mimeType ? ' ' + String(block.mimeType) : '') + ']')
      else if (block.type === 'text') parts.push(String(block.text ?? ''))
    }
  } else if (typeof message.summary === 'string') parts.push(message.summary)
  if (parts.length === 0 && typeof message.content === 'string') parts.push(message.content)
  const prefix = role === 'toolResult' && message.toolName ? '[toolResult ' + String(message.toolName) + ' ' + String(message.toolCallId ?? '') + ']' : '[' + role + ']'
  return (prefix + String.fromCharCode(10) + parts.join(String.fromCharCode(10))).trim()
}

export function searchContextItems(items = [], query = '', limit = 8) {
  const needle = typeof query === 'string' ? query.trim() : ''
  if (needle === '') return []
  const max = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)))
  const lower = needle.toLowerCase()
  const matches = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    const text = typeof item.text === 'string' ? item.text : ''
    const hay = [item.ref ?? '', item.entryId ?? '', item.blockId ?? '', item.role ?? '', item.topic ?? '', item.summary ?? '', text].join(' ')
    if (!hay.toLowerCase().includes(lower)) continue
    const at = text.toLowerCase().indexOf(lower)
    let snippet = ''
    if (at >= 0) {
      const start = Math.max(0, at - 120)
      const end = Math.min(text.length, at + needle.length + 120)
      snippet = (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
    } else {
      snippet = String(item.summary ?? item.topic ?? text).slice(0, 260).replace(/\s+/g, ' ').trim()
    }
    const exact = String(item.ref ?? '').toLowerCase() === lower || String(item.entryId ?? '').toLowerCase() === lower
    matches.push({ ...item, snippet, score: exact ? 2 : (item.folded ? 1 : 0) })
  }
  matches.sort((a, b) => b.score - a.score)
  return matches.slice(0, max).map(({ score, ...rest }) => rest)
}

export function formatRestoreItems(items = [], { maxChars = 60000, header = '' } = {}) {
  const list = Array.isArray(items) ? items : []
  const cap = Math.max(1000, Math.min(200000, Math.round(Number(maxChars) || 60000)))
  const lines = []
  if (header !== '') lines.push(header)
  let total = 0
  let included = 0
  let truncated = false
  for (const item of list) {
    const label = '--- ' + String(item.ref ?? '') + ' ' + String(item.role ?? '') + (item.entryId ? ' · ' + String(item.entryId) : '') + (item.folded ? ' · folded' : '') + ' ---'
    const body = String(item.text ?? '')
    const piece = label + String.fromCharCode(10) + body
    if (total + piece.length > cap) {
      const remaining = cap - total
      if (remaining > 200) {
        lines.push(piece.slice(0, remaining))
        included += 1
      }
      truncated = true
      break
    }
    lines.push(piece)
    total += piece.length
    included += 1
  }
  if (truncated) lines.push('[context restore truncated at ' + String(cap) + ' chars; ' + String(included) + '/' + String(list.length) + ' items included. Narrow the range with context_search or use a smaller startRef..endRef.]')
  return { text: lines.join(String.fromCharCode(10)), included, total: list.length, truncated }
}

/* ---------------------------------------------------------------- 日志 */

/**
 * 追加一行观测记录（面板读它显示**真实**占用，而不是失败请求那条畸形 usage 算出的 3.7%）。
 * 滚动保留 `GUARD_LOG_LIMIT` 行；任何异常都吞掉 —— 观测不能影响主流程。
 */
export function appendGuardLogSync(stats, { env = process.env, home = os.homedir() } = {}) {
  try {
    const filePath = resolveGuardLogPath({ env, home })
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const line = JSON.stringify({
      at: stats?.at ?? new Date().toISOString(),
      sessionId: stats?.sessionId ?? '',
      window: stats?.window ?? 0,
      budget: stats?.budget ?? 0,
      before: stats?.before ?? 0,
      after: stats?.after ?? 0,
      trimmed: stats?.trimmed === true,
      overBudget: stats?.overBudget === true,
      imagesDropped: stats?.imagesDropped ?? 0,
      stages: stats?.stages ?? {},
      // 0.68.0：前缀绑定模型裁剪后移除的失效 thinking 条数（0 = 没发生）。
      prefixCheckThinkingDropped: stats?.prefixCheckThinkingDropped ?? 0,
      // 0.70.0：装配指纹（system prompt + 工具声明）—— 只观测，不参与请求。
      ...(stats?.assemblyFingerprint === undefined ? {} : { assemblyFingerprint: stats.assemblyFingerprint }),
    })
    let lines = []
    try {
      lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(text => text.trim() !== '')
    } catch {
      lines = []
    }
    lines.push(line)
    if (lines.length > GUARD_LOG_LIMIT) lines = lines.slice(lines.length - GUARD_LOG_LIMIT)
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

export function readGuardLogSync({ env = process.env, home = os.homedir(), limit = 1 } = {}) {
  try {
    const filePath = resolveGuardLogPath({ env, home })
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(text => text.trim() !== '')
    const slice = lines.slice(Math.max(0, lines.length - Math.max(1, limit)))
    const parsed = []
    for (const line of slice) {
      try {
        parsed.push(JSON.parse(line))
      } catch {
        // 单行坏掉不影响其它行（日志是观测面，不是真相面）。
      }
    }
    return parsed
  } catch {
    return []
  }
}
