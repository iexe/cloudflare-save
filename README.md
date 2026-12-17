# Saves Worker — Cloudflare 版集锦服务端

Cloudflare Workers + D1 版集锦服务端。**API 与 Go 版完全一致，浏览器扩展和 Web 前端零改动**，把设置页的「服务器地址」填成 Worker 域名即可。

本仓库已按 Cloudflare「从 GitHub 部署」的结构组织：`wrangler.toml` 在根目录，前端静态资源在 `public/`。**D1 数据库和 KV 命名空间会在部署时由 Cloudflare 自动创建并绑定，无需你提前创建、也无需填任何资源 ID；数据表也在部署时自动建好。**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iexe/cloudflare-save)

> 点上面按钮可一键部署：Cloudflare 会自动 fork 本仓库、创建 D1/KV、建表并部署。setup 页面里 `MASTER_KEY` / `JWT_SECRET` 已预填好随机值（见 `.dev.vars.example`），可直接用；**正式使用建议换成自己生成的密钥**——但注意 MASTER_KEY 一旦加密了数据就不能再改，迁移老数据必须填旧版原值。

---

## 安装（全程网页操作，不用装任何软件）

### 方式 A：一键部署（推荐）

点上面的 **Deploy to Cloudflare** 按钮 → 授权 GitHub → 在 setup 页面确认仓库名/Worker 名、核对预填的 Secret → 点 Deploy。D1/KV 创建、建表、部署全部自动完成。部署完直接看下方「前端指向 Worker」。

#### Deploy command 报错：`could not determine executable to run`

部分情况下 Cloudflare 向导会把 Deploy command 预填成 `npx run deploy`。npm 没有名为 `run` 的可执行文件，于是日志里 Build 成功、Deploy 立刻失败：

```text
Executing user deploy command: npx run deploy
npm error could not determine executable to run
```

- **推荐**：在 setup 页面或 Worker → **Settings** → **Build**，把 Deploy command 改成 `npm run deploy`（Build command 保持 `npm run build`），再点 **Retry build**。
- **本仓库已做兼容**：`npm install` 的 postinstall 会生成 `run` 命令并把 `npx run <script>` 转发到 `npm run <script>`，所以保留 `npx run deploy` 也能部署成功；Retry 不会重建 D1/KV。

#### 注册/登录报「服务器内部错误」

先访问 `https://你的域名/healthz`。如果 `master_key` 或 `jwt_secret` 是 `false`，说明这两个 **运行时 Secret** 没配上（不是 Build variables），注册和登录都会 500。

打开 Worker → **Settings** → **Variables and Secrets** → **Add**，Type 选 **Secret**，分别添加 `MASTER_KEY` 和 `JWT_SECRET`，值均为 **32 字节 base64**。保存并等部署完成后再查 `/healthz`，两项应变为 `true`。可用 `.dev.vars.example` 的示例值（仅限全新库）；**若从旧 Go 版迁移数据，必须填旧 `config.yaml` 的原值**。邮件两项留空不影响注册/登录。

### 方式 B：手动 Connect to Git

#### 第 1 步：从 GitHub 部署 Worker

进入 [Cloudflare Dashboard](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → **Connect to Git**：

- 选择 GitHub，授权后选中本仓库 `iexe/cloudflare-save`；
- 分支 `main`；**Build command 留空**；**Deploy command 用默认的 `npm run deploy`，不要删**——它会在部署前自动执行数据库建表迁移；
- 点 **Save and Deploy**，等它跑完。

> 部署时 Cloudflare 会读取 `wrangler.toml`，**自动创建 D1 数据库和 KV 命名空间并绑定**到这个 Worker（需要 wrangler ≥ 4.45，本仓库已配好）。`npm run deploy` 里的 `wrangler d1 migrations apply DB --remote` 会**自动建好全部数据表**（按 binding 名 `DB` 定位，适配自动创建的库）。你不需要手动创建资源、填 ID，也不需要粘贴任何 SQL。

#### 第 2 步：设置密钥

进入 Worker → **Settings** → **Variables and Secrets** → **Add**，添加 4 个 Secret（方式 A 一键部署的setup 页面已预填，可跳过此步）：

| 名称 | 值 | 说明 |
| --- | --- | --- |
| `MASTER_KEY` | 32 字节的 base64 | 加密主密钥，见下方生成方法 |
| `JWT_SECRET` | 32 字节的 base64 | 登录令牌密钥，再生成一次，别和上面相同 |
| `MAIL_API_URL` | 可留空 | GoMailApi 地址，如 `https://mail.example.com` |
| `MAIL_API_KEY` | 可留空 | GoMailApi 后台创建的 `gma_` Key |

**生成 32 字节 base64**：在任意浏览器按 F12 打开控制台，粘贴下面这行并回车，结果会自动复制到剪贴板。运行两次，分别填给 `MASTER_KEY` 和 `JWT_SECRET`：

```js
copy(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))))
```

> 邮件两项留空也能正常注册/登录/收藏，只是「找回密码」不可用；要开启就先部署 GoMailApi 再填。
>
> **如果是从旧 Go 版迁移老数据**：`MASTER_KEY` 和 `JWT_SECRET` 必须填旧版 `config.yaml` 里的原值，不能用新生成的，否则解不开历史加密数据。

### 最后一步：前端指向 Worker（两种方式都要做）

把浏览器扩展设置页 / Web 设置页的「服务器地址」填成 Worker 域名（形如 `https://cloudflare-save.<你的账号>.workers.dev`），完成。

---

## 已有数据迁移（可选）

从 Go 版 SQLite 导出为 D1 可导入的 SQL，脚本原样搬运密文与盲索引，不解密：

```bash
python scripts/migrate_sqlite_to_d1.py /path/to/jj.db > d1-import.sql
npx wrangler d1 execute <D1 数据库名> --remote --file=d1-import.sql
```

`<D1 数据库名>` 是部署后 Worker → Bindings 里那个自动创建的 D1 的名字（形如 `saves-worker-saves`，可在 Bindings 页看到）。

> 迁移老数据请**替代**自动建表：先删掉 `migrations/0001_init.sql`（或跳过首次迁移），导入完整数据后再用 `wrangler d1 migrations apply DB --remote` 只记录迁移状态。切勿在已有数据的库上重复建表后再导入。

迁移后老密码可直接登录，集锦/卡片正常解密；refresh token 失效，用户重新登录一次即可。

## 本地开发（可选）

需要 Node.js 18+：

```bash
npm install
npm run db:migrate:local  # 本地建表（首次）
npm run dev               # 本地起服务
npm test                  # 38 个测试
npm run build             # wrangler dry-run 打包校验
```

本地调试时在仓库根建 `.dev.vars` 写 `MASTER_KEY` / `JWT_SECRET` 等（已被 gitignore，不会误提交）。

## 目录

```text
.
├── wrangler.toml          Cloudflare 配置（D1/KV 绑定、环境变量；不写资源 ID，部署时自动创建）
├── src/                   Worker 源码：鉴权、加密、数据层、图标缓存、路由
├── public/                前端静态资源（PWA 清单与 Service Worker）
├── migrations/0001_init.sql  部署时自动执行的建表迁移（npm run deploy 自动 apply）
├── schema/schema.sql      D1 建表语句（与迁移内容一致，供参考/导入）
├── scripts/               SQLite → D1 迁移脚本
├── tools/install-npm-run-shim.js  Cloudflare Deploy command 兼容垫片
└── test/                  互操作 / 图标 / 端到端测试
```

## 技术说明

- **加密兼容**：AES-256-GCM、HMAC 盲索引、HS256 JWT 与 Go 版字节级兼容（9 个互操作测试验证）。
- **密码算法（免费版友好）**：新账号用 PBKDF2-SHA256（Web Crypto，约 3ms），可在 Workers 免费版（10ms CPU 上限）正常运行；旧 argon2id 哈希仍可校验（用于从 Go 版迁移的老密码），但 argon2id 单次约 2 秒，免费版会 CPU 超时——**迁移老数据的用户请在登录页用「找回密码」重置一次**，或升级 Workers 付费版（30 秒 CPU）。
- **部署自查**：访问 `https://<你的 Worker 域名>/healthz` 可看到 D1 是否建表、是否已有用户、各 Secret 是否配置；`users:0` 时提示"到注册页创建第一个账号（自动成为管理员）"。
- **图标缓存**：走 KV，成功图标 `favicon:{host}` 30 天，失败 `favicon:fail:{host}` 1 小时；同一地址全球只抓一次，抓不到显示首字母。
- **邮件**：Worker 无法直连 SMTP，改用 `fetch` 调独立的 GoMailApi；smtp 配置在其后台管理。
- **能力差异**：Workers 拿不到目标解析 IP，SSRF 防护改为 host 正则 + 内网字面量拦截（平台本身也拦截内网出站）；无进程内并发去重，靠 KV 缓存吸收重复抓取。
- 前端对接无需改动：所有 `/api/v1/*` 路径与 JSON 字段都与 Go 版一致。

> `MASTER_KEY` 丢失后历史加密数据永久无法恢复，请离线备份。
