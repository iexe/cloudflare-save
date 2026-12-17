// 加密工具：与 Go 版 server/internal/crypto/crypto.go 字节级兼容。
// 老数据能否解密、盲索引能否命中，全靠这里的实现一致。

const enc = new TextEncoder()
const dec = new TextDecoder()

// ---------- 基础编码 ----------

export function toBytes(s: string): Uint8Array {
  return enc.encode(s)
}
export function fromBytes(b: ArrayBuffer | Uint8Array): string {
  return dec.decode(b instanceof Uint8Array ? b : new Uint8Array(b))
}

export function bytesToHex(b: Uint8Array): string {
  let s = ''
  for (const x of b) s += x.toString(16).padStart(2, '0')
  return s
}
export function hexToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}

// base64 标准编码（带 padding），与 Go base64.StdEncoding 一致
export function toBase64(b: Uint8Array): string {
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s)
}
export function fromBase64(s: string): Uint8Array {
  const bin = atob(s.trim())
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// base64 RawURL（无 padding），与 Go base64.RawURLEncoding 一致（JWT / refresh token 用）
export function toBase64Url(b: Uint8Array): string {
  return toBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function fromBase64Url(s: string): Uint8Array {
  let t = s.replace(/-/g, '+').replace(/_/g, '/')
  while (t.length % 4) t += '='
  return fromBase64(t)
}

// 解析配置里的密钥：Go 版 key32() 先试 StdEncoding，再试 RawStdEncoding，均要求 32 字节
export function parseKey(s: string, name: string): Uint8Array {
  const raw = (s || '').trim()
  if (!raw) throw new Error(`${name} 未配置`)
  let b: Uint8Array
  try {
    b = fromBase64(raw)
  } catch {
    // RawStdEncoding：补 padding 再解
    let t = raw.replace(/-/g, '+').replace(/_/g, '/')
    while (t.length % 4) t += '='
    b = fromBase64(t)
  }
  if (b.length !== 32) throw new Error(`${name} 必须是 32 字节，当前 ${b.length}`)
  return b
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

// ---------- HMAC-SHA256（Web Crypto 异步） ----------

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, data as BufferSource)
  return new Uint8Array(sig)
}

// 恒定时间比较
export function constantEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const aa = typeof a === 'string' ? toBytes(a) : a
  const bb = typeof b === 'string' ? toBytes(b) : b
  if (aa.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i]
  return diff === 0
}

// ---------- AES-256-GCM ----------
// Go 版：Seal 返回 nonce(12) || ciphertext+tag；GCM tag 16 字节，nonce 12 字节。
// Web Crypto 的 encrypt 返回 ciphertext||tag，我们手动把 nonce 拼到前面。

export async function importAESKey(key: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', asU8(key).buffer as ArrayBuffer, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

// 把任意类数组规范成独立分配的解释器内 Uint8Array（workerd 对跨 realm 的 BufferSource 挑剔）
function asU8(v: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  if (v instanceof Uint8Array) return new Uint8Array(v)
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  return Uint8Array.from(v)
}

export async function seal(key: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const nonce = asU8(randomBytes(12))
  const ck = await importAESKey(key)
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce.buffer as ArrayBuffer }, ck, asU8(plaintext).buffer as ArrayBuffer,
  )
  const out = new Uint8Array(nonce.length + ct.byteLength)
  out.set(nonce, 0)
  out.set(new Uint8Array(ct), nonce.length)
  return out
}

export async function open(key: Uint8Array, sealedInput: Uint8Array | ArrayBuffer | number[]): Promise<Uint8Array> {
  const sealed = asU8(sealedInput)
  if (sealed.length < 12) throw new Error('密文长度不足')
  const nonce = asU8(sealed.slice(0, 12))
  const ct = asU8(sealed.slice(12))
  const ck = await importAESKey(key)
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce.buffer as ArrayBuffer }, ck, ct.buffer as ArrayBuffer,
  )
  return new Uint8Array(pt)
}

// 对应 Go store.go 的 sealText/openText：空串返回空字节，不加密。
export async function sealTextRaw(key: Uint8Array, s: string): Promise<Uint8Array> {
  if (!s) return new Uint8Array()
  return seal(key, toBytes(s))
}
export async function openTextRaw(key: Uint8Array, b: Uint8Array | ArrayBuffer | null): Promise<string> {
  const bytes = b == null ? new Uint8Array() : (b instanceof ArrayBuffer ? new Uint8Array(b) : b)
  if (bytes.length === 0) return ''
  return fromBytes(await open(key, bytes))
}

export async function newDEK(): Promise<Uint8Array> {
  return randomBytes(32)
}
export async function wrapDEK(master: Uint8Array, dek: Uint8Array): Promise<Uint8Array> {
  return seal(master, dek)
}
export async function unwrapDEK(master: Uint8Array, wrapped: Uint8Array): Promise<Uint8Array> {
  return open(master, wrapped)
}

// ---------- 盲索引 ----------
// Go 版：IndexKey(dek) = HMAC-SHA256(dek, "jj-blind-index-v1")
//        BlindIndex(indexKey, normalized) = HMAC-SHA256(indexKey, normalized)

export async function indexKey(dek: Uint8Array): Promise<Uint8Array> {
  return hmacSha256(dek, toBytes('jj-blind-index-v1'))
}
export async function blindIndex(ik: Uint8Array, normalized: string): Promise<Uint8Array> {
  return hmacSha256(ik, toBytes(normalized))
}

// ---------- URL 规范化 ----------
// 与 Go 版 crypto.NormalizeURL 完全一致：
// 补 https://、小写 scheme/host、去 fragment、去 utm_/跟踪参数、去末尾斜杠。

const TRACK_PARAMS = new Set([
  'spm', 'from', 'ref', 'ref_src', 'share_source', 'share_medium', 'vd_source',
  'gclid', 'fbclid', 'msclkid',
])

export function normalizeURL(raw: string): string {
  let s = (raw || '').trim()
  if (!s) throw new Error('URL 为空')
  if (!s.includes('://')) s = 'https://' + s
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new Error('URL 解析失败')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只接受 http/https 链接')
  if (!u.host) throw new Error('URL 缺少域名')

  u.protocol = u.protocol.toLowerCase()
  u.host = u.host.toLowerCase()

  // 删除跟踪参数（保持与 Go url.Values.Encode 相同的排序/编码行为）
  const keys: string[] = []
  u.searchParams.forEach((_v, k) => keys.push(k))
  for (const k of keys) {
    const lk = k.toLowerCase()
    if (lk.startsWith('utm_') || TRACK_PARAMS.has(lk)) u.searchParams.delete(k)
  }

  u.hash = ''
  let path = u.pathname
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  u.pathname = path

  return u.toString()
}

export function hostOf(normalized: string): string {
  try {
    return new URL(normalized).hostname.toLowerCase()
  } catch {
    return ''
  }
}

// ---------- newID：与 Go 版 UUID v4 格式一致 ----------
export function newID(): string {
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = bytesToHex(b)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// ---------- 时间：Go 版 JSON 输出 RFC3339 时间字符串 ----------
// Go time.Time 默认 MarshalJSON 输出形如 "2026-12-16T21:00:00Z"
export function goTime(sec: number): string {
  if (!sec || sec <= 0) return '0001-01-01T00:00:00Z'
  return new Date(sec * 1000).toISOString().replace(/\.000Z$/, 'Z')
}
