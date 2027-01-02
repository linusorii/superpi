/** Real Pi SDK end-to-end for 0.78.0 context borrowings: archive, reversible blocks, tools, compaction ownership. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { requireRuntime } from './preflight.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const runtime = requireRuntime()
const sdk = await import(pathToFileURL(path.join(runtime.packageDir, 'dist', 'index.js')).href)
const { createAgentSession, SessionManager, SettingsManager } = sdk
const { assignMessageRefs } = await import(pathToFileURL(path.join(root, 'extensions', 'superpi-context-guard.mjs')).href)
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'superpi-context-borrowings-'))
const agentDir = path.join(temp, 'agent')
const workspace = path.join(temp, 'workspace')
const extensionDir = path.join(agentDir, 'extensions')
const guardPath = path.join(temp, 'context-guard.json')
const usagePath = path.join(temp, 'context-usage.jsonl')
const storeRoot = path.join(temp, 'context-store')
let checks = 0

function check(value, message) {
  checks += 1
  assert.ok(value, message)
}

async function copyExtension(file, seen = new Set()) {
  if (seen.has(file)) return
  seen.add(file)
  const sourcePath = path.join(root, 'extensions', file)
  const targetPath = path.join(extensionDir, file)
  await fs.copyFile(sourcePath, targetPath)
  const source = await fs.readFile(sourcePath, 'utf8')
  for (const match of source.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
    const spec = match[1]
    const dep = spec.endsWith('.mjs') || spec.endsWith('.ts') ? spec : spec + '.mjs'
    await copyExtension(dep, seen)
  }
}

async function writeSettings(value) {
  await fs.writeFile(guardPath, JSON.stringify(value), 'utf8')
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
const usage = { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, totalTokens: 1600, cost }
function toolCall(id, name, args) {
  return { type: 'toolCall', id, name, arguments: args }
}
function streamFor(handler) {
  return (model, context) => {
    const content = handler(model, context)
    const stopReason = Array.isArray(content) && content[0]?.type === 'toolCall' ? 'toolUse' : 'stop'
    const message = { role: 'assistant', content: Array.isArray(content) ? content : [{ type: 'text', text: String(content) }],
      api: model.api, provider: model.provider, model: model.id, usage, stopReason, timestamp: Date.now() }
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: stopReason, message } },
      async result() { return message },
    }
  }
}

try {
  await fs.mkdir(extensionDir, { recursive: true })
  await fs.mkdir(workspace, { recursive: true })
  await copyExtension('superpi-context-guard.ts')
  await fs.writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { scripted: {
    baseUrl: 'http://superpi-context.invalid/v1', api: 'openai-completions', apiKey: 'fixture',
    models: [
      { id: 'fixture', contextWindow: 200000, maxTokens: 4096, input: ['text', 'image'] },
      { id: 'small', contextWindow: 20000, maxTokens: 100, input: ['text'] },
    ],
  } } }))
  process.env.SUPERPI_CONTEXT_GUARD = guardPath
  process.env.SUPERPI_MODALITIES = path.join(temp, 'modalities.json')
  await writeSettings({
    enabled: true, semanticFold: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20,
    archiveToolResultChars: 500, archivePreviewChars: 200, keepRecentImagesPerTurn: 1,
    semanticGrowthTokens: 1000000, semanticMinFoldTokens: 1000000, semanticLowerBoundRatio: 1,
    semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000,
    protectedTools: [], protectedLatestTools: [], preserveRecentTools: [], protectedUserPatterns: [],
  })
  const bigText = 'BIG-FILE-MARKER-' + 'm'.repeat(2000) + '-BIG-FILE-END'
  await fs.writeFile(path.join(workspace, 'big.txt'), bigText)
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKUlEQVR4nO3NQQkAAAgEsLOxJe1lCh/CYP+lek5FIBAIBAKBQCAQfAkWNITYPS/2IEIAAAAASUVORK5CYII='
  const pngBytes = Buffer.from(pngBase64, 'base64')
  await fs.writeFile(path.join(workspace, 'one.png'), pngBytes)
  await fs.writeFile(path.join(workspace, 'two.png'), pngBytes)
  const sessionA = await createAgentSession({
    cwd: workspace, agentDir,
    sessionManager: SessionManager.create(workspace, path.join(temp, 'sessions-a')),
    settingsManager: SettingsManager.inMemory({ defaultProvider: 'scripted', defaultModel: 'fixture', retry: { enabled: false }, compaction: { enabled: false } }),
    tools: ['read', 'context_compress', 'context_search', 'context_restore'],
  })
  const session = sessionA.session
  check(session.getActiveToolNames().includes('context_compress'), 'E1 real extension registers context_compress')
  const calls = []
  const bigReply = step => 'UNIQUE-MARKER-' + String(step) + '-' + '要点与决定。'.repeat(200)
  let step = 0
  session.agent.streamFunction = streamFor((model, context) => {
    calls.push(context)
    const messages = context.messages.filter(message => message.role !== 'system')
    const refs = assignMessageRefs(messages)
    const users = messages.map((message, index) => message.role === 'user' ? index : -1).filter(index => index >= 0)
    let reply
    if (step === 0) reply = [toolCall('read-big', 'read', { path: 'big.txt' })]
    else if (step === 1) reply = 'read done'
    else if (step === 2) reply = [toolCall('read-one', 'read', { path: 'one.png' })]
    else if (step === 3) reply = [toolCall('read-two', 'read', { path: 'two.png' })]
    else if (step === 4) reply = 'img done'
    else if (step >= 5 && step <= 8) reply = bigReply(step)
    else if (step === 9) {
      const start = users[2]
      const end = users[3] - 1
      reply = [toolCall('compress-1', 'context_compress', { startRef: refs[start], endRef: refs[end], summary: '摘要：第一段工作决定与精确错误', topic: '第一段' })]
    } else if (step === 10) reply = [toolCall('search-1', 'context_search', { query: 'UNIQUE-MARKER-5' })]
    else if (step === 11) reply = [toolCall('restore-1', 'context_restore', { blockId: 'b1', maxChars: 20000 })]
    else reply = 'all done'
    step += 1
    return reply
  })
  const errors = []
  await session.bindExtensions({ mode: 'tui', uiContext: {}, onError: error => errors.push(error) })
  check(errors.length === 0, 'E2 extension loads in real Pi session without lifecycle errors')
  await session.prompt('read big file')
  await session.prompt('read two images')
  for (let i = 1; i <= 4; i += 1) await session.prompt('big turn ' + String(i))
  await session.prompt('compress the old turn')

  const projectionA = session.sessionManager.buildSessionProjection()
  const branchA = session.sessionManager.getBranch()
  const persisted = projectionA.messages.filter(message => message.role === 'toolResult')
  const bigResult = persisted.find(message => message.toolCallId === 'read-big')
  const bigPlaceholder = bigResult?.content?.map(block => block.text ?? '').join('')
  check(typeof bigPlaceholder === 'string' && bigPlaceholder.includes('tool output archived'), 'E3 large read result archived at arrival in persisted history')
  const archiveLine = bigPlaceholder.split(String.fromCharCode(10))[0]
  let bigArchivePath = archiveLine.slice(archiveLine.indexOf('archive: ') + 'archive: '.length).trim()
  if (bigArchivePath.endsWith(']')) bigArchivePath = bigArchivePath.slice(0, -1)
  check(bigArchivePath !== '' && await fs.readFile(bigArchivePath, 'utf8') === bigText, 'E4 archive file preserves the exact original tool output')
  check(!bigPlaceholder.includes('-BIG-FILE-END'), 'E5 persisted placeholder does not keep the whole oversized body')

  const imageResults = persisted.filter(message => message.toolCallId === 'read-one' || message.toolCallId === 'read-two')
  const droppedImage = imageResults.find(message => JSON.stringify(message.content).includes('image omitted'))
  check(droppedImage !== undefined && JSON.stringify(droppedImage.content).includes('archive='), 'E6 dropped write-time image is archived and referenced')
  const imageText = droppedImage.content.map(block => block.text ?? '').join('')
  const imageArchivePath = imageText.split('archive=')[1]?.split(' #')[0]?.split(' —')[0]?.trim()
  check(typeof imageArchivePath === 'string' && (await fs.stat(imageArchivePath)).size > 0, 'E7 archived image bytes are retrievable after original path is no longer needed')
  check((await fs.readFile(path.join(workspace, 'one.png'))).equals(pngBytes), 'E8 image archive does not alter the user file')

  const usageLines = (await fs.readFile(usagePath, 'utf8')).split(String.fromCharCode(10)).filter(Boolean)
  check(usageLines.length >= 10, 'E9 real provider usage samples are recorded on message_end')
  const lastUsage = JSON.parse(usageLines.at(-1))
  check(lastUsage.modelKey === 'scripted/fixture' && lastUsage.promptTokens > 0 && typeof lastUsage.cacheHitRate === 'number', 'E10 usage sample carries model key, prompt tokens and cache hit rate')

  const convo = call => JSON.stringify((call?.messages ?? []).filter(message => message.role !== 'system'))
  const afterCompress = convo(calls[10])
  check(afterCompress.includes('SuperPi 上下文摘要块 b1') && afterCompress.includes('摘要：第一段工作决定与精确错误'), 'E11 compressed block is rendered at the front of the next request')
  check(!afterCompress.includes('context_compress'), 'E12 successful compress call and receipt are hidden from the request view')
  check(!afterCompress.includes('UNIQUE-MARKER-5'), 'E13 compressed source messages are removed from the request view')
  check(convo(calls[11]).includes('UNIQUE-MARKER-5') && convo(calls[11]).includes('context_search'), 'E14 context_search finds folded original details')
  const restored = convo(calls[12])
  check(restored.includes('context_restore') && restored.includes('UNIQUE-MARKER-5') && restored.includes('要点与决定。'), 'E15 context_restore returns the original folded text by blockId')
  check(branchA.some(entry => entry.type === 'custom' && entry.customType === 'superpi-context-block'), 'E16 block state is persisted as a custom branch entry')

  await writeSettings({ enabled: true, targetRatio: 0.9, keepRecentTurns: 2, keepRecentMessages: 20, semanticFold: false })
  const smB = SessionManager.create(workspace, path.join(temp, 'sessions-b'))
  for (let i = 0; i < 5; i += 1) {
    smB.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Q' + String(i) + ' ' + 'X'.repeat(2000) }], timestamp: 100 + i * 2 })
    smB.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'A' + String(i) + ' ' + 'Y'.repeat(2000) }], api: 'openai-completions', provider: 'scripted', model: 'small', usage, stopReason: 'stop', timestamp: 101 + i * 2 })
  }
  const lastEntry = smB.getBranch().at(-1)
  smB.appendContextEdit(lastEntry.id, { content: [{ type: 'text', text: 'A4 edited' }] })
  const sessionB = await createAgentSession({
    cwd: workspace, agentDir, sessionManager: smB,
    settingsManager: SettingsManager.inMemory({ defaultProvider: 'scripted', defaultModel: 'small', retry: { enabled: false }, compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 100 } }),
    tools: [],
  })
  const small = sessionB.session
  const events = []
  small.subscribe(event => events.push(event))
  let smallCalls = 0
  small.agent.streamFunction = streamFor(() => { smallCalls += 1; return 'done' })
  await small.bindExtensions({ mode: 'tui', uiContext: {}, onError: error => { throw error } })
  await small.prompt('continue')
  const abortedThreshold = events.filter(event => event.type === 'compaction_end' && event.reason === 'threshold' && event.aborted === true)
  check(abortedThreshold.length >= 1, 'E17 native threshold compaction is cancelled by the guard extension')
  check(small.sessionManager.getBranch().every(entry => entry.type !== 'compaction'), 'E18 no one-shot native compaction entry is written while guard owns the window')
  check(smallCalls === 1, 'E19 request continues after the threshold compaction is cancelled')
  check(convo(calls[0]).includes('read big file') && !convo(calls[0]).includes('[m00001]'), 'E20 default messageRefLabels=false keeps 0.78 request bytes unlabeled')

  await writeSettings({
    enabled: true, targetRatio: 0.5, keepRecentTurns: 2, keepRecentMessages: 20, archiveToolResultChars: 0, semanticFold: true,
    semanticGrowthTokens: 1000000, semanticMinFoldTokens: 1000000, semanticLowerBoundRatio: 1, semanticMinRangeChars: 100, semanticMaxSummaryChars: 1000,
    protectedTools: [], protectedLatestTools: [], preserveRecentTools: [], protectedUserPatterns: [],
    promptPack: 'base', promptPacks: { base: { philosophy: 'BASE-PHIL-PACK' }, modelpack: { philosophy: 'MODEL-PHIL-PACK', hygiene: 'MODEL-HYG-PACK' } },
    providers: { scripted: { targetRatio: 0.6, promptPack: 'modelpack' } },
    models: { 'scripted/fixture': { targetRatio: 0.65 } },
    messageRefLabels: true,
  })
  const sessionC = await createAgentSession({
    cwd: workspace, agentDir,
    sessionManager: SessionManager.create(workspace, path.join(temp, 'sessions-c')),
    settingsManager: SettingsManager.inMemory({ defaultProvider: 'scripted', defaultModel: 'fixture', retry: { enabled: false }, compaction: { enabled: false } }),
    tools: ['context_compress', 'context_search', 'context_restore'],
  })
  const labeled = sessionC.session
  const labeledCalls = []
  let labeledStep = 0
  labeled.agent.streamFunction = streamFor((model, context) => {
    labeledCalls.push(context)
    let reply
    if (labeledStep === 0) reply = 'C-REPLY-1 ' + 'z'.repeat(1000)
    else if (labeledStep === 1) reply = 'C-REPLY-2 ' + 'z'.repeat(1000)
    else if (labeledStep === 2) reply = 'C-REPLY-3 ' + 'z'.repeat(1000)
    else if (labeledStep === 3) reply = [toolCall('label-compress', 'context_compress', { startRef: 'm00003', endRef: 'm00004', summary: '摘要：C 第二轮决定', topic: 'C2' })]
    else if (labeledStep === 4) reply = [toolCall('label-search', 'context_search', { query: 'C-REPLY-2' })]
    else if (labeledStep === 5) reply = [toolCall('label-restore', 'context_restore', { ref: 'm00004', maxChars: 10000 })]
    else reply = 'c done'
    labeledStep += 1
    return reply
  })
  await labeled.bindExtensions({ mode: 'tui', uiContext: {}, onError: error => { throw error } })
  for (let i = 1; i <= 4; i += 1) await labeled.prompt('c prompt ' + String(i))
  const firstUserText = call => {
    const message = (call?.messages ?? []).find(item => item.role === 'user')
    if (!message) return ''
    return Array.isArray(message.content) ? message.content.map(block => block.text ?? '').join('') : String(message.content ?? '')
  }
  check(JSON.stringify(labeledCalls[0]?.messages?.[0] ?? {}).includes('MODEL-PHIL-PACK') &&
    JSON.stringify(labeledCalls[0]?.messages?.[0] ?? {}).includes('MODEL-HYG-PACK') &&
    !JSON.stringify(labeledCalls[0]?.messages?.[0] ?? {}).includes('BASE-PHIL-PACK'), 'E21 provider/model prompt pack overrides the system prompt sections')
  check(firstUserText(labeledCalls[0]).startsWith('[m00001] c prompt 1'), 'E22 messageRefLabels=true prefixes real requests with stable mNNNNN labels')
  const labeledConvo = call => JSON.stringify((call?.messages ?? []).filter(message => message.role !== 'system'))
  const afterLabelCompress = labeledConvo(labeledCalls[4])
  check(afterLabelCompress.includes('SuperPi 上下文摘要块 b1') && afterLabelCompress.includes('摘要：C 第二轮决定'), 'E23 context_compress accepts mNNNNN label refs and renders the block')
  check(!afterLabelCompress.includes('C-REPLY-2') && !afterLabelCompress.includes('context_compress'), 'E24 labeled compress hides the source and the successful compress call')
  check(afterLabelCompress.includes('[m00005] c prompt 3'), 'E25 remaining messages keep their original raw-order labels (append-only prefix)')
  check(labeledConvo(labeledCalls[5]).includes('C-REPLY-2') && labeledConvo(labeledCalls[5]).includes('context_search'), 'E26 context_search finds the labeled folded source')
  check(labeledConvo(labeledCalls[6]).includes('context_restore') && labeledConvo(labeledCalls[6]).includes('C-REPLY-2'), 'E27 context_restore accepts mNNNNN labels and returns the original text')

  console.log('PASS (' + String(checks) + ' checks)')
} finally {
  await fs.rm(temp, { recursive: true, force: true })
}
