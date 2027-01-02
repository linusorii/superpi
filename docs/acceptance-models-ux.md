# 面板 / 命令行验收：模型全参数配置与 Skills 分组（0.77.0）

| 项 | 值 |
| --- | --- |
| 文档版本 | 1.0 |
| 目标版本 | 0.77.0 |
| 用户请求 | 面板可修改全部模型参数（含 API Key）；命令行设置合理位置提供同等能力；设置里的 skill 收进 Skills 组，不再逐条扁平放进设置列表项 |
| 唯一真相 | `extensions/superpi-models.mjs`（字段定义 / 校验 / 合并 / store / 路径）、`<agentDir>/models.json`、`<agentDir>/settings.json` |
| 适用文件 | `extensions/superpi-models.mjs`、`extensions/superpi-models.ts`、`extensions/superpi-skills.ts`、`extensions/superpi-editor.ts`、`src/agent-settings.mjs`、`index.js`、`client.js`、`src/runtime-extensions.mjs` |

每条判据都可机器验证（门禁断言 / HTTP 响应 / 真实文件内容）或可由浏览器实测，不接受「看起来可用」。

## 1. 字段覆盖（所有模型参数，含 API Key）

| 编号 | 判据 | 验证 |
| --- | --- | --- |
| F-01 | Provider 字段定义覆盖 `name` `baseUrl` `api` `apiKey` `oauth` `authHeader` `headers` `compat`，`apiKey` 可读写、支持 `$ENV` / `!command` 文本 | `test/agent-settings.mjs` H / `test/client-render.mjs` M-11 |
| F-02 | 模型字段定义覆盖 `id` `name` `api` `baseUrl` `reasoning` `thinkingLevelMap` `input` `inputLimits` `cost` `promptCache` `contextWindow` `maxTokens` `samplingParams` `samplingParamsByThinkingLevel` `headers` `compat` | `test/agent-settings.mjs` H |
| F-03 | `modelOverrides` 支持除 `id` / `api` / `baseUrl` 外的全部模型字段；`cost` 允许部分费率；拒绝 `api` / `baseUrl` | `test/agent-settings.mjs` H / I |
| F-04 | 类型校验：未知字段、空字符串（删除必须用 `null`）、非法模态、非法 `thinkingLevelMap` 键/值、token 越界/小数、`cost` 缺费率/负数、`inputLimits` 越界、`promptCache` 负数、`samplingParamsByThinkingLevel` 非法键、`headers` 非字符串值全部 400 拒绝 | `test/agent-settings.mjs` H |
| F-05 | 只改目标键：保留 `$schema`、顶层未知字段、Provider 未知字段、模型未知字段；原子写（2 空格缩进 + 结尾换行，无 tmp 残留）；坏 JSON 绝不覆盖（读 `ok:false`，写 409） | `test/agent-settings.mjs` H / I |
| F-06 | 串行写队列：并发保存不互相覆盖（host 与 TUI store 各自验证） | `test/agent-settings.mjs` H |
| F-07 | 字段定义只有一处：host `GET /models-config` 下发 `registry.providerFields` / `modelFields` / `overrideFields`，面板表单由它驱动；命令行 `/superpi-models` 同样从 `extensions/superpi-models.mjs` 读 | `test/agent-settings.mjs` H/I + `test/client-render.mjs` M-11/M-13 |

## 2. Host HTTP 面

| 编号 | 判据 | 验证 |
| --- | --- | --- |
| H-01 | `GET /models-config` 返回 `{ ok, filePath, providers, registry }`；Provider 视图含真实 `apiKey`（供编辑）、`models`、`modelOverrides`；坏文件返回 200 + `ok:false` | `test/agent-settings.mjs` I |
| H-02 | `POST /models-config/provider` 新建 / 更新 / 重命名 / 删除 Provider（`action:'delete'`）；支持全部 Provider 字段含 `apiKey`、`headers`、`compat`、`authHeader`、`oauth` | 同上 |
| H-03 | `POST /models-config/model` 新建 / 更新 / 删除模型与覆盖项（`mode` = `model` / `override` / `auto`）；全字段落盘并回显；空覆盖项 400；Provider 不存在 400；`action:'delete'` 删除 | 同上 |
| H-04 | 非 JSON 415、非法字段 400、坏文件 409 且文件字节不变；`action` 不会泄漏进校验白名单 | 同上 |
| H-05 | 旧 `POST /model-config`（默认思考等级 / token 上限）保持兼容 | `test/agent-settings.mjs` C/E/F |
| H-06 | 路由与 `SELF_FILES` / `EXTENSION_FILES` 登记齐全 | `test/agent-settings.mjs` G |

## 3. 面板（DSH 侧栏）

| 编号 | 判据 | 验证 |
| --- | --- | --- |
| P-01 | 设置弹窗有独立「模型与 Provider」分节：显示 `{p} 个 Provider / {m} 个模型` 摘要与「管理 Provider 与模型」按钮 | `test/client-render.mjs` M-12 |
| P-02 | `ModelsManagerDialog` 是居中弹窗：列出每个 Provider（名称、baseUrl、api、API Key 已设置/未设置）、模型列表、覆盖项列表；提供新建 Provider、编辑 Provider（含删除）、新建模型、新建覆盖项、编辑/删除模型、编辑/清除覆盖项 | `test/client-render.mjs` M-13 + 源码分支 |
| P-03 | 运行时 Provider 但 models.json 中暂无配置时也显示卡片，可点「新建 Provider」写入 models.json | `test/client-render.mjs` M-13 |
| P-04 | 模型下拉齿轮进入的 `ModelConfigPane` 包含：设为当前模型、默认思考等级、Provider 全参数表单、模型全参数表单（按 `modelOverrides` / `models[]` 自动选择）；API Key 输入框默认 `type="password"` 并有显示/隐藏切换 | `test/client-render.mjs` M-03/M-05/M-11 |
| P-05 | 动态表单按字段类型渲染：string / secret / number / boolean / enum / text-list / JSON textarea；JSON 非法与数字非法有内联错误，必填 ID 为空不提交；保存中禁用按钮；成功/失败有反馈 | `test/client-render.mjs` M-11 + 源码断言 |
| P-06 | 保存后调用 `GET/POST /models-config` 同源刷新，并刷新 Agent 设置视图；提示「已保存 · 重连后生效」 | 源码 + 浏览器实测 |
| P-07 | 面板 API 客户端有 `modelsConfig` / `saveModelProvider` / `saveModelEntry` 三个方法；抽屉 `models` 从设置弹窗进入，关闭回到设置弹窗 | `test/client-render.mjs` M-13 + 源码断言 |

## 4. 命令行（SuperPi TUI）

| 编号 | 判据 | 验证 |
| --- | --- | --- |
| T-01 | `/superpi-models` 已注册并被真实 pi 扩展加载器加载无错误 | `test/tui-editor.mjs` 安装面 / 0.77.0 段 |
| T-02 | 主菜单可新建 Provider、选择 Provider、完成；新建 Provider 后可编辑全部 Provider 字段（含 API Key / baseUrl / api / oauth / authHeader / headers / compat）与重命名 Provider ID | `test/tui-editor.mjs` 场景 A/C |
| T-03 | Provider 菜单可新建模型（`models[]` 或 `modelOverrides`）、编辑模型全字段、删除模型（二次确认）、编辑/清除覆盖项、删除 Provider（二次确认） | `test/tui-editor.mjs` 场景 B/C |
| T-04 | 列表里的 API Key 只显示脱敏值（`maskApiKey`），通知里不泄露完整 key；进入编辑框才带原值 | `test/tui-editor.mjs` 纯函数 + 场景 A 通知断言 |
| T-05 | 编辑字段时：boolean / enum 用选择菜单，其余用预填编辑器；空输入 = 删除字段（`null`）；数字/JSON 非法给出错误且不落盘 | `test/tui-editor.mjs` 纯函数断言 |
| T-06 | 非交互模式（print / json）不假装交互，明确报告 `models.json` 路径与脱敏摘要；坏 JSON 明确 error 且不覆盖文件 | `test/tui-editor.mjs` 场景 D + 坏 JSON 段 |
| T-07 | footer `settings` 菜单按 `SETTINGS_GROUPS` 渲染 `模型` / `Skills` / `其它` 组标题，组标题不参与选中；`模型` 组第一项为 `models` → `/superpi-models`；`Skills` 组为 `skills` → `/superpi-skills`；所有命令都有真实来源（pi 命令去 pi 源码对账，SuperPi 命令由对应 `.ts` 注册） | `test/tui-editor.mjs` ⑤b / ⑧ + `test/parity.mjs` |
| T-08 | `/superpi-skills` 只收集 `source === 'skill'` 的命令（去掉 `skill:` 前缀）；切换 `enableSkillCommands` 写入 `settings.json` 并保留未知字段；坏 JSON 拒绝覆盖；非交互模式报告路径与技能清单 | `test/tui-editor.mjs` Skills 段 |
| T-09 | `superpi-models.ts` / `superpi-skills.ts` 只依赖 node 内建与同目录 `.mjs`，不 import `@earendil-works/*`，异常不外抛 | 源码 + 真实加载器零错误 |

## 5. Skills 分组

| 编号 | 判据 | 验证 |
| --- | --- | --- |
| S-01 | 面板设置弹窗新增独立 **Skills** 组：包含 `技能命令（/skill:name）` 开关、已加载技能数量与 `/skill:name — 描述` 清单（来自 `get_commands` 的 `source:'skill'` 条目） | `test/client-render.mjs` G-17 |
| S-02 | `技能命令` 不再出现在 Agent 设置扁平列表（`AgentSettingsSection` 渲染不含该开关） | `test/client-render.mjs` G-17 |
| S-03 | 命令行 settings 菜单把 `skills` 收进 `Skills` 组标题下，而不是扁平堆在设置列表项里 | `test/tui-editor.mjs` ⑤b |
| S-04 | 两端 Skills 开关读写同一份 `settings.json` 的 `enableSkillCommands`，保留未知字段，坏文件不覆盖 | `test/agent-settings.mjs` H + `test/tui-editor.mjs` Skills 段 |

## 6. 生效语义

- `models.json` 修改（含 API Key / baseUrl / 模型参数）在 pi 子进程启动时读入：面板点「设置 → 会话维护 → 重新连接」，命令行窗口重开或 `/reload` 后生效；UI 明确提示「重连后生效」。
- `enableSkillCommands` 修改写入 `settings.json`：面板/命令行重连或新会话后生效（命令行 `/superpi-skills` 与面板 Skills 组提示「重载 / 新会话后生效」）。
- 本版本不触碰任何 pi 运行时文件，全部通过官方扩展点（`pi.registerCommand` / `ctx.ui` / `pi.getCommands`）与共享配置文件实现。
