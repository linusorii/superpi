# 上下文管理借鉴落地验收标准（0.78.0）

> 本文是**标准**，先于实现存在。它定义把 billion-context 的可吸纳逻辑按当前 SuperPi
> 架构落地后的可机械复核判据，以及怎样独立复算。唯一账本：`docs/parity.md`；
> 唯一门禁规模真源：`test/gate-inventory.json`。

## 0. 边界与前提

- 不引入 billion-context 的代理进程、端口、独立状态库或其模型调用通道；全部逻辑留在
  `extensions/superpi-context-guard.mjs`（纯函数/落盘层）与
  `extensions/superpi-context-guard.ts`（pi 官方扩展点接线）。
- 不改 pi 的 `node_modules`，不打补丁；只使用公开扩展点：`context`、`tool_result`、
  `turn_end`、`before_agent_start`、`message_end`、`session_before_compact`、
  `registerTool`、`registerCommand`、`appendEntry`。
- 现有确定性窗口化守卫仍是**硬底线**：语义折叠只提升质量，不得取代预算保护。
- 原始会话记录与归档内容不删除；归档目录为 `<guard 同目录>/context-store/<session>/<hash>.<ext>`。

## 1. P0 判据

| 编号 | 项 | 判据（可机械复核） | 要拦住的失效形态 |
| --- | --- | --- | --- |
| P0-1 | 压缩哲学静态段 | `DEFAULT_PHILOSOPHY_TEXT` 含五部分：两种失败模式、唯一判据（当前任务步骤是否还需要）、受保护内容（意图/约束/未决问题/精确错误/路径行号/带理由决策）、KEEP/DROP 规则、预算优先级（目标 > 决策与理由 > 工件 > 结论 > 教训）；`applyPhilosophyToOptions` 写独立 section `superpi_context_philosophy`，文本静态、幂等、停用不注入；同输入连续 20 次文本逐字节一致 | 把动态数字/目标写进系统提示造成每轮 system diff；只有卫生准则没有摘要判断规则 |
| P0-2 | 真实用量校准 | `message_end` 只收 assistant 有效 usage；写 `<guard 同目录>/context-usage.jsonl` 滚动日志；按 `provider/id` 计算最近样本的开销中位数与消息缩放中位数；`planContextWindow` 接收 `calibration` 后预算用校准开销、估算按缩放修正，且无校准样本时与旧行为逐字节一致 | 只用固定 160K / charsPerToken=3 / 12000 永不校准；usage 缺失/错误轮次污染校准 |
| P0-3 | 输出预留 | `outputHeadroomTokens(model, window, settings)` = `min(maxTokens, pct × window)`（默认 pct=0.25）；`planContextWindow` 的 `outputReserveTokens` 从预算扣除；仍受窗口 30% 下限与 `targetRatio` 上限夹取；未传时不改变旧预算 | 长回复把输入+输出顶出窗口；小窗口扣除过度压垮预算 |
| P0-4 | 缓存/折叠诊断 | `/superpi-context` 输出最近真实用量 vs 估算、缓存命中率、未命中归因计数（新增内容 / 裁剪重付 / 空闲过期 / 装配变化）、校准值与分阶段释放量；`--full` 列出最近样本；纯函数 `summarizeUsageLog` 可单测；真实 usage 缺失时不编造 | 只报裁剪前数字制造假警报；守卫省没省、估得准不准无法查 |
| P0-5 | 大工具结果到达时归档 | `tool_result` 对超过 `archiveToolResultChars`（默认 20000）的文本块写内容寻址归档文件，替换为稳定占位（工具名/首部预览/字符数/行数/sha256/归档路径）；跳过 `context_search`/`context_restore`/`context_compress` 自身；未超阈值与停用时不动；保留 `structuredContent`；同一内容幂等复用文件 | 只在读时截断，历史本体永不下降；把工具结果原文件删/改后无法取回 |
| P0-6 | 图片写时归档 | 写时被替换的位图在丢弃前按内容哈希归档到 `context-store/<session>/<sha>.<ext>`；占位包含原路径与归档路径；`liveImages` 最近 N 张行为保留；重启/原文件被删仍可经归档路径或检索取回 | 历史位图只留路径；原文件删除后永久丢失 |
| P0-7 | 保护规则 | 设置新增并归一化：`protectedTools`（默认 `ask_user`、`skill`）、`protectedLatestTools`（默认 `task_progress`）、`protectedUserPatterns`、`preserveRecentTools`（默认 `read`）、`preserveRecentToolMessages`（默认 24）；`planContextWindow` 所有折叠/丢弃阶段尊重这些保护；`protectedLatestTools` 只保护每个模式匹配到的最新实例；`protectedUserPatterns` 的 user 消息永不被裁/丢 | 折掉最新任务清单/skill 内容；当前任务标记被折掉；读取结果被折后立刻重读循环 |
| P0-8 | 单一压缩器协调 | 门禁用真实 pi `SessionManager`/`estimateProjectedContextTokens` 复现：存在 `context_edit` 时 pi 放弃真实 usage 改用投影原始估算，超阈值会触发原生压缩。扩展订阅 `session_before_compact`：guard 启用且 `reason==='threshold'` 时返回 `{cancel:true}`；`manual`/`overflow` 与停用时放行。面板对 `compaction_end` 的 aborted + threshold 不再弹假警告 | guard 只发 62% 请求时 pi 仍据未裁剪投影做一次性全局压缩；取消后每轮弹「compaction aborted」 |

## 2. P1 判据

| 编号 | 项 | 判据（可机械复核） | 要拦住的失效形态 |
| --- | --- | --- | --- |
| P1-1 | 可逆摘要块模型 | 块字段：`id`/`tier`/`topic`/`summary`/`active`/`directMessageIds`/`effectiveMessageIds`/`directEntryIds`/`effectiveEntryIds`/`directBlockIds`/`sourceRange`/`createdAt`；消息引用按 role+content+timestamp 稳定哈希生成（重复内容加序号）；块状态经 `pi.appendEntry("superpi-context-block", {action:"upsert", block})` 持久化并按当前分支重放 | 块状态只存内存重启即丢；引用随消息数组下标漂移；折叠原文不可定位 |
| P1-2 | 折叠布局 | `context` 渲染：active 块按创建顺序以 custom 消息置于请求前部（`display:false`），原始被覆盖消息从请求视图移除，近期原文尾巴保持原样；`dropOldestTurns` 保留块消息与首条 user；块新增只改块区尾部，旧块前缀稳定 | 改写整段历史导致前缀缓存全失效；摘要覆盖被保护的当前任务 |
| P1-3 | 检索与恢复 | 注册 `context_search`（按关键词/消息引用/块 id 搜索折叠区原文、块摘要与当前会话归档；返回引用/角色/是否已折叠/片段/归档路径）与 `context_restore`（按 `blockId` 或 `ref`/`startRef`-`endRef` 临时返回原文；支持上限 `maxChars` 并诚实标注截断）；原始分支条目（含 context_edit 之前的原文）可被检索/恢复；异常/无命中返回可读说明不抛 | 折掉即永久看不到；只在摘要里搜导致细节丢失 |
| P1-4 | 增长门控 | 默认 `semanticFold:true`、`semanticGrowthTokens:50000`、`semanticMinFoldTokens:22500`、`semanticLowerBoundRatio:0.45`、`semanticNudgeRegateTokens:25000`、`semanticMinRangeChars:5000`；门控 = 上下文总占比 ≥ 下限比例 且 自上次压缩/基线以来新增估算 ≥ 增长步长 且可折叠候选 ≥ 最小可折量；提醒文案**不含窗口填充百分比**；模型可拒绝（不调用即继续）；提醒只在本次请求瞬态注入，下一次无新增长不再出现 | 按绝对窗口比例一超就强制折；每轮重复唠叨压缩提醒；用百分比锚定模型 |
| P1-5 | 模型驱动压缩工具 | 注册 `context_compress({startRef,endRef,summary,topic?,blockIds?})`：拒绝越界/已折叠/保护区/首条 user/受保护内容/拆分工具配对/过短范围/过长摘要；成功写入块并持久化；`blockIds` 生成 tier+1 块并停用来源块，`effectiveMessageIds` 传递 union；成功回执带 blockId/覆盖引用/释放估算；`context_compress` 的调用与结果在后续请求视图中隐藏（不留痕）；确定性 guard 仍对折叠后视图执行预算保护 | 模型压掉活跃工作集或任务目标；工具调用噪音永久占上下文；工具绕过保护 |
| P1-6 | 多代分层 | `context_compress` 传 `blockIds` 时 tier 取来源最大 tier+1（封顶 3），来源块 `active:false`，新块 `directBlockIds` 记录来源且 `effectiveMessageIds`/`effectiveEntryIds` 为来源并集；渲染只出现 active 顶层块；tier-2 不自动触发 | 只支持单层无法长期压缩；停用来源块后原文不可达 |

## 3. 端到端验收步骤

| 编号 | 步骤 | 通过判据 |
| --- | --- | --- |
| E2E-01 | `node test/context-guard.mjs` | 纯函数、落盘、真扩展三层全部通过；含 P0-1..P0-8 与 P1-1..P1-6 断言 |
| E2E-02 | `node test/context-borrowings.mjs`（真实 pi SDK + 脚本模型） | 真实加载扩展；大工具结果在写入后历史中只剩归档占位且归档文件含原文；图片被替换后归档可取回；`context_compress` 后下一次请求含摘要块、隐藏压缩调用、删除原文但 `context_restore` 可取回；`session_before_compact` 在阈值触发时取消且请求继续 |
| E2E-03 | `npm test` | 全部已登记门禁通过，规模不低于 `test/gate-inventory.json` 登记值；版本 0.78.0 四处一致（`package.json` / `package-lock.json` / `index.js` `CONTRACT_VERSION` / `extensions/superpi-text-integrity.ts` `INTEGRITY_VERSION`） |
| E2E-04 | 文档与账本 | `docs/parity.md` 记录 0.78.0 能力与门禁；`AGENTS.md` 更新 `superpi-context-guard` 条目；`test/gate-inventory.json` 与 `SUITE_GATES` 已登记新增/增长门禁 |

## 4. 未验证边界（诚实登记）

- 真实模型是否会主动调用 `context_compress`、主动调用率多高，需要真实会话观察；
  本仓库门禁用脚本模型验证机制，不冒充模型行为验证。
- 真实上游 usage 的字段完整性随 provider 而异；字段缺失时诊断显示「无真实用量」，
  校准回退默认值，不编造。
- billion-context 的绝大部分收益来自长时间真实会话；本仓库不复制其大规模生产数据，
  只落地其被证明有效的逻辑骨架。
