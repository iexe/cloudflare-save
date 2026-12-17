// 认证 handlers：注册/登录/刷新/登出/me/改密码/找回密码。
// 行为与 Go 版 handlers.go + forgot.go 一致；差异：验证码存 KV，邮件走 GoMailApi。

import type { Env, UserCtx } from '../types'
import { ErrNotFound } from '../types'
import { ok, created, noContent, fail, mapErr, readJSON } from '../respond'
import * as db from '../db'
import {
  hashPassword, verifyPassword, signAccess, newRefresh, hashRefresh, loadSecrets,
} from '../auth'
import { newDEK, wrapDEK, unwrapDEK, newID } from '../crypto'
import { sendText, sendTemplate, mailConfigured } from '../mailer'

const GRACE_SECONDS = 60 // refresh 轮换并发宽限，与 Go 版 60s 一致

function ttl(env: Env, key: 'ACCESS_TTL' | 'REFRESH_TTL', def: number): number {
  const v = Number(env[key])
  return Number.isFinite(v) && v > 0 ? v : def
}

// 账号规范化：与 Go 版 normalizeAccount 一致
export function normalizeAccount(raw: string): { account: string; isPhone: boolean } | null {
  let s = (raw || '').trim().toLowerCase()
  if (!s) return null
  let digits = s.replace(/[ \-]/g, '').replace(/\+/g, '')
  if (digits.startsWith('86') && digits.length === 13) digits = digits.slice(2)
  if (/^1\d{10}$/.test(digits)) return { account: digits, isPhone: true }
  if (s.includes('@') && s.length <= 191 && !s.includes(' ')) return { account: s, isPhone: false }
  return null
}

function clientIP(req: Request): string {
  const xff = req.headers.get('X-Forwarded-For')
  if (xff) return xff.split(',')[0].trim()
  return ''
}

async function initKey(env: Env, userID: string): Promise<void> {
  const existing = await db.userKey(env.DB, userID)
  if (existing) return
  const dek = await newDEK()
  const master = loadSecrets(env).master
  const wrapped = await wrapDEK(master, dek)
  await db.putUserKey(env.DB, userID, wrapped, 1)
}

// 签发令牌对（与 Go 版 issue 一致）
async function issue(env: Env, req: Request, user: { id: string; email: string; is_admin: number }, deviceLabel = ''): Promise<Response> {
  const { jwt } = loadSecrets(env)
  const accessTTL = ttl(env, 'ACCESS_TTL', 7200)
  const refreshTTL = ttl(env, 'REFRESH_TTL', 2592000)
  const access = await signAccess(jwt, user.id, accessTTL)
  const { plain, hash } = newRefresh()
  await db.createRefresh(env.DB, {
    id: newID(), userID: user.id, hash, familyID: newID(),
    deviceLabel: deviceLabel || req.headers.get('User-Agent') || '',
    userAgent: req.headers.get('User-Agent') || '', ip: clientIP(req),
    expiresAt: Math.floor(Date.now() / 1000) + refreshTTL,
  })
  return ok({
    access_token: access,
    refresh_token: plain,
    expires_in: accessTTL,
    user: { id: user.id, email: user.email, is_admin: !!user.is_admin },
  })
}

export async function register(env: Env, req: Request): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '请求体格式错误') }
  const raw = (body.account as string) || (body.email as string) || (body.phone as string) || ''
  const parsed = normalizeAccount(raw)
  if (!parsed) return fail(400, '请输入有效的邮箱或手机号')
  const pw = (body.password as string) || ''
  if (pw.length < 8) return fail(400, '密码至少 8 位')
  if (pw.length > 200) return fail(400, '密码过长')

  // 找回邮箱：邮箱账号=自身；手机账号=可选填写
  let recovery = ''
  if (parsed.isPhone) {
    const cand = String(body.recovery_email || '').trim().toLowerCase()
    if (cand) {
      const rp = normalizeAccount(cand)
      if (!rp || rp.isPhone) return fail(400, '找回邮箱格式不正确')
      recovery = cand
    }
  } else {
    recovery = parsed.account
  }

  try {
    const userCount = await db.countUsers(env.DB)
    const hash = await hashPassword(pw)
    const user = await db.createUser(env.DB, parsed.account, hash)
    if (recovery) await db.setRecoveryEmail(env.DB, user.id, recovery)
    await initKey(env, user.id)

    // 首个用户自动管理员；配置列出的账号也是管理员
    const adminAccounts = (env.ADMIN_ACCOUNTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    if (userCount === 0 || adminAccounts.includes(parsed.account)) {
      await db.setAdmin(env.DB, parsed.account, true)
      user.is_admin = 1
    }

    // 欢迎邮件：失败不影响注册（对齐 Go 版）
    if (recovery && mailConfigured(env)) {
      void sendText(env, recovery, '集锦 · 注册成功',
        `你好，\n\n你的集锦账号 ${recovery} 已注册成功。\n\n该邮箱已作为找回密码的验证渠道，忘记密码时可在登录页用此邮箱自助重置。\n\n— 集锦服务端`)
    }
    return await issue(env, req, user, String(body.device_label || ''))
  } catch (e) {
    return mapErr(e)
  }
}

export async function login(env: Env, req: Request): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '请求体格式错误') }
  const raw = (body.account as string) || (body.email as string) || (body.phone as string) || ''
  const parsed = normalizeAccount(raw)
  if (!parsed) return fail(401, '账号或密码不正确')
  try {
    const user = await db.userByEmail(env.DB, parsed.account)
    if (!user) return fail(401, '账号或密码不正确')
    if (user.status !== 1) return fail(403, '账号已被禁用，请联系管理员')
    if (!await verifyPassword(user.password_hash, (body.password as string) || '')) {
      return fail(401, '账号或密码不正确')
    }
    await initKey(env, user.id) // 历史用户补建密钥
    await db.touchLogin(env.DB, user.id)
    return await issue(env, req, user, String(body.device_label || ''))
  } catch (e) {
    return mapErr(e)
  }
}

export async function refresh(env: Env, req: Request): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '缺少 refresh_token') }
  const token = (body.refresh_token as string) || ''
  if (!token) return fail(400, '缺少 refresh_token')
  try {
    const old = await db.refreshByHash(env.DB, hashRefresh(token))
    if (!old) return fail(401, '刷新令牌无效')
    const nowSec = Math.floor(Date.now() / 1000)
    if (nowSec > old.expires_at) return fail(401, '登录已过期，请重新登录')

    // 已撤销 token 的并发宽限处理
    if (old.revoked_at != null) {
      const withinGrace = nowSec - old.revoked_at <= GRACE_SECONDS
      const wasRotated = !!old.replaced_by
      if (!withinGrace || !wasRotated) {
        await db.revokeFamily(env.DB, old.family_id)
        return fail(401, '检测到异常登录，请重新登录')
      }
    }

    const user = await db.userByID(env.DB, old.user_id)
    if (!user) return fail(401, '账号不存在')
    if (user.status !== 1) return fail(403, '账号已被禁用，请联系管理员')

    const { jwt } = (await import('../auth')).loadSecrets(env)
    const accessTTL = ttl(env, 'ACCESS_TTL', 7200)
    const refreshTTL = ttl(env, 'REFRESH_TTL', 2592000)
    const access = await signAccess(jwt, user.id, accessTTL)
    const { plain, hash } = newRefresh()
    const newIDVal = newID()
    await db.createRefresh(env.DB, {
      id: newIDVal, userID: user.id, hash, familyID: old.family_id,
      deviceLabel: old.device_label, userAgent: req.headers.get('User-Agent') || '',
      ip: clientIP(req), expiresAt: nowSec + refreshTTL,
    })
    try {
      await db.rotateRefresh(env.DB, old.id, newIDVal)
    } catch (e) {
      if (!(e instanceof ErrNotFound)) throw e
      // 并发轮换：另一个请求已先撤销，本请求已签发有效令牌，直接返回
    }
    return ok({ access_token: access, refresh_token: plain, expires_in: accessTTL })
  } catch (e) {
    return mapErr(e)
  }
}

export async function logout(env: Env, req: Request): Promise<Response> {
  try {
    const body = await req.json() as { refresh_token?: string }
    if (body?.refresh_token) {
      const t = await db.refreshByHash(env.DB, hashRefresh(body.refresh_token))
      if (t) await db.revokeFamily(env.DB, t.family_id)
    }
  } catch { /* 忽略 */ }
  return noContent()
}

export async function me(env: Env, u: UserCtx): Promise<Response> {
  try {
    const user = await db.userByID(env.DB, u.id)
    if (!user) return fail(404, '资源不存在')
    return ok({ id: user.id, email: user.email, is_admin: !!user.is_admin })
  } catch (e) { return mapErr(e) }
}

export async function changePassword(env: Env, req: Request, u: UserCtx): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '请求体格式错误') }
  const oldPw = (body.old_password as string) || ''
  const newPw = (body.new_password as string) || ''
  if (!oldPw || !newPw) return fail(400, '请填写当前密码和新密码')
  if (newPw.length < 8) return fail(400, '新密码至少 8 位')
  if (newPw === oldPw) return fail(400, '新密码不能与当前密码相同')
  try {
    const user = await db.userByID(env.DB, u.id)
    if (!user) return fail(404, '资源不存在')
    if (!await verifyPassword(user.password_hash, oldPw)) return fail(403, '当前密码不正确')
    await db.setPasswordHash(env.DB, u.id, await hashPassword(newPw))
    await db.revokeAllRefresh(env.DB, u.id)
    return ok({ ok: true, message: '密码已修改' })
  } catch (e) { return mapErr(e) }
}

// ---------- 找回密码（KV 存验证码，替代 Go 版内存 map） ----------

const GENERIC_FORGOT = {
  ok: true,
  message: '如果该账号已绑定邮箱，验证码已发送，请查收（10 分钟内有效）',
}

interface CodeData { code: string; expiresAt: number; tries: number; sentAt: number }

function codeKey(recovery: string): string { return `reset:${recovery.toLowerCase()}` }

async function readCode(env: Env, recovery: string): Promise<CodeData | null> {
  return await env.KV.get(codeKey(recovery), 'json')
}

async function writeCode(env: Env, recovery: string, data: CodeData, ttlSec: number): Promise<void> {
  await env.KV.put(codeKey(recovery), JSON.stringify(data), { expirationTtl: Math.max(60, ttlSec) })
}

function sixDigits(): string {
  return String(Math.floor(Math.random() * 1000000)).padStart(6, '0')
}

function numEnv(env: Env, key: 'CODE_TTL' | 'RESEND_GAP' | 'CODE_MAX_TRY', def: number): number {
  const v = Number(env[key])
  return Number.isFinite(v) && v > 0 ? v : def
}

// 申请验证码。防枚举：任何输入都返回统一成功提示。
export async function forgotPassword(env: Env, req: Request): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '请求体格式错误') }
  const raw = (body.email as string) || (body.account as string) || ''
  const parsed = normalizeAccount(raw)
  if (!parsed) return ok(GENERIC_FORGOT)

  try {
    const user = await db.userByEmail(env.DB, parsed.account)
    if (!user || user.status !== 1) return ok(GENERIC_FORGOT)

    let recovery = user.recovery_email || ''
    if (!recovery) {
      if (parsed.account.includes('@')) recovery = parsed.account
      else return fail(400, '该账号未绑定找回邮箱，无法自助找回密码，请联系管理员')
    }
    if (!mailConfigured(env)) return fail(503, '服务端尚未配置邮件服务，请联系管理员')

    const nowSec = Math.floor(Date.now() / 1000)
    const gap = numEnv(env, 'RESEND_GAP', 60)
    const cur = await readCode(env, recovery)
    if (cur && nowSec - cur.sentAt < gap) {
      return fail(429, `发送过于频繁，请 ${Math.ceil(gap - (nowSec - cur.sentAt))} 秒后重试`)
    }

    const codeTTL = numEnv(env, 'CODE_TTL', 600)
    const code = sixDigits()
    const result = await sendTemplate(env, recovery, 'reset_code', {
      code, account: parsed.account, expire: Math.floor(codeTTL / 60),
    })
    if (!result.ok) {
      // 发信失败不占用限额
      if (cur) await writeCode(env, recovery, cur, codeTTL)
      else await env.KV.delete(codeKey(recovery))
      return fail(502, '验证码邮件发送失败，请稍后重试或联系管理员')
    }
    await writeCode(env, recovery, { code, expiresAt: nowSec + codeTTL, tries: 0, sentAt: nowSec }, codeTTL)
    return ok(GENERIC_FORGOT)
  } catch (e) {
    return mapErr(e)
  }
}

// 校验验证码并重置密码，成功后撤销全部会话。
export async function resetPassword(env: Env, req: Request): Promise<Response> {
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return fail(400, '请求体格式错误') }
  const raw = (body.email as string) || (body.account as string) || ''
  const parsed = normalizeAccount(raw)
  if (!parsed) return fail(400, '请输入有效的邮箱或手机号账号')
  const code = String(body.code || '').trim()
  const pw = (body.password as string) || (body.new_password as string) || ''
  if (pw.length < 8) return fail(400, '新密码至少 8 位')

  try {
    const user = await db.userByEmail(env.DB, parsed.account)
    if (!user) return fail(400, '验证码已失效，请重新申请')
    let recovery = user.recovery_email || ''
    if (!recovery) {
      if (parsed.account.includes('@')) recovery = parsed.account
      else return fail(400, '该账号未绑定找回邮箱')
    }
    const cur = await readCode(env, recovery)
    const nowSec = Math.floor(Date.now() / 1000)
    const maxTry = numEnv(env, 'CODE_MAX_TRY', 5)
    if (!cur || nowSec > cur.expiresAt || cur.tries >= maxTry) {
      return fail(400, '验证码已失效，请重新申请')
    }
    if (cur.code !== code) {
      await writeCode(env, recovery, { ...cur, tries: cur.tries + 1 }, Math.max(60, cur.expiresAt - nowSec))
      return fail(400, '验证码不正确')
    }
    await env.KV.delete(codeKey(recovery)) // 一次性使用
    await db.setPasswordHash(env.DB, user.id, await hashPassword(pw))
    await db.revokeAllRefresh(env.DB, user.id)
    return ok({ ok: true, message: '密码已重置，请用新密码登录' })
  } catch (e) {
    return mapErr(e)
  }
}
