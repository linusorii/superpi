# 架构与模块地图

> 动手前先查地图，再查决策档案（ADR）；不要靠记忆猜模块归属。

## 文件

| 文件 | 用途 |
| --- | --- |
| `docs/architecture/module-map.json` | 机器可读模块地图：模块 id、层、路径、职责、公共入口、相关文档 |
| `docs/architecture/files.md` | 逐文件职责与设计细节（从 `AGENTS.md` §2 迁出） |
| `docs/adr/` | 架构决策档案：为什么这样设计、否决过什么、何时失效 |
| `docs/rules/single-door.md` | 单向门风险分级与审批边界 |

## 怎么查

1. 按任务关键词在 `module-map.json` 的 `responsibility` 与 `paths` 中定位模块；
2. 读对应模块的 `entrypoints` 与 `docs`；
3. 改动跨模块或涉及不可逆取舍时，先读相关 ADR；
4. 新增/调整模块或做出架构取舍后，更新地图并补 ADR。

## 维护规则

- `module-map.json` 只写「在哪、负责什么、入口是什么」，不复制实现细节。
- 每个源码文件必须被至少一个模块的 `paths` 匹配；新增源文件未登记时 `node test/architecture-docs.mjs` 会红。
- 每个模块的 `docs` 路径必须存在。
- ADR 使用 `docs/adr/NNNN-*.md`，必填状态、背景、决策、否决方案、后果、失效条件。
