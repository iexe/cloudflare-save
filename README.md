# Saves Worker — Cloudflare 版集锦服务端

Cloudflare Workers + D1 版集锦服务端。**API 与 Go 版完全一致，浏览器扩展和 Web 前端零改动**，把设置页的「服务器地址」填成 Worker 域名即可。

本仓库已按 Cloudflare「从 GitHub 部署」的结构组织：`wrangler.toml` 在根目录，前端静态资源在 `public/`。

---

## 安装（全程网页操作，不用装任何软件）

### 第 1 步：建两个 Cloudflare 资源，记下 ID

登录 [Cloudflare Dashboard](https://dash.cloudflare.com) → 左侧 **Workers & Pages**：

1. 点 **D1 SQL Database** → **Create**，名字填 `saves`，创建后复制它的 **Database ID**。
2. 点 **KV** → **Create namespace**，名字填 `saves-kv`，创建后复制它的 **Namespace ID**。

> 这两个 ID 只是资源编号，不是密码，可以写进仓库。

### 第 2 步：把两个 ID 填进本仓库

打开本仓库的 [`wrangler.toml`](wrangler.toml)，点右上角铅笔（Edit this file），把这两行：

```toml
database_id = "REPLACE_WITH_D1_DATABASE_ID"
id = "REPLACE_WITH_KV_NAMESPACE_ID"
```

里的 `REPLACE_WITH_D1_DATABASE_ID` 换成第 1 步的 **Database ID**，`REPLACE_WITH_KV_NAMESPACE_ID` 换成 **Namespace ID**，然后 **Commit changes**。

> 嫌这一步麻烦？把两个 ID 发给维护者，由他改好推送，你就不用动。

### 第 3 步：从 GitHub 部署 Worker

Cloudflare Dashboard → **Workers & Pages** → **Create** → **Connect to Git**：

- 选择 GitHub，授权后选中本仓库 `iexe/cloudflare-save`；
- 分支 `main`，**Build command 留空**（纯 Worker，无需构建）；
- 点 **Save and Deploy**，等它跑完。

### 第 4 步：建数据库表

进入第 1 步创建的 D1 数据库 → **Console（控制台）** 标签，把本仓库 [`schema/schema.sql`](schema/schema.sql) 的全部内容复制粘贴进去执行。只需一次。

### 第 5 步：设置密钥

进入刚部署的 Worker → **Settings** → **Variables and Secrets** → **Add**，添加 4 个 Secret：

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

### 第 6 步：前端指向 Worker

把浏览器扩展设置页 / Web 设置页的「服务器地址」填成 Worker 域名（形如 `https://cloudflare-save.<你的账号>.workers.dev`），完成。

---

## 已有数据迁移（可选）

从 Go 版 SQLite 导出为 D1 可导入的 SQL，脚本原样搬运密文与盲索引，不解密：

```bash
python scripts/migrate_sqlite_to_d1.py /path/to/jj.db > d1-import.sql
npx wrangler d1 execute saves --remote --file=d1-import.sql
```

迁移后老密码可直接登录，集锦/卡片正常解密；refresh token 失效，用户重新登录一次即可。导入前确保 D1 是刚建好、只建了空表的库。

## 本地开发（可选）

需要 Node.js 18+：

```bash
npm install
npm run db:init          # 本地建表
npm run dev              # 本地起服务
npm test                 # 38 个测试
npm run build            # wrangler dry-run 打包校验
```

本地调试时在仓库根建 `.dev.vars` 写 `MASTER_KEY` / `JWT_SECRET` 等（已被 gitignore，不会误提交）。

## 目录

```text
.
├── wrangler.toml          Cloudflare 配置（D1/KV 绑定、环境变量）
├── src/                   Worker 源码：鉴权、加密、数据层、图标缓存、路由
├── public/                前端静态资源（PWA 清单与 Service Worker）
├── schema/schema.sql      D1 建表语句
├── scripts/               SQLite → D1 迁移脚本
└── test/                  互操作 / 图标 / 端到端测试
```

## 技术说明

- **加密兼容**：AES-256-GCM、HMAC 盲索引、argon2id 密码、HS256 JWT 与 Go 版字节级兼容（9 个互操作测试验证）。
- **图标缓存**：走 KV，成功图标 `favicon:{host}` 30 天，失败 `favicon:fail:{host}` 1 小时；同一地址全球只抓一次，抓不到显示首字母。
- **邮件**：Worker 无法直连 SMTP，改用 `fetch` 调独立的 GoMailApi；smtp 配置在其后台管理。
- **能力差异**：Workers 拿不到目标解析 IP，SSRF 防护改为 host 正则 + 内网字面量拦截（平台本身也拦截内网出站）；无进程内并发去重，靠 KV 缓存吸收重复抓取。
- 前端对接无需改动：所有 `/api/v1/*` 路径与 JSON 字段都与 Go 版一致。

> `MASTER_KEY` 丢失后历史加密数据永久无法恢复，请离线备份。
