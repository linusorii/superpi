# 上下文管理 P2 验收标准（0.79.0）

> 标准先于实现。0.78.0 已落地 P0/P1；本文件定义 P2 三项的可机械复核判据。
> 唯一账本：`docs/parity.md`；门禁规模真源：`test/gate-inventory.json`。

## 0. 边界

- 默认行为与 0.78.0 保持一致：`/superpi-context` 只读观测；provider/model 覆盖缺省为空；
  `messageRefLabels` 默认关闭（标签会增加每次请求 token 并改变一次前缀，必须实测后决定）。
- 不引入代理/守护进程/独立状态库；全部逻辑仍在 `extensions/superpi-context-guard.mjs` + `.ts`。
- 配置只改目标字段；坏 JSON/坏覆盖项忽略或回退，绝不能让一轮对话失败。

## 1. 观测完善（/superpi-context）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P2-1 | 块列表 | 命令输出「块列表」：每个块含 id / tier / active 或停用 / topic / 覆盖引用数或范围 / 摘要字符数；总数超过显示上限时诚实说明截断；无块时明确说无 |
| P2-2 | 可折叠区间 | 用当前会话的投影（branch/projection）、校准、输出预留与预算算保护区，再调用 `buildFoldCandidates`；输出每个候选的 startRef..endRef、tokens、消息数、构成、预览；无区间时明确说无；投影不可读时说明原因不抛 |
| P2-3 | 保护项 | 输出当前生效的保护配置：`protectedTools` / `protectedLatestTools` / `protectedUserPatterns` / `preserveRecentTools` / `preserveRecentToolMessages`；输出内置保护（首条 user、最近轮/条/预算比例、最后 user、本轮图片限额）；若能读投影，输出 full/preserve 计数与最新快照保护到的消息引用 |
| P2-4 | 折叠经济学 | 样本记录 `releasedTokens` / `stages` / `droppedTurns`；`summarizeFoldEconomics` 输出裁剪次数、累计释放估算、裁剪重付成本、净估算节省、平均降幅、裁剪 vs 未裁剪缓存命中率、分阶段计数；无样本时输出「暂无样本」不编造 |

## 2. provider / model 三层配置与提示 packs

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P2-5 | 三层合并 | `resolveGuardSettingsForModel(raw, model)` 按 全局 → provider → model 合并；model 键支持 `provider/id` 优先、裸 `id` 回退；只覆盖显式出现的字段；数组整体替换（空数组可显式清空），数值/布尔/字符串继续走原归一化夹取；无匹配模型返回全局值；结果幂等 |
| P2-6 | 覆盖范围 | 支持保护工具、保留/折叠阈值、预算参数、语义折叠参数、`hygiene`/`philosophy`/`semanticFold`/`enabled` 与 `promptPack` 的 provider/model 覆盖；未知字段/坏类型忽略，不破坏全局值 |
| P2-7 | 提示 packs | `promptPacks` 为名称到 `{philosophy?, hygiene?, nudge?}` 的映射；`promptPack` 可在全局/provider/model 任一层选择，模型层优先；pack 某段缺失时回退该段默认文本；缺失 pack 名回退默认；`renderPhilosophyBlock` / `renderHygieneBlock` / `renderNudgeText(..., {instructions})` 使用解析后的文本且仍保持静态/瞬态语义 |
| P2-8 | 落地接线 | 扩展所有模型相关处理（context / tool_result / turn_end / before_agent_start / message_end / session_before_compact / tools / 命令）都按当前模型的合并设置执行；命令输出生效层与 pack 名 |

## 3. 稳定消息引用标签（mNNNNN）实测决策

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P2-9 | 默认不损害 | `messageRefLabels` 默认 false；关闭时请求消息与 0.78.0 逐字节一致（不插入标签），全部旧门禁保持通过 |
| P2-10 | 标签实现 | `assignMessageLabels` 按当前原始消息顺序生成 `m00001`… 稳定短标签；`prefixedMessageWithLabel` 只在文本内容前加 `[mNNNNN] `（保持 thinking 块在前，不破坏 Anthropic 前缀约束）；上下文 hook 仅在开启时给渲染后的消息加标签；`context_compress` / `context_restore` 同时接受标签与原有哈希引用，块状态仍存哈希引用保证持久兼容；提醒中的候选区间在开启时显示标签 |
| P2-11 | 实测依据 | 门禁计算标签在代表消息数（如 100 条）下的新增字符/token 开销并记录在实现说明/账本；结论：默认关闭、opt-in 开启（收益需真实模型会话验证，不把未测收益当默认代价）；开启后同一会话追加消息时旧标签编号不变（前缀只追加） |

## 4. 验收步骤

| 编号 | 步骤 | 通过判据 |
| --- | --- | --- |
| E2E-P2-1 | `node test/context-guard.mjs` | 新增 M 段覆盖 P2-1..P2-11 纯函数/扩展断言 |
| E2E-P2-2 | `node test/context-borrowings.mjs` | 真实 Pi SDK：三层配置与 pack 真正进入 system prompt；消息标签开启时真实请求带标签且 `context_compress` 接受标签引用并隐藏调用，关闭时无标签 |
| E2E-P2-3 | `npm test` | 全部已登记门禁通过；版本 0.79.0 四处一致；账本/门禁登记同步 |
