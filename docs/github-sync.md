# 线上同步（GitHub）

> 从 `AGENTS.md` §9 迁出（0.80.0）。硬约束仍保留在 `AGENTS.md` 路标与 `docs/rules/prohibitions.md`。

代码在 <https://github.com/lwaaron/superpi>（**private**）：远端名 `origin`、分支 `master`、HTTPS，凭据只走本机 Git Credential Manager，**仓库里不放任何 token**。

用户 2026-11-17 定的规矩，逐字：「以后每次有新的版本提交都同步更新到线上 github，如果连不上网就先提交本地，如果连上了就提交本地之后同时提交线上 github。」落到代码里是三条硬约束：

1. **提交永不因网络失败**。`tools/git-hooks/post-commit` 把同步跑在后台（`&` 分离、永远 `exit 0`），离线时什么都不做，提交照旧落地。
2. **欠的提交会被补推**。`npm run sync` 每次都先 `ls-remote` 比对，不相等才推 —— 上次离线留下的提交下次自动跟着走。
3. **失败必须分得清**。`auth`（凭据/权限）/ `rejected`（线上分叉）/ `proxy`（代理配了但连不上）/ `offline`（连不上网）/ `failed` 五类不许合并：把认证失效说成离线，就会永远静默重试并以为「只是没网」。`proxy` 是 0.15.7 补的第五类 —— 实测事故：本机 `.gitconfig` 指向一个没启动的代理，于是每次同步都报 `offline`、钩子静默跳过，而直连 github 是通的；这两件事的处置**相反**（`offline` 等下次自动补推，`proxy` 必须人去看），合并就等于让同步永远推不上去还看不出来。

| 命令 | 用途 |
| --- | --- |
| `npm run sync` | 推当前分支 + 全部 tag。退出码 **0 已同步 · 2 离线待补推 · 3 要人处理 · 1 其它** |
| `npm run sync -- --status` | 只读：本地/线上 HEAD、待推几个提交、钩子装没装、最近 5 条同步日志 |
| `npm run sync -- --init` | 克隆丢了 `origin` 时补回 `https://github.com/lwaaron/superpi.git` |
| `npm run hooks` | 装 `.git/hooks/post-commit`（模板在 `tools/git-hooks/post-commit`，装出的文件与模板逐字节相同） |

禁止项（与第 5 节同级）：

- **禁止 `git push --force` / `--force-with-lease`**：线上分叉只能被 `rejected` 拦住，交给人看，不许自动改写历史。
- **禁止把 token / 凭据写进仓库或脚本**：认证只走凭据管理器；`GIT_TERMINAL_PROMPT=0` + `GCM_INTERACTIVE=never` + `execFile` 硬超时，保证后台跑不会弹出认证窗口把人挂住。
- **禁止让同步阻塞提交**：钩子里只能后台跑并 `exit 0`（`test/github-sync.mjs` 断言这两条，改钩子先跑它）。
- **禁止把「没网」当成其它失败的同义词**：分类写错等于把认证问题永久藏起来。
- 日志与锁固定在 `.git/` 里（`superpi-sync.log` / `superpi-sync.lock`，锁 120 s 残留自动接管），天然不入库；`SUPERPI_GIT_SYNC=0` 可临时关掉自动推送。

门禁：`test/github-sync.mjs`（规模以 `test/gate-inventory.json` 为准） —— 临时裸仓库当真远端、`127.0.0.1:1` 拒连当断网、另一个 clone 当分叉方，**全程不联网**，已进 `npm test`。`.gitattributes` 钉死行尾：代码类（`*.js` / `*.mjs` / `*.json` / `*.yml` / `*.ps1` / `tools/git-hooks/*`）LF，`*.bat` / `*.cmd` CRLF —— 门禁读的是工作区字节，新克隆的行尾不该由本机 `core.autocrlf` 决定。
