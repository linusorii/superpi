# 单向门：风险分级与审批边界

> 判据只有一句：**回滚代码/操作之后，已经产生的结果还能恢复吗？** 能 → 双向门；不能 → 单向门。

## 双向门（可回滚，默认放行）

- 工作区内的读、写、编辑与本地测试；
- 普通 `git commit`、普通 `git push`（非强推、非删远端）；
- `_scratch/`、系统临时目录内的清理与实验；
- 可重跑的构建、格式化、检查命令。

## 单向门（不可逆或高影响，必须人工确认）

- 强推/改写远端历史：`git push --force` / `--force-with-lease`、删远端分支或标签；
- 丢弃本地工作：`git reset --hard`、`git clean -fd`、`git branch -D`、`git stash drop/clear`；
- 发布与外部副作用：`npm publish`、`gh release create`、生产部署、外部付费/消息/生产数据库操作；
- 工作区外删除或受保护路径写入：`~/.pi`、`~/.superpi`、`~/.ssh`、系统目录、磁盘根；
- 敏感文件读取：`models.json`、`.credentials*`、`.env`、私钥等；
- 生产数据库破坏语句：`DROP TABLE/DATABASE`、无 `WHERE` 的 `DELETE`、`TRUNCATE`；
- 权限与系统级破坏命令：`sudo`、`chmod 777`、`shutdown`、`format`、`diskpart` 等。

## 执行边界

- 唯一执行点：`extensions/superpi-safety.ts` 的 `tool_call` 钩子调用 `extensions/superpi-safety.mjs` 的纯模型分类器。
- 有交互 UI：用 `ctx.ui.confirm` 请用户确认；用户拒绝则 `block: true` 并给出理由。
- 无交互 UI：默认阻止并说明原因，不静默放行。
- 审计：写入 `<home>/.superpi/safety.log.jsonl`，滚动 240 行，内容经 `redactSecrets()` 脱敏。
- 分类基于作用域、目标路径、命令语义与临时目录识别，不依赖单一裸字符串黑名单；测试仓库、临时目录、合法修复脚本必须放行。
- 面板与命令行共用同一扩展，两端行为一致；状态与最近记录由 `/superpi-safety` 查看。

## 不做的事

- 不照搬计费扣款/删表/跨盘生产灾备等与 SuperPi 无关的业务条目；
- 不对所有命令一刀切确认（会把测试和修复一起卡死）；
- 不提供绕过开关；若 pi 将来提供原生权限机制，再评估收敛到上游。
