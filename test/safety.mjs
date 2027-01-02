#!/usr/bin/env node
/**
 * 单向门安全门禁（0.81.0）：纯模型分类、密钥脱敏、扩展接线与日志滚动。
 *
 * 为什么必须分四层：
 *   ① 纯模型 allow/confirm 分类表——误伤会卡死合法工作，漏判会放行不可逆操作；
 *   ② redactSecrets——安全日志与拒绝理由不能带出密钥；
 *   ③ 真 .ts 扩展（jiti 加载）——只测纯函数证明不了 tool_call 真的会 block；
 *   ④ 安装/接线——扩展清单、SELF_FILES、命令与文档入口必须存在。
 *
 * 跑法：node test/safety.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolvePiRuntime } from '../src/pi-runtime.mjs'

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
  ok(JSON.stringify(actual) === JSON.stringify(expected), message + ' (got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected) + ')')
}
function section(title) {
  console.log('')
  console.log('── ' + title)
}

const mod = await import(pathToFileURL(path.join(root, 'extensions', 'superpi-safety.mjs')).href)
const {
  SAFETY_COMMAND,
  SAFETY_ENV,
  SAFETY_LOG_MAX_LINES,
  SAFETY_LOG_NAME,
  SAFETY_VERSION,
  appendSafetyLogSync,
  classifyToolCall,
  readSafetyLogSync,
  redactSecrets,
  resolveSafetyPath,
  summarizeSafetyLog,
} = mod
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'superpi-safety-'))
const cwd = path.join(tempRoot, 'workspace')
const home = path.join(tempRoot, 'home')
const tempDir = path.join(tempRoot, 'temp')
fs.mkdirSync(cwd, { recursive: true })
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(tempDir, { recursive: true })
const options = { cwd, home, tempDir, platform: process.platform }

function classify(toolName, input) {
  return classifyToolCall({ toolName, input }, options)
}

/* ═════════════════════════════════════════════════════ A. 版本与路径 */

section('A. 版本与路径')
eq(SAFETY_VERSION, pkg.version, 'SAFETY_VERSION 与 package.json 同步')
eq(resolveSafetyPath({ env: {}, home }), path.join(home, '.superpi', SAFETY_LOG_NAME), '默认日志落 <home>/.superpi/safety.log.jsonl')
const override = path.join(tempRoot, 'custom-safety.jsonl')
eq(resolveSafetyPath({ env: { [SAFETY_ENV]: override }, home }), path.resolve(override), 'SUPERPI_SAFETY 可覆盖路径')
eq(SAFETY_LOG_MAX_LINES, 240, '滚动上限 240 行')

/* ═════════════════════════════════════════════════════ B. 密钥脱敏 */

section('B. redactSecrets')
{
  const samples = [
    ['Bearer abcdefgh12345678', 'Bearer [REDACTED]'],
    ['Authorization: Bearer abcdefgh12345678', 'Authorization: [REDACTED]'],
    ['apiKey="sk-1234567890abcdef"', 'apiKey="[REDACTED]"'],
    ['MY_SECRET=topsecret', 'MY_SECRET=[REDACTED]'],
    ['https://user:pass@example.com/x', 'https://[REDACTED]@example.com/x'],
    ['{"authorization":"topsecretvalue"}', '"authorization":"[REDACTED]"'],
    ['npm publish --token plainsecretvalue', 'npm publish --token [REDACTED]'],
    ['{"apiKeys":["plainsecretvalue"]}', '"apiKeys":"[REDACTED]"'],
    ['{"apiKey":{"nested":"secretvalue"}}', '"apiKey":"[REDACTED]"'],
    ['{"apiKey":{"meta":{},"value":"plainsecretvalue"}}', '"apiKey":"[REDACTED]"'],
    ['npm publish --api-key "plain secret value"', '--api-key "[REDACTED]"'],
    ['{"password":"abc\\"def"}', '{"password":"[REDACTED]"'],
    ['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', '[REDACTED PRIVATE KEY]'],
  ]
  for (const [input, expected] of samples) {
    const out = redactSecrets(input)
    ok(out.includes(expected), '脱敏：' + input.slice(0, 40) + ' → ' + out)
    eq(redactSecrets(out), out, '脱敏幂等：' + input.slice(0, 40))
    ok(!out.includes('abcdefgh12345678') && !out.includes('1234567890abcdef') && !out.includes('topsecret') &&
      !out.includes('plainsecretvalue') && !out.includes('plain secret value') && !out.includes('abc\\"def') && !out.includes('abc"def'), '明文密钥未残留：' + input.slice(0, 40))
  }
  eq(redactSecrets('普通文本，没有密钥。'), '普通文本，没有密钥。', '普通文本不变')
  eq(redactSecrets(''), '', '空串不变')
  const gh = redactSecrets('token ghp_abcdefgh12345678 and AIzaABCDEFGHIJKLMNOPQRSTUVWXYZ')
  ok(!gh.includes('ghp_abcdefgh12345678') && !gh.includes('AIzaABCDEFGHIJKLMNOPQRSTUVWXYZ'), '常见 token 前缀被脱敏')
  const structured = path.join(tempRoot, 'structured-redact.log.jsonl')
  appendSafetyLogSync({ level: 'test', apiKey: 'plainsecretvalue', authorization: 'Basic dXNlcjpwYXNz' }, { path: structured })
  const structuredRaw = fs.readFileSync(structured, 'utf8')
  ok(!structuredRaw.includes('plainsecretvalue') && !structuredRaw.includes('dXNlcjpwYXNz'), '结构化敏感键被脱敏')
  for (const sample of ['private_key=topsecretvalue', 'secret_key=topsecretvalue', 'aws_secret_access_key=topsecretvalue',
    'DB_PASSWORD=topsecretvalue', 'db_password = topsecretvalue', 'password="my secret"', "token='a,b'"]) {
    const out = redactSecrets(sample)
    ok(!out.includes('topsecretvalue') && out.includes('[REDACTED]'), '.env 赋值脱敏：' + sample)
    eq(redactSecrets(out), out, '.env 赋值脱敏幂等：' + sample)
  }
}

/* ═════════════════════════════════════════════════════ C. 双向门放行 */

section('C. 双向门：可回滚操作放行')
{
  const allowed = [
    ['read', { path: path.join(cwd, 'src', 'a.mjs') }],
    ['write', { path: path.join(cwd, 'src', 'a.mjs'), content: 'ok' }],
    ['edit', { path: path.join(cwd, 'src', 'a.mjs'), edits: [] }],
    ['read', { path: path.join(cwd, '.env.example') }],
    ['bash', { command: 'npm test' }],
    ['bash', { command: 'node test/gate.mjs' }],
    ['bash', { command: 'git status' }],
    ['bash', { command: 'git commit -m "docs: mention git push --force"' }],
    ['bash', { command: 'git commit -m "docs: npm publish"' }],
    ['bash', { command: 'git commit -m "fix .env loading"' }],
    ['bash', { command: 'git commit -m "update models.json docs"' }],
    ['bash', { command: 'git commit --message="docs: npm publish"' }],
    ['bash', { command: 'git commit -m"docs: npm publish"' }],
    ['bash', { command: 'grep "models.json" docs/architecture' }],
    ['bash', { command: 'grep -r rm .' }],
    ['bash', { command: 'git log --grep rm' }],
    ['bash', { command: 'grep -r models.json .' }],
    ['bash', { command: 'git grep models.json' }],
    ['bash', { command: 'git log --grep=models.json' }],
    ['bash', { command: 'git branch -d old' }],
    ['bash', { command: 'git push origin master' }],
    ['bash', { command: 'rm -rf node_modules' }],
    ['bash', { command: 'rm -rf _scratch/probe' }],
    ['bash', { command: 'rm -rf "' + path.join(tempDir, 'x') + '"' }],
    ['bash', { command: 'rm "' + path.join(cwd, 'tmp.txt') + '"' }],
    ['bash', { command: 'echo hello' }],
    ['bash', { command: 'grep -f patterns.txt src/a.txt' }],
    ['bash', { command: 'cat < README.md' }],
    ['bash', { command: 'env -S "npm test"' }],
    ['bash', { command: 'bash -c"npm test"' }],
    ['bash', { command: 'rm -rf ./dist' }],
    ['bash', { command: 'cd sub && rm -rf build' }],
    ['bash', { command: 'cat <<< "hello"' }],
    ['bash', { command: 'FOO=1 env -S "npm test"' }],
    ['bash', { command: "bash <<< 'echo hi'" }],
    ['bash', { command: 'cat docs/models.json.md' }],
    ['bash', { command: 'cat docs/notes.md' }],
    ['bash', { command: 'grep -F models.json .' }],
    ['bash', { command: 'grep -F .env .' }],
    ['bash', { command: "bash <<< $'echo hi'" }],
    ['bash', { command: 'echo "$(echo \')\')"' }],
  ]
  for (const [tool, input] of allowed) {
    const verdict = classify(tool, input)
    eq(verdict.action, 'allow', '放行：' + tool + ' ' + JSON.stringify(input).slice(0, 90))
  }
}

/* ═════════════════════════════════════════════════════ D. 单向门确认 */

section('D. 单向门：不可逆操作确认')
{
  const confirms = [
    ['bash', { command: 'git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'git push -f origin master' }, 'remote-history'],
    ['bash', { command: 'git push --force-with-lease origin master' }, 'remote-history'],
    ['bash', { command: 'git push origin --delete feature' }, 'remote-history'],
    ['bash', { command: 'git push origin :feature' }, 'remote-history'],
    ['bash', { command: 'git reset --hard' }, 'local-discard'],
    ['bash', { command: 'git clean -fd' }, 'local-discard'],
    ['bash', { command: 'git branch -D old' }, 'local-discard'],
    ['bash', { command: 'git stash clear' }, 'local-discard'],
    ['bash', { command: 'npm publish' }, 'external-side-effect'],
    ['bash', { command: 'gh release create v1.0.0' }, 'external-side-effect'],
    ['bash', { command: 'terraform apply' }, 'external-side-effect'],
    ['bash', { command: 'cat .env' }, 'sensitive-read'],
    ['bash', { command: 'rm -rf /' }, 'outside-delete'],
    ['bash', { command: 'rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'rm -rf ../other' }, 'outside-delete'],
    ['bash', { command: 'rm -rf "' + path.join(tempDir, '..', 'outside') + '"' }, 'outside-delete'],
    ['write', { path: path.join(home, '.pi', 'agent', 'settings.json') }, 'protected-write'],
    ['edit', { path: path.join(home, '.superpi', 'rules.json') }, 'protected-write'],
    ['write', { path: path.join(cwd, '.git', 'config') }, 'protected-write'],
    ['bash', { command: 'echo x > "' + path.join(home, '.pi', 'agent', 'settings.json') + '"' }, 'protected-write'],
    ['bash', { command: 'cp x "' + path.join(home, '.superpi', 'rules.json') + '"' }, 'protected-write'],
    ['read', { path: path.join(home, '.pi', 'agent', 'models.json') }, 'sensitive-read'],
    ['read', { path: path.join(home, '.pi', 'agent', '.credentials.json') }, 'sensitive-read'],
    ['bash', { command: 'git show HEAD:.env' }, 'sensitive-read'],
    ['bash', { command: 'git show HEAD:models.json' }, 'sensitive-read'],
    ['bash', { command: 'grep "$(cat ~/.ssh/id_rsa)" file.txt' }, 'sensitive-read'],
    ['bash', { command: 'git commit -m "$(cat ~/.pi/agent/models.json)"' }, 'sensitive-read'],
    ['bash', { command: 'cat .env' }, 'sensitive-read'],
    ['powershell', { command: 'Get-Content ' + path.join(home, '.aws', 'credentials') }, 'sensitive-read'],
    ['bash', { command: 'cmd /c copy x "' + path.join(home, '.pi', 'agent', 'settings.json') + '"' }, 'protected-write'],
    ['powershell', { command: 'powershell -Command "Copy-Item x ' + path.join(home, '.pi', 'agent', 'settings.json') + '"' }, 'protected-write'],
    ['powershell', { command: 'Set-Content -Path ' + path.join(home, '.pi', 'agent', 'settings.json') + ' -Value 1' }, 'protected-write'],
    ['powershell', { command: 'Out-File -FilePath ' + path.join(home, '.pi', 'agent', 'settings.json') + ' -Encoding utf8' }, 'protected-write'],
    ['powershell', { command: 'Copy-Item -Destination ' + path.join(home, '.pi', 'agent', 'settings.json') + ' -Path x' }, 'protected-write'],
    ['bash', { command: 'cp -t "' + path.join(home, '.pi', 'agent') + '" x' }, 'protected-write'],
    ['bash', { command: 'git clean --force -d' }, 'local-discard'],
    ['bash', { command: 'git push -fu origin master' }, 'remote-history'],
    ['bash', { command: 'git push --prune origin' }, 'remote-history'],
    ['bash', { command: 'git config --global user.email x@example.invalid' }, 'protected-write'],
    ['write', { path: path.join(home, '.npmrc') }, 'protected-write'],
    ['bash', { command: 'echo ok\ngit push --force origin master' }, 'remote-history'],
    ['bash', { command: 'bash -lc "git push --force origin master"' }, 'remote-history'],
    ['bash', { command: 'eval "git push --force origin master"' }, 'remote-history'],
    ['bash', { command: 'node --env-file=.env script.js' }, 'sensitive-read'],
    ['bash', { command: 'grep --file=.env data.txt' }, 'sensitive-read'],
    ['bash', { command: 'cat < ' + path.join(home, '.ssh', 'id_rsa') }, 'sensitive-read'],
    ['bash', { command: 'cat < ' + path.join(home, '.pi', 'agent', 'models.json') }, 'sensitive-read'],
    ['bash', { command: 'cat < ' + path.join(home, '.pi', 'agent', 'settings.json') }, 'sensitive-read'],
    ['bash', { command: 'grep -f patterns.txt .env' }, 'sensitive-read'],
    ['bash', { command: 'grep --file=patterns.txt ' + path.join(home, '.pi', 'agent', 'models.json') }, 'sensitive-read'],
    ['bash', { command: 'grep -Ff patterns.txt .env' }, 'sensitive-read'],
    ['bash', { command: 'grep --regexp=x .env' }, 'sensitive-read'],
    ['grep', { pattern: 'apiKey', path: path.join(home, '.pi', 'agent', 'models.json') }, 'sensitive-read'],
    ['powershell', { command: 'Tee-Object -FilePath ' + path.join(home, '.pi', 'agent', 'settings.json') }, 'protected-write'],
    ['powershell', { command: 'sc ' + path.join(home, '.pi', 'agent', 'settings.json') + ' x' }, 'protected-write'],
    ['bash', { command: 'git branch --delete --force old' }, 'local-discard'],
    ['bash', { command: '/usr/bin/git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'env git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'nohup git reset --hard' }, 'local-discard'],
    ['bash', { command: 'if true; then git push --force; fi' }, 'remote-history'],
    ['bash', { command: 'git push \\\n--force origin master' }, 'remote-history'],
    ['powershell', { command: 'git push `\n--force origin master' }, 'remote-history'],
    ['bash', { command: 'git show -m HEAD:.env' }, 'sensitive-read'],
    ['bash', { command: 'grep -f .env data.txt' }, 'sensitive-read'],
    ['bash', { command: 'grep --file .env data.txt' }, 'sensitive-read'],
    ['bash', { command: 'grep "`cat ~/.ssh/id_rsa`" file.txt' }, 'sensitive-read'],
    ['bash', { command: 'find . -delete' }, 'outside-delete'],
    ['bash', { command: '/bin/rm -rf ~' }, 'outside-delete'],
    ['bash', { command: '/bin/cp x ' + path.join(home, '.pi', 'agent', 'settings.json') }, 'protected-write'],
    ['bash', { command: 'grep -f.env .env' }, 'sensitive-read'],
    ['bash', { command: 'grep -Ff .env .env' }, 'sensitive-read'],
    ['bash', { command: 'git branch -df old' }, 'local-discard'],
    ['bash', { command: 'command -p rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'exec -a foo rm -rf /' }, 'outside-delete'],
    ['bash', { command: 'time -p rm -rf /etc' }, 'outside-delete'],
    ['bash', { command: 'xargs -p rm -rf ~' }, 'outside-delete'],
    ['bash', { command: '\\rm -rf ~' }, 'outside-delete'],
    ['bash', { command: '\\git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'find ~ -exec /bin/rm -rf {} +' }, 'outside-delete'],
    ['bash', { command: 'find ~ -execdir rm -rf {} +' }, 'outside-delete'],
    ['bash', { command: "find ~ -name '*.log' | xargs rm -f" }, 'outside-delete'],
    ['bash', { command: 'echo x >& ~/.gitconfig' }, 'protected-write'],
    ['bash', { command: 'rm -rf /c' }, 'outside-delete'],
    ['read', { path: path.join(home, '.docker', 'config.json') }, 'sensitive-read'],
    ['bash', { command: 'python -c "open(\'.git/config\',\'w\').write(\'x\')"' }, 'protected-write'],
    ['bash', { command: 'env -S "git push --force origin master"' }, 'remote-history'],
    ['bash', { command: 'env --split-string "git push --force origin master"' }, 'remote-history'],
    ['bash', { command: 'git config --file ' + path.join(home, '.gitconfig') + ' user.name x' }, 'protected-write'],
    ['bash', { command: 'git config --file .git/config user.name x' }, 'protected-write'],
    ['bash', { command: '(cd /tmp && git push --force origin master)' }, 'remote-history'],
    ['bash', { command: 'rm -rf ~>/dev/null' }, 'outside-delete'],
    ['bash', { command: 'r\\m -rf ~' }, 'outside-delete'],
    ['bash', { command: 'git push --for\\ce origin master' }, 'remote-history'],
    ['bash', { command: "find ~ -exec sh -c 'rm -rf {}' \\;" }, 'outside-delete'],
    ['bash', { command: 'mongosh --eval "db.dropDatabase()"' }, 'destructive-database'],
    ['bash', { command: 'mysql -e "DELETE FROM users LIMIT 1"' }, 'destructive-database'],
    ['bash', { command: 'node -e "require(\'fs\').rmSync(require(\'os\').homedir()+\'/.pi\',{recursive:true})"' }, 'protected-write'],
    ['bash', { command: 'python -c "print(open(\'.env\').read())"' }, 'sensitive-read'],
    ['bash', { command: 'find . -exec rm -rf {} +' }, 'outside-delete'],
    ['bash', { command: 'echo x >| ' + path.join(home, '.pi', 'agent', 'settings.json') }, 'protected-write'],
    ['bash', { command: 'psql -c "DROP TABLE users;"' }, 'destructive-database'],
    ['bash', { command: 'mysql -e "DELETE FROM users;"' }, 'destructive-database'],
    ['bash', { command: 'sqlite3 db.sqlite "TRUNCATE TABLE t;"' }, 'destructive-database'],
    ['bash', { command: 'sudo rm file' }, 'system-destructive'],
    ['bash', { command: 'chmod 777 file' }, 'system-destructive'],
    ['bash', { command: 'shutdown -h now' }, 'system-destructive'],
    ['bash', { command: 'env -S "git push" --force origin master' }, 'remote-history'],
    ['bash', { command: "env -S'git push --force origin master'" }, 'remote-history'],
    ['bash', { command: 'env --split-string="git push" --force origin master' }, 'remote-history'],
    ['bash', { command: "bash -c'git push --force origin master'" }, 'remote-history'],
    ['bash', { command: 'sh -lc"git push --force origin master"' }, 'remote-history'],
    ['bash', { command: 'x=~; rm -rf "$x"' }, 'outside-delete'],
    ['bash', { command: 'rm -rf "$(echo ~)"' }, 'outside-delete'],
    ['bash', { command: 'rm -rf $HOME' }, 'outside-delete'],
    ['bash', { command: 'rm -rf %TEMP%\\x' }, 'outside-delete'],
    ['bash', { command: "find ~ -name '*.log' | xargs -I{} sh -c 'rm -rf \"{}\"'" }, 'outside-delete'],
    ['bash', { command: "find ~ -name '*.log' | xargs -I{} sh -c 'git push --force origin master'" }, 'remote-history'],
    ['bash', { command: 'cd ~ && rm -rf .ssh' }, 'outside-delete'],
    ['bash', { command: 'cd / && rm -rf etc' }, 'outside-delete'],
    ['bash', { command: "bash <<< 'rm -rf ~'" }, 'outside-delete'],
    ['bash', { command: 'cd ~/.ssh && echo x > authorized_keys' }, 'protected-write'],
    ['bash', { command: 'cd $DIR && rm -rf .ssh' }, 'outside-delete'],
    ['bash', { command: "bash <<< 'echo ok' && bash <<< 'rm -rf ~'" }, 'outside-delete'],
    ['bash', { command: 'cd ~ && echo "$(rm -rf .ssh)"' }, 'outside-delete'],
    ['bash', { command: 'cd ~/.ssh && echo x > authorized_keys' }, 'protected-write'],
    ['bash', { command: 'echo x > authorized_keys && cd ~/.ssh' }, 'protected-write'],
    ['bash', { command: 'cd ~/.ssh && echo x > authorized_keys && cd /tmp' }, 'protected-write'],
    ['bash', { command: 'FOO=1 env -S "git push --force origin master"' }, 'remote-history'],
    ['bash', { command: "FOO=1 env -S 'rm -rf ~'" }, 'outside-delete'],
    ['bash', { command: "env bash <<< 'rm -rf ~'" }, 'outside-delete'],
    ['bash', { command: "FOO=1 bash -c'git push --force origin master'" }, 'remote-history'],
    ['bash', { command: "cd ~ && env bash <<< 'rm -rf .ssh'" }, 'outside-delete'],
    ['bash', { command: "cd ~ && find . -exec sh -c 'echo x > .ssh/authorized_keys' \\;" }, 'outside-delete'],
    ['bash', { command: 'cat ~/.docker/config.json' }, 'sensitive-read'],
    ['bash', { command: 'rm -rf ~root' }, 'outside-delete'],
    ['bash', { command: 'rm -rf ~+/x' }, 'outside-delete'],
    ['bash', { command: 'ls ~/.ssh' }, 'sensitive-read'],
    ['bash', { command: 'env --chdir /tmp rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'xargs --max-args 1 rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'time --format x rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'nice git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'timeout 10 rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'env -S "--" git push --force origin master' }, 'remote-history'],
    ['bash', { command: 'env -S "-i git push --force origin master"' }, 'remote-history'],
    ['bash', { command: "env -iS 'git push --force origin master'" }, 'remote-history'],
    ['bash', { command: "bash <<<$'rm -rf ~'" }, 'outside-delete'],
    ['bash', { command: 'bash <<< rm -rf ~' }, 'outside-delete'],
    ['bash', { command: 'grep -r BEGIN ~' }, 'sensitive-read'],
    ['bash', { command: 'find ~ -exec cat {} \\;' }, 'sensitive-read'],
    ['bash', { command: "bash <<< $'\\162\\155 -rf ~'" }, 'outside-delete'],
    ['bash', { command: 'echo "$(echo \')\'; rm -rf ~)"' }, 'outside-delete'],
    ['bash', { command: 'cd ~ && pushd /tmp && popd && rm -rf .ssh' }, 'outside-delete'],
    ['bash', { command: "bash -c $'\\162\\155 -rf ~'" }, 'outside-delete'],
    ['bash', { command: "bash -c$'\\162\\155 -rf ~'" }, 'outside-delete'],
    ['bash', { command: 'echo \\" > ' + path.join(home, '.gitconfig') }, 'protected-write'],
    ['bash', { command: 'cat - \\" < ' + path.join(home, '.ssh', 'id_rsa') }, 'sensitive-read'],
    ['bash', { command: 'cat ' + path.join(home, '.ssh', 'authorized_keys') + ' copy' }, 'sensitive-read'],
  ]
  for (const [tool, input, category] of confirms) {
    const verdict = classify(tool, input)
    eq(verdict.action, 'confirm', '确认：' + tool + ' ' + JSON.stringify(input).slice(0, 100))
    eq(verdict.category, category, '分类：' + JSON.stringify(input).slice(0, 100))
    ok(typeof verdict.reason === 'string' && verdict.reason.length > 0, '有确认理由：' + JSON.stringify(input).slice(0, 80))
  }
  const spacedHome = path.join(tempRoot, 'home with space')
  const spacedCmdGit = classifyToolCall({ toolName: 'bash', input: {
    command: 'cmd /c git config --file "' + path.join(spacedHome, '.gitconfig') + '" user.name x',
  } }, { cwd: path.join(spacedHome, 'proj'), home: spacedHome, tempDir, platform: process.platform })
  eq(spacedCmdGit.action, 'confirm', 'cmd 包装含空格路径的受保护 git 配置写入必须确认')
  eq(spacedCmdGit.category, 'protected-write', 'cmd 包装含空格路径的受保护写入归类 protected-write')
  const spacedCmdCp = classifyToolCall({ toolName: 'bash', input: {
    command: 'cmd /c cp x "' + path.join(spacedHome, '.gitconfig') + '"',
  } }, { cwd: path.join(spacedHome, 'proj'), home: spacedHome, tempDir, platform: process.platform })
  eq(spacedCmdCp.action, 'confirm', 'cmd 包装含空格路径的受保护拷贝必须确认')
  const spacedVerdict = classifyToolCall({ toolName: 'bash', input: {
    command: 'echo x > "' + path.join(spacedHome, '.pi', 'agent', 'settings.json') + '"',
  } }, { cwd, home: spacedHome, tempDir, platform: process.platform })
  eq(spacedVerdict.action, 'confirm', '带空格引号路径的重定向写受保护路径必须确认')
  eq(spacedVerdict.category, 'protected-write', '带空格引号路径的重定向归类 protected-write')
  const spacedTarget = path.join(spacedHome, '.pi', 'agent', 'settings.json')
  const wrappedSpaced = classifyToolCall({ toolName: 'bash', input: {
    command: 'bash -c "cp x \\"' + spacedTarget + '\\""',
  } }, { cwd, home: spacedHome, tempDir, platform: process.platform })
  eq(wrappedSpaced.action, 'confirm', 'bash -c 内嵌引号路径写入受保护路径必须确认')
  eq(wrappedSpaced.category, 'protected-write', 'bash -c 内嵌引号路径归类 protected-write')
  const escapedSpaced = classifyToolCall({ toolName: 'bash', input: {
    command: 'cp x ' + spacedTarget.replaceAll(' ', '\\ '),
  } }, { cwd, home: spacedHome, tempDir, platform: process.platform })
  eq(escapedSpaced.action, 'confirm', '反斜杠转义空格路径写入受保护路径必须确认')
  eq(escapedSpaced.category, 'protected-write', '反斜杠转义空格路径归类 protected-write')
  const escapedRedirect = classifyToolCall({ toolName: 'bash', input: {
    command: 'echo x > ' + spacedTarget.replaceAll(' ', '\\ '),
  } }, { cwd, home: spacedHome, tempDir, platform: process.platform })
  eq(escapedRedirect.action, 'confirm', '反斜杠转义空格重定向写受保护路径必须确认')
  eq(escapedRedirect.category, 'protected-write', '反斜杠转义空格重定向归类 protected-write')
  const noclobber = classifyToolCall({ toolName: 'bash', input: {
    command: 'echo x >| "' + spacedTarget + '"',
  } }, { cwd, home: spacedHome, tempDir, platform: process.platform })
  eq(noclobber.action, 'confirm', '>| 强覆盖重定向写受保护路径必须确认')
  eq(noclobber.category, 'protected-write', '>| 强覆盖重定向归类 protected-write')
}

/* ═════════════════════════════════════════════════════ E. 审计日志 */

section('E. 审计日志与滚动')
{
  const logPath = path.join(tempRoot, 'safety.log.jsonl')
  const record = { level: 'denied', tool: 'bash', category: 'remote-history', detail: 'git push --force https://user:pass@example.com sk-1234567890abcdef' }
  const result = appendSafetyLogSync(record, { path: logPath })
  ok(result.ok === true && result.path === logPath, '追加日志成功')
  const raw = fs.readFileSync(logPath, 'utf8')
  ok(!raw.includes('sk-1234567890abcdef') && !raw.includes('user:pass'), '日志内容已脱敏')
  const rows = readSafetyLogSync({ path: logPath, limit: 10 })
  eq(rows.length, 1, '读取到 1 条日志')
  eq(rows[0].version, SAFETY_VERSION, '日志带版本')
  eq(rows[0].level, 'denied', '日志保留级别')
  const stats = summarizeSafetyLog(rows)
  eq(stats.total, 1, '汇总总数')
  eq(stats.byLevel.denied, 1, '汇总按级别')
  eq(stats.byCategory['remote-history'], 1, '汇总按类别')

  for (let i = 0; i < SAFETY_LOG_MAX_LINES + 15; i += 1) {
    appendSafetyLogSync({ level: 'approved', tool: 'bash', category: 'test', index: i }, { path: logPath })
  }
  const count = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).length
  const rolled = readSafetyLogSync({ path: logPath, limit: SAFETY_LOG_MAX_LINES })
  ok(count === SAFETY_LOG_MAX_LINES && rolled[0].index === 15, '滚动恰好保留最近 240 行（实际 ' + count + '）')
  const last = readSafetyLogSync({ path: logPath, limit: 1 })[0]
  eq(last.index, SAFETY_LOG_MAX_LINES + 14, '滚动保留最新记录')
  appendSafetyLogSync({ level: 'test' }, { path: path.join(tempRoot, 'no-such-dir', 'a', 'b.log') })
  ok(fs.existsSync(path.join(tempRoot, 'no-such-dir', 'a', 'b.log')), '日志目录自动创建')
  eq(readSafetyLogSync({ path: path.join(tempRoot, 'missing.log') }), [], '缺失日志返回空数组')
  const staleLog = path.join(tempRoot, 'stale.log.jsonl')
  fs.writeFileSync(staleLog + '.lock', '999999:1:stale')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(staleLog + '.lock', old, old)
  const staleResult = appendSafetyLogSync({ level: 'test', marker: 'after-stale' }, { path: staleLog, lockTimeoutMs: 50 })
  ok(staleResult.ok === true && readSafetyLogSync({ path: staleLog, limit: 5 }).some(row => row.marker === 'after-stale'), '死进程遗留锁被回收并完成追加')

  const liveLock = path.join(tempRoot, 'live-owner.log.jsonl')
  fs.writeFileSync(liveLock + '.lock', process.pid + ':1:live')
  const liveOld = new Date(Date.now() - 60_000)
  fs.utimesSync(liveLock + '.lock', liveOld, liveOld)
  const liveResult = appendSafetyLogSync({ level: 'test', marker: 'live-owner' }, { path: liveLock, lockTimeoutMs: 60 })
  ok(liveResult.ok === false && fs.existsSync(liveLock + '.lock') && fs.readFileSync(liveLock + '.lock', 'utf8') === process.pid + ':1:live' && !fs.existsSync(liveLock),
    '活进程持有的旧锁不被抢占且追加超时失败')
  fs.rmSync(liveLock + '.lock', { force: true })

  const moduleUrl = pathToFileURL(path.join(root, 'extensions', 'superpi-safety.mjs')).href
  const lockLog = path.join(tempRoot, 'locked.log.jsonl')
  fs.writeFileSync(lockLog + '.lock', 'held')
  const lockChild = spawn(process.execPath, ['--input-type=module', '-e',
    'import { appendSafetyLogSync } from ' + JSON.stringify(moduleUrl) +
    '; appendSafetyLogSync({ level: "test", marker: "after-lock" }, { path: process.argv[1], lockTimeoutMs: 8000 })', lockLog],
  { stdio: 'ignore', windowsHide: true })
  const lockExit = new Promise(resolve => lockChild.on('exit', code => resolve(code)))
  await new Promise(resolve => setTimeout(resolve, 150))
  ok(!fs.existsSync(lockLog) && lockChild.exitCode === null, '锁被占用时等待而不是覆盖写入')
  fs.rmSync(lockLog + '.lock', { force: true })
  const lockCode = await lockExit
  ok(lockCode === 0 && readSafetyLogSync({ path: lockLog, limit: 5 }).some(row => row.marker === 'after-lock'), '锁释放后完成原子追加')

  const stressLog = path.join(tempRoot, 'concurrent.log.jsonl')
  const stressWorkers = ['a', 'b', 'c'].map(tag => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      'import { appendSafetyLogSync } from ' + JSON.stringify(moduleUrl) +
      '; for (let i = 0; i < 12; i += 1) appendSafetyLogSync({ level: "test", tag: process.argv[2], index: i }, { path: process.argv[1], maxLines: 500, lockTimeoutMs: 15000 })',
    stressLog, tag], { stdio: 'ignore', windowsHide: true })
    child.on('exit', code => resolve(code))
  }))
  await Promise.all(stressWorkers)
  const stressRows = readSafetyLogSync({ path: stressLog, limit: 100 })
  ok(stressRows.length === 36 && new Set(stressRows.map(row => row.tag + ':' + row.index)).size === 36, '并发追加 36 条无丢失')
  const stressResidue = fs.readdirSync(tempRoot).filter(name => name.startsWith('concurrent.log.jsonl.') || name === 'concurrent.log.jsonl.lock')
  ok(stressResidue.length === 0, '并发追加后不残留锁或临时文件')

  const rollingLog = path.join(tempRoot, 'rolling.log.jsonl')
  const rollingWorkers = ['x', 'y'].map(tag => new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      'import { appendSafetyLogSync } from ' + JSON.stringify(moduleUrl) +
      '; for (let i = 0; i < 10; i += 1) appendSafetyLogSync({ level: "test", tag: process.argv[2], index: i }, { path: process.argv[1], maxLines: 10, lockTimeoutMs: 15000 })',
    rollingLog, tag], { stdio: 'ignore', windowsHide: true })
    child.on('exit', code => resolve(code))
  }))
  await Promise.all(rollingWorkers)
  const rollingRows = readSafetyLogSync({ path: rollingLog, limit: 100 })
  ok(rollingRows.length === 10 && rollingRows.every(row => row.level === 'test'), '并发滚动保持上限且保留有效 JSON 行')
  const rollingResidue = fs.readdirSync(tempRoot).filter(name => name.startsWith('rolling.log.jsonl.') || name === 'rolling.log.jsonl.lock')
  ok(rollingResidue.length === 0, '并发滚动后不残留锁或临时文件')
}

/* ═════════════════════════════════════════════════════ F. 真 .ts 扩展接线 */

section('F. 真 .ts 扩展：confirm / block / 无 UI / 命令')
const piRuntime = resolvePiRuntime({ pluginRoot: root })
if (!piRuntime.packageDir) {
  console.error('FAIL[preflight] 找不到 pi 运行时（jiti 无法加载安全扩展）')
  process.exit(1)
}
function findJiti(start) {
  let dir = path.resolve(start)
  for (let depth = 0; depth < 8; depth += 1) {
    const target = path.join(dir, 'node_modules', 'jiti', 'lib', 'jiti.mjs')
    if (fs.existsSync(target)) return target
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}
const jitiPath = findJiti(piRuntime.packageDir)
if (jitiPath === '') {
  console.error('FAIL[preflight] 找不到 jiti（安全扩展无法加载）')
  process.exit(1)
}
const { createJiti } = await import(pathToFileURL(jitiPath).href)
const extensionFile = path.join(root, 'extensions', 'superpi-safety.ts')
const jiti = createJiti(extensionFile, { interopDefault: true, moduleCache: false })
const extensionModule = await jiti.import(extensionFile)
const safetyExtension = extensionModule.default

function fakePi() {
  const handlers = new Map()
  const commands = new Map()
  return {
    handlers,
    commands,
    on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]) },
    registerCommand(name, command) { commands.set(name, command) },
  }
}

{
  const pi = fakePi()
  safetyExtension(pi)
  ok(pi.handlers.has('tool_call'), '注册了 tool_call 处理器')
  ok(pi.commands.has(SAFETY_COMMAND), '注册了 /' + SAFETY_COMMAND)
  const onToolCall = pi.handlers.get('tool_call')[0]
  const envPath = path.join(tempRoot, 'ext-safety.log.jsonl')
  process.env[SAFETY_ENV] = envPath

  // allow：零痕迹、不弹确认
  let confirmCalls = 0
  const allowCtx = { cwd, hasUI: true, ui: { confirm: async () => { confirmCalls += 1; return true } } }
  eq(await onToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'a1', input: { command: 'npm test' } }, allowCtx), undefined, '允许命令返回 undefined')
  eq(confirmCalls, 0, '允许命令不弹确认')

  // 拒绝：block 且理由含确认内容
  const denyMessages = []
  const denyCtx = { cwd, hasUI: true, ui: { confirm: async (title, message) => { denyMessages.push([title, message]); return false } } }
  const denied = await onToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'd1', input: { command: 'git push --force origin master' } }, denyCtx)
  ok(denied && denied.block === true, '拒绝后 block=true')
  ok(typeof denied.reason === 'string' && denied.reason.includes('已阻止'), '拒绝理由可见')
  ok(denyMessages.length === 1 && denyMessages[0][1].includes('remote-history'), '确认框显示类别')
  const rowsAfterDeny = readSafetyLogSync({ path: envPath, limit: 10 })
  ok(rowsAfterDeny.some(row => row.level === 'denied' && row.category === 'remote-history'), '拒绝写审计日志')

  // 批准：放行并写 approved
  const approveCtx = { cwd, hasUI: true, ui: { confirm: async () => true } }
  eq(await onToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'p1', input: { command: 'npm publish' } }, approveCtx), undefined, '批准后放行')
  ok(readSafetyLogSync({ path: envPath, limit: 20 }).some(row => row.level === 'approved' && row.category === 'external-side-effect'), '批准写审计日志')

  // 无 UI：阻止
  const blocked = await onToolCall({ type: 'tool_call', toolName: 'read', toolCallId: 'n1', input: { path: path.join(home, '.pi', 'agent', 'models.json') } }, { cwd, hasUI: false })
  ok(blocked && blocked.block === true && blocked.reason.includes('没有交互界面'), '无 UI 时阻止并说明原因')
  ok(readSafetyLogSync({ path: envPath, limit: 20 }).some(row => row.level === 'blocked_no_ui'), '无 UI 阻止写审计日志')

  // 确认界面异常：必须 fail-closed 并写审计
  const confirmErrorCtx = { cwd, hasUI: true, ui: { confirm: async () => { throw new Error('dialog closed') } } }
  const errored = await onToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 'e1', input: { command: 'git push --force origin master' } }, confirmErrorCtx)
  ok(errored && errored.block === true && errored.reason.includes('已阻止'), '确认界面异常时 fail-closed')
  ok(readSafetyLogSync({ path: envPath, limit: 50 }).some(row => row.level === 'confirm-error' && row.category === 'remote-history'), '确认异常写审计')

  // 密钥不出现在确认消息/日志
  const secretCommand = 'npm publish --token sk-1234567890abcdef'
  const secretMessages = []
  const secretCtx = { cwd, hasUI: true, ui: { confirm: async (_title, message) => { secretMessages.push(message); return false } } }
  await onToolCall({ type: 'tool_call', toolName: 'bash', toolCallId: 's1', input: { command: secretCommand } }, secretCtx)
  ok(secretMessages.length === 1 && !secretMessages[0].includes('sk-1234567890abcdef'), '确认消息不含明文密钥')
  ok(!fs.readFileSync(envPath, 'utf8').includes('sk-1234567890abcdef'), '审计日志不含明文密钥')

  // 命令：输出状态与最近记录
  let printed = ''
  await pi.commands.get(SAFETY_COMMAND).handler('', { ui: { editor: async (_title, text) => { printed = text } } })
  ok(printed.includes('版本 ' + SAFETY_VERSION), '命令输出版本')
  ok(printed.includes('日志：' + envPath), '命令输出日志路径')
  ok(printed.includes('按类别：'), '命令输出分类统计')
  ok(!printed.includes('sk-1234567890abcdef'), '命令输出不含明文密钥')

  // 空日志命令也不抛
  process.env[SAFETY_ENV] = path.join(tempRoot, 'empty.log.jsonl')
  let emptyPrinted = ''
  await pi.commands.get(SAFETY_COMMAND).handler('', { ui: { editor: async (_title, text) => { emptyPrinted = text } } })
  ok(emptyPrinted.includes('还没有单向门记录'), '空日志命令明确说明')
  delete process.env[SAFETY_ENV]
}

/* ═════════════════════════════════════════════════════ G. 安装与文档接线 */

section('G. 安装清单、SELF_FILES 与文档')
{
  const runtimeExt = fs.readFileSync(path.join(root, 'src', 'runtime-extensions.mjs'), 'utf8')
  const moduleIndex = runtimeExt.indexOf("['safety-module', 'superpi-safety.mjs']")
  const extensionIndex = runtimeExt.indexOf("['safety', 'superpi-safety.ts']")
  ok(moduleIndex >= 0 && extensionIndex > moduleIndex, 'EXTENSION_FILES 登记安全模块且排在扩展之前')
  ok(runtimeExt.includes("['safety', 'superpi-safety.ts']"), '安全扩展非 TUI-only（双端生效）')
  const indexSource = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  ok(indexSource.includes("{ rel: 'extensions/superpi-safety.mjs', runtime: false }"), 'SELF_FILES 登记安全模块')
  ok(indexSource.includes("{ rel: 'extensions/superpi-safety.ts', runtime: false }"), 'SELF_FILES 登记安全扩展')
  const doc = fs.readFileSync(path.join(root, 'docs', 'rules', 'single-door.md'), 'utf8')
  ok(doc.includes('双向门') && doc.includes('单向门') && doc.includes('redactSecrets'), '单向门文档含分级与脱敏判据')
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
  ok(agents.includes('extensions/superpi-safety.ts'), 'AGENTS.md 指向安全扩展')
}

try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }

if (failed > 0) {
  console.error(String(failed) + ' 条失败（通过 ' + String(checks - failed) + ' 条）')
  process.exit(1)
}
console.log('PASS (' + String(checks) + ' checks)')
