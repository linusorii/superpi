# 摩擦报告

> 每次任务收尾记录「哪一步卡住、哪些上下文是废话、环境该怎么改」，把摩擦变成可执行的改进项。

## 落盘边界

- 原始记录只写本地会话私有区：`<home>/.superpi/friction.log.jsonl`（`SUPERPI_FRICTION` 可覆盖路径）。
- 原始记录**不自动写入仓库公共文档**，避免会话任务记忆与公共记忆混合。
- 经人工确认的改进项才晋升到 `docs/friction/` 或任务清单；晋升时写清证据与目标文件。

## 记录字段

每条记录包含：

- `goal`：本次任务目标；
- `stuck[]`：卡点，每项含 `summary` 与 `evidence`（工具、命令、路径、耗时或错误）；
- `contextWaste[]`：上下文废话，每项含 `summary` 与 `evidence`（来源与为什么无用）；
- `improvements[]`：环境改进，每项含 `summary` 与 `evidence`（要改的文档/脚本/门禁/提示词）。

`stuck`、`contextWaste`、`improvements` 至少一项非空；每项都必须有非空摘要与证据，禁止空泛描述。

## 使用

- 模型调用 `friction_report` 工具记录；
- 用户运行 `/superpi-friction` 查看记录数、分类计数、最近记录与待晋升改进项。

## 晋升规则

1. 先在本地汇总里确认问题重复出现或影响明确；
2. 由人确认后，把可执行改进写入 `docs/friction/YYYY-MM-DD.md` 或任务清单；
3. 能机器判定的改进应落成门禁，而不是只留在文档里。
