// 管理端 handlers：统计、用户管理、邮件服务状态。
// 差异说明：Go 版有在线改 SMTP 配置的接口（写 config.yaml），Workers 版邮件配置
// 收敛到 GoMailApi 后台，因此这里只暴露"是否已配置"的只读状态 + 测试发信。

import type { Env, UserCtx } from '../types'
import { ok, fail, mapErr } from '../respond'
import * as db from '../db'
import { sendText, mailConfigured } from '../mailer'
import { normalizeAccount } from './auth'

function goDate(sec: number | null): string {
  if (!sec || sec <= 0) return ''
  return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ')
}

export async function stats(env: Env): Promise<Response> {
  try { return ok(await db.stats(env.DB)) } catch (e) { return mapErr(e) }
}

export async function users(env: Env): Promise<Response> {
  try {
    const all = await db.listUsers(env.DB)
    return ok(all.map(u => ({
      id: u.id,
      account: u.email,
      is_admin: !!u.is_admin,
      status: u.status,
      collections: u.collections,
      cards: u.cards,
      created_at: goDate(u.created_at),
      last_login: goDate(u.last_login_at),
    })))
  } catch (e) { return mapErr(e) }
}

export async function setStatus(env: Env, req: Request, u: UserCtx, id: string): Promise<Response> {
  try {
    const b = await req.json() as { status?: number }
    if (id === u.id) return fail(400, '不能禁用自己')
    if (b.status !== 0 && b.status !== 1) return fail(400, 'status 只能是 0 或 1')
    await db.setUserStatus(env.DB, id, b.status)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

export async function deleteUser(env: Env, u: UserCtx, id: string): Promise<Response> {
  try {
    if (id === u.id) return fail(400, '不能删除自己')
    await db.deleteUser(env.DB, id)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

export async function setAdmin(env: Env, req: Request, id: string): Promise<Response> {
  try {
    const b = await req.json() as { is_admin?: boolean }
    const all = await db.listUsers(env.DB)
    const target = all.find(x => x.id === id)
    if (!target) return fail(404, '用户不存在')
    await db.setAdmin(env.DB, target.email, !!b.is_admin)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

// 邮件配置只读状态（前端设置页展示用）
export async function emailConfig(env: Env): Promise<Response> {
  return ok({
    enabled: mailConfigured(env),
    configured: mailConfigured(env),
    provider: 'go-mail-api',
  })
}

// 测试邮件：发到指定邮箱，或回退到调用方账号邮箱
export async function sendTestEmail(env: Env, req: Request, u: UserCtx): Promise<Response> {
  try {
    const b = await req.json() as { to?: string }
    let to = (b.to || '').trim()
    if (!to) {
      const user = await db.userByID(env.DB, u.id)
      to = user?.recovery_email || user?.email || ''
    }
    const parsed = normalizeAccount(to)
    if (!parsed || parsed.isPhone) return fail(400, '请填写有效的测试收件邮箱')
    const r = await sendText(env, parsed.account, '集锦 · 邮件服务测试',
      '这是一封来自集锦服务端的测试邮件。\n收到即表示邮件服务配置正确，找回密码功能可以正常发送验证码。')
    if (!r.ok) return fail(502, '发送失败: ' + r.error)
    return ok({ ok: true, message: '测试邮件已发送' })
  } catch (e) { return mapErr(e) }
}
