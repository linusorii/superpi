/**
 * superpi-skills.ts —— 命令行窗口（pi TUI）的「Skills」设置组（0.77.0）。
 *
 * `/superpi-skills`：把「技能命令」开关与已加载的技能清单收进同一个 Skills 组，
 * 而不是把 /skill:name 一条条直接摊在设置列表项里。它读写的是 pi 自己的
 * `<agentDir>/settings.json` 的 `enableSkillCommands`（与面板设置 › Skills 区同一份）；
 * 技能清单来自 `pi.getCommands()` 的 `source: "skill"` 条目。
 *
 * 铁律：
 *  - 不 import @earendil-works/*（只依赖 pi.registerCommand / pi.getCommands / ctx.ui.*）；
 *  - 任何异常都不外抛：设置界面坏掉不能影响对话；
 *  - 写盘原子 + 保留未知字段，坏 JSON 拒绝覆盖（走 `./superpi-models.mjs`）。
 */

import {
  readSkillCommandsEnabled,
  setSkillCommandsEnabled,
} from './superpi-models.mjs'

export const SKILLS_COMMAND = 'superpi-skills'

export interface SkillItem {
  name: string
  description: string
  scope: string
  source: string
}

/** 从 pi 的命令表里只挑 source = skill 的条目（技能不是设置列表项，而是 Skills 组）。 */
export function listSkillCommands(pi: any): SkillItem[] {
  let commands: any[] = []
  try {
    commands = typeof pi?.getCommands === 'function' ? pi.getCommands() : []
  } catch {
    commands = []
  }
  if (!Array.isArray(commands)) return []
  const out: SkillItem[] = []
  for (const command of commands) {
    if (command === null || typeof command !== 'object' || command.source !== 'skill') continue
    const rawName = typeof command.name === 'string' ? command.name : ''
    if (rawName === '') continue
    const name = rawName.startsWith('skill:') ? rawName.slice(6) : rawName
    const info = command.sourceInfo !== null && typeof command.sourceInfo === 'object' ? command.sourceInfo : {}
    out.push({
      name,
      description: typeof command.description === 'string' ? command.description : '',
      scope: typeof info.scope === 'string' ? info.scope : '',
      source: typeof info.source === 'string' ? info.source : '',
    })
  }
  return out
}

/** Skills 组菜单的一行摘要（供面板/命令行共同理解的单行格式）。 */
export function skillsSummaryLine(enabled: boolean, skills: SkillItem[]): string {
  return '技能命令：' + (enabled ? '已开启' : '已关闭') + ' · ' + String(skills.length) + ' 个技能'
}

function skillRow(item: SkillItem): string {
  const scope = item.scope === '' ? '' : ' [' + item.scope + ']'
  return '/skill:' + item.name + scope + (item.description === '' ? '' : ' — ' + item.description)
}

function notify(ctx: any, text: string, level = 'info'): void {
  try {
    ctx?.ui?.notify?.(text, level)
  } catch {
    // 通知失败不影响主流程。
  }
}

export default function superpiSkills(pi: any) {
  if (pi === null || typeof pi !== 'object') return
  if (typeof pi.registerCommand !== 'function') return

  pi.registerCommand(SKILLS_COMMAND, {
    description: 'Skills 组：查看已加载技能并开关 /skill:name 命令（与面板设置 › Skills 同一份 settings.json）',
    handler: async (_args: string, ctx: any) => {
      try {
        const ui = ctx?.ui
        const interactive = ui !== null && ui !== undefined && typeof ui.select === 'function'
        if (!interactive) {
          const state = readSkillCommandsEnabled()
          const skills = listSkillCommands(pi)
          const lines = [
            '当前模式没有交互界面；设置文件：' + state.filePath,
            skillsSummaryLine(state.enabled, skills),
          ]
          if (state.error !== '') lines.push('读取 settings.json 失败：' + state.error)
          for (const item of skills) lines.push('  ' + skillRow(item))
          lines.push('可用 /superpi-skills 在交互式终端里修改，或在面板设置 › Skills 中修改。')
          notify(ctx, lines.join('\n'), state.error === '' ? 'info' : 'warning')
          return
        }

        for (;;) {
          const state = readSkillCommandsEnabled()
          const skills = listSkillCommands(pi)
          const toggleLabel = state.enabled
            ? '技能命令：已开启（点击关闭）'
            : '技能命令：已关闭（点击开启）'
          const options: string[] = [toggleLabel, '重新读取']
          for (const item of skills) options.push(skillRow(item))
          options.push('关闭')

          const title = 'Skills\n' + skillsSummaryLine(state.enabled, skills) +
            '\n读写同一份 settings.json：' + state.filePath +
            (state.error === '' ? '' : '\n读取失败：' + state.error)
          const picked = await ui.select(title, options)
          if (picked === undefined || picked === null || picked === '关闭') return
          if (picked === '重新读取') continue
          if (picked === toggleLabel) {
            try {
              const saved = setSkillCommandsEnabled(!state.enabled)
              notify(ctx, '已保存：技能命令' + (saved.enabled ? '已开启' : '已关闭') + ' · 重载 / 新会话后生效', 'info')
            } catch (error: any) {
              notify(ctx, '保存失败：' + String(error?.message ?? error), 'error')
            }
            continue
          }
          const skill = skills.find(item => skillRow(item) === picked)
          if (skill !== undefined) {
            notify(ctx, '/skill:' + skill.name +
              (skill.description === '' ? '' : '\n' + skill.description) +
              (skill.scope === '' ? '' : '\n来源：' + skill.scope), 'info')
          }
        }
      } catch (error: any) {
        notify(ctx, 'Skills 设置失败：' + String(error?.message ?? error), 'error')
      }
    },
  })
}
