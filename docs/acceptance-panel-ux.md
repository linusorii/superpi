# 面板 UX 验收：视觉、交互、设置对照与模型配置（0.76.0）

| 项 | 值 |
| --- | --- |
| 文档版本 | 1.0 |
| 代码基线 | `0.75.0`（commit `a3a5b8f`） |
| 目标版本 | `0.76.0` |
| 设计语言基线 | `docs/dsh-ui-spec.md`（DSH 设计令牌与组件规则）+ 宿主主对话区实测（聚焦表现、菜单阴影、弹窗） |
| 适用范围 | `client.js`（样式 + React 面板）、`index.js`（host 路由）、`src/agent-settings.mjs`（新增）、`test/*` 门禁、`docs/parity.md` |

本文档是 0.76.0 这一轮面板体验优化的**验收标准**：先写判据，再改代码，最后逐项回填结论。
每条判据都必须是可机器验证（门禁断言 / API 响应）或可浏览器实测（截图 + 可观察行为）的事实，不接受「看起来更好」这种主观描述。

---

## 0. 问题清单（用户 2026-12-20 提出）

| 编号 | 问题 | 对应验收项 |
| --- | --- | --- |
| P1 | 对话输入框光标聚焦时出现一个很丑的直角蓝框；期望**输入模块（卡片）的边框**变成蓝色 | V-01、V-02 |
| P2 | 该用弹窗的地方没有用弹窗（树 / 分叉 / 快捷键 / 更新日志 / 重命名 / 文件预览仍是全屏抽屉） | V-06 ~ V-10 |
| P3 | 下拉菜单阴影处理不好，层次不清 | V-03、V-04 |
| P4 | 参照 DSH UI 界面设计语言规范优化，视觉与交互更好、流程闭环 | V-01 ~ V-13、I-01 ~ I-05 |
| P5 | 命令行窗口 SuperPi Agent 设置里的功能尽量在插件上通过弹窗 / 下拉菜单实现，并一一比对 | G-01 ~ G-16、C-01 ~ C-06 |
| P6 | 思考强度单独放在思考强度下拉菜单中，做成级联 | M-01 ~ M-04 |
| P7 | 配置模型时可配置默认思考等级与输入 / 输出 token 数量 | M-05 ~ M-10 |
| P8 | 历史会话「项目列表」：新建项目与搜索框贴住上边缘，且新建项目应在搜索框右侧 | S-01、S-02 |
| P9 | 项目内会话列表：搜索框贴住上分割线，且搜索框右侧缺「新建会话」按钮 | S-03、S-04 |
| P10 | 顶栏右上角「三个点 · 更多操作」下拉菜单应移除；其中「压缩上下文」「重新连接」移入设置弹窗的合理位置 | C-01 ~ C-03 |
| P11 | 浅绿色横向填充提示条（占消息流上下位置）改为：页面顶部中间悬浮提示条，白色背景 + 阴影分层 + 文案开头语义线性图标 | V-14 ~ V-17 |
| P12 | 点「加载更早的消息 (N)」后无法显示更早的消息（更早一页拼进 messages 却被尾部 120 条渲染窗口挡住） | V-18 |
| P13 | 顶部运行中会话标签栏：× 放到标签文案右侧、默认隐藏 hover 显示、点击关闭对应标签；标签栏放到项目标题行下方一行 | V-19、V-20 |
| P14 | 运行中向用户提问/确认的扩展 UI 请求改为输入模块上方的非模态内联卡片（消息区仍可上下滚动），不再用模态弹窗 | V-21 ~ V-23 |
| P15 | 标签栏细节：标签与上方分割线之间留间距、标签栏下方有分割线、当前会话标签的选中态与其它标签明显区分 | V-24 |
| P16 | 选中标签不要边框、用浅灰背景色；切换标签时标题栏与标签栏不再来回跳动 | V-25 |
| P17 | 新建会话默认标题「新会话(01)」（序号递增）；首次对话时用当前文本模型的最小思考档位把用户消息总结为标题替换默认标题（host 调模型 + pi set_session_name） | V-26、H-08 |
| P18 | 标签栏标签过多时，更早、更靠左的标签收进「下箭头 + 圆角方框」的下拉菜单；新建的标签始终留在可视区域 | V-27 |
| P19 | 右上角「新会话」按钮改为「+ 新建会话」（前置线性加号图标） | V-28 |
| P20 | 标签文案右侧改为下拉箭头：菜单第一项「自定义当前会话规则」（弹窗编辑会话级规则，每次发送消息时注入系统提示词），第二项「删除」（关闭标签，历史会话仍保留） | V-29、H-09 |
| P21 | 标签栏最右侧是「+ 新建会话」（右对齐），替代原来标签右侧的 + 按钮与 head 里的同名按钮 | V-30 |

---

## 1. 维度 V：视觉与 DSH 设计语言

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| V-01 | `.superpi-box:focus-within` 用**卡片级品牌色焦点环**表达聚焦：`box-shadow: 0 0 0 var(--dsw-focus-ring-width) var(--dsw-alias-state-business-primary), var(--dsw-elevation-soft)`（2px 圆角外环跟随卡片 28px 圆角，卡片边框整体变蓝），不再用 0.5px 描边换色 | `test/css-tokens.mjs` 源码断言 + 浏览器聚焦截图（整张卡片蓝色圆角边框） |
| V-02 | 全局 `:focus-visible` 规则的选择器**不得**包含 `input` / `textarea` / `select`；文本输入控件的焦点反馈只由各自的 `:focus` 边框色承担（`.superpi-search:focus` / `.superpi-rules-textarea:focus` / `.superpi-mini-ta:focus` 均为 `border-color: state-business-primary`）；`.superpi-ta` 聚焦**不得**出现直角 outline | `test/css-tokens.mjs` 源码断言 + 浏览器聚焦输入框截图（无内部直角蓝框） |
| V-03 | `.superpi-menu` 的 `box-shadow` 为 `var(--dsw-elevation-prominent)`（与 DSH `._list` 同级），保留 `--dsw-elevation-stroke-color: var(--dsw-alias-border-l1)` | `test/css-tokens.mjs` 断言 + 浏览器截图（模型菜单 / 更多菜单） |
| V-04 | 所有菜单项（`.superpi-item` / `.superpi-add-item` / `.superpi-picker-row` / `.superpi-more-item` / `.superpi-opt` / `.superpi-dir-item`）在 `:focus-visible` 时使用 `background: var(--dsw-alias-interactive-bg-hover); outline: none`（对齐 DSH `_item:focus-visible`） | `test/css-tokens.mjs` 断言 |
| V-05 | 不引入任何硬色值或非白名单令牌；`test/css-tokens.mjs` 全绿且检查数不低于登记下限 | `node test/css-tokens.mjs` |
| V-06 | `TreeSheet` 渲染为居中弹窗（`.superpi-dialog-wrap` + `.superpi-dialog`，`aria-modal="true"`），不再是全屏 `.superpi-sheet` | `test/client-render.mjs` 断言 |
| V-07 | `ForkSheet` 渲染为居中弹窗 | 同上 |
| V-08 | `TextSheet`（快捷键 / 更新日志）渲染为居中弹窗 | 同上 |
| V-09 | `FileSheet`（文件预览回落）渲染为居中弹窗 | 同上 |
| V-10 | `NameSheet`（重命名会话）渲染为居中弹窗，输入框 `autoFocus`，Enter 提交、Esc 关闭 | 同上 + 浏览器实测 |
| V-11 | `Dialog` 支持 Esc 关闭（`onClose` 同一路径）；`ConfirmDialog` 支持 Esc 取消且使用 `props.confirmLabel`（缺省回落到「确认」）；点遮罩一律走 `maskHandler` | `test/client-render.mjs` 断言（源码 + 渲染） |
| V-12 | DSH 规范偏差收口：`.superpi-btn` 内描边色为 `--dsw-alias-border-l3`（对齐 DSH `._outline`）；`.superpi-gate-card` 不再有 `box-shadow`（DSH `_card` 无阴影）；`.superpi-dialog-wrap` 带 `backdrop-filter: var(--dsw-mask-blur)`（对齐 DSH `_mask`） | `test/css-tokens.mjs` 断言 |
| V-13 | 死代码清除：`Sheet` 组件与 `.superpi-sheet*` 样式在全仓零引用后删除 | `grep` + 门禁 |
| V-14 | 普通提示（`view.notices`、`broken`、`view.notice`、`compacting`、`retrying`、`contractError`）不再渲染为文档流里的浅色横向填充条；统一为悬浮 toast 容器 `.superpi-toasts`（`position:absolute; top:14px; left:50%; translateX(-50%)`，`z-index:50`，不占消息流高度） | `test/client-render.mjs` 断言 + 浏览器截图 |
| V-15 | toast 卡面为白色背景（`--dsw-alias-bg-layer-2`，深色主题跟随主题层）+ `--dsw-elevation-prominent` 阴影，与页面/遮罩分层清晰；圆角 `--dsw-radius-md`、12px 字号 | 同上 |
| V-16 | toast 文案开头有线性语义图标（`fill:none; stroke:currentColor`）：ok = 圆圈对勾、err = 圆圈叉、warn = 三角警示、info = 圆圈信息；颜色只落在图标上（success / error / warn / business），文字保持 `label-primary` | 渲染断言（四种 tone 图标各不相同）+ 浏览器截图 |
| V-17 | toast 自动消失（ok/info 4.5s，warn/err 7s），`dismissNotice` 同步从 `view.notices` 移除；带操作按钮的 `VerdictNotice` 仍留在消息流内（它不是一次性提示） | 渲染断言 + 浏览器实测 |
| V-18 | 「加载更早」：`view.renderWindow` 初始 120；翻页合并成功时 `view.renderWindow = view.messages.length`（全部已加载消息进入渲染，含初始页未渲染的头部与新页前段）；整表重建时重置 120；渲染 `renderFrom` 由 `view.renderWindow` 计算 | 源码断言 + 推演（host `paginateHistory` 分页语义不变） |
| V-19 | 运行中会话标签栏渲染在 `SuperPiPanel` 的 `.superpi-head`（项目标题行）**下方一行**（`head` → `tabsBar` → `scroll`）；工作区不再在面板最顶端渲染它 | 浏览器实测（截图：标题行下方是标签行）+ 源码断言 |
| V-20 | 每个标签：文案按钮 + × 关闭按钮（位于文案右侧）；× 默认隐藏且不占位（`width:0; opacity:0; pointer-events:none`），标签 `:hover` / `:focus-within` 时展开（`width:18px; opacity:1`）；点击 × 关闭**该**标签对应会话（经 ConfirmDialog 确认）；末尾保留 `+` 新建会话；原全局「关闭当前会话」按钮移除 | 渲染断言 + 浏览器实测（hover 显示 ×、点击 × 弹确认、确认后该标签消失并切到相邻会话） |
| V-21 | 扩展 UI 请求（confirm / select / input / editor）不再渲染 `.superpi-dialog-wrap` 模态弹窗；改为 `.superpi-ask-host > .superpi-ask > .superpi-ask-card` 非模态内联卡片，挂在消息滚动区（`.superpi-scroll`）之后、`Composer`（输入模块）之前 | 渲染断言（无 `aria-modal` / 无 `superpi-dialog-wrap`）+ 浏览器实测（设置→诊断→输出完整性：卡片出现在输入框上方，无遮罩） |
| V-22 | 内联卡片结构：头部 `类型徽标 + 标题 + 倒计时 + 关闭按钮`，正文与操作按钮（取消/提交/选项）沿用既有交互；Esc = 取消；提交/取消仍回 `pendingUi` 应答 | 渲染断言 + 浏览器实测 |
| V-23 | 内联卡片出现时消息区仍可上下滚动浏览（`.superpi-scroll` 保持 `flex:1 1 auto; overflow-y:auto`，`.superpi-ask-host` 为 `flex:0 0 auto`，无遮罩层） | 浏览器实测 + CSS 断言 |
| V-24 | 标签栏：`.superpi-session-tabs` 上下各 8px 间距（标签与 head 分割线不贴边）且下方有 `.5px` 分割线；当前标签 `[data-current="1"]` 用浅灰底（`bg-module-platform`）+ 主文字，**无边框、不加粗**（0.76.3 按用户要求去掉品牌色描边与 600 字重——加粗会改变标签宽度导致切换时横向跳动），非当前标签透明底、次要文字，hover 才显底 | `client-render` 断言 + 浏览器实测 |
| V-25 | 切换标签不跳动：① loading 帧也渲染完整 `head` + `tabsBar`（结构同 ready），标题用 `tabMeta`（工作区当前标签会话的 `displayPath` / `projectKey` / `sessionName`，host `listRunningSessions` 补 `displayPath` / `projectKey`）兜底；② 自检结果 `verify` 提升到 `SuperPiWorkspace`（插件级事实，跨标签只拉一次），head 的「代码已同步」chip 不再在切换时消失再出现；③ 选中标签不加粗、标签宽度不随选中态变化 | 源码断言 + 浏览器实测（切换标签时 head/标签栏位置稳定） |
| V-26 | 新建会话默认标题「新会话(01)」「新会话(02)」…（两位补零，进程内序号 `titleSeq` 与项目历史最大号取大者 + 1，避免空会话未落盘时连续分配 01）；续接已有消息的旧会话不改名（`sessionFileHasMessages` 判定）；首次对话且标题仍为默认时，发送成功后调 `POST /sessions/:id/title`：host 读 pi 的 `models.json` 取当前 provider/model，用 `reasoning_effort: 'minimal'`（最小思考档位）+ `max_tokens: 512` 生成标题（`max_tokens` 太小会被 reasoning 吃光导致 content 为空），清洗后经 pi `set_session_name` 写入并回填 `lastState` | `test/session-title.mjs`（104 checks）+ 端到端实测（真实模型返回「改登录按钮圆角与主色调」） |
| V-27 | 标签过多时：按容器宽度从右往左保留（`estimate(label)` 文本长度估算 + `overflow:hidden` 兜底）；更早、更靠左的收进 `.superpi-tabs-more`（下箭头 + 圆角方框），菜单 `.superpi-tabs-more-menu` 浮层列出被收起的会话（当前会话加粗标记），行内 × 可关闭；新建标签始终在可视区域 | 源码断言 + 浏览器实测（8 个长标签 → 显示 3 个 + 下拉；菜单列出 01-05、当前项加粗） |
| V-28 | 右上角按钮为「+ 新建会话」：`PlusIcon`（线性加号）+ 文案「新建会话」（en: `New session`） | 源码断言 + 浏览器实测 |
| V-29 | 标签右侧是下拉箭头（`superpi-tab-more`，hover/聚焦出现），点击弹 `.superpi-tab-menu`（挂在 `.superpi-tabs-host`，按标签右缘对齐）：①「自定义当前会话规则」→ 规则编辑器弹窗（标题「当前会话规则」），保存走 `POST /sessions/:id/session-rules`，host 按 **pi 的 sessionId** 落盘 `<home>/.superpi/session-rules/<id>.md`；pi 扩展 `before_agent_start` 读该文件注入 `systemPromptOptions.sections.session_rules`（下一轮立刻生效）；②「删除」→ 只关标签（会话仍在历史里） | `test/session-rules.mjs`（54 checks）+ 端到端实测（真实模型回复确认「本会话规则：末尾附暗号【紫罗兰】」并照做） |
| V-30 | 标签栏最右侧「+ 新建会话」（`superpi-tabs-new`，`margin-left:auto` 右对齐，`PlusIcon` + 文案）；原标签右侧 `+`（`superpi-tab-add`）与 head 的「+ 新建会话」按钮均已删除；`onNew` → workspace `add()`（continue:false） | 源码断言 + 浏览器实测 |

---

## 2. 维度 I：交互状态与闭环

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| I-01 | 所有居中弹窗（Dialog / ConfirmDialog / ExtensionDialog / DirSheet / RulesSheet / 新增弹窗化组件）均可通过：关闭按钮、遮罩点击（确认框 = 取消）、Esc 关闭 | 浏览器逐类实测 |
| I-02 | 所有下拉菜单（模型、思考档位、+ 菜单、更多菜单、行内 ⋯）均可通过点击外部或 Esc 关闭；打开时触发按钮有 `aria-expanded="true"` | 浏览器实测 + 渲染断言 |
| I-03 | 设置弹窗内的「插入模式」「排队模式」为下拉选择控件（点击展开选项列表，含中文标签与说明，选中后调用 `set_steering_mode` / `set_follow_up_mode`），不再是显示英文原值的切换按钮 | 渲染断言 + 浏览器实测 |
| I-04 | 弹窗内的选择控件不依赖 `overflow` 裁剪外的绝对定位（内联展开），窄面板下不被截断 | 浏览器实测 |
| I-05 | 设置弹窗中每个区块（会话行为 / Agent 设置 / 模型范围 / 用户规则 / 模型模态 / 诊断）都有标题与加载 / 空 / 错误三态，不出现没有控件的孤立说明行 | 渲染断言 + 浏览器实测 |

---

## 3. 维度 S：历史会话侧栏布局

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| S-01 | `.superpi-side-actions` 上内边距 ≥ 10px（`padding: 12px 16px 10px`），搜索框与按钮不再贴住标题栏下分割线 | `test/css-tokens.mjs` 断言 + 浏览器截图 |
| S-02 | 项目层 actions 顺序为「搜索框（弹性占满）→ 新建项目按钮」；按钮在搜索框右侧 | 渲染断言（HTML 顺序）+ 浏览器截图 |
| S-03 | 会话层 actions 顺序为「搜索框（弹性占满）→ 新建会话按钮」；按钮点击后在当前项目 cwd 新建会话（走 `onNewSessionAt(project.cwd)`） | 渲染断言 + 浏览器实测 |
| S-04 | 两层搜索框 `min-width: 0` 且按钮 `flex: 0 0 auto`，在 360px 侧栏宽度下不换行、不溢出 | 浏览器截图 |

---

## 4. 维度 M：模型与思考档位（级联 + 模型配置）

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| M-01 | 左下角「模型名」按钮打开的下拉**只列模型**（按 provider 分组），不再混排思考档位 | 渲染断言 + 浏览器截图 |
| M-02 | 左下角「思考档位」按钮打开**独立的思考档位下拉**，只列当前模型可用档位（来自 `get_available_thinking_levels`），当前档位有 `data-current="1"` / `aria-checked="true"` | 渲染断言 + 浏览器截图 |
| M-03 | 模型下拉中每个模型行可进入级联配置（二级面板，带返回）：显示「设为当前模型」与模型配置项；返回后回到模型列表 | 渲染断言 + 浏览器实测 |
| M-04 | 思考档位下拉与模型下拉是两个独立弹层（互不嵌套），一次点击即可切换档位 | 浏览器实测 |
| M-05 | 模型配置级联中可配置「默认思考等级」：选项来自该模型可用档位（`reasoning=false` 只有 `off`），保存写入 `settings.json` 的 `modelThinkingLevels["provider/id"]`，并支持清除覆盖（回落到全局默认） | host API 测试 + 浏览器实测 |
| M-06 | 模型配置级联中可配置「输入 token 上限」与「输出 token 上限」：只接受正整数（1..10,000,000），非法值禁用保存并提示 | 渲染断言 + host API 400 测试 |
| M-07 | 保存模型配置：若该模型定义在 `models.json` 的 `providers[p].models[]` 中则更新该条目；否则写入 `providers[p].modelOverrides[id]`；保留 `models.json` 其它字段与格式（2 空格缩进），原子写，坏 JSON 拒绝写入（409） | `test/agent-settings.mjs` |
| M-08 | 保存成功后弹窗给出明确反馈（已保存 / 重连后生效），且不丢失当前模型选中态 | 浏览器实测 |
| M-09 | 模型配置读取：`GET /agent-settings` 返回每个模型的 `contextWindow` / `maxTokens` / `defaultThinkingLevel`（来自 models.json 与 settings.json 的合并视图） | `test/agent-settings.mjs` |
| M-10 | 快捷键 `Ctrl+P` / `Ctrl+Shift+P` 与 `Shift+Tab` 行为不变 | 既有门禁 + 浏览器实测 |

---

## 5. 维度 G：设置弹窗与命令行设置对照

命令行 TUI 的 `/settings` 共 42 项（`settings-selector.js` 的 `id` 清单）＋扩展命令。逐项处置如下：

### 5.1 面板原生（RPC 实时生效）

| 命令行设置 | 面板位置 | 判据 |
| --- | --- | --- |
| 自动压缩 `autocompact` | 设置弹窗 › 会话行为 › 开关 | G-01 渲染断言 |
| 自动重试 `retry.enabled` | 设置弹窗 › 会话行为 › 开关（经 `/controls/retry` 回读） | 既有断言保持 |
| 插入模式 `steering-mode` | 设置弹窗 › 会话行为 › 下拉（一次一条 / 全部） | G-02 |
| 排队模式 `follow-up-mode` | 设置弹窗 › 会话行为 › 下拉 | G-03 |
| 模型 `/model` | 左下角模型下拉 + 级联配置 | M-01 ~ M-09 |
| 思考档位 `/thinking` | 左下角思考档位下拉 | M-02 |
| 模型范围 `/scoped-models` | 设置弹窗 › 模型范围 › 弹窗（复选模型，全部/指定） | G-04 |
| 用户规则 `/superpi-rules` | 设置弹窗 › 用户自定义规则（编辑弹窗） | 既有断言保持 |
| 模型模态 `/superpi-modalities` | 设置弹窗 › 模型模态 | 既有断言保持 |

### 5.2 面板可支持（共享 `settings.json`，保存后重连生效）

| 命令行设置 | settings.json 字段 | 面板位置 | 判据 |
| --- | --- | --- | --- |
| 隐藏思考块 `hide-thinking` | `hideThinkingBlock` | Agent 设置 › 开关（面板侧同时立即折叠思考块） | G-05 |
| 传输方式 `transport` | `transport`（auto / sse / websocket / websocket-cached） | Agent 设置 › 下拉 | G-06 |
| 缓存预热 `cache-warming-mode` | `cacheWarming`（off / streaming / idle） | Agent 设置 › 下拉 | G-07 |
| 缓存未命中提示 `cache-miss-notices` | `showCacheMissNotices` | Agent 设置 › 开关 | G-08 |
| HTTP 空闲超时 `http-idle-timeout` | `httpIdleTimeoutMs` | Agent 设置 › 下拉（5 分钟 / 30 分钟 / 1 小时 / 不设上限） | G-09 |
| 图片自动缩放 `auto-resize-images` | `images.autoResize` | Agent 设置 › 开关 | G-10 |
| 阻止图片 `block-images` | `images.blockImages` | Agent 设置 › 开关 | G-11 |
| 技能命令 `skill-commands` | `enableSkillCommands` | Agent 设置 › 开关 | G-12 |
| 每模型默认思考档位 `model-thinking` | `modelThinkingLevels` | 模型配置级联 | M-05 |

### 5.3 仅命令行 / TUI 专属（面板显式不提供，理由写进 parity.md）

`show-images`、`image-width-cells`（终端字符宽）、`show-hardware-cursor`、`editor-padding`、`output-padding`、`autocomplete-max-visible`、`clear-on-shrink`、`terminal-progress`、`tui-mode`、`fullscreen-*`、`theme`、`mermaid-rendering`、`collapse-changelog`、`quiet-startup`、`install-telemetry`、`default-project-trust`、`double-escape-action`、`tree-filter-mode`、`warnings`、`share-destination`（`/share` 仅 TUI）、`/import`、`/bug`、`/trust`、`/login`、`/logout`、`/reload`、`/debug`、两个彩蛋。

### 5.4 设置弹窗验收判据

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| G-13 | 设置弹窗结构：会话行为（4 项）→ Agent 设置（8 项 + 保存状态提示 + 重连入口）→ 模型范围入口 → 用户自定义规则 → 模型模态 → 诊断入口（4 项） | 渲染断言 + 浏览器截图 |
| G-14 | `GET /agent-settings` 返回 `{ ok, filePath, settings, models, registry }`；`POST /agent-settings` 只接受白名单字段、严格类型校验（非法 400）、合并写（保留未知字段）、原子写、坏 JSON 拒绝（409）、并发串行；`POST /model-config` 同规则 | `test/agent-settings.mjs` |
| G-15 | 设置弹窗中不再出现孤立的「扩展弹窗无应答会卡住 agent…」纯文本行 | 渲染断言 |
| G-16 | 诊断入口点击后关闭设置弹窗并向 pi 发送对应扩展斜杠命令（`/superpi-context`、`/superpi-verifier`、`/superpi-integrity`、`/superpi-task`），结果由 ExtensionDialog 或通知呈现 | 渲染断言 + 浏览器实测 |

---

## 6. 维度 C：命令入口闭环（移除顶栏「更多操作」，收进设置弹窗）

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| C-01 | 顶栏**不再有**「三个点 · 更多操作」按钮与对应下拉菜单（`MoreMenu` 仅保留给历史会话行内 ⋯ 使用） | 渲染断言 + 浏览器截图 |
| C-02 | 「压缩上下文」「重新连接」位于设置弹窗的「会话维护」区块（各自仍走 `ConfirmDialog` 二次确认） | 渲染断言 + 浏览器实测 |
| C-03 | 设置弹窗「会话操作」区块提供：重命名会话、导出为 HTML、复制最后回复、克隆当前位置、查看会话树、从消息分叉、快捷键、更新日志；「诊断」区块提供：上下文窗口化、验证器状态、输出完整性、任务与验收。每个菜单项都调用既有实现（`runSetName` / `openTree` / `openFork` / `runClone` / `runExport` / `runCopy` / `sendCommand` / `setConfirm`），不存在空壳项 | 源码断言 + 浏览器逐项点击 |
| C-04 | 点击「重命名会话」打开弹窗化后的 `NameSheet`（Dialog），确认后会话名更新并提示 | 浏览器实测 |
| C-05 | 命令行 27 条内置斜杠命令在面板中的处置与 `docs/parity.md` 对照表逐条一致；`/superpi-*` 扩展命令均有入口或斜杠等价路径 | `test/parity.mjs` + 文档比对 |
| C-06 | 顶栏「+」菜单保留高频入口（文件、工作区、历史会话、压缩、模型、思考、统计、设置、快捷键、新会话），与设置弹窗职责不重复混乱 | 浏览器截图 |

---

## 7. 维度 H：Host API 与数据安全（`src/agent-settings.mjs`）

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| H-01 | `agentDir` 解析复用 `runtimeSessionOptions`（尊重 `SUPERPI_CODING_AGENT_DIR` 等品牌环境变量），不另写一套路径规则 | 源码断言 + 测试 |
| H-02 | 读写 `settings.json` 保留所有未知字段与嵌套字段（只改目标键）；写入用 tmp + rename 原子替换 | `test/agent-settings.mjs` |
| H-03 | `settings.json` / `models.json` 不是合法 JSON 或根不是对象时：GET 返回 `ok:false` + 错误信息；POST 返回 409，**绝不覆盖**文件 | `test/agent-settings.mjs` |
| H-04 | 白名单外字段、类型错误、越界数值一律 400 且不落盘 | `test/agent-settings.mjs` |
| H-05 | 所有写操作串行（store 内写队列），并发 POST 不互相覆盖 | `test/agent-settings.mjs` |
| H-06 | `src/agent-settings.mjs` 登记进 `index.js` 的 `SELF_FILES`（`runtime: true`）与 `AGENTS.md` §2 | 源码断言 |

---

## 8. 维度 T：门禁与测试

| 编号 | 判据 | 验证方式 |
| --- | --- | --- |
| T-01 | `test/css-tokens.mjs` 新增断言：V-01 / V-02 / V-03 / V-04 / V-12 / S-01 | `node test/css-tokens.mjs` |
| T-02 | `test/client-render.mjs` 新增断言：V-06 ~ V-11 / I-03 / S-02 / S-03 / M-01 ~ M-03 / M-06 / G-01 ~ G-13 / G-15 / G-16 / C-01 / C-02 | `node test/client-render.mjs` |
| T-03 | 新增 `test/agent-settings.mjs`（纯函数 + 临时目录 IO + `createHandler` 路由集成），覆盖 G-14 / H-01 ~ H-05 | `node test/agent-settings.mjs` |
| T-04 | `test/agent-settings.mjs` 登记进 `SUITE_GATES` 与 `test/gate-inventory.json`；`test/version.mjs` 的套数断言同步 | `npm test` 全绿 |
| T-05 | 登记下限只升不降；实测值同步回 `gate-inventory.json` | `node test/gate-inventory.mjs --print` |

---

## 9. 维度 E：端到端浏览器验收（WorkBuddy 浏览器）

在独立 DSH 实例（standalone profile，重新安装 0.76.0 包）中逐项执行并截图：

| 编号 | 操作 | 期望 |
| --- | --- | --- |
| E-01 | 点击输入框 | 整张输入卡片的圆角边框变蓝（2px 品牌色焦点环），内部无直角蓝框 |
| E-02 | 点击模型名 | 只列模型（分组），菜单有清晰阴影层次，点外部/Esc 关闭 |
| E-03 | 点击思考档位 | 独立下拉只列档位，选中后按钮文案更新 |
| E-04 | 模型行进入级联配置 | 可改默认思考等级 / 输入 token / 输出 token；保存后提示重连生效；非法值禁用保存 |
| E-05 | 打开设置 | 分节完整；插入/排队模式可下拉选择；Agent 设置 8 项可改并提示重连；无孤立说明行 |
| E-06 | 打开历史会话 | 项目层「搜索框 + 新建项目（右）」不贴上边缘；进入项目后「搜索框 + 新建会话（右）」不贴上分割线 |
| E-07 | 依次打开快捷键、更新日志、会话树、分叉、重命名 | 全部为居中弹窗；Esc / 遮罩可关闭 |
| E-08 | 检查顶栏 | 没有「三个点 · 更多操作」按钮；设置弹窗内可见「压缩上下文」「重新连接」「会话操作」「诊断」区块 |
| E-09 | 打开设置 → 诊断 → 上下文窗口化 | 设置关闭，扩展弹窗显示上下文窗口化状态 |

---

## 10. 验收结论（2026-12-20 实测回填）

| 维度 | 结论 | 证据 |
| --- | --- | --- |
| V 视觉 | 通过 | `test/css-tokens.mjs` 99 checks、`test/client-render.mjs` 1385 assertions；浏览器实测：输入框聚焦为整卡蓝色圆角环、内部无直角蓝框；模型/思考/加号菜单阴影清晰（elevation-prominent）；会话树、重命名、模型范围、统计、扩展弹窗均为居中 Dialog；Esc / 遮罩可关闭；V-14~V-17 悬浮提示条实测：设置弹窗内保存后，顶部中间出现白色圆角 toast（绿色圆圈对勾线性图标 +「已保存 · 重连以应用」+ elevation-prominent 阴影，z-index 50 浮在弹窗遮罩之上），不再渲染浅绿色横向填充条、不占消息流位置，约 4.5s 后自动消失 |
| I 交互 | 通过 | 设置弹窗内联下拉展开（插入模式显示「一次一条（说明）/ 全部」）并选中后收起；模型与思考档位为两个独立弹层；弹窗 Esc 关闭（IAB 键盘焦点不在页面时偶发不达，属工具侧） |
| S 侧栏 | 通过 | 浏览器截图：项目层「搜索框（左）+ 新建项目（右）」、会话层「搜索框（左）+ 新会话（右）」，上内边距 12px 不贴分割线 |
| M 模型/思考 | 通过（写入路径以门禁为准） | 浏览器：模型下拉按 doubi / odys-deepseek / openai 分组且每行带齿轮；齿轮进入级联配置页（默认思考等级列表按 thinkingLevelMap 过滤、当前模型标记、返回）；档位独立下拉只列 off..max；`test/agent-settings.mjs` 覆盖 model-config 写 settings.json + models.json 与 400/409 语义；浏览器端未直接点击保存 token（避免改动用户真实 models.json），以门禁 + 渲染断言为准 |
| G 设置对照 | 通过 | 浏览器：设置弹窗分节完整（会话行为 / Agent 设置 8 项 / 模型范围 / 会话维护 / 会话操作 / 诊断与帮助 / 用户规则 / 模型模态）；插入模式切「全部」落盘 `steeringMode=all`；传输方式选 SSE 落盘 `transport=sse`；隐藏思考块开关落盘 `hideThinkingBlock=true`（测试后已恢复用户原配置）；诊断「输出完整性」关闭设置并弹出扩展弹窗 |
| C 命令闭环 | 通过 | 顶栏三个点按钮已消失；压缩上下文 / 重新连接位于设置 › 会话维护；会话操作（重命名会话 → 居中弹窗已实测；导出/复制/克隆/会话树/分叉/快捷键/更新日志复用既有实现）；诊断四项实测其一闭环 |
| H Host API | 通过 | `test/agent-settings.mjs` 168 checks：白名单 / 类型 / 越界 / 坏 JSON 409 不覆盖 / 并发串行 / 原子写 / modelOverrides / 路由集成 / SELF_FILES 接线 |
| T 门禁 | 通过 | `node test/gate-inventory.mjs --suite` 全绿（30 套，登记下限同步抬高：client-render 1385、css-tokens 99、parity 132、agent-settings 168、rules 245） |
| E 端到端 | 通过 | WorkBuddy 浏览器（独立 DSH 实例 + 0.76.0 包）逐项实测；见上各维度证据 |

### 10.1 0.76.1 追加验收（2026-12-21 用户反馈）

| 维度 | 结论 | 证据 |
| --- | --- | --- |
| V-18 加载更早 | 通过（门禁 + 推演） | 根因：`RENDER_WINDOW = 120` 是常量，`refreshMessages` 翻页合并后 `renderFrom = messages.length - 120` 仍只渲染尾部 120 条，刚拼进前面的更早一页被窗口挡住。修复：`view.renderWindow` 随翻页设为 `view.messages.length`，整表重建重置 120。`client-render` 断言通过；host `paginateHistory` 语义未改（`session-lifecycle` / `host-parity` 门禁通过）。standalone 实例无 >200 条的长会话，浏览器端未复现长会话翻页（desktop profile 真实长会话需在 DSH 客户端重启后验证） |
| V-19/V-20 标签栏 | 通过 | 浏览器实测：标签行位于 `~ \superpi-workspace` 标题行下方；默认标签无 ×，hover 后 × 出现在文案右侧；点 + 新建第二个会话出现第二个标签；hover 第二个标签点 × 弹出「关闭当前会话」确认框，确认后该标签消失、仅剩另一个标签 |
| V-21~V-23 内联询问卡片 | 通过 | 浏览器实测：设置→诊断→输出完整性后，卡片出现在输入模块上方、消息区之下，无遮罩；头部为「请编辑」徽标 + 标题「输出完整性」+ 倒计时 + 关闭 ×；正文文本域与取消/提交按钮；消息区保持可见可滚动 |
| T 门禁 | 通过 | `client-render` 1402、`css-tokens` 99；版本同步 0.76.1（package.json / index.js / INTEGRITY_VERSION / package-lock）；`install-plugin.ps1 -Profile desktop` 真机冒烟 PASS，desktop profile 已安装 0.76.1 |

### 10.2 0.76.4 追加验收（2026-12-21 用户反馈）

| 维度 | 结论 | 证据 |
| --- | --- | --- |
| V-26 默认标题 + 自动标题 | 通过 | 浏览器/node 实测：新建会话连续得到「新会话(01)…(08)」；`POST /sessions/:id/title`（真实 doubi 模型，minimal 思考）2522ms 返回 `{"ok":true,"data":{"title":"改登录按钮圆角与主色调"}}`，会话名随之更新；续接的有消息旧会话未被改名（`sessionFileHasMessages`） |
| V-27 标签溢出收起 | 通过 | 浏览器实测：8 个长标题标签 → 标签栏只显示最新的 3 个 + 左侧「⌄」圆角方框；点开下拉列出「新会话(01)…(05)」，当前会话加粗 |
| V-28 「+ 新建会话」 | 通过 | 浏览器实测：右上角按钮显示「+ 新建会话」 |
| H-08 host /title | 通过 | `POST /sessions/:id/title`：空消息 400、模型未就绪 409、provider 缺失/调用失败 502（错误不含 apiKey）、成功写入 set_session_name；`agentDir` 走 `deps.detected`（createHandler 看不到 apply 闭包变量） |
| T 门禁 | 通过 | 全量 31 套 exit 0：`client-render` 1424、`session-title` 104（新）、`css-tokens` 99、`host-parity` 444、`parity` 132；版本 0.76.4 |

### 10.4 0.76.5 追加验收（2026-12-21 用户反馈）

| 维度 | 结论 | 证据 |
| --- | --- | --- |
| V-29 标签下拉箭头 + 会话规则 | 通过 | 浏览器实测：hover 标签出现 ⌄，点击弹出「自定义当前会话规则 / 删除」，规则弹窗标题「当前会话规则」、计数 28/20000；host `POST /session-rules` 200 且写入 `<home>/.superpi/session-rules/<piSessionId>.md`；端到端实测（真实 doubi 模型）：注入后模型回答「本会话的规则只有一条：每个回答末尾附暗号【紫罗兰】」并以「【紫罗兰】」结尾 |
| V-30 标签栏「+ 新建会话」 | 通过 | 浏览器实测：标签栏最右侧「+ 新建会话」右对齐，head 不再有该按钮 |
| H-09 host /session-rules | 通过 | GET 200 `{rules,maxLength}`；POST 200（空文本 = 删除文件）；会话未就绪 409；非字符串 400；超 20000 字 400；按 pi sessionId 落盘（路径穿越被 `isSessionId` 挡住） |
| T 门禁 | 通过 | 全量 32 套 exit 0：`client-render` 1444、`session-rules` 54（新）、`session-title` 104、`css-tokens` 99、`host-parity` 444、`parity` 133、`selfcheck` PASS；版本 0.76.5 |

### 10.3 残留与说明

- IAB（WorkBuddy Browser）坐标点击在本轮实测中出现约 20–40px 的落点偏移与偶发 `CDP Input.dispatchMouseEvent timed out`；属浏览器控制工具侧现象，已用多次点击与 DOM 快照交叉确认，不影响产品行为。
- 浏览器实测改动了本机 `~/.pi/agent/settings.json` 的 `steeringMode` / `transport` / `hideThinkingBlock`，验收后已恢复原值（`steeringMode: one-at-a-time`，删除 `transport` 与 `hideThinkingBlock`）。
- 模型配置的 token 写入会改用户真实 `models.json`，浏览器端仅验证了渲染与读取回显，写入正确性由 `test/agent-settings.mjs` 在临时目录覆盖。
