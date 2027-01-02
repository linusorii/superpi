#!/usr/bin/env node
/**
 * 架构文档门禁（0.80.0）：模块地图覆盖完整、引用有效、ADR 字段齐全。
 *
 * 为什么需要它：AGENTS.md 的散文表格无法机器核对「新增文件有没有登记」；
 * 没有 ADR 时，AI 只能看到实现，看不到「为什么这样设计、否决了什么」。
 * 这份门禁把两者变成可验证资产，防止地图与 ADR 漂移。
 *
 * 跑法：node test/architecture-docs.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
function section(title) {
  console.log('')
  console.log('── ' + title)
}

function listFiles(dir, filter) {
  const full = path.join(root, dir)
  if (!fs.existsSync(full)) return []
  return fs.readdirSync(full, { withFileTypes: true })
    .filter(entry => entry.isFile() && filter(entry.name))
    .map(entry => dir + '/' + entry.name)
}

function patternToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
  return new RegExp('^' + escaped + '$')
}

function matches(pattern, file) {
  if (pattern.includes('*')) return patternToRegExp(pattern).test(file)
  return pattern === file
}

function uncovered(files, modules) {
  return files.filter(file => !modules.some(module => module.paths.some(pattern => matches(pattern, file))))
}

const ADR_HEADINGS = ['## 状态', '## 背景', '## 决策', '## 否决方案', '## 后果', '## 失效条件']

function validateAdr(text) {
  const failures = []
  for (const heading of ADR_HEADINGS) {
    const index = text.indexOf(heading)
    if (index < 0) { failures.push('缺少小节 ' + heading); continue }
    const rest = text.slice(index + heading.length)
    const next = rest.search(/\n##\s+/)
    const body = (next < 0 ? rest : rest.slice(0, next)).trim()
    if (body === '') failures.push(heading + ' 内容为空')
  }
  return failures
}

const ALL_SOURCE_FILES = [
  'index.js',
  'client.js',
  ...listFiles('src', name => name.endsWith('.mjs')),
  ...listFiles('extensions', name => name.endsWith('.mjs') || name.endsWith('.ts')),
  ...listFiles('tools', name => name.endsWith('.mjs')),
  ...listFiles('test', name => name.endsWith('.mjs')),
  ...listFiles('test/fixtures', () => true),
]

try {
  const mapPath = path.join(root, 'docs', 'architecture', 'module-map.json')
  ok(fs.existsSync(mapPath), '模块地图文件存在')
  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))

  section('A. 模块地图结构')
  ok(map.version === 1, '模块地图 version = 1')
  ok(Array.isArray(map.modules) && map.modules.length > 0, '模块地图含 modules')
  const ids = new Set()
  for (const module of map.modules) {
    ok(typeof module.id === 'string' && module.id.length > 0, '模块 id 非空')
    ok(!ids.has(module.id), '模块 id 唯一：' + String(module.id))
    ids.add(module.id)
    ok(typeof module.layer === 'string' && module.layer.length > 0, module.id + ' 有 layer')
    ok(typeof module.responsibility === 'string' && module.responsibility.length > 0, module.id + ' 有 responsibility')
    ok(Array.isArray(module.paths) && module.paths.length > 0, module.id + ' 有 paths')
    ok(Array.isArray(module.entrypoints) && module.entrypoints.length > 0, module.id + ' 有 entrypoints')
    ok(Array.isArray(module.docs) && module.docs.length > 0, module.id + ' 有 docs')
    for (const doc of module.docs) ok(fs.existsSync(path.resolve(root, doc)), module.id + ' 文档存在：' + doc)
    for (const pattern of module.paths) {
      const hit = ALL_SOURCE_FILES.some(file => matches(pattern, file))
      ok(hit, module.id + ' 路径模式至少命中一个文件：' + pattern)
    }
  }

  section('B. 源码覆盖完整')
  const missing = uncovered(ALL_SOURCE_FILES, map.modules)
  ok(missing.length === 0, '所有源码文件被模块地图覆盖；未登记：' + missing.join(', '))
  ok(ALL_SOURCE_FILES.length > 50, '源码文件枚举非空且覆盖真实仓库（' + String(ALL_SOURCE_FILES.length) + '）')
  {
    const sample = uncovered(['src/new-unregistered.mjs'], map.modules)
    ok(sample.length === 1 && sample[0] === 'src/new-unregistered.mjs', '自验：未登记的新文件会被判红')
  }

  section('C. ADR 完整性')
  const adrDir = path.join(root, 'docs', 'adr')
  const adrFiles = fs.readdirSync(adrDir).filter(name => /^\d{4}-[a-z0-9-]+\.md$/.test(name)).sort()
  ok(adrFiles.length >= 1, '至少存在一份 ADR')
  const adrNumbers = new Set()
  const adrIndex = fs.readFileSync(path.join(adrDir, 'README.md'), 'utf8')
  for (const name of adrFiles) {
    const number = name.slice(0, 4)
    ok(!adrNumbers.has(number), 'ADR 编号唯一：' + number)
    adrNumbers.add(number)
    const text = fs.readFileSync(path.join(adrDir, name), 'utf8')
    const failures = validateAdr(text)
    ok(failures.length === 0, name + ' 必填小节完整：' + failures.join('; '))
    ok(adrIndex.includes('(' + name + ')'), 'ADR 索引链接到 ' + name)
  }
  {
    const bad = validateAdr('# 0000 坏样本\n\n## 状态\n已采纳\n')
    ok(bad.length > 0, '自验：缺少必填小节的 ADR 会被判红')
  }

  section('D. 流程接入')
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
  ok(agents.includes('docs/architecture/module-map.json'), 'AGENTS.md 路标指向模块地图')
  ok(agents.includes('docs/adr/'), 'AGENTS.md 路标指向 ADR')
  ok(/更新.*(地图|module-map).*ADR|更新.*ADR.*(地图|module-map)/i.test(agents), '新增能力流程要求更新地图与 ADR')
} catch (error) {
  failed += 1
  console.error('FAIL: ' + (error && error.stack ? error.stack : String(error)))
}

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
