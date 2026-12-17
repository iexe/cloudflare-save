# Saves Worker — Cloudflare Workers + D1 版集锦服务端

这是现有 Go 服务端（`server/`）的 Cloudflare 版本，**API 契约与 Go 版完全一致**，扩展和 Web 前端零改动即可对接。

核心保证：加密格式、JWT、盲索引与 Go 版**字节级兼容**——现有 `save.applic.cn` 数据可平滑迁移（已由 9 个互操作测试验证）。密码算法上，新账号用 PBKDF2-SHA256（约 3ms，适配 Workers 免费版 10ms CPU 上限）；旧 argon2id 哈希仍可校验，但免费版会因 CPU 超时——从 Go 版迁移的老用户请在登录页用「找回密码」重置一次，或升级 Workers 付费版。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iexe/cloudflare-save)

> 一键部署：Cloudflare 自动 fork 仓库、创建 D1/KV、部署时自动建表。`MASTER_KEY`/`JWT_SECRET` 在 setup 页面预填了 `.dev.vars.example` 里的随机值，正式使用建议换成自己的——但迁移老数据必须填旧版原值。面向最终用户的极简安装说明见仓库根 README。

## 架构

```
浏览器扩展 / Web  ──HTTP──>  Cloudflare Worker (本目录)
                                │
                    ┌───────────┼───────────┐
                    ▼           ▼           ▼
                  D1 数据库     KV            GoMailApi（自建 SMTP 邮件 API）
                 (users/...)  (验证码+图标)    (项目根目录 GoMailApi/，独立服务器)
```

- **D1**：与 Go 版 SQLite 同构，存用户/密钥/集锦/卡片/同步状态。
- **KV**：存找回密码验证码 + 站点图标公共缓存（Worker 无状态、无文件系统，不能像 Go 版用内存/磁盘）。
- **图标缓存说明**：Go 版落在磁盘 `data/favicons/`（`JJ_FAVICON_DIR` 可改），Worker 版改用 KV，键为 `favicon:{host}`（成功图标保留 30 天）与 `favicon:fail:{host}`（失败负面缓存 1 小时）。对"一次写入、全球高频读取、几乎不变"的图标，KV 比 R2 更合适；存储读写已收口在 `src/favicon.ts`，将来换 R2 只改那一层。
- **GoMailApi**：邮件发送独立成 Go 二进制（GoMailApi 不能跑在 Workers 上），Worker 用 `fetch` 调用。
- **静态资源**：`public/` 从 `server/web/` 复制，由 Workers Assets 托管。

## 快速开始

```bash
cd cloudflare/worker
npm install

# 1. D1/KV 无需手动创建：wrangler.toml 绑定不写 id，部署时 Cloudflare 自动创建并绑定
#    （需 wrangler >= 4.45，本项目已配好）

# 2. 初始化表结构（D1 migrations；npm run deploy 会自动执行 --remote）
npm run db:migrate:local      # 本地建表
npm run db:migrate:remote     # 线上建表（一般无需手动，deploy 脚本已包含）

# 3. 设置密钥（关键：必须与 Go 版相同，才能解开老数据）
npx wrangler secret put MASTER_KEY      # Go 版 config.yaml 的 security.master_key
npx wrangler secret put JWT_SECRET      # Go 版 config.yaml 的 security.jwt_secret
npx wrangler secret put MAIL_API_URL    # GoMailApi 地址，如 https://mail.example.com
npx wrangler secret put MAIL_API_KEY    # GoMailApi 后台创建的 gma_ Key

# 4. 本地开发 / 部署（deploy 会先自动 apply migrations 建表，再部署 Worker）
npm run dev
npm run deploy
```

> **MASTER_KEY / JWT_SECRET 必须与原 Go 版完全一致**，这是老数据可迁移的前提。若丢失 master_key，加密数据无法恢复。

### Cloudflare 一键部署：Deploy command 报 `could not determine executable to run`

Deploy to Cloudflare 向导有时会把 **Deploy command** 预填成 `npx run deploy`。`npm` 本身没有名为 `run` 的可执行文件，于是构建日志里 Build 成功、Deploy 立刻失败：

```text
Executing user deploy command: npx run deploy
npm error could not determine executable to run
```

- **推荐做法**：在向导页面或 Worker → **Settings** → **Build**，把 Deploy command 改成 `npm run deploy`，再点 **Retry build**。Build command 保持 `npm run build` 不变。
- **本仓库已做兼容**：`postinstall` 会执行 `tools/install-npm-run-shim.js`，在本地生成 `run` 命令，`npx run deploy` 会自动转成 `npm run deploy`，所以即使没改命令也能部署成功。它只是转发脚本，不会重复建表或重复部署。
- Retry 时不会重建 D1/KV，已创建的资源会继续复用。

### `/healthz` 显示 `master_key:false` 或 `jwt_secret:false`

这两个是 **Worker 运行时 Secret**，不是 Build variables。缺失时注册/登录都会报「服务器内部错误」（签发令牌和初始化用户密钥都要用它们）。

给 Worker 添加两个 Secret：

1. 打开 Worker → **Settings** → **Variables and Secrets** → **Add**。
2. Type 选 **Secret**，分别添加 `MASTER_KEY`、`JWT_SECRET`，值都必须是 **32 字节 base64**。
3. 保存后等部署完成，再访问 `/healthz`，两项应变成 `true`。

可以直接用 `.dev.vars.example` 里的示例值（仅新库、无历史数据时），或重新生成两个不同的值。**如果已从旧 Go 版迁移数据，必须用旧 `config.yaml` 里的原值**，否则已有加密数据无法解开。邮件两项留空不影响注册/登录。

> **关于「安装引导 / 设置管理员密码」**：Cloudflare Worker 版**没有**像 GoMailApi 那样的独立管理员初始化向导。它的初始化方式是——**配好上面两个 Secret 后，到注册页注册第一个账号，该账号自动成为管理员**（无需 anywhere 设置管理员密码）。所以若你在找「设置管理员」的引导页，那是找不到的；先把 Secret 配上、再注册第一个账号即完成初始化。
>
> 本版本已把「密钥缺失」的错误改成明确提示：登录/注册若再报配置问题，会直接告诉你要加 `MASTER_KEY`/`JWT_SECRET`；`/healthz` 的 hint 也会优先提示密钥缺失，不再误报「已初始化」。

## 迁移现有数据

```bash
# 从 Go 版 SQLite 数据库导出为 D1 可导入的 SQL
python scripts/migrate_sqlite_to_d1.py /path/to/jj.db > d1-import.sql

# 导入到 D1（确保 D1 是刚建好、只有空表的库）
npx wrangler d1 execute saves --remote --file=d1-import.sql
```

迁移脚本**原样搬运** ID、密文、盲索引、密码哈希，不做解密/重加密。导入后：

- 老密码可直接登录（argon2id 格式兼容）；
- 集锦/卡片标题与 URL 可正常解密（DEK 用相同 master_key 包裹）；
- refresh token 会失效（安全起见，让用户重新登录一次即可）。

## 与 Go 版的差异

| 项 | Go 版 | Worker 版 |
|---|---|---|
| 邮件 | 原生 SMTP（none/starttls/ssl） | fetch 调 GoMailApi，SMTP 配置在其后台 |
| 找回验证码 | 进程内存 | KV（带 TTL） |
| 管理端邮件配置 | 在线改 config.yaml | 只读状态 + 测试发信；实际配置在 GoMailApi |
| favicon 公共缓存 | 服务端磁盘 `data/favicons/` + 抓取 | KV 缓存 + 抓取（`GET /favicon/{host}?url=`，已实现） |
| 密码算法 | argon2id（m=65536,t=2,p=4，与老数据兼容） | 新账号 PBKDF2-SHA256（约 3ms，免费版 10ms CPU 可跑）；旧 argon2id 仍可校验但免费版会超时 |

> **favicon 已实现**：扩展/Web 请求的同源 `/favicon/{host}?url=` 由 Worker 直接处理（免登录，`<img src>` 不带令牌）。行为对齐 Go 版：host 无损归一化（保留 www）、抓取以用户 URL 为准、失败回退 www 别名、魔数识别图标、负面缓存 1 小时、浏览器缓存 7 天。收藏时扩展上传的 `favicon` 字段直接落地 KV（`ctx.waitUntil` 异步，不拖慢收藏）。
>
> **能力差异**：Workers 拿不到目标解析 IP，无法像 Go 版在 fetch 前逐一校验 IP 网段防 SSRF；改为严格 host 正则 + source host 匹配 + 内网 IP 字面量拦截，Workers 平台本身也拦截内网出站。无进程内并发去重（Worker 无状态），靠 KV 缓存吸收重复抓取。

## 开发验证

```bash
npm run typecheck   # TypeScript 类型检查
npm test            # 38 个测试：9 个 Go 互操作 + 10 个 favicon + 19 个端到端（Miniflare）
npm run build       # wrangler dry-run 打包验证
```

## 前端对接

扩展设置页 / Web 设置页里的「服务器地址」填 Worker 的域名（如 `https://saves.example.workers.dev`）即可。前端无需任何改动——所有 `/api/v1/*` 路径与 JSON 字段都与 Go 版一致。
