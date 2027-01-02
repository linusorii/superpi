/**
 * superpi-models.ts —— 命令行窗口（pi TUI）的「模型全参数配置」设置入口（0.77.0）。
 *
 * `/superpi-models`：列出 Provider → 选 Provider → 编辑 Provider 全部字段
 * （含 API Key / baseUrl / api / oauth / authHeader / headers / compat），或进入
 * 模型列表编辑模型全部文档化字段（id / name / api / baseUrl / reasoning /
 * thinkingLevelMap / input / contextWindow / maxTokens / cost / inputLimits /
 * promptCache / samplingParams / samplingParamsByThinkingLevel / headers / compat），
 * 支持新建 / 删除 Provider 与模型（含 modelOverrides）。
 *
 * 与面板 `/api/superpi/models-config` 读写**同一份** `<agentDir>/models.json`、
 * 同一套字段定义与校验（`./superpi-models.mjs`），所以两端永远一致。
 *
 * 铁律：
 *  - 不 import @earendil-works/*（只依赖 pi.registerCommand / ctx.ui.*）；
 *  - 任何异常都不外抛：设置界面坏掉不能影响对话；
 *  - API Key 在列表里只显示脱敏值，只有进入编辑框才带入原值；
 *  - 写盘走共享 store 的串行队列 + 原子写，坏 JSON 拒绝覆盖；
 *  - 改完提示「重连 / 新会话后生效」（pi 在子进程启动时读 models.json）。
 */

import {
  MODEL_FIELD_DEFS,
  OVERRIDE_FIELD_DEFS,
  PROVIDER_FIELD_DEFS,
  createModelsConfigStore,
  maskApiKey,
} from './superpi-models.mjs'

export const MODELS_COMMAND = 'superpi-models'

function labelOf(def: any, locale = 'zh'): string {
  const label = def?.label
  if (label !== null && typeof label === 'object') {
    if (locale === 'en' && typeof label.en === 'string') return label.en
    if (typeof label.zh === 'string') return label.zh
  }
  return String(def?.key ?? '')
}

/** 字段当前值 → 命令行菜单里的一行可读文本（API Key 脱敏）。 */
export function fieldValueText(def: any, raw: any): string {
  if (raw === null || raw === undefined) return '（未设置）'
  if (def?.type === 'secret') {
    const masked = maskApiKey(raw)
    return masked === '' ? '（未设置）' : masked
  }
  if (def?.type === 'boolean') return raw === true ? '是' : '否'
  if (def?.type === 'text-list') return Array.isArray(raw) && raw.length > 0 ? raw.join(', ') : '（未设置）'
  if (def?.type === 'json') {
    try { return JSON.stringify(raw) } catch { return String(raw) }
  }
  return String(raw)
}

/** 编辑框文本 → 字段值。空文本等价于删除该字段（null）；类型转换失败返回 error。 */
export function parseFieldText(def: any, text: string): { ok: boolean; value?: any; error?: string } {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return { ok: true, value: null }
  if (def?.type === 'number') {
    const value = Number(trimmed)
    if (!Number.isFinite(value)) return { ok: false, error: '请输入数字' }
    return { ok: true, value }
  }
  if (def?.type === 'boolean') {
    if (trimmed === 'true' || trimmed === '是' || trimmed === '1') return { ok: true, value: true }
    if (trimmed === 'false' || trimmed === '否' || trimmed === '0') return { ok: true, value: false }
    return { ok: false, error: '请输入 true / false' }
  }
  if (def?.type === 'text-list') {
    const items = trimmed.split(/[\s,，]+/).filter(Boolean)
    return { ok: true, value: items }
  }
  if (def?.type === 'json') {
    try {
      return { ok: true, value: JSON.parse(trimmed) }
    } catch (error: any) {
      return { ok: false, error: '不是合法 JSON：' + String(error?.message ?? error) }
    }
  }
  // string / secret / api：密码与 API Key 不裁剪内部，只去掉编辑框两端空白。
  return { ok: true, value: trimmed }
}

function prettyValue(def: any, raw: any): string {
  if (raw === null || raw === undefined) return ''
  if (def?.type === 'json') {
    try { return JSON.stringify(raw, null, 2) } catch { return String(raw) }
  }
  if (def?.type === 'text-list') return Array.isArray(raw) ? raw.join(', ') : String(raw)
  if (def?.type === 'boolean') return raw === true ? 'true' : 'false'
  return String(raw)
}

function notify(ctx: any, text: string, level = 'info'): void {
  try {
    ctx?.ui?.notify?.(text, level)
  } catch {
    // 通知失败不影响主流程。
  }
}

async function readEditor(ctx: any, title: string, prefill: string): Promise<string | undefined> {
  const ui = ctx?.ui
  if (ui !== null && ui !== undefined && typeof ui.editor === 'function') {
    const result = await ui.editor(title, prefill)
    return typeof result === 'string' ? result : undefined
  }
  if (ui !== null && ui !== undefined && typeof ui.input === 'function') {
    const result = await ui.input(title, prefill)
    return typeof result === 'string' ? result : undefined
  }
  return undefined
}

/**
 * 弹出一个字段的编辑交互。返回 `{ cancelled:true }` 或 `{ cancelled:false, value }`。
 * boolean / enum 走选择菜单；其余走预填编辑器（多行 / JSON / 长 API Key 都合适）。
 */
async function editField(ctx: any, def: any, currentRaw: any): Promise<{ cancelled: boolean; value?: any; invalid?: boolean }> {
  const ui = ctx?.ui
  const title = labelOf(def)
  const hint = typeof def?.hint?.zh === 'string' ? def.hint.zh : ''
  if (def?.type === 'boolean') {
    if (typeof ui?.select !== 'function') return { cancelled: true }
    const options = ['是（true）', '否（false）', '清除（删除该字段）']
    const picked = await ui.select(title + (hint === '' ? '' : '\n' + hint), options)
    if (picked === undefined || picked === null) return { cancelled: true }
    if (picked === options[0]) return { cancelled: false, value: true }
    if (picked === options[1]) return { cancelled: false, value: false }
    return { cancelled: false, value: null }
  }
  if (def?.type === 'enum') {
    if (typeof ui?.select !== 'function') return { cancelled: true }
    const options = ['（不使用 / 清除）', ...(Array.isArray(def.options) ? def.options : [])]
    const picked = await ui.select(title + (hint === '' ? '' : '\n' + hint), options)
    if (picked === undefined || picked === null) return { cancelled: true }
    const index = options.indexOf(picked)
    if (index <= 0) return { cancelled: false, value: null }
    return { cancelled: false, value: options[index] }
  }
  const text = await readEditor(ctx, title + (hint === '' ? '' : '\n' + hint) + '\n（清空 = 删除该字段）', prettyValue(def, currentRaw))
  if (text === undefined) return { cancelled: true }
  const parsed = parseFieldText(def, text)
  if (!parsed.ok) {
    notify(ctx, title + '：' + String(parsed.error ?? '输入非法'), 'error')
    return { cancelled: true, invalid: true }
  }
  return { cancelled: false, value: parsed.value }
}

export function providerSummary(provider: any): string {
  const name = typeof provider?.name === 'string' && provider.name !== '' ? provider.name + ' · ' : ''
  const models = Array.isArray(provider?.models) ? provider.models.length : 0
  const overrides = provider?.modelOverrides !== null && typeof provider?.modelOverrides === 'object' ? Object.keys(provider.modelOverrides).length : 0
  const key = typeof provider?.apiKey === 'string' && provider.apiKey !== '' ? 'key ' + maskApiKey(provider.apiKey) : '无 key'
  const base = typeof provider?.baseUrl === 'string' && provider.baseUrl !== '' ? provider.baseUrl : '无 baseUrl'
  const tail = overrides > 0 ? ' · ' + String(overrides) + ' 个覆盖' : ''
  return name + provider.id + ' · ' + base + ' · ' + key + ' · ' + String(models) + ' 个模型' + tail
}

export function modelSummary(model: any): string {
  const id = String(model?.id ?? '')
  const name = typeof model?.name === 'string' && model.name !== '' && model.name !== id ? '（' + model.name + '）' : ''
  const bits: string[] = []
  if (typeof model?.reasoning === 'boolean') bits.push(model.reasoning ? '推理' : '非推理')
  if (Array.isArray(model?.input)) bits.push(model.input.join('/'))
  if (typeof model?.contextWindow === 'number') bits.push('ctx ' + String(model.contextWindow))
  if (typeof model?.maxTokens === 'number') bits.push('out ' + String(model.maxTokens))
  return id + name + (bits.length > 0 ? ' · ' + bits.join(' · ') : '')
}

export default function superpiModels(pi: any) {
  if (pi === null || typeof pi !== 'object') return
  if (typeof pi.registerCommand !== 'function') return
  const store = createModelsConfigStore()

  const readView = async (ctx: any): Promise<any> => {
    const view = await store.read()
    if (view?.ok !== true) {
      notify(ctx, '读取 models.json 失败：' + String(view?.error ?? '未知错误') + '\n文件：' + store.filePath, 'error')
      return null
    }
    return view
  }

  const loopProviderFields = async (ctx: any, providerId: string): Promise<string> => {
    let currentId = providerId
    for (;;) {
      const view = await readView(ctx)
      if (view === null) return currentId
      const provider = view.providers.find((item: any) => item.id === currentId)
      if (provider === undefined) return currentId
      // 第一行是 Provider ID 本身（可重命名），其余是 PROVIDER_FIELD_DEFS 全部字段。
      const idRow = 'Provider ID：' + currentId
      const options = [idRow, ...PROVIDER_FIELD_DEFS.map((def: any) => labelOf(def) + '：' + fieldValueText(def, provider[def.key]))]
      options.push('返回')
      const picked = await ctx.ui.select('Provider 参数：' + currentId + '\n' + store.filePath, options)
      if (picked === undefined || picked === null || picked === '返回') return currentId
      const index = options.indexOf(picked)
      if (index === 0) {
        const text = await readEditor(ctx, 'Provider ID（改名为新的 key）', currentId)
        if (text === undefined) continue
        const nextId = text.trim()
        if (nextId === '') { notify(ctx, 'Provider ID 不能为空', 'error'); continue }
        if (nextId === currentId) continue
        try {
          await store.saveProvider({ id: nextId, previousId: currentId })
          currentId = nextId
          notify(ctx, 'Provider ID 已改为 ' + nextId + ' · 重连 / 新会话后生效', 'info')
        } catch (error: any) {
          notify(ctx, '改名失败：' + String(error?.message ?? error), 'error')
        }
        continue
      }
      if (index < 0 || index - 1 >= PROVIDER_FIELD_DEFS.length) return currentId
      const def = PROVIDER_FIELD_DEFS[index - 1]
      const edit = await editField(ctx, def, provider[def.key])
      if (edit.cancelled) continue
      try {
        await store.saveProvider({ id: currentId, previousId: currentId, [def.key]: edit.value })
        notify(ctx, labelOf(def) + ' 已保存 · 重连 / 新会话后生效', 'info')
      } catch (error: any) {
        notify(ctx, '保存失败：' + String(error?.message ?? error), 'error')
      }
    }
  }

  const loopModelFields = async (ctx: any, providerId: string, modelId: string, mode: string): Promise<string | null> => {
    let currentId = modelId
    for (;;) {
      const view = await readView(ctx)
      if (view === null) return currentId
      const provider = view.providers.find((item: any) => item.id === providerId)
      if (provider === undefined) return currentId
      const override = mode === 'override'
      const saved = override ? provider.modelOverrides?.[currentId] : provider.models.find((item: any) => item.id === currentId)
      if (!override && saved === undefined) return currentId
      // override 允许先进入编辑菜单，第一次保存某个字段时才真正写入 modelOverrides[id]。
      const current = saved ?? { id: currentId }
      const defs = override ? OVERRIDE_FIELD_DEFS : MODEL_FIELD_DEFS
      const options = defs.map((def: any) => {
        if (def.key === 'id') return labelOf(def) + '：' + currentId
        return labelOf(def) + '：' + fieldValueText(def, current[def.key])
      })
      options.push('返回')
      const picked = await ctx.ui.select(
        (override ? '模型覆盖项参数：' : '模型参数：') + providerId + '/' + currentId + '\n' + store.filePath,
        options,
      )
      if (picked === undefined || picked === null || picked === '返回') return currentId
      const index = options.indexOf(picked)
      if (index < 0 || index >= defs.length) return currentId
      const def = defs[index]
      const edit = await editField(ctx, def, def.key === 'id' ? currentId : current[def.key])
      if (edit.cancelled) continue
      try {
        if (def.key === 'id') {
          const nextId = typeof edit.value === 'string' ? edit.value.trim() : ''
          if (nextId === '') { notify(ctx, '模型 ID 不能为空', 'error'); continue }
          await store.saveModel({ provider: providerId, previousId: currentId, id: nextId, mode })
          currentId = nextId
          notify(ctx, '模型 ID 已改为 ' + nextId + ' · 重连 / 新会话后生效', 'info')
        } else {
          await store.saveModel({ provider: providerId, previousId: currentId, id: currentId, mode, [def.key]: edit.value })
          notify(ctx, labelOf(def) + ' 已保存 · 重连 / 新会话后生效', 'info')
        }
      } catch (error: any) {
        notify(ctx, '保存失败：' + String(error?.message ?? error), 'error')
      }
    }
  }

  const providerMenu = async (ctx: any, initialProviderId: string): Promise<void> => {
    let providerId = initialProviderId
    for (;;) {
      const view = await readView(ctx)
      if (view === null) return
      const provider = view.providers.find((item: any) => item.id === providerId)
      if (provider === undefined) return
      const models = Array.isArray(provider.models) ? provider.models : []
      const overrides = provider.modelOverrides !== null && typeof provider.modelOverrides === 'object' ? Object.keys(provider.modelOverrides) : []
      const options: string[] = ['编辑 Provider 参数', '新建模型']
      for (const model of models) options.push('模型：' + modelSummary(model))
      for (const id of overrides) options.push('覆盖项：' + modelSummary(Object.assign({ id }, provider.modelOverrides[id])))
      options.push('删除 Provider', '返回')
      const picked = await ctx.ui.select('Provider：' + providerSummary(provider), options)
      if (picked === undefined || picked === null || picked === '返回') return
      if (picked === '编辑 Provider 参数') { providerId = await loopProviderFields(ctx, providerId); continue }
      if (picked === '删除 Provider') {
        const ok = typeof ctx.ui.confirm === 'function'
          ? await ctx.ui.confirm('删除 Provider ' + providerId + '？', '它的模型与覆盖项会一起从 models.json 删除。')
          : false
        if (ok !== true) continue
        try {
          await store.deleteProvider({ id: providerId })
          notify(ctx, '已删除 Provider：' + providerId + ' · 重连 / 新会话后生效', 'info')
          return
        } catch (error: any) {
          notify(ctx, '删除失败：' + String(error?.message ?? error), 'error')
        }
        continue
      }
      if (picked === '新建模型') {
        const target = typeof ctx.ui.select === 'function'
          ? await ctx.ui.select('新建到哪个位置？', ['Provider 模型列表（models[]）', '模型覆盖项（modelOverrides）'])
          : undefined
        if (target === undefined || target === null) continue
        const mode = target.indexOf('模型覆盖项') >= 0 ? 'override' : 'model'
        const idText = await readEditor(ctx, '模型 ID（必填）', '')
        if (idText === undefined) continue
        const id = idText.trim()
        if (id === '') { notify(ctx, '模型 ID 不能为空', 'error'); continue }
        try {
          if (mode === 'model') {
            await store.saveModel({ provider: providerId, id, mode })
            notify(ctx, '模型已创建：' + id + ' · 重连 / 新会话后生效', 'info')
          }
          await loopModelFields(ctx, providerId, id, mode)
        } catch (error: any) {
          notify(ctx, '创建失败：' + String(error?.message ?? error), 'error')
        }
        continue
      }
      if (picked.startsWith('模型：')) {
        const index = options.indexOf(picked) - 2
        const model = models[index]
        if (model === undefined) continue
        const sub = await ctx.ui.select('模型：' + modelSummary(model), ['编辑模型参数', '删除模型', '返回'])
        if (sub === undefined || sub === null || sub === '返回') continue
        if (sub === '编辑模型参数') { await loopModelFields(ctx, providerId, model.id, 'model'); continue }
        if (sub === '删除模型') {
          const ok = typeof ctx.ui.confirm === 'function'
            ? await ctx.ui.confirm('删除模型 ' + model.id + '？', '只从 models.json 的 models[] 里删除。')
            : false
          if (ok !== true) continue
          try {
            await store.deleteModel({ provider: providerId, id: model.id, mode: 'model' })
            notify(ctx, '已删除模型：' + model.id + ' · 重连 / 新会话后生效', 'info')
          } catch (error: any) {
            notify(ctx, '删除失败：' + String(error?.message ?? error), 'error')
          }
        }
        continue
      }
      if (picked.startsWith('覆盖项：')) {
        const modelCount = models.length
        const index = options.indexOf(picked) - 2 - modelCount
        const id = overrides[index]
        if (id === undefined) continue
        const sub = await ctx.ui.select('覆盖项：' + providerId + '/' + id, ['编辑覆盖项参数', '清除覆盖项', '返回'])
        if (sub === undefined || sub === null || sub === '返回') continue
        if (sub === '编辑覆盖项参数') { await loopModelFields(ctx, providerId, id, 'override'); continue }
        if (sub === '清除覆盖项') {
          const ok = typeof ctx.ui.confirm === 'function'
            ? await ctx.ui.confirm('清除覆盖项 ' + id + '？', '只删除 modelOverrides 里这一条。')
            : false
          if (ok !== true) continue
          try {
            await store.deleteModel({ provider: providerId, id, mode: 'override' })
            notify(ctx, '已清除覆盖项：' + id + ' · 重连 / 新会话后生效', 'info')
          } catch (error: any) {
            notify(ctx, '清除失败：' + String(error?.message ?? error), 'error')
          }
        }
      }
    }
  }

  pi.registerCommand(MODELS_COMMAND, {
    description: '编辑 Provider 与模型全部参数（含 API Key / baseUrl / compat 等；与面板设置同一份 models.json）',
    handler: async (_args: string, ctx: any) => {
      try {
        const ui = ctx?.ui
        if (ui !== null && ui !== undefined && typeof ui.select === 'function') {
          for (;;) {
            const view = await readView(ctx)
            if (view === null) return
            const providers = Array.isArray(view.providers) ? view.providers : []
            const options = ['＋ 新建 Provider', ...providers.map((provider: any) => providerSummary(provider)), '完成']
            const picked = await ui.select('模型与 Provider 配置\n' + store.filePath, options)
            if (picked === undefined || picked === null || picked === '完成') return
            if (picked === '＋ 新建 Provider') {
              const idText = await readEditor(ctx, '新 Provider ID（必填，如 doubi）', '')
              if (idText === undefined) continue
              const id = idText.trim()
              if (id === '') { notify(ctx, 'Provider ID 不能为空', 'error'); continue }
              if (providers.some((item: any) => item.id === id)) { notify(ctx, 'Provider 已存在：' + id, 'error'); continue }
              try {
                await store.saveProvider({ id, previousId: '' })
                notify(ctx, 'Provider 已创建：' + id + ' · 重连 / 新会话后生效', 'info')
                await loopProviderFields(ctx, id)
              } catch (error: any) {
                notify(ctx, '创建失败：' + String(error?.message ?? error), 'error')
              }
              continue
            }
            const index = options.indexOf(picked) - 1
            const provider = providers[index]
            if (provider === undefined) continue
            await providerMenu(ctx, provider.id)
          }
        }
        // 非交互模式：只报告文件与当前配置摘要，不做假交互。
        const view = await store.read()
        if (view?.ok !== true) {
          notify(ctx, '当前模式没有交互界面。读取 models.json 失败：' + String(view?.error ?? '') + '\n文件：' + store.filePath, 'error')
          return
        }
        const lines = ['当前模式没有交互界面；models.json：' + store.filePath, '可用 /superpi-models 在交互式终端里修改，或在面板设置 › 模型与 Provider 中修改。']
        for (const provider of view.providers) lines.push('  ' + providerSummary(provider))
        notify(ctx, lines.join('\n'), 'info')
      } catch (error: any) {
        notify(ctx, '模型配置失败：' + String(error?.message ?? error), 'error')
      }
    },
  })
}
