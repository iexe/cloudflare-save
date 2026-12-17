// 邮件客户端：调用自建 GoMailApi（cloudflare/GoMailApi），替代 Go 版的原生 SMTP。
// Worker 只持有 API URL + Key，SMTP 配置/模板/密钥都留在 GoMailApi 服务器上。

import type { Env } from './types'

export interface SendResult { ok: boolean; error?: string }

// 用内置 reset_code 模板发找回密码验证码。模板在 GoMailApi 后台配置，
// 变量 code/account/expire 与 Go 版一致。
export async function sendTemplate(
  env: Env,
  to: string,
  templateID: string,
  vars: Record<string, string | number>,
): Promise<SendResult> {
  const base = (env.MAIL_API_URL || '').replace(/\/+$/, '')
  if (!base) return { ok: false, error: '邮件服务未配置（MAIL_API_URL）' }
  try {
    const resp = await fetch(`${base}/api/v1/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.MAIL_API_KEY || ''}`,
      },
      body: JSON.stringify({ to, template_id: templateID, vars }),
      signal: AbortSignal.timeout(10000),
    })
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`
      try { const d = await resp.json() as { error?: string }; if (d?.error) msg = d.error } catch { /* ignore */ }
      return { ok: false, error: msg }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) }
  }
}

// 直发纯文本（注册欢迎邮件）。GoMailApi 的 /send 支持 subject+text 直发模式。
export async function sendText(env: Env, to: string, subject: string, text: string): Promise<SendResult> {
  const base = (env.MAIL_API_URL || '').replace(/\/+$/, '')
  if (!base) return { ok: false, error: '邮件服务未配置（MAIL_API_URL）' }
  try {
    const resp = await fetch(`${base}/api/v1/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.MAIL_API_KEY || ''}`,
      },
      body: JSON.stringify({ to, subject, text }),
      signal: AbortSignal.timeout(10000),
    })
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`
      try { const d = await resp.json() as { error?: string }; if (d?.error) msg = d.error } catch { /* ignore */ }
      return { ok: false, error: msg }
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message || e) }
  }
}

export function mailConfigured(env: Env): boolean {
  return !!(env.MAIL_API_URL && env.MAIL_API_KEY)
}
