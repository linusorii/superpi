# 工程闭环吸纳验收标准（0.80.0 – 0.83.0）

> 来源：Kent C. Dodds「AI 安全合代码的 5 招工程闭环」笔记（`notes/ai-engineering-playbook.html`）。
> 本文件先于实现，定义每一项可机械复核的判据；未验证不等于通过。

## 0. 边界

- 不照搬「AGENTS.md 限 21 行」：本仓库需要常驻不可协商约束，改为「路标预算 + 文档索引 + 关键锚点门禁」。
- 不照搬计费/删表/跨盘生产灾备：只抽象为 SuperPi 真正会遇到的不可逆操作与配置恢复。
- 不引入自动改代码/夜间自动 PR：摩擦报告先做本地记录、汇总与人工确认晋升。
- 不新增第三方依赖；模块地图使用 JSON，避免 YAML 解析器依赖。

## 1. 路标化（P0，0.80.0）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P0-1 | 主文件预算 | `AGENTS.md` 行数 ≤ 160，字节数 ≤ 24000；详细历史与事故取证不回流主文件 |
| P0-2 | 文档索引 | `AGENTS.md` 中每个本地 Markdown 链接目标存在；必须链接模块地图、ADR、禁止项、验证命令、单向门、摩擦报告、能力账本 |
| P0-3 | 关键约束锚点 | `AGENTS.md` 必须保留：100% 对齐、门禁规模唯一真源、禁止给 pi 打补丁、坏字节不许落盘、禁止用 `/tmp` 跨工具传文件、禁止在本会话运行 `restart-dsh.ps1`、禁止 `git push --force`、单向门、密钥边界、版本同步；对应详细文档必须存在且包含完整内容 |
| P0-4 | 内容迁移 | 原 §2 文件职责、§5 禁止项、§6 已知缺陷、§7 验证命令、§8 历史演进、§9 线上同步已迁入 `docs/` 对应文件；原关键段落抽样逐字存在 |
| P0-5 | 机器门禁 | `node test/agent-docs.mjs` 输出唯一一行 `PASS (N checks)` 并进入 `npm test`；删掉任一锚点或链接必须红 |

## 2. 模块地图与决策档案（P1，0.80.0）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P1-1 | 模块地图结构 | `docs/architecture/module-map.json` 为合法 JSON，含 version、modules；每项含唯一 id、paths、layer、responsibility、entrypoints、docs |
| P1-2 | 覆盖完整 | `index.js`、`client.js`、`src/*.mjs`、`extensions/*.mjs`、`extensions/*.ts`、`tools/*.mjs`、`test/*.mjs`、`test/fixtures/*` 每个文件至少被一个模块匹配；地图中每个路径模式至少命中一个文件 |
| P1-3 | 引用有效 | 每个模块的 docs 路径存在；地图引用的文件存在 |
| P1-4 | ADR | `docs/adr/NNNN-*.md` 文件名唯一、四位编号；每份含 `## 状态`、`## 背景`、`## 决策`、`## 否决方案`、`## 后果`、`## 失效条件` 且内容非空 |
| P1-5 | 流程接入 | `AGENTS.md` 新增能力流程包含更新模块地图与 ADR；架构门禁 `node test/architecture-docs.mjs` 进入 `npm test` |
| P1-6 | 反漂移 | 新增一个未登记的源文件时门禁必须红（门禁自验变异） |

## 3. 单向门与密钥边界（P2，0.81.0）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P2-1 | 纯模型 | `extensions/superpi-safety.mjs` 导出 `classifyToolCall` / `redactSecrets`；分类结果为 `allow` / `confirm`；返回 category、reason、details |
| P2-2 | 可回滚放行 | 工作区内读写/编辑、本地测试、普通 `git commit`、普通 `git push`（非强推）、临时目录清理放行 |
| P2-3 | 单向门确认 | 强推/删远端、`reset --hard`/`clean -fd`/`branch -D`、发布、工作区外或受保护路径删除、写全局凭据/配置、敏感文件读取、生产数据库破坏语句、权限/系统级破坏命令 → `confirm` |
| P2-4 | 扩展接线 | `extensions/superpi-safety.ts` 在 `tool_call` 单一执行点调用纯模型；有 UI 时 `ctx.ui.confirm`，拒绝则 `block: true` 并给理由；无 UI 时默认阻止并给理由；审计日志写入 `<home>/.superpi/safety.log.jsonl`，滚 240 行，不含密钥 |
| P2-5 | 密钥脱敏 | `redactSecrets` 覆盖 API Key、Bearer、私钥块、`.env` 赋值、URL 凭据；安全日志与拒绝理由必须脱敏 |
| P2-6 | 双端与安装 | 扩展在 `EXTENSION_FILES` 与 `SELF_FILES` 登记；非 TUI-only，面板与命令行都生效；`/superpi-safety` 可查看状态与最近记录 |
| P2-7 | 门禁 | `node test/safety.mjs` 覆盖纯模型分类表、误伤放行、脱敏、扩展接线、日志滚动、命令；进入 `npm test` |

## 4. 配置恢复演练（P3，0.82.0）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P3-1 | 备份 | `src/config-recovery.mjs` 的 `createConfigBackup` 备份 `<home>/.superpi/*.json`（rules/ui-prefs/context-guard/modalities）与 `<agentDir>/settings.json`、`models.json`（存在才备份），写 manifest（版本、文件列表、sha256、字节数） |
| P3-2 | 恢复 | `restoreConfigBackup` 校验 manifest 与每个文件 sha256 后原子恢复到目标目录；哈希不匹配、缺文件、坏 JSON 时失败且不写目标 |
| P3-3 | 演练 | `runRecoveryDrill` 在临时目录完成「建备份 → 恢复到新目录 → 逐字节/校验和比对 → JSON 可解析」，返回逐文件结果；不改真实用户配置 |
| P3-4 | 工具 | `tools/config-recovery.mjs` 支持 `--drill`、`--backup <dir>`、`--restore <dir> --target <dir>`、`--status`；异常退出码非 0 |
| P3-5 | 门禁 | `node test/config-recovery.mjs` 覆盖正常恢复、哈希篡改、缺文件、坏 JSON、目标不被污染、真实演练；进入 `npm test` |

## 5. 摩擦报告（P4，0.83.0）

| 编号 | 项 | 判据 |
| --- | --- | --- |
| P4-1 | 纯模型 | `extensions/superpi-friction.mjs` 导出字段校验、归一化、追加/读取/滚动、汇总函数；每条记录含 goal 与 stuck/contextWaste/improvements 中至少一项；每项必须带 summary 与 evidence |
| P4-2 | 落盘边界 | 原始记录写本地 `<home>/.superpi/friction.log.jsonl`（`SUPERPI_FRICTION` 可覆盖），不自动写入仓库公共文档；公共晋升规则见 `docs/friction/README.md` |
| P4-3 | 扩展 | `extensions/superpi-friction.ts` 注册 `friction_report` 工具与 `/superpi-friction` 命令；工具返回落盘路径与摘要；命令只读汇总；任何异常不影响主对话 |
| P4-4 | 汇总 | 汇总输出记录数、卡点/上下文废话/改进项计数、最近记录与待晋升改进项；无记录时明确说明 |
| P4-5 | 门禁 | `node test/friction.mjs` 覆盖校验、追加、滚动、汇总、扩展接线、命令、坏文件容错；进入 `npm test` |

## 6. 总体验收步骤

| 编号 | 步骤 | 通过判据 |
| --- | --- | --- |
| E2E-1 | `node test/agent-docs.mjs` | 输出 `PASS (N checks)` |
| E2E-2 | `node test/architecture-docs.mjs` | 输出 `PASS (N checks)` |
| E2E-3 | `node test/safety.mjs` | 输出 `PASS (N checks)` |
| E2E-4 | `node test/config-recovery.mjs` | 输出 `PASS (N checks)` |
| E2E-5 | `node test/friction.mjs` | 输出 `PASS (N checks)` |
| E2E-6 | `npm test` | 全部门禁通过，门禁规模不低于 `test/gate-inventory.json` 登记值；版本四处一致 |
| E2E-7 | 独立审查 | 覆盖全部改动且无阻塞项 |
