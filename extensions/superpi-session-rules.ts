/**
 * superpi-session-rules —— 把「当前会话规则」注入 pi 的系统提示。
 *
 * 和 `superpi-rules.ts`（用户全局规则）的分工：
 *   - 全局规则：一份文本，所有会话共享，路径 `~/.superpi/rules.json`；
 *   - 会话规则：每个会话一份文本，路径 `~/.superpi/session-rules/<piSessionId>.md`，
 *     由面板标签右侧下拉菜单「自定义当前会话规则」编辑，**只影响当前会话**。
 *
 * 注入方式与全局规则一致：`before_agent_start` 里把块放进
 * `event.systemPromptOptions.sections[SESSION_RULES_SECTION]`（就地修改，pi 只做段补丁）。
 * 位置在全局规则之后、身份约束（`superpi_identity`，始终最后）之前。
 *
 * 刻意不做的事：不 import `@earendil-works/*`、不写盘、不注册命令；
 * 任何异常都静默跳过 —— 规则是锦上添花，绝不能让一轮对话失败。
 */
import {
  applySessionRulesToOptions,
  readSessionRulesSync,
} from './superpi-session-rules.mjs'

export default function superpiSessionRules(pi) {
  if (pi === null || typeof pi !== 'object') return
  if (typeof pi.on !== 'function') return

  pi.on('before_agent_start', (event, ctx) => {
    try {
      const manager = ctx === null || ctx === undefined ? null : ctx.sessionManager
      const sessionId = manager !== null && manager !== undefined && typeof manager.getSessionId === 'function'
        ? manager.getSessionId()
        : ''
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      // 每轮读一次：面板保存后**下一轮立刻生效**，不需要重启会话。
      const text = readSessionRulesSync(sessionId)
      return applySessionRulesToOptions(event?.systemPromptOptions, text) ?? undefined
    } catch {
      return undefined
    }
  })
}
