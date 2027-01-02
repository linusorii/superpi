#!/usr/bin/env node
/**
 * 会话自动标题（0.76.4）门禁：`src/session-title.mjs` 的纯函数、provider 解析、模型调用与接线。
 *
 * 为什么需要它：
 *   新会话默认叫「新会话(NN)」，用户第一条消息用当前文本模型的最小思考档位总结成标题替换默认名。
 *   这里盯住四件事：
 *     ① 默认标题 / 判定 / 清洗（引号、前缀、多行、超长、标点）逐分支覆盖；
 *     ② 只读 pi 的 models.json（坏 JSON / 缺 provider / 缺 baseUrl 都报错且不崩、不泄露 apiKey）；
 *     ③ 模型调用（mock fetch）：openai-completions 请求形状、reasoning 模型带 reasoning_effort=minimal、
 *        非 reasoning 不带、HTTP 错误 / 非 JSON / 空标题 / 网络错误 / 超时 / 不支持的 api；
 *     ④ 接线：index.js 的 import / SELF_FILES / POST /title 路由，client.js 的 api.autoTitle 与首次对话触发。
 *
 * 跑法：node test/session-title.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TITLE_PREFIX,
  TITLE_MAX_CHARS,
  TITLE_PROMPT_MAX_CHARS,
  buildTitlePrompt,
  defaultTitleOf,
  generateSessionTitle,
  isDefaultTitle,
  nextDefaultTitleOf,
  readProviderForTitle,
  sanitizeTitle,
  sessionFileHasMessages,
} from '../src/session-title.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)

let checks = 0
let failed = 0
function ok(condition, message) {
  checks += 1
  if (condition) return
  failed += 1
  console.error('FAIL: ' + message)
}
function eq(actual, expected, message) {
  ok(actual === expected, `${message} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

section('1. 默认标题与判定')
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-title-probe-'))
eq(defaultTitleOf(1), '新会话(01)', 'defaultTitleOf(1)')
eq(defaultTitleOf(9), '新会话(09)', 'defaultTitleOf(9) 两位补零')
eq(defaultTitleOf(12), '新会话(12)', 'defaultTitleOf(12)')
eq(defaultTitleOf(100), '新会话(100)', 'defaultTitleOf(100) 三位')
eq(defaultTitleOf(0), '新会话(01)', 'defaultTitleOf(0) 归一到 01')
eq(defaultTitleOf(-3), '新会话(01)', 'defaultTitleOf(负数) 归一到 01')
eq(defaultTitleOf(Number.NaN), '新会话(01)', 'defaultTitleOf(NaN) 归一到 01')
eq(defaultTitleOf(3, 'New session'), 'New session(03)', 'defaultTitleOf 支持英文前缀')
eq(DEFAULT_TITLE_PREFIX, '新会话', '前缀常量')
ok(isDefaultTitle('新会话(01)') === true, 'isDefaultTitle 新会话(01)')
ok(isDefaultTitle('新会话(123)') === true, 'isDefaultTitle 新会话(123)')
ok(isDefaultTitle('New session(05)') === true, 'isDefaultTitle 英文默认标题')
ok(isDefaultTitle('新会话') === false, 'isDefaultTitle 无序号')
ok(isDefaultTitle('新会话(abc)') === false, 'isDefaultTitle 非数字序号')
ok(isDefaultTitle('修复登录问题') === false, 'isDefaultTitle 自定义标题')
ok(isDefaultTitle('') === false && isDefaultTitle(null) === false && isDefaultTitle(undefined) === false, 'isDefaultTitle 空值')
eq(nextDefaultTitleOf([{ sessionName: '新会话(01)' }, { sessionName: '新会话(07)' }, { sessionName: '其它标题' }]), '新会话(08)', 'nextDefaultTitleOf 取最大号 + 1')
eq(nextDefaultTitleOf([]), '新会话(01)', 'nextDefaultTitleOf 空列表从 01 开始')
eq(nextDefaultTitleOf(null), '新会话(01)', 'nextDefaultTitleOf 非数组从 01 开始')
eq(nextDefaultTitleOf([{ sessionName: null }, null, { sessionName: 'New session(04)' }]), '新会话(05)', 'nextDefaultTitleOf 忽略无名/空条目并识别英文前缀')
{
  const probe = path.join(probeDir, 's.jsonl')
  ok(sessionFileHasMessages(probe) === false, 'sessionFileHasMessages 文件不存在 → false')
  fs.writeFileSync(probe, JSON.stringify({ type: 'session', id: 'x' }) + '\n', 'utf8')
  ok(sessionFileHasMessages(probe) === false, 'sessionFileHasMessages 只有 header → false')
  fs.writeFileSync(probe, JSON.stringify({ type: 'session', id: 'x' }) + '\n' + JSON.stringify({ type: 'message' }) + '\n', 'utf8')
  ok(sessionFileHasMessages(probe) === true, 'sessionFileHasMessages 有消息 → true')
  ok(sessionFileHasMessages('') === false && sessionFileHasMessages(null) === false, 'sessionFileHasMessages 空参数 → false')
}

section('2. 标题清洗')
eq(sanitizeTitle('修复登录问题'), '修复登录问题', '原样')
eq(sanitizeTitle('  修复登录问题  '), '修复登录问题', '去首尾空白')
eq(sanitizeTitle('标题：修复登录问题'), '修复登录问题', '去「标题：」前缀')
eq(sanitizeTitle('会话标题: 修复登录问题'), '修复登录问题', '去「会话标题:」前缀')
eq(sanitizeTitle('"修复登录问题"'), '修复登录问题', '去英文双引号')
eq(sanitizeTitle('“修复登录问题”'), '修复登录问题', '去中文双引号')
eq(sanitizeTitle('「修复登录问题」'), '修复登录问题', '去直角引号')
eq(sanitizeTitle('修复登录问题。'), '修复登录问题', '去结尾句号')
eq(sanitizeTitle('修复登录问题！'), '修复登录问题', '去结尾感叹号')
eq(sanitizeTitle('第一行\n第二行'), '第一行', '多行取第一行')
eq(sanitizeTitle('\n\n  第三行  \n'), '第三行', '跳过空行')
eq(sanitizeTitle('修复   登录\t问题'), '修复 登录 问题', '压缩空白')
const longTitle = '一二三四五六七八九十'.repeat(4)
eq(Array.from(sanitizeTitle(longTitle)).length, TITLE_MAX_CHARS, '超长截断到 TITLE_MAX_CHARS')
eq(sanitizeTitle(''), '', '空串')
eq(sanitizeTitle('   '), '', '纯空白')
eq(sanitizeTitle(null), '', '非字符串')
eq(sanitizeTitle(123), '', '数字')

section('3. 提示词')
const prompt = buildTitlePrompt('帮我把这个函数改成异步的')
ok(prompt.includes('帮我把这个函数改成异步的'), '提示词包含用户消息')
ok(prompt.includes('标题') && prompt.includes('只输出标题本身'), '提示词要求只输出标题')
const huge = '甲'.repeat(3000)
const hugePrompt = buildTitlePrompt(huge)
ok(Array.from(hugePrompt).length < 3000 + 120, '超长消息被截断')
ok(hugePrompt.includes('甲'.repeat(TITLE_PROMPT_MAX_CHARS + 1)) === false, '提示词不含截断点之后的原文')
eq(Array.from(buildTitlePrompt('x'.repeat(TITLE_PROMPT_MAX_CHARS)).split('用户消息：\n')[1] ?? '').length, TITLE_PROMPT_MAX_CHARS, '恰好 TITLE_PROMPT_MAX_CHARS 字完整保留')

section('4. provider 解析（临时目录）')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-title-'))
const modelsFile = path.join(tmp, 'models.json')
const fixture = {
  providers: {
    doubi: {
      baseUrl: 'https://example.test/v1/',
      api: 'openai-completions',
      apiKey: 'sk-secret-key-123',
      models: [{ id: 'm-reason', reasoning: true }, { id: 'm-plain', reasoning: false }],
    },
    anthropic: { baseUrl: 'https://anthropic.test', api: 'anthropic-messages', apiKey: 'sk-a', models: [{ id: 'claude' }] },
    nobase: { api: 'openai-completions', apiKey: 'sk-x', models: [] },
  },
}
fs.writeFileSync(modelsFile, JSON.stringify(fixture), 'utf8')
{
  const cfg = readProviderForTitle(tmp, 'doubi', 'm-reason')
  ok(cfg.ok === true, 'readProviderForTitle ok')
  eq(cfg.baseUrl, 'https://example.test/v1', 'baseUrl 去尾斜杠')
  eq(cfg.api, 'openai-completions', 'api')
  eq(cfg.apiKey, 'sk-secret-key-123', 'apiKey 读取')
  eq(cfg.model.id, 'm-reason', 'model 条目')
  eq(cfg.model.reasoning, true, 'model.reasoning')
  ok(readProviderForTitle(tmp, 'missing', 'x').ok === false, '缺 provider 报错')
  ok(readProviderForTitle(tmp, 'nobase', 'x').ok === false, '缺 baseUrl 报错')
  ok(readProviderForTitle(tmp, '', 'x').ok === false, '缺 provider 参数报错')
  ok(readProviderForTitle(tmp, 'doubi', '').ok === false, '缺 modelId 参数报错')
  ok(readProviderForTitle('', 'doubi', 'x').ok === false, '缺 agentDir 报错')
  const bad = readProviderForTitle(path.join(tmp, 'nope'), 'doubi', 'x')
  ok(bad.ok === false && /models\.json unreadable/.test(bad.error), '缺文件报错')
}
fs.writeFileSync(modelsFile, '{not json', 'utf8')
{
  const bad = readProviderForTitle(tmp, 'doubi', 'x')
  ok(bad.ok === false && /models\.json unreadable/.test(bad.error), '坏 JSON 报错')
}
fs.writeFileSync(modelsFile, JSON.stringify(fixture), 'utf8')

section('5. 模型调用（mock fetch）')
const makeFetch = (handler) => (url, init) => { calls.push({ url, init }); return handler(url, init) }
const calls = []
const okResponse = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) })
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: '帮我改一下登录页面', fetchImpl: makeFetch(() => okResponse('"登录页改造"')) })
  ok(result.ok === true, '生成成功')
  eq(result.title, '登录页改造', '标题清洗（去引号）')
  eq(calls.length, 1, '一次请求')
  eq(calls[0].url, 'https://example.test/v1/chat/completions', '请求 URL')
  eq(calls[0].init.method, 'POST', 'POST')
  eq(calls[0].init.headers.authorization, 'Bearer sk-secret-key-123', 'Bearer 认证')
  const sent = JSON.parse(calls[0].init.body)
  eq(sent.model, 'm-reason', '请求模型 = 当前模型')
  eq(sent.stream, false, '非流式')
  eq(sent.max_tokens, 512, 'max_tokens 给思考留足空间（reasoning 会吃掉一部分）')
  ok(sent.messages.length === 1 && sent.messages[0].role === 'user' && sent.messages[0].content.includes('帮我改一下登录页面'), '请求内容包含用户消息')
  eq(sent.reasoning_effort, 'minimal', 'reasoning 模型带最小思考档位 reasoning_effort=minimal')
}
{
  calls.length = 0
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-plain', message: 'hello', fetchImpl: makeFetch(() => okResponse('plain title')) })
  ok(result.ok === true && result.title === 'plain title', '非 reasoning 模型生成成功')
  const sent = JSON.parse(calls[0].init.body)
  ok(Object.hasOwn(sent, 'reasoning_effort') === false, '非 reasoning 模型不带 reasoning_effort')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', fetchImpl: makeFetch(() => okResponse([{ type: 'text', text: '分' }, { type: 'text', text: '段标题' }])) })
  ok(result.ok === true && result.title === '分段标题', 'content 为分段数组时拼接')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', fetchImpl: makeFetch(() => ({ ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) })) })
  ok(result.ok === false && /http 500: boom/.test(result.error), 'HTTP 500 报错带细节')
  ok(String(result.error).includes('sk-secret') === false, '错误信息不含 apiKey')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', fetchImpl: makeFetch(() => ({ ok: true, status: 200, json: async () => { throw new Error('bad') } })) })
  ok(result.ok === false && /response not json/.test(result.error), '响应非 JSON 报错')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', fetchImpl: makeFetch(() => okResponse('   ')) })
  ok(result.ok === false && /empty title/.test(result.error), '空标题报错')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', fetchImpl: makeFetch(() => { throw new Error('ECONNREFUSED') }) })
  ok(result.ok === false && /request failed: ECONNREFUSED/.test(result.error), '网络错误报错')
}
{
  const result = await generateSessionTitle({
    agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: 'x', timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { const error = new Error('aborted'); error.name = 'AbortError'; reject(error) })
    }),
  })
  ok(result.ok === false && /request failed: timeout/.test(result.error), '超时报错为 timeout')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'anthropic', modelId: 'claude', message: 'x', fetchImpl: makeFetch(() => okResponse('t')) })
  ok(result.ok === false && /unsupported api: anthropic-messages/.test(result.error), '不支持的 api 明确报错')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'doubi', modelId: 'm-reason', message: '   ', fetchImpl: makeFetch(() => okResponse('t')) })
  ok(result.ok === false && /message required/.test(result.error), '空消息报错')
}
{
  const result = await generateSessionTitle({ agentDir: tmp, provider: 'missing', modelId: 'm', message: 'x', fetchImpl: makeFetch(() => okResponse('t')) })
  ok(result.ok === false && /provider not found/.test(result.error), 'provider 缺失报错')
}

section('6. 接线')
{
  const host = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  ok(host.includes("import { defaultTitleOf, generateSessionTitle, maxDefaultTitleSeq, sessionFileHasMessages } from './src/session-title.mjs'"), 'index.js 导入 generateSessionTitle / 默认标题工具')
  ok(host.includes("{ rel: 'src/session-title.mjs', runtime: true }"), 'SELF_FILES 登记 src/session-title.mjs（runtime:true）')
  ok(host.includes("if (method === 'POST' && tail === '/title')"), 'POST /sessions/:id/title 路由已注册')
  ok(host.includes('generateSessionTitle({ agentDir, provider, modelId, message })'), '路由用当前会话模型调用生成标题')
  ok(host.includes('const agentDir = runtimeSessionOptions({ packageDir: deps.detected.packageDir, cwd: deps.detected.workspace }).agentDir'), '/title 路由的 agentDir 走 deps.detected（createHandler 看不到 apply 的闭包变量）')
  ok(host.includes("proc.send({ type: 'set_session_name', name: result.title }, { timeoutMs: 15000 })"), '生成后经 set_session_name 写入会话名')
  ok(host.includes("proc.noteCommand?.({ type: 'set_session_name', name: result.title }, data)"), '写入后回填 lastState.sessionName')
  ok(host.includes("if (provider === '' || modelId === '') return send(409, { error: 'session has no model yet' })"), '模型未就绪 409')
  ok(host.includes("if (message.trim() === '') return send(400, { error: 'message required' })"), '空消息 400')
  ok(host.includes("if (method === 'POST' && routePath === '/sessions')"), 'POST /sessions 路由存在')
  ok(host.includes('titleLock = titleLock.then(async () => {') && host.includes('await titleLock'), '默认标题写入串行化（并发新建不撞序号）')
  ok(host.includes('const fresh = body !== null && typeof body === \'object\' && body.continue === false'), '明确新建（continue:false）判定')
  ok(host.includes('const hasMessages = sessionFileHasMessages(proc.lastState?.sessionFile)') && host.includes('if (fresh !== true && hasMessages === true) return'), '续接已有消息的旧会话不改名')
  ok(host.includes('titleSeq = Math.max(titleSeq, maxDefaultTitleSeq(Array.isArray(history?.sessions) ? history.sessions : []))') && host.includes('const title = defaultTitleOf(titleSeq)'), '默认标题序号取项目历史最大号与进程内已分配号的较大者 + 1')
  ok(host.includes("await proc.send({ type: 'set_session_name', name: title }, { timeoutMs: 15000 })") && host.includes("proc.noteCommand?.({ type: 'set_session_name', name: title })"), 'host 创建时写入默认标题并回填 lastState')
  ok(host.includes('let titleSeq = 0'), '进程内已分配序号（空会话未落盘也不会连续分配 01）')
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  ok(client.includes("autoTitle: function (id, message) {"), 'client api.autoTitle')
  ok(client.includes("'/title', { method: 'POST', body: { message: message }, timeoutMs: 30000 }"), 'api.autoTitle 请求 /title')
  ok(client.includes('function isDefaultSessionTitle(name)'), '面板判定默认标题')
  ok(client.includes('var wantsAutoTitle = autoTitleId !== null && hasUserMessage === false && (isDefaultSessionTitle(currentName) || currentName === \'\')'), '首次对话自动标题判定（无用户消息 + 默认标题）')
  ok(client.includes('api.autoTitle(autoTitleId, autoTitleText).then(function (response) {'), '首次对话发送成功后调用自动标题')
  ok(client.includes('return startSession(undefined, true)'), '「新会话」按钮以 fresh 模式新建会话')
}

try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
try { fs.rmSync(probeDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
