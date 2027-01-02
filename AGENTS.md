# AGENTS.md — SuperPi

给接手这个仓库的 AI。先读这一页路标；需要细节时按索引读对应文档，不要把所有历史一次性塞进上下文。

## 1. 这是什么

DSH（DeepSeek Runtime）插件：把 pi 编码 agent 装进 DSH 的侧栏面板。它不重写 pi，只做一层薄适配——host 拉起真正的 `pi --mode rpc` 子进程，面板通过 pi 官方 JSONL RPC 协议跟它对话。

必须记住的架构事实：**同一个 pi 1.5.2、同一个 agent loop，两个平级前端**——命令行 TUI 与 SuperPi 面板。不是父子，不是主从。任何能力要么两端都有，要么两端都明确没有。

## 2. 不可协商约束

- **100% 对齐**：两端能力差异必须显式登记在 `docs/parity.md`，目标零缺口；新增能力必须同步另一端。机器保障：`test/parity.mjs`、`test/host-parity.mjs`、`test/timeout.mjs`、`test/tui-editor.mjs`。
- **门禁规模唯一真源**：`test/gate-inventory.json`。实测低于登记值即红；不许删测试、改断言或跳过缺依赖。完整规则见 `docs/verification.md`。
- **禁止给 pi 打补丁**：只能走官方扩展点（`pi.on()` / `registerTool` / `registerCommand` / `ctx.ui.*`）或记为显式缺口。唯一例外是 `piConfig.name` 品牌配置（`configDir` 必须保持 `.pi`）。
- **禁止任何让产品变差的改动**：能力降级、指标造假、静默失效、假绿、补丁式修补、兜底掩盖都属于不合格。对照 `docs/anti-product-patterns.md`，完整清单见 `docs/rules/prohibitions.md`。
- **坏字节不许落盘**：写入闸在 `extensions/superpi-text-integrity.ts`；坏字符只能用转义表达，不能原样写入。发现输出里的畸形工具标记必须重发正确调用。
- **禁止用 `/tmp` 在工具之间传文件**：一次性产物落 `_scratch/`，用完即删；跨工具只用同一绝对路径。
- **禁止用 heredoc / `sed -i` / python 三引号写含反斜杠的代码**：用 `write` 工具落盘，改完立刻 `node --check` 或门禁验语法。
- **禁止在本会话里跑 `tools/restart-dsh.ps1`**：会关掉当前 DSH 窗口；交给用户手动执行。重启必须走 `Get-LaunchSpec` + `ProcessStartInfo`。
- **禁止硬编码本机绝对路径**：pi 与 node 走 `src/pi-runtime.mjs` 解析链。
- **禁止静态 import `@deepseek-ai/*`**：会让插件 fiber 永久 pending；唯一例外是 `@deepseek-ai/schemastery` 动态 `import()` + 兜底。
- **禁止在 profile 里用 `npm install` 或手工塞 `node_modules`**：安装只走 `install-plugin.ps1` 或 `pnpm add file:`。
- **禁止 `git push --force` / `--force-with-lease`**：线上分叉交给 `rejected`，不许改写历史。完整同步规则见 `docs/github-sync.md`。
- **单向门**：不可逆操作（强推/删远端、发布、删工作区外文件、改全局凭据/配置、外部付费或生产数据库操作）必须人工确认并留审计；由 `extensions/superpi-safety.ts` 在 `tool_call` 统一卡点。判据见 `docs/rules/single-door.md`。
- **密钥边界**：API Key、Token、私钥不得进入模型上下文、日志、会话记录或诊断输出；敏感文件读取走确认，配置恢复演练见 `docs/adr/0004-secret-boundary-and-recovery-drill.md`。
- **改代码必须升 `package.json` 版本**：同步 `package-lock.json`、`index.js` 的 `CONTRACT_VERSION`、`extensions/superpi-text-integrity.ts` 的 `INTEGRITY_VERSION` 等版本副本；提交后跑 `npm run sync` 同步线上。

## 3. 架构与决策路标

- 模块地图（机器可读）：[docs/architecture/module-map.json](docs/architecture/module-map.json)
- 文件职责详表：[docs/architecture/files.md](docs/architecture/files.md)
- 架构说明与使用方式：[docs/architecture/README.md](docs/architecture/README.md)
- 决策档案（ADR）：[docs/adr/README.md](docs/adr/README.md)，新决策按 `docs/adr/NNNN-*.md` 记录
- 两端能力账本：[docs/parity.md](docs/parity.md)；刻意不建的能力见该文档的「0.1 刻意不建的能力账本」
- 上游已知缺陷：[docs/known-issues.md](docs/known-issues.md)
- 历史演进（归档）：[docs/history/0.4.0-0.10.0.md](docs/history/0.4.0-0.10.0.md)

动手前先查模块地图与 ADR，优先复用已有实现；新增或调整模块、做出架构取舍时必须更新地图与 ADR。

## 4. 新增一个能力的固定流程

1. **登记契约**：改 `src/rpc-contract.mjs`；权威上游是 pi 的 `rpc-types.ts`。
2. **host 可达**：通常走 `POST /sessions/:id/command`；需要新 HTTP 面才改 `createHandler`，并判断 `SELF_FILES` 的 `runtime` 标记。
3. **客户端接 UI**：`client.js` 的 `api`、`applyRecord`、控件与中英文词条；两端行为一致。
4. **更新账本**：改 `docs/parity.md` 与 `docs/architecture/module-map.json` / ADR。
5. **跑门禁**：`npm test` 全绿；新增门禁登记到 `test/gate-inventory.json` 与 `test/gate-inventory.mjs` 的 `SUITE_GATES`。
6. **新文件三处登记**：`SELF_FILES`、`EXTENSION_FILES`（仅 `extensions/`）、`npm test` 流水线；复制清单由 `src/runtime-files.mjs` 自动发现。
7. **新依赖进 preflight**：禁止缺依赖时 `SKIP + exit 0`；必须显式 `[可选]` 并给理由。
8. **提交与同步**：升版本，`git add` 实际改动，提交本地；有网执行 `npm run sync`，连不上网就只提交本地（退出码 2），下次自动补推。

## 5. 验证与交付

```powershell
npm test                 # 提交前最低门槛：全量离线门禁 + 规模对账
npm run test:all         # 全量离线门禁 + 真实模型冒烟/图片写入验证
npm run test:preflight   # 依赖探测
```

碰协议、UI、运行时解析的改动必须再跑 `test:all` 或 `tools/standalone-verify.ps1`。故意制造错误验证测试时用 `verify` 的 `snapshot` 模式。完整命令、各门禁职责与限制见 `docs/verification.md`。

## 6. 任务收尾

- 使用 `task_progress` 核对目标与验收证据；有独立审查要求时先处理阻塞项。
- 收尾时用 `friction_report` 记录本次开发的卡点、上下文废话与改进建议（原始记录只落本地会话私有区；未经确认不写入公共文档）。说明见 `docs/friction/README.md`。
- 保持代码库干净：临时产物落 `_scratch/` 或 `_archive/`，不把一次性探针、截图、日志提交入库。

## 7. 文档索引

| 文档 | 用途 |
| --- | --- |
| [docs/architecture/module-map.json](docs/architecture/module-map.json) | 模块地图（机器可读，门禁校验覆盖与路径） |
| [docs/architecture/files.md](docs/architecture/files.md) | 文件职责详表与设计细节 |
| [docs/architecture/README.md](docs/architecture/README.md) | 如何查地图、如何维护 |
| [docs/adr/README.md](docs/adr/README.md) | 决策档案模板与索引 |
| [docs/rules/prohibitions.md](docs/rules/prohibitions.md) | 禁止项完整清单与事故取证 |
| [docs/rules/single-door.md](docs/rules/single-door.md) | 单向门风险分级与审批边界 |
| [docs/anti-product-patterns.md](docs/anti-product-patterns.md) | 反产品模式评审清单 |
| [docs/parity.md](docs/parity.md) | 两端能力对齐账本 |
| [docs/verification.md](docs/verification.md) | 验证命令与门禁说明 |
| [docs/github-sync.md](docs/github-sync.md) | 线上同步规则与故障分类 |
| [docs/known-issues.md](docs/known-issues.md) | 上游已知缺陷 |
| [docs/history/0.4.0-0.10.0.md](docs/history/0.4.0-0.10.0.md) | 历史演进归档 |
| [docs/friction/README.md](docs/friction/README.md) | 摩擦报告字段、落盘与晋升规则 |
