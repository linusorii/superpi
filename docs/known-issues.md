# 上游已知缺陷（只记录，不修）

> 从 `AGENTS.md` §6 迁出（0.80.0）。
>
> 这里只记录上游缺陷与边界，不在本仓库修上游实现；若上游修复，删除对应行并补一条回归验证。每条都写明影响面与当前处置，避免下一任重复调查或误以为是本插件缺陷。


| 编号 | 缺陷 | 影响 |
| --- | --- | --- |
| — | **`set_session_name` 在会话未命名时可能抛 `Cannot read properties of undefined (reading 'slice')`（pi 1.5.2）** | 面板侧原样透出错误文本，不做吞掉。注意：全量 grep pi 源码未找到对应的 `slice` 调用，根因**未证实**，不要在注释里编造行号。真正修要上游改。 |
| `D-07` | 原生 `RpcSessionState` 无 `autoRetryEnabled` | 0.44.0 起面板从 Pi 扩展查询有效值，TUI 通过 `/superpi-retry` 查看和修改。 |
| `D-08` | 原生 `cycle_model` 无方向参数 | 0.44.0 起面板从 Pi 扩展执行反向切换，两端均支持 `Ctrl+Shift+P`。 |
