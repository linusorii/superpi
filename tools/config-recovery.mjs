#!/usr/bin/env node
/**
 * 配置备份 / 恢复 / 演练命令行（0.82.0）。
 *
 * 用法：
 *   node tools/config-recovery.mjs --status [--home <dir>] [--agent-dir <dir>]
 *   node tools/config-recovery.mjs --backup <dir>
 *   node tools/config-recovery.mjs --restore <dir> --target <dir>
 *   node tools/config-recovery.mjs --drill [--keep] [--temp-root <dir>]
 *
 * 只处理已知配置文件；恢复先全量校验再原子写入；演练不触碰真实配置。
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  configRecoveryStatus,
  createConfigBackup,
  restoreConfigBackup,
  runRecoveryDrill,
} from '../src/config-recovery.mjs'
import { runtimeSessionOptions } from '../src/runtime-extensions.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function parseArgs(argv) {
  const args = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) { args._.push(token); continue }
    const key = token.slice(2)
    if (key === 'drill' || key === 'status' || key === 'keep' || key === 'json') { args[key] = true; continue }
    if (key === 'backup' || key === 'restore' || key === 'target' || key === 'home' || key === 'agent-dir' || key === 'temp-root') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) return { error: '参数 --' + key + ' 缺少值' }
      args[key] = value
      index += 1
      continue
    }
    return { error: '未知参数 --' + key }
  }
  return args
}

function usage() {
  return [
    '用法：',
    '  node tools/config-recovery.mjs --status [--home <dir>] [--agent-dir <dir>]',
    '  node tools/config-recovery.mjs --backup <dir> [--home <dir>] [--agent-dir <dir>]',
    '  node tools/config-recovery.mjs --restore <dir> --target <dir>',
    '  node tools/config-recovery.mjs --drill [--keep] [--temp-root <dir>] [--home <dir>] [--agent-dir <dir>]',
  ].join('\n')
}

function resolveContext(args) {
  const home = typeof args.home === 'string' && args.home !== '' ? path.resolve(args.home) : os.homedir()
  const agentDir = typeof args['agent-dir'] === 'string' && args['agent-dir'] !== ''
    ? path.resolve(args['agent-dir'])
    : runtimeSessionOptions({ packageDir: root, env: process.env, home, cwd: process.cwd() }).agentDir
  return { home, agentDir }
}

function printResult(args, result) {
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (result.ok === false) {
    console.log('失败：' + String(result.error ?? '未知错误'))
    return
  }
  if (result.files !== undefined && result.backupDir !== undefined) {
    console.log('恢复演练：' + (result.ok ? '通过' : '失败'))
    console.log('临时目录：' + result.base + (result.cleaned ? '（已清理）' : ''))
    console.log('文件数：' + String(result.count ?? result.files.length))
    for (const item of result.files) {
      console.log('  ' + item.key + ' · ' + String(item.bytes) + ' 字节 · 校验和' + (item.checksumMatch ? '一致' : '不一致') + ' · JSON ' + (item.jsonValid ? '合法' : '非法'))
    }
    return
  }
  if (result.manifestPath !== undefined) {
    console.log('备份完成：' + result.target)
    console.log('manifest：' + result.manifestPath)
    console.log('文件数：' + String(result.files.length) + ' · 总字节：' + String(result.bytes))
    for (const item of result.files) console.log('  ' + item.key + ' → ' + item.backup)
    return
  }
  if (result.target !== undefined && result.files !== undefined) {
    console.log('恢复完成：' + result.target)
    console.log('文件数：' + String(result.files.length))
    for (const item of result.files) console.log('  ' + item.key + ' → ' + item.target)
    return
  }
  if (result.existing !== undefined) {
    console.log('配置恢复状态：')
    console.log('home：' + result.home)
    console.log('agentDir：' + result.agentDir)
    console.log('已存在：' + String(result.existing) + ' / ' + String(result.files.length))
    for (const item of result.files) {
      console.log('  ' + item.key + ' · ' + (item.exists ? String(item.bytes) + ' 字节' : '未配置') + ' · ' + item.path)
    }
    return
  }
  console.log(JSON.stringify(result, null, 2))
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    console.error(args.error)
    console.error(usage())
    return 1
  }
  const context = resolveContext(args)
  let result
  if (args.drill) {
    result = runRecoveryDrill({ ...context, tempRoot: args['temp-root'], keep: args.keep === true })
  } else if (args.status) {
    result = { ok: true, ...configRecoveryStatus(context) }
  } else if (typeof args.backup === 'string') {
    result = createConfigBackup({ ...context, target: args.backup })
  } else if (typeof args.restore === 'string') {
    if (typeof args.target !== 'string' || args.target === '') {
      console.error('--restore 需要同时提供 --target <dir>')
      console.error(usage())
      return 1
    }
    result = restoreConfigBackup({ backup: args.restore, target: args.target })
  } else {
    console.error(usage())
    return 1
  }
  printResult(args, result)
  return result.ok === false ? 1 : 0
}

process.exitCode = main()
