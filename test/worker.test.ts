// Worker 端到端集成测试：用 Miniflare 加载真实 Worker + D1 + KV，
// 走完整 HTTP 流程，验证 API 契约与 Go 版一致。

import { describe, it, expect, beforeAll } from 'vitest'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import vectors from './vectors.json'

let mf: Miniflare

const MASTER_KEY = vectors.master_key_b64
const JWT_SECRET = vectors.jwt_secret_b64
const ORIGIN = 'http://localhost'

async function api(path: string, opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers || {}) }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`
  const resp = await mf.dispatchFetch(`${ORIGIN}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })
  let data: unknown = null
  try { data = await resp.json() } catch { /* 204/文本响应 */ }
  return { status: resp.status, data: data as Record<string, any>, resp }
}

beforeAll(async () => {
  const schema = readFileSync(join(__dirname, '..', 'schema', 'schema.sql'), 'utf8')
  const root = join(__dirname, '..')
  const bundle = join(root, '.temp', 'dist', 'index.js')
  // Miniflare 不编译 TS：若无打包产物，先用 wrangler 打包（与部署产物一致）
  if (!existsSync(bundle)) {
    mkdirSync(join(root, '.temp'), { recursive: true })
    execFileSync(join(root, 'node_modules', '.bin', 'wrangler'),
      ['deploy', '--dry-run', '--outdir', join(root, '.temp', 'dist')],
      { cwd: root, stdio: 'ignore', shell: true })
  }
  const script = readFileSync(bundle, 'utf8')
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: '2025-03-10',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'test-db' },
    kvNamespaces: { KV: 'test-kv' },
    // 用向量密钥，保证与 Go 版互操作
    bindings: {
      MASTER_KEY, JWT_SECRET,
      MAIL_API_URL: '', MAIL_API_KEY: '',
      ACCESS_TTL: '7200', REFRESH_TTL: '2592000',
      CODE_TTL: '600', RESEND_GAP: '60', CODE_MAX_TRY: '5',
      ADMIN_ACCOUNTS: '', CORS_ORIGINS: '*',
    },
  }))
  // 初始化表结构（D1 标准接口没有 exec，逐条执行）
  const db = await mf.getD1Database('DB')
  const clean = schema.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
  for (const stmt of clean.split(';')) {
    const sql = stmt.trim()
    if (sql) await db.prepare(sql).run()
  }
})

describe('Worker 端到端', () => {
  let token = ''
  let refresh = ''
  let colID = ''

  it('健康检查', async () => {
    const r = await api('/healthz')
    expect(r.status).toBe(200)
    expect(r.data.status).toBe('ok')
  })

  it('注册并返回令牌（首个用户为管理员）', async () => {
    const r = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'password123' },
    })
    expect(r.status).toBe(200)
    expect(r.data.access_token).toBeTruthy()
    expect(r.data.refresh_token).toBeTruthy()
    expect(r.data.expires_in).toBe(7200)
    expect(r.data.user.email).toBe('alice@example.com')
    expect(r.data.user.is_admin).toBe(true)
    token = r.data.access_token
    refresh = r.data.refresh_token
  })

  it('重复注册被拒绝', async () => {
    const r = await api('/api/v1/auth/register', {
      method: 'POST', body: { email: 'alice@example.com', password: 'password123' },
    })
    expect(r.status).toBe(409)
  })

  it('me 返回当前账号', async () => {
    const r = await api('/api/v1/me', { token })
    expect(r.status).toBe(200)
    expect(r.data.email).toBe('alice@example.com')
  })

  it('无令牌访问被拒绝', async () => {
    const r = await api('/api/v1/collections')
    expect(r.status).toBe(401)
  })

  it('刷新令牌可用', async () => {
    const r = await api('/api/v1/auth/refresh', { method: 'POST', body: { refresh_token: refresh } })
    expect(r.status).toBe(200)
    expect(r.data.access_token).toBeTruthy()
    token = r.data.access_token // 用新 token
  })

  it('创建集锦', async () => {
    const r = await api('/api/v1/collections', {
      method: 'POST', token, body: { title: '工作', icon: 'briefcase' },
    })
    expect(r.status).toBe(201)
    expect(r.data.title).toBe('工作')
    expect(r.data.is_default).toBe(true)
    colID = r.data.id
  })

  it('列出集锦（标题正确解密）', async () => {
    const r = await api('/api/v1/collections', { token })
    expect(r.status).toBe(200)
    expect(r.data.collections).toHaveLength(1)
    expect(r.data.collections[0].title).toBe('工作')
  })

  it('添加卡片（URL/标题加密，域名正确提取）', async () => {
    const r = await api(`/api/v1/collections/${colID}/cards`, {
      method: 'POST', token,
      body: { url: 'https://Example.com/article?utm_source=x', title: '示例文章', excerpt: '摘要' },
    })
    expect(r.status).toBe(201)
    expect(r.data.title).toBe('示例文章')
    expect(r.data.host).toBe('example.com')
  })

  it('列出卡片（解密正确）', async () => {
    const r = await api(`/api/v1/collections/${colID}/cards?limit=500`, { token })
    expect(r.status).toBe(200)
    expect(r.data.cards).toHaveLength(1)
    expect(r.data.cards[0].url).toBe('https://example.com/article')
    expect(r.data.cards[0].title).toBe('示例文章')
  })

  it('favicon：收藏时上传图标 → 公开路由免令牌命中', async () => {
    // 最小合法 PNG（魔数 + IHDR），detectImage 只需识别魔数
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ])
    let bin = ''
    for (const b of png) bin += String.fromCharCode(b)
    const dataURI = `data:image/png;base64,${btoa(bin)}`

    const add = await api(`/api/v1/collections/${colID}/cards`, {
      method: 'POST', token,
      body: { url: 'https://icons.test/page', title: '带图标', favicon: dataURI },
    })
    expect(add.status).toBe(201)
    expect(add.data.host).toBe('icons.test')

    // ctx.waitUntil 的异步落地可能稍晚，轮询公开路由（注意：不带 Authorization）
    let hit: Awaited<ReturnType<typeof mf.dispatchFetch>> | null = null
    for (let i = 0; i < 20; i++) {
      const r = await mf.dispatchFetch(`${ORIGIN}/favicon/icons.test?url=${encodeURIComponent('https://icons.test/page')}`)
      if (r.status === 200) { hit = r; break }
      await new Promise(res => setTimeout(res, 25))
    }
    expect(hit).not.toBeNull()
    expect(hit!.headers.get('Content-Type')).toBe('image/png')
    expect(hit!.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const body = new Uint8Array(await hit!.arrayBuffer())
    expect(Array.from(body.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  })

  it('favicon：内网/非法 host 返回 204，即便免令牌', async () => {
    const r = await mf.dispatchFetch(`${ORIGIN}/favicon/127.0.0.1`)
    expect(r.status).toBe(204)
  })

  it('文本便笺卡片', async () => {
    const r = await api(`/api/v1/collections/${colID}/cards`, {
      method: 'POST', token, body: { kind: 'text', note: '一条待办' },
    })
    expect(r.status).toBe(201)
    expect(r.data.kind).toBe('text')
  })

  it('搜索', async () => {
    const r = await api('/api/v1/search?q=示例', { token })
    expect(r.status).toBe(200)
    expect(r.data.cards.length).toBeGreaterThan(0)
  })

  it('导出 JSON', async () => {
    const resp = await mf.dispatchFetch(`${ORIGIN}/api/v1/export?format=json`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(resp.status).toBe(200)
    const d = await resp.json() as any
    expect(d.version).toBe(1)
    expect(d.collections[0].title).toBe('工作')
  })

  it('增量同步快照', async () => {
    const r = await api('/api/v1/sync', { token })
    expect(r.status).toBe(200)
    expect(r.data.version).toBeGreaterThan(0)
    expect(r.data.unchanged).toBe(false)
    expect(r.data.collections[0].title).toBe('工作')
    expect(Object.keys(r.data.cards_by_collection).length).toBe(1)
  })

  it('同步 since 未变更只回版本号', async () => {
    const first = await api('/api/v1/sync', { token })
    const r = await api(`/api/v1/sync?since=${first.data.version}`, { token })
    expect(r.status).toBe(200)
    expect(r.data.unchanged).toBe(true)
  })

  it('管理端统计', async () => {
    const r = await api('/api/v1/admin/stats', { token })
    expect(r.status).toBe(200)
    expect(r.data.users).toBe(1)
  })

  it('修改密码后旧密码登录失败、新密码成功', async () => {
    const ch = await api('/api/v1/me/password', {
      method: 'POST', token, body: { old_password: 'password123', new_password: 'newpassword456' },
    })
    expect(ch.status).toBe(200)
    const old = await api('/api/v1/auth/login', {
      method: 'POST', body: { email: 'alice@example.com', password: 'password123' },
    })
    expect(old.status).toBe(401)
    const nw = await api('/api/v1/auth/login', {
      method: 'POST', body: { email: 'alice@example.com', password: 'newpassword456' },
    })
    expect(nw.status).toBe(200)
  })
})
