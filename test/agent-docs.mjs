#!/usr/bin/env node
/**
 * AGENTS.md 路标门禁（0.80.0）：预算、索引与关键约束锚点。
 *
 * 为什么需要它：AGENTS.md 曾经 696 行 / 126,765 字节，把文件职责、禁止项事故取证与
 * 历史演进全部塞进常驻上下文。拆成路标 + 按需文档之后，必须有机器判据保证：
 *   ① 主文件不再膨胀；
 *   ② 索引里的本地链接真的存在；
 *   ③ 不可协商约束没有在拆分中丢失；
 *   ④ 迁出的详细内容仍在 docs 里可复核。
 *
 * 跑法：node test/agent-docs.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const agentsPath = path.join(root, 'AGENTS.md')
let checks = 0
let failed = 0
function ok(condition, message) {
  checks += 1
  if (condition) return
  failed += 1
  console.error('FAIL: ' + message)
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

const MAX_LINES = 160
const MAX_BYTES = 24000

const REQUIRED_LINKS = [
  'docs/architecture/module-map.json',
  'docs/architecture/files.md',
  'docs/architecture/README.md',
  'docs/adr/README.md',
  'docs/rules/prohibitions.md',
  'docs/rules/single-door.md',
  'docs/anti-product-patterns.md',
  'docs/parity.md',
  'docs/verification.md',
  'docs/github-sync.md',
  'docs/known-issues.md',
  'docs/history/0.4.0-0.10.0.md',
  'docs/friction/README.md',
]

const REQUIRED_ANCHORS = [
  '100% 对齐',
  'test/gate-inventory.json',
  '禁止给 pi 打补丁',
  '坏字节不许落盘',
  '/tmp',
  'restart-dsh.ps1',
  'git push --force',
  '单向门',
  '密钥边界',
  'package.json',
  'npm run sync',
]

const DETAIL_DOCUMENTS = [
  {
    file: 'docs/architecture/files.md',
    samples: ['两半架构', '`index.js`', '`client.js`', '`src/pi-rpc.mjs`'],
  },
  {
    file: 'docs/rules/prohibitions.md',
    samples: ['5.0.1', '用户 2026-11-19 原话', '禁止给 pi 打补丁', '禁止用 `/tmp` 在工具之间传文件', '禁止 `git push --force`'],
  },
  {
    file: 'docs/verification.md',
    samples: ['npm test', 'npm run test:all', 'standalone-verify.ps1'],
  },
  {
    file: 'docs/github-sync.md',
    samples: ['npm run sync', 'npm run sync -- --status', '禁止 `git push --force`'],
  },
  {
    file: 'docs/known-issues.md',
    samples: ['set_session_name', 'D-07', 'D-08'],
  },
  {
    file: 'docs/history/0.4.0-0.10.0.md',
    samples: ['历史演进', '0.9.2', '输入框能力对齐'],
  },
]

function localLinks(text) {
  const links = []
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = match[1]
    if (/^(https?:|mailto:|#)/i.test(target)) continue
    links.push(target.split('#')[0])
  }
  return links
}

/**
 * 纯校验函数：既检查真实文件，也能在门禁内部对已知坏样本验证「能红」。
 * 返回失败消息数组，空数组 = 通过。
 */
function validateAgentsDoc(text, exists) {
  const failures = []
  const lines = text.split(/\r?\n/).length
  const bytes = Buffer.byteLength(text, 'utf8')
  if (lines > MAX_LINES) failures.push('行数 ' + String(lines) + ' 超过预算 ' + String(MAX_LINES))
  if (bytes > MAX_BYTES) failures.push('字节数 ' + String(bytes) + ' 超过预算 ' + String(MAX_BYTES))
  const links = localLinks(text)
  for (const required of REQUIRED_LINKS) {
    if (!links.includes(required)) failures.push('缺少本地链接 ' + required)
  }
  for (const link of links) {
    if (!exists(link)) failures.push('链接目标不存在 ' + link)
  }
  for (const anchor of REQUIRED_ANCHORS) {
    if (!text.includes(anchor)) failures.push('缺少关键约束锚点 ' + anchor)
  }
  if (/^##\s+8\.\s*历史演进/m.test(text)) failures.push('历史演进仍留在主文件')
  return failures
}

try {
  const agents = fs.readFileSync(agentsPath, 'utf8')
  const exists = rel => fs.existsSync(path.resolve(root, rel))

  section('A. 路标预算与链接')
  const failures = validateAgentsDoc(agents, exists)
  ok(failures.length === 0, failures.join('; '))
  ok(agents.split(/\r?\n/).length <= MAX_LINES, 'AGENTS.md 行数 ≤ ' + MAX_LINES)
  ok(Buffer.byteLength(agents, 'utf8') <= MAX_BYTES, 'AGENTS.md 字节数 ≤ ' + MAX_BYTES)
  const links = localLinks(agents)
  ok(links.length >= REQUIRED_LINKS.length, '路标包含完整本地文档索引')
  for (const required of REQUIRED_LINKS) ok(links.includes(required), '路标链接 ' + required)

  section('B. 关键约束锚点')
  for (const anchor of REQUIRED_ANCHORS) ok(agents.includes(anchor), '关键约束锚点存在：' + anchor)
  ok(!/^##\s+8\.\s*历史演进/m.test(agents), '历史演进不在主文件')

  section('C. 迁出内容完整性')
  for (const doc of DETAIL_DOCUMENTS) {
    const full = path.join(root, doc.file)
    ok(fs.existsSync(full), '迁出文档存在：' + doc.file)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    ok(text.length > 500, doc.file + ' 非空且保留完整内容')
    for (const sample of doc.samples) ok(text.includes(sample), doc.file + ' 含锚点：' + sample)
  }

  section('D. 门禁自验（坏样本必须红）')
  {
    const missingAnchor = agents.replace('禁止给 pi 打补丁', '已删除')
    ok(validateAgentsDoc(missingAnchor, exists).some(message => message.includes('关键约束锚点')),
      '删除关键锚点会被判红')
    const missingLink = agents.replaceAll('docs/adr/README.md', 'docs/adr/missing.md')
    ok(validateAgentsDoc(missingLink, exists).length > 0, '删除/改动索引链接会被判红')
    const overBudget = agents + '\n' + Array.from({ length: MAX_LINES + 10 }, () => '填充').join('\n')
    ok(validateAgentsDoc(overBudget, exists).some(message => message.includes('超过预算')),
      '超过行数预算会被判红')
  }

  section('E. 脚本行尾契约')
  {
    const attributes = fs.readFileSync(path.join(root, '.gitattributes'), 'utf8')
    ok(/^\*\.bat\s+text\s+eol=crlf$/m.test(attributes), '.gitattributes 钉死 *.bat 为 CRLF')
    const batFiles = []
    const skip = new Set(['node_modules', '.git', '_scratch', '_archive', '.standalone', '.runtime', '.workbuddy', '.workbuddy-ai', 'research'])
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue
        const abs = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(abs)
        else if (/\.(bat|cmd)$/i.test(entry.name)) batFiles.push(abs)
      }
    }
    walk(root)
    ok(batFiles.length >= 3, '找到全部批处理脚本（' + String(batFiles.length) + '）')
    for (const file of batFiles.sort()) {
      const text = fs.readFileSync(file, 'utf8')
      const crlf = (text.match(/\r\n/g) || []).length
      const loneLf = (text.match(/(?<!\r)\n/g) || []).length
      ok(crlf > 0 && loneLf === 0, path.relative(root, file) + ' 必须是 CRLF 且无游离 LF')
    }
  }
} catch (error) {
  failed += 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : String(error)))
}

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
