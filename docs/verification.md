# 验证命令

> 从 `AGENTS.md` §7 迁出（0.80.0）。提交前最低门槛是 `npm test`；碰协议、UI、运行时解析必须再跑 `npm run test:all` 或 `standalone-verify.ps1`。

故意制造错误来验证测试时，把变异和验收命令交给 `verify` 的 `snapshot` 模式。测试退出码和截止时间都要保留。任务收尾使用 `task_progress` 核对目标及验收证据。

```powershell
npm test                                        # 按依赖顺序运行离线门禁，每套执行一次
                                                # preflight（依赖前置断言，缺 pi/react 直接红）
                                                # → agent-docs → architecture-docs → safety → config-recovery → friction
                                                # → selfcheck → client-render → css-tokens → runtime-resolve → config-hot
                                                # → host-parity → agent-settings → session-title → session-rules
                                                # → session-projects → session-lifecycle → timeout → rules
                                                # → context-guard → context-borrowings → model-capabilities → runaway-guard
                                                # → modalities → turn-verdict → text-integrity → delivery
                                                # → verifier → reliability → engineering-bench
                                                # → parity → tui-editor → tui-chrome → tui-identity
                                                # → brand-pi-runtime → restart-lib → github-sync → version
                                                # → 汇总各套当次执行的规模
                                                #
                                                # 各套的 check 数不写在这里：唯一真源是
                                                # test/gate-inventory.json（实测低于登记值即红）。
                                                # 看当前真实规模：node test/gate-inventory.mjs --list
                                                # 耗时大头：github-sync（真 git 跑完整同步）、
                                                # restart-lib（起 pwsh 7 + 5.1 各跑一遍）
npm run test:all                                # 全量离线门禁，加真实模型冒烟和图片写入验证
npm run test:preflight                          # 只做依赖探测（缺什么、怎么装）
npm run check:carriers                          # 巡检本机已配置的个人技能、工具和记忆
npm run test:inventory                          # 只做门禁规模对账（--print 打印实测值）
npm run test:lifecycle                          # 只跑会话池生命周期门禁
npm run test:rules                              # 只跑用户自定义规则门禁（含真 .ts 扩展层）
npm run test:verdict                            # 只跑回合判据门禁（异常形态 + 真渲染）
npm run test:delivery                           # 真 Pi SDK：隔离验证、证据、恢复与模型输入
npm run test:reliability                        # 真 Pi RPC + 本地流式故障场景
npm run test:engineering                        # 工程评分与对照运行；离线验证同一起点、完成事件和进程时限
node test/engineering-sandbox.mjs probe          # 用本地 Linux Docker 实测 Pi 项目读写、Shell 与子进程边界
node test/engineering-sandbox.mjs grade durable-jobs <workspace> # 无网容器对只读工作快照独立评分
npm run test:integrity                          # 只跑写入闸门禁（含 pi 真 ExtensionRunner 跑 block 链路）
npm run test:integrity-e2e                      # 真机端到端：真模型写坏字节 → 闸必须拦住（需联网 + 模型账号，不在 npm test 里）
npm run test:tui                                # 只跑输入框扩展门禁（jiti 加载真 .ts + pi 真 CustomEditor + 真按键序列）
npm run superpi:editor                               # 把 extensions/superpi-editor.ts 装进 pi（<piAgentDir>/extensions/）
npm run superpi:editor:status                        # 只读：源/目标/内容是否一致/pi 版本
npm run superpi:editor:remove                        # 卸掉，pi 下次启动恢复原始输入框
npm run test:github                             # 只跑线上同步门禁（临时裸仓库，不联网、不碰 origin）
npm run sync                                    # 把本地提交同步到 GitHub（0 已同步 / 2 离线待补推 / 3 要人处理）
npm run sync -- --status                        # 本地 vs 线上差多少提交、钩子装没装
npm run hooks                                   # 装 post-commit：每次 commit 后台自动试推一次
npm run test:fresh                              # 全新机器：无运行时 → missing → 一键安装 → 能开会话（需网络）
pwsh -NoProfile -File tools\standalone-verify.ps1   # 全新 DSH_HOME 自证（装 tarball、起独立端口、跑一轮、清理）
pwsh -NoProfile -File install-plugin.ps1 -Profile desktop   # 装进 desktop profile（含 rollback 脚本）
```

`npm test` 是提交前的最低门槛；碰了协议、UI、运行时解析的改动必须再跑 `test:all` 或 `standalone-verify.ps1`。`test/client-render.mjs` 需要 `react`/`react-dom`，本仓库刻意不带 `node_modules`，它从同级 `pi-main/node_modules` 借；借不到时不再 SKIP 退出 0，而是由 preflight 依赖前置断言直接报红。

`test/fixtures/` 放两类「不能在门禁里自造」的东西：`fake-pi-rpc.mjs`（pi RPC 协议替身，`FAKE_PI_MODE=dialog|silent` 让超时语义可以在毫秒级被实测，`test/timeout.mjs` 用它）与 `pi-ext-ui-probe.ts`（真扩展，**只能靠真人点击验证**——扩展 UI 的九个 method 没有替身能覆盖「用户到底点了没」。用法写在文件头：复制到 `%USERPROFILE%\.pi\agent\extensions\`、重启 pi 会话、依次跑 `/dsh-ui-probe` 与 `/dsh-ui-notify`、验完删除）。
