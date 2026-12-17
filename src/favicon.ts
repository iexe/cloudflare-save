// 站点图标公共缓存（Cloudflare 版）：复刻 Go 版 internal/api/favicon.go 的行为，
// 但把「磁盘目录缓存」换成 KV（Workers 无文件系统）。全站所有用户/扩展/网页共用。
//
// 与 Go 版一致的关键点：
//   - normalizeFaviconHost 只做无损归一化：小写、去端口、去尾点，保留 www.
//   - 抓取始终以用户添加的完整 URL 为准；失败后才回退 www 别名。
//   - detectImage 按魔数识别，不信任响应头。
//   - 失败域名负面缓存 1 小时，避免反复重试。
//   - Serve 返回安全头，失败回 204，前端保留首字母兜底。
//
// 与 Go 版的差异（Workers 运行时限制）：
//   - 无法在 fetch 前解析目标 IP 逐一校验（拿不到 IP），改为 host 字面量内网检测
//     + 严格 source host 匹配；Workers 平台本身也拦截内网出站。
//   - 无进程内 inflight 去重（Worker 无状态），靠 KV 缓存吸收重复抓取。
//   - 存储层收口在本文件顶部几个函数，将来换 R2 只改这里。

import type { Env } from './types'

const MAX_BYTES = 256 << 10        // 单个图标最大 256KB（对齐 Go）
const HTML_BYTES = 320 << 10       // 首页 HTML 最多读 320KB
const FAIL_TTL = 3600              // 失败域名负面缓存 1 小时（对齐 Go faviconFailTTL）
const CACHE_TTL = 30 * 24 * 3600   // 成功图标 KV 保留 30 天（防无限增长；浏览器仍缓存 7 天）
const FETCH_TIMEOUT = 10000        // 单次抓取超时 10 秒

const HOST_RE = /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/
const LINK_RE = /<link\b[^>]*>/gi
const REL_RE = /\brel\s*=\s*["']?[^"'>]*\bicon\b[^"'>]*["']?/i
const HREF_RE = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i

// ---------- 存储层（换 R2 时只改这一段） ----------

interface CachedIcon {
  data: string   // base64
  ctype: string
}

const keyOf = (host: string) => `favicon:${host}`
const failKeyOf = (host: string) => `favicon:fail:${host}`

async function cacheRead(env: Env, host: string): Promise<CachedIcon | null> {
  try {
    const raw = await env.KV.get(keyOf(host))
    if (!raw) return null
    const v = JSON.parse(raw) as CachedIcon
    return typeof v.data === 'string' && typeof v.ctype === 'string' ? v : null
  } catch {
    return null
  }
}

async function cacheWrite(env: Env, host: string, data: Uint8Array, ctype: string): Promise<void> {
  try {
    await env.KV.put(keyOf(host), JSON.stringify({ data: bytesToBase64(data), ctype } as CachedIcon), {
      expirationTtl: CACHE_TTL,
    })
    // 失败标记一旦成功抓取即清除
    await env.KV.delete(failKeyOf(host))
  } catch {
    // 缓存写入失败不影响本次返回
  }
}

async function cacheWriteIfAbsent(env: Env, host: string, data: Uint8Array, ctype: string): Promise<void> {
  if (await cacheRead(env, host)) return
  await cacheWrite(env, host, data, ctype)
}

async function cacheIsCooling(env: Env, host: string): Promise<boolean> {
  try { return (await env.KV.get(failKeyOf(host))) !== null } catch { return false }
}

async function cacheMarkFail(env: Env, host: string): Promise<void> {
  try { await env.KV.put(failKeyOf(host), String(Date.now()), { expirationTtl: FAIL_TTL }) } catch { /* ignore */ }
}

// ---------- host / URL 校验 ----------

// 只做无损归一化，保留 www.（www 与裸域名可能不同站点/图标）
export function normalizeFaviconHost(raw: string): string {
  let host = (raw || '').trim().toLowerCase()
  const colon = host.indexOf(':')
  if (colon > 0) host = host.slice(0, colon) // 去端口（IPv6 字面量会被下面正则拒绝）
  host = host.replace(/\.$/, '')
  if (host.length < 4 || host.length > 253 || host.includes('..') || !HOST_RE.test(host)) return ''
  return host
}

// www 别名，仅二级域名做，避免 sub.example.com 被误配 www.sub.example.com
// 与 Go 版一致：判断「点的个数 == 1」，不是 split 后的段数。
export function faviconHostAlias(host: string): string {
  const dots = (s: string) => (s.match(/\./g) || []).length
  if (host.startsWith('www.')) {
    const base = host.slice(4)
    return dots(base) === 1 ? base : ''
  }
  return dots(host) === 1 ? `www.${host}` : ''
}

// 拒绝内网 IP 字面量与本地后缀（Workers 拿不到解析 IP，这层是额外加固）
function isBlockedHost(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (m.slice(1).some(x => Number(x) > 255)) return true
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)) return true
    return false // 公网 IP 字面量允许
  }
  return host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host.endsWith('.internal')
}

// 校验前端传来的原始 URL：http(s)、长度受限、host 必须与路径 host 一致（或别名）
function normalizeFaviconSource(rawURL: string, host: string): string {
  if (!rawURL || rawURL.length > 2048) return ''
  let u: URL
  try { u = new URL(rawURL) } catch { return '' }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
  const uhost = normalizeFaviconHost(u.host)
  if (!uhost || isBlockedHost(uhost)) return ''
  const alias = faviconHostAlias(host)
  const uAlias = faviconHostAlias(uhost)
  if (uhost !== host && uhost !== alias && uAlias !== host) return ''
  return u.toString()
}

// ---------- 图片魔数识别（不信任 Content-Type） ----------

export function detectImage(data: Uint8Array): string {
  if (data.length < 4) return ''
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png'
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38 &&
      (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return 'image/gif'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data[0] === 0 && data[1] === 0 && (data[2] === 1 || data[2] === 2) && data[3] === 0) return 'image/x-icon'
  // SVG：XML 声明或 <svg 开头，且前 1KB 内确实含 <svg
  const head = new TextDecoder().decode(data.slice(0, Math.min(data.length, 1024)))
  if (/^\s*(<\?xml|<svg)/i.test(head) && /<svg/i.test(head)) return 'image/svg+xml'
  return ''
}

// ---------- 抓取 ----------

interface Fetched { data: Uint8Array; finalURL: URL }

async function getBytes(rawURL: string, limit: number): Promise<Fetched | null> {
  try {
    const u = new URL(rawURL)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || isBlockedHost(normalizeFaviconHost(u.host))) return null
    const res = await fetch(u.toString(), {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SavesFavicon/1.0)',
        'Accept': 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8',
      },
    })
    if (res.status < 200 || res.status >= 300) return null
    const buf = await res.arrayBuffer()
    if (buf.byteLength === 0 || buf.byteLength > limit * 2) return null
    return { data: new Uint8Array(buf).slice(0, limit), finalURL: new URL(res.url || rawURL) }
  } catch {
    return null
  }
}

function responseHost(u: URL | undefined): string {
  return u ? normalizeFaviconHost(u.host) : ''
}

// 按用户 URL 抓取：源站 favicon.ico → 页面 <link rel=icon> → 最终主机 favicon.ico
async function fetchIcon(host: string, sourceURL: string): Promise<{ data: Uint8Array; ctype: string; finalHost: string } | null> {
  const pageURL = sourceURL || `https://${host}/`
  let parsed: URL
  try { parsed = new URL(pageURL) } catch { return null }
  if (!parsed.host) return null
  const origin = `${parsed.protocol}//${parsed.host}`

  // 1）源站根 favicon.ico（最小开销）
  const ico = await getBytes(`${origin}/favicon.ico`, MAX_BYTES)
  if (ico) {
    const ct = detectImage(ico.data)
    if (ct) return { data: ico.data, ctype: ct, finalHost: responseHost(ico.finalURL) }
  }

  // 2）抓用户给的页面
  const html = await getBytes(pageURL, HTML_BYTES)
  if (!html) return null
  // 用户给的 URL 本身可能就是图片（浏览器传来的 favIconUrl）
  const directCT = detectImage(html.data)
  if (directCT) return { data: html.data, ctype: directCT, finalHost: responseHost(html.finalURL) }

  // 相对 href 必须按重定向后的最终 URL 解析
  const base = html.finalURL || parsed
  const seen = new Set<string>()
  const candidates: string[] = []
  const add = (u: string) => {
    if (u && !seen.has(u) && candidates.length < 5) { seen.add(u); candidates.push(u) }
  }
  const text = new TextDecoder().decode(html.data)
  for (const tag of text.match(LINK_RE)?.slice(0, 40) || []) {
    if (!REL_RE.test(tag)) continue
    const m = tag.match(HREF_RE)
    if (!m) continue
    const href = (m[1] || m[2] || m[3] || '').trim()
    if (!href) continue
    try {
      const abs = new URL(href, base)
      if (abs.protocol === 'http:' || abs.protocol === 'https:') add(abs.toString())
    } catch { /* ignore */ }
  }
  if (base.host) add(`${base.protocol}//${base.host}/favicon.ico`)

  // 3）逐个尝试候选
  for (const candidate of candidates) {
    const r = await getBytes(candidate, MAX_BYTES)
    if (!r) continue
    const ct = detectImage(r.data)
    if (ct) return { data: r.data, ctype: ct, finalHost: responseHost(r.finalURL) }
  }
  return null
}

// ---------- 对外入口 ----------

// 精确缓存优先；抓取以用户 URL 为准，失败后才回退 www 别名。
export async function load(env: Env, rawHost: string, rawSource: string): Promise<{ data: Uint8Array; ctype: string } | null> {
  const host = normalizeFaviconHost(rawHost)
  if (!host || isBlockedHost(host)) return null

  const hit = await cacheRead(env, host)
  if (hit) return { data: base64ToBytes(hit.data), ctype: hit.ctype }

  if (await cacheIsCooling(env, host)) return aliasRead(env, host)

  const source = normalizeFaviconSource(rawSource, host)
  const got = await fetchIcon(host, source)
  if (got) {
    await cacheWrite(env, host, got.data, got.ctype)
    // 重定向后的最终主机共享这份图标，但不覆盖它自己的缓存
    if (got.finalHost && got.finalHost !== host) {
      await cacheWriteIfAbsent(env, got.finalHost, got.data, got.ctype)
    }
    return { data: got.data, ctype: got.ctype }
  }

  await cacheMarkFail(env, host)
  return aliasRead(env, host)
}

async function aliasRead(env: Env, host: string): Promise<{ data: Uint8Array; ctype: string } | null> {
  const alias = faviconHostAlias(host)
  if (!alias) return null
  const hit = await cacheRead(env, alias)
  return hit ? { data: base64ToBytes(hit.data), ctype: hit.ctype } : null
}

// 扩展收藏时把浏览器已加载的图标直接落地缓存，省掉服务端抓取。
// src 支持 data:image/...;base64,... 与 http(s) URL；其余忽略。
export async function put(env: Env, rawHost: string, src: string): Promise<void> {
  const host = normalizeFaviconHost(rawHost)
  if (!host || isBlockedHost(host) || !src || (await cacheRead(env, host))) return

  let data: Uint8Array | null = null
  if (src.startsWith('data:image/')) {
    const comma = src.indexOf(',')
    if (comma < 0 || !/base64/i.test(src.slice(0, comma).toLowerCase())) return
    try { data = base64ToBytes(src.slice(comma + 1)) } catch { return }
  } else if (/^https?:\/\//i.test(src)) {
    const r = await getBytes(src, MAX_BYTES)
    if (r) data = r.data
  }
  if (!data || !detectImage(data)) return
  await cacheWrite(env, host, data, detectImage(data))
}

// 处理 GET /favicon/{host}?url=...，安全头与失败语义对齐 Go 版。
export async function serve(env: Env, rawHost: string, rawSource: string): Promise<Response> {
  const security = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  }
  const host = normalizeFaviconHost(rawHost)
  if (!host || isBlockedHost(host)) {
    return new Response(null, { status: 204, headers: { ...security, 'Cache-Control': 'public, max-age=600' } })
  }
  const got = await load(env, host, rawSource)
  if (!got) {
    return new Response(null, { status: 204, headers: { ...security, 'Cache-Control': 'public, max-age=600' } })
  }
  return new Response(got.data as BodyInit, {
    status: 200,
    headers: {
      ...security,
      'Content-Type': got.ctype,
      'Cache-Control': 'public, max-age=604800', // 7 天，对齐 Go
    },
  })
}

// ---------- base64 工具（分块避免大数组栈溢出） ----------

function bytesToBase64(bytes: Uint8Array): string {
  let s = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(s)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
