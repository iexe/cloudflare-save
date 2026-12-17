# Saves · Cloudflare 无服务器版（Workers + D1）

> 本仓库是 **Saves 集锦项目**的 Cloudflare 无服务器服务端，可用下方按钮一键部署。它只负责"服务端"；浏览器扩展、邮件服务、Go 单文件服务端都在主仓库。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iexe/cloudflare-save)

## 项目是什么

**Saves** 是一个自建的网页收藏夹，用来接管 Edge 已下线的「集锦」功能：把网页、链接和文本以卡片收进「集锦」，跨设备同步。浏览器扩展与 Web 端共用同一套服务端 API，敏感内容端侧加密存储。

**主仓库（源码、文档、全部下载）：[https://cnb.cool/applic/Saves](https://cnb.cool/applic/Saves)**
**全部版本下载：[https://cnb.cool/applic/Saves/-/releases](https://cnb.cool/applic/Saves/-/releases)**（当前最新 **v0.3.11**）

整个项目由四个组件组成，你可以只用其中一个，也可以组合：

| 组件 | 作用 | 代码 / 下载 |
| --- | --- | --- |
| **浏览器扩展** | 侧边栏收集、整理、搜索网页卡片（Chrome/Edge/Firefox） | 主仓库 `extension/`；Release 里的 `saves-extension-*-v0.3.11.zip` |
| **Go 服务端** | 单文件自建服务端（SQLite/MySQL），带 Web 设置页 | 主仓库 `server/`；Release 里的 `saves-server-*-v0.3.11` |
| **GoMailApi** | 自建 SMTP 邮件 API，供"找回密码"发信 | 主仓库 `GoMailApi/`；Release 里的 `saves-gomailapi-*-v0.3.11` |
| **Cloudflare 版（本仓库）** | 服务端无服务器版，Workers + D1 + KV，免运维 | 本仓库，一键部署；也可下载 Release 里的 `saves-cloudflare-worker-v0.3.11.zip` |

四者的 **API 契约完全一致**：扩展和 Web 前端零改动即可对接，把设置页的"服务器地址"填成任意一种服务端地址即可切换。

## 本仓库做什么

这是现有 Go 服务端（`server/`）的 Cloudflare 版本。核心保证：加密格式、JWT、盲索引与 Go 版**字节级兼容**——现有数据可平滑迁移（已由 9 个互操作测试验证）。密码算法上，新账号用 PBKDF2-SHA256（约 3ms，适配 Workers 免费版 10ms CPU 上限）；旧 argon2id 哈希仍可校验，但免费版会因 CPU 超时——从 Go 版迁移的老用户请在登录页用「找回密码」重置一次，或升级 Workers 付费版。

一键部署：Cloudflare 自动 fork 仓库、创建 D1/KV、部署时自动建表。`MASTER_KEY`/`JWT_SECRET` 在 setup 页面预填了 `.dev.vars.example` 里的随机值，正式使用建议换成自己的——但迁移老数据必须填旧版原值。

## 架构

```
浏览器扩展 / Web  ──HTTP──>  Cloudflare Worker (本仓库)
                                │
                    ┌───────────┼───────────┐
                    ▼           ▼           ▼
                  D1 数据库     KV            GoMailApi（自建 SMTP 邮件 API）
                 (users/...)  (验证码+图标)    (主仓库 GoMailApi/，独立服务器)
```

- **D1**：与 Go 版 SQLite 同构，存用户/密钥/集锦/卡片/同步状态。
- **KV**：存找回密码验证码 + 站点图标公共缓存（Worker 无状态、无文件系统，不能像 Go 版用内存/磁盘）。
- **图标缓存说明**：Go 版落在磁盘 `data/favicons/`（`JJ_FAVICON_DIR` 可改），Worker 版改用 KV，键为 `favicon:{host}`（成功图标保留 30 天）与 `favicon:fail:{host}`（失败负面缓存 1 小时）。对"一次写入、全球高频读取、几乎不变"的图标，KV 比 R2 更合适；存储读写已收口在 `src/favicon.ts`，将来换 R2 只改那一层。
- **GoMailApi**：邮件发送独立成 Go 二进制（不能跑在 Workers 上），Worker 用 `fetch` 调用。
- **静态资源**：`public/` 从主仓库 `server/web/` 复制，由 Workers Assets 托管。

## 快速开始

### 方式 A：一键部署（推荐）

点页面顶部的 **Deploy to Cloudflare** 按钮 → 授权 GitHub → 在 setup 页确认仓库名/Worker 名、核对预填的 Secret → Deploy。D1/KV 创建、建表、部署全部自动完成。

### 方式 B：手动 / Connect to Git

```bash
cd cloudflare/worker
npm install

# 1. D1/KV 无需手动创建：wrangler.toml 绑定不写 id，部署时 Cloudflare 自动创建并绑定
#    （需 wrangler >= 4.45，本项目已配好）

# 2. 初始化表结构（D1 migrations；npm run deploy 会自动执行 --remote）
npm run db:migrate:local      # 本地建表
npm run db:migrate:remote     # 线上建表（一般无需手动，deploy 脚本已包含）

# 3. 设置密钥（关键：从旧 Go 版迁移时必须用旧值，否则解不开老数据）
npx wrangler secret put MASTER_KEY      # 32 字节 base64；迁移时用 Go 版 config.yaml 的 security.master_key
npx wrangler secret put JWT_SECRET      # 32 字节 base64；迁移时用 Go 版 security.jwt_secret
npx wrangler secret put MAIL_API_URL    # GoMailApi 地址，如 https://mail.example.com，可留空
npx wrangler secret put MAIL_API_KEY    # GoMailApi 后台创建的 gma_ Key，可留空

# 4. 本地开发 / 部署（deploy 会先自动 apply migrations 建表，再部署 Worker）
npm run dev
npm run deploy
```

> **MASTER_KEY / JWT_SECRET 必须与原 Go 版完全一致**才能解开老数据；若丢失 master_key，加密数据无法恢复。全新部署、无历史数据时可用 `.dev.vars.example` 里的示例值，正式使用建议换成自己生成的两个不同值。邮件两项留空不影响注册/登录，只影响"找回密码"。

生成 32 字节 base64：浏览器 F12 控制台执行两次（得到两个不同值）：
```js
copy(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))))
```

## 排障

### Deploy command 报 `could not determine executable to run`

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
2. Type 选 **Secret**（不是 Plaintext / Build variables），分别添加 `MASTER_KEY`、`JWT_SECRET`，值都必须是 **32 字节 base64**。
3. 保存后等部署完成，再访问 `/healthz`，两项应变成 `true`。

> **关于「安装引导 / 设置管理员密码」**：Cloudflare Worker 版**没有**像 GoMailApi 那样的独立管理员初始化向导。初始化方式是——**配好上面两个 Secret 后，到注册页注册第一个账号，该账号自动成为管理员**。所以找不到"设置管理员"的引导页是正常的。本版本已把「密钥缺失」的错误改成明确提示，`/healthz` 的 hint 也会优先提示密钥缺失，不再误报「已初始化」。

### 报「密钥解包失败」怎么办（密钥与数据不匹配）

如果 `/healthz` 已是 `master_key:true / jwt_secret:true`，但**登录能进、导入/导出/同步却报「密钥解包失败」**，说明问题不是"没配密钥"，而是**当前 `MASTER_KEY` 与账号已存数据的包裹密钥不一致**：

- 每个账号的数据密钥（DEK）在注册/首次登录时用 `MASTER_KEY` 包裹后存进 `user_keys.wrapped_dek`；
- 之后每次操作都要用 `MASTER_KEY` 解开这个 DEK；
- 如果换了 `MASTER_KEY`（或迁库时没用原值），旧的 `wrapped_dek` 就解不开，所有需要认证的操作都会 500，前端只显示「密钥解包失败」。

**判断与处理**（按数据来源二选一）：

| 你的情况 | 处理方式 |
| --- | --- |
| 用了**数据库迁移脚本**（`migrate_sqlite_to_d1.py`）把 Go 版 SQLite 原样导入 D1 | `MASTER_KEY`、`JWT_SECRET` 必须填 Go 版 `config.yaml` 里的**原值**，不能用新生成的。改 Dashboard 的 Secret 为原值 → 重新部署即可。 |
| 用的是**JSON 备份导入**，D1 里只有几个注册失败的空账号 | JSON 备份是**明文**，导入时用当前账号的 DEK 重新加密，**不依赖旧密钥**。在 Dashboard 确认 Secret 是最终想用的那套后：D1 控制台执行 `DELETE FROM user_keys;`，退出登录重新登录（登录时自动用当前 `MASTER_KEY` 重建 DEK），再重新导入 JSON。 |

> **安全改密钥原则**：`JWT_SECRET` 随时可换（副作用只是所有人重新登录一次）；`MASTER_KEY` 一旦加密过数据就**不能随便换**——没有旧密钥就解不开旧的 `wrapped_dek`，数据永久不可读。要换只能走"JSON 备份导出明文 → 换新密钥 → 重新导入"的明文路径。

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

> 迁移老数据请**替代**自动建表：跳过首次迁移、导入完整数据后再记录迁移状态，切勿在已有数据的库上重复建表。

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
npm test            # 44 个测试：Go 互操作 + favicon + 配置错误 + 端到端（Miniflare）
npm run build       # wrangler dry-run 打包验证
```

## 前端对接

扩展设置页 / Web 设置页里的「服务器地址」填 Worker 的域名（如 `https://saves.example.workers.dev`）即可。前端无需任何改动——所有 `/api/v1/*` 路径与 JSON 字段都与 Go 版一致。

访问 `https://<Worker域名>/healthz` 可自查 D1 建表、用户数与各 Secret 配置状态。

## 相关链接

- **主仓库（源码 + 文档 + 全部下载）：[https://cnb.cool/applic/Saves](https://cnb.cool/applic/Saves)**
- **最新版本 v0.3.11 下载：[https://cnb.cool/applic/Saves/-/releases](https://cnb.cool/applic/Saves/-/releases)**
- 主仓库内文档：`server/README.md`（Go 服务端）、`GoMailApi/README.md`（邮件服务）、`extension/README.md`（浏览器扩展）
