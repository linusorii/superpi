# 架构决策档案（ADR）

> 记录「为什么这样设计、否决了什么方案、什么条件变化后要重算」。不是变更日志，也不是实现细节。

## 模板

```markdown
# NNNN 标题

## 状态
已采纳 | 已废弃 | 被 NNNN 取代

## 背景
当时的事实、约束与问题。

## 决策
选择了什么，以及为什么。

## 否决方案
考虑过但没选的方案，以及否决理由。

## 后果
带来的收益、成本与新的边界。

## 失效条件
什么变化之后这条决策需要重新评估。
```

## 索引

| 编号 | 决策 |
| --- | --- |
| [0001](0001-agents-road-sign-and-on-demand-docs.md) | AGENTS.md 路标化与按需文档 |
| [0002](0002-module-map-and-adr.md) | 模块地图与 ADR |
| [0003](0003-single-door-risk-model.md) | 单向门统一风险模型 |
| [0004](0004-secret-boundary-and-recovery-drill.md) | 密钥边界与配置恢复演练 |
| [0005](0005-friction-report-local-first.md) | 摩擦报告本地优先 |

新增决策时复制模板，编号递增，并同步本索引与 `docs/architecture/module-map.json` 的相关 `docs`。
