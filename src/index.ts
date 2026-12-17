// Cloudflare Worker 入口：复刻 Go 版 router.go 的全部路由与中间件链。
// 前端（扩展 + Web）零改动：只要 API 路径与 JSON 契约一致即可。

import type { Env, UserCtx } from './types'
import { fail, ok } from './respond'
import { verifyAccess, hashRefresh, loadSecrets } from './auth'
import { unwrapDEK } from './crypto'
import * as db from './db'
import * as authH from './handlers/auth'
import * as dataH from './handlers/data'
import * as adminH from './handlers/admin'
import * as favicon from './favicon'

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx)
    } catch (e) {
      console.error('Unhandled worker error:', e)
      return fail(500, '服务器内部错误')
    }
  },
}

function bearer(req: Request, url: URL): string {
  const h = req.headers.get('Authorization') || ''
  if (h.startsWith('Bearer ')) return h.slice(7).trim()
  return (url.searchParams.get('at') || '').trim() // bookmarklet 兼容
}

// requireAuth：验签 → 实时查账号状态 → 取包裹 DEK → 解包 → 放进 ctx
async function requireAuth(req: Request, env: Env, url: URL): Promise<{ u: UserCtx } | Response> {
  const token = bearer(req, url)
  if (!token) return fail(401, '登录状态已失效，请重新登录')
  let jwtSecret: Uint8Array
  try { jwtSecret = loadSecrets(env).jwt } catch { return fail(500, '服务器配置错误') }
  const claims = await verifyAccess(jwtSecret, token)
  if (!claims) return fail(401, '登录状态已失效，请重新登录')
  try {
    const user = await db.userByID(env.DB, claims.sub)
    if (!user) return fail(401, '账号不存在，请重新登录')
    if (user.status !== 1) return fail(403, '账号已被禁用，请联系管理员')
    const key = await db.userKey(env.DB, claims.sub)
    if (!key) return fail(401, '账号密钥缺失，请重新登录')
    const master = loadSecrets(env).master
    const dek = await unwrapDEK(master, key.wrapped)
    return { u: { id: claims.sub, dek } }
  } catch {
    return fail(500, '密钥解包失败')
  }
}

async function requireAdmin(env: Env, u: UserCtx): Promise<boolean> {
  const user = await db.userByID(env.DB, u.id)
  return !!user && !!user.is_admin
}

// CORS：与 Go 版 cors 中间件一致
function withCORS(resp: Response, req: Request, env: Env): Response {
  const origin = req.headers.get('Origin')
  if (!origin) return resp
  const allowed = (env.CORS_ORIGINS || '*').split(',').map(s => s.trim())
  const allowAll = allowed.includes('*') || allowed.length === 0
  if (allowAll || allowed.includes(origin)) {
    const h = new Headers(resp.headers)
    h.set('Access-Control-Allow-Origin', origin)
    h.set('Vary', 'Origin')
    h.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    h.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
    h.set('Access-Control-Max-Age', '600')
    return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h })
  }
  return resp
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname
  const method = req.method

  // OPTIONS 预检
  if (method === 'OPTIONS') {
    return withCORS(new Response(null, { status: 204 }), req, env)
  }

  let resp: Response
  try {
    resp = await handle(req, env, url, path, method, ctx)
  } catch (e) {
    console.error('Route error:', e)
    resp = fail(500, '服务器内部错误')
  }
  return withCORS(resp, req, env)
}

async function handle(req: Request, env: Env, url: URL, path: string, method: string, ctx: ExecutionContext): Promise<Response> {
  // ---------- 无需登录 ----------
  // 诊断端点：返回配置/建表状态，不泄露任何密钥内容。用于部署后自查。
  if (path === '/healthz' && method === 'GET') {
    let dbOk = false
    let userCount = -1
    try {
      const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
      dbOk = true
      userCount = r?.n ?? 0
    } catch { /* 表未建或 DB 未绑定 */ }
    const hasMaster = !!env.MASTER_KEY
    const hasJWT = !!env.JWT_SECRET
    // 首次初始化引导需要先有密钥。密钥缺失时注册/登录都会 500，必须优先提示。
    const hint = !dbOk ? 'D1 未建表：确认 deploy 脚本执行了 migrations' :
      !hasMaster || !hasJWT ? '缺少运行时 Secret：请在 Worker → Settings → Variables and Secrets 添加 Secret 类型的 MASTER_KEY 和 JWT_SECRET（各 32 字节 base64），保存后重新部署' :
      userCount === 0 ? '首次使用：到注册页创建第一个账号（自动成为管理员），无需单独设置管理员密码' : '已初始化'
    return ok({
      status: 'ok',
      db: dbOk,
      users: userCount,
      master_key: hasMaster,
      jwt_secret: hasJWT,
      mail_api: !!env.MAIL_API_URL,
      hint,
    })
  }

  // 站点图标公共缓存：<img src> 不带 Authorization，必须放在 requireAuth 之前。
  // 路径与 Go 版一致：GET /favicon/{host}?url=用户添加的原始地址
  if (method === 'GET') {
    const fm = path.match(/^\/favicon\/([^/]+)$/)
    if (fm) return favicon.serve(env, decodeURIComponent(fm[1]), url.searchParams.get('url') || '')
  }

  if (path === '/api/v1/auth/register' && method === 'POST') return authH.register(env, req)
  if (path === '/api/v1/auth/login' && method === 'POST') return authH.login(env, req)
  if (path === '/api/v1/auth/refresh' && method === 'POST') return authH.refresh(env, req)
  if (path === '/api/v1/auth/logout' && method === 'POST') return authH.logout(env, req)
  if (path === '/api/v1/auth/forgot' && method === 'POST') return authH.forgotPassword(env, req)
  if (path === '/api/v1/auth/reset' && method === 'POST') return authH.resetPassword(env, req)

  // ---------- 以下都要登录 ----------
  const authResult = await requireAuth(req, env, url)
  if (authResult instanceof Response) return authResult
  const u = authResult.u

  if (path === '/api/v1/me' && method === 'GET') return authH.me(env, u)
  if (path === '/api/v1/me/password' && method === 'POST') return authH.changePassword(env, req, u)

  // 写接口统一链：幂等（X-Client-Id）→ 版本递增 → 业务 handler
  const write = async (h: () => Promise<Response>): Promise<Response> => {
    const clientID = (req.headers.get('X-Client-Id') || '').trim()
    const useIdem = clientID && clientID !== '-'
    if (useIdem) {
      const found = await db.findOp(env.DB, u.id, clientID)
      if (found) {
        return new Response(found.body, {
          status: found.status,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Idempotent-Replay': '1',
          },
        })
      }
    }
    // 捕获响应以便成功后 bump 版本 / 缓存幂等
    const resp = await h()
    if (resp.status >= 200 && resp.status < 300) {
      await db.bumpSyncVersion(env.DB, u.id)
      if (useIdem) {
        const body = new Uint8Array(await resp.clone().arrayBuffer())
        await db.saveOp(env.DB, u.id, clientID, resp.status, body)
      }
    }
    return resp
  }

  // ---------- 集锦 ----------
  if (path === '/api/v1/collections') {
    if (method === 'GET') return dataH.listCollections(env, u)
    if (method === 'POST') return write(() => dataH.createCollection(env, u, req))
  }
  if (path === '/api/v1/collections/reorder' && method === 'POST') {
    return write(() => dataH.reorderCollections(env, u, req))
  }
  let m = path.match(/^\/api\/v1\/collections\/([^/]+)$/)
  if (m) {
    const id = decodeURIComponent(m[1])
    if (method === 'PATCH') return write(() => dataH.updateCollection(env, u, req, id))
    if (method === 'DELETE') return write(() => dataH.deleteCollection(env, u, id))
  }
  m = path.match(/^\/api\/v1\/collections\/([^/]+)\/cards$/)
  if (m) {
    const id = decodeURIComponent(m[1])
    if (method === 'GET') return dataH.listCards(env, u, id, url)
    if (method === 'POST') return write(() => dataH.addCard(env, u, req, id, ctx))
  }
  m = path.match(/^\/api\/v1\/collections\/([^/]+)\/cards\/reorder$/)
  if (m && method === 'POST') {
    return write(() => dataH.reorderCards(env, u, req, decodeURIComponent(m![1])))
  }
  m = path.match(/^\/api\/v1\/collections\/([^/]+)\/cards\/([^/]+)$/)
  if (m) {
    const col = decodeURIComponent(m[1])
    const card = decodeURIComponent(m[2])
    if (method === 'PATCH') return write(() => dataH.updateCard(env, u, req, col, card))
    if (method === 'DELETE') return write(() => dataH.removeCard(env, u, col, card))
  }
  m = path.match(/^\/api\/v1\/cards\/([^/]+)\/move$/)
  if (m && method === 'POST') {
    return write(() => dataH.moveCard(env, u, req, decodeURIComponent(m![1])))
  }

  // ---------- 搜索 / 导出 / 导入 / 同步 ----------
  if (path === '/api/v1/search' && method === 'GET') return dataH.search(env, u, url)
  if (path === '/api/v1/export' && method === 'GET') return dataH.exportData(env, u, url)
  // 兼容历史前端链接：设置页旧版本调用 /export?format=xxx（无 /api/v1 前缀），
  // 曾被静态资源兜底返回 index.html 导致三个导出按钮失效。
  if (path === '/export' && method === 'GET') return dataH.exportData(env, u, url)
  if (path === '/api/v1/import' && method === 'POST') return write(() => dataH.importData(env, u, req))
  if (path === '/api/v1/sync' && method === 'GET') return dataH.syncSnapshot(env, u, url)

  // ---------- 管理端 ----------
  if (path.startsWith('/api/v1/admin/')) {
    if (!(await requireAdmin(env, u))) return fail(403, '需要管理员权限')
    if (path === '/api/v1/admin/stats' && method === 'GET') return adminH.stats(env)
    if (path === '/api/v1/admin/users' && method === 'GET') return adminH.users(env)
    if (path === '/api/v1/admin/email-config' && method === 'GET') return adminH.emailConfig(env)
    if (path === '/api/v1/admin/email-test' && method === 'POST') return adminH.sendTestEmail(env, req, u)
    m = path.match(/^\/api\/v1\/admin\/users\/([^/]+)\/status$/)
    if (m && method === 'PATCH') return adminH.setStatus(env, req, u, decodeURIComponent(m![1]))
    m = path.match(/^\/api\/v1\/admin\/users\/([^/]+)\/admin$/)
    if (m && method === 'PATCH') return adminH.setAdmin(env, req, decodeURIComponent(m![1]))
    m = path.match(/^\/api\/v1\/admin\/users\/([^/]+)$/)
    if (m && method === 'DELETE') return adminH.deleteUser(env, u, decodeURIComponent(m![1]))
    return fail(404, '资源不存在')
  }

  // ---------- 静态资源（前端 SPA） ----------
  if (method === 'GET' || method === 'HEAD') {
    return env.ASSETS.fetch(req)
  }

  return fail(404, '资源不存在')
}
