// 认证：JWT(HS256)、refresh token、密码哈希。
// - JWT claims {sub,typ,iat,exp}，header 固定 {"alg":"HS256","typ":"JWT"}，RawURLEncoding
// - refresh 明文为 32 字节随机数的 RawURL base64，库中存 SHA-256
// - 密码哈希双算法：
//   * 新格式 pbkdf2$<iter>$<salt>$<hash>：Web Crypto PBKDF2-SHA256，免费版可跑（~3ms）
//   * 旧格式 $argon2id$v=19$m=65536,t=2,p=4$...：保留校验，兼容从 Go 版迁移的老密码
//     （argon2id 单次约 2 秒，Workers 免费版 10ms CPU 会超时；老用户首次登录请走找回密码重置，
//       或升级 Workers 付费版 30s CPU 后再校验）

import { argon2id } from '@noble/hashes/argon2'
import { sha256 } from '@noble/hashes/sha256'
import { ConfigError } from './types'
import {
  toBytes, fromBytes, toBase64Url, fromBase64Url, toBase64, fromBase64,
  hmacSha256, constantEqual, randomBytes, parseKey,
} from './crypto'

// ---------- 密码哈希（双算法） ----------

const ARGON_PREFIX = '$argon2id$v=19$m=65536,t=2,p=4$'
const PBKDF2_PREFIX = 'pbkdf2$'
const PBKDF2_ITER = 10000 // 实测 Web Crypto ~3ms，Workers 免费版 10ms 内安全

// 新密码统一用 PBKDF2（异步 Web Crypto）
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await pbkdf2(pw, salt, PBKDF2_ITER, 32)
  return `${PBKDF2_PREFIX}${PBKDF2_ITER}$${toBase64(salt)}$${toBase64(key)}`
}

// 校验：按前缀分派到 PBKDF2（新）或 argon2id（老）
export async function verifyPassword(encoded: string, pw: string): Promise<boolean> {
  if (!encoded) return false
  if (encoded.startsWith(PBKDF2_PREFIX)) return verifyPbkdf2(encoded, pw)
  if (encoded.startsWith(ARGON_PREFIX)) return verifyArgon(encoded, pw)
  return false
}

async function pbkdf2(pw: string, salt: Uint8Array, iter: number, dkLen: number): Promise<Uint8Array> {
  const baseKey = await crypto.subtle.importKey('raw', toBytes(pw), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: iter },
    baseKey,
    dkLen * 8,
  )
  return new Uint8Array(bits)
}

async function verifyPbkdf2(encoded: string, pw: string): Promise<boolean> {
  try {
    const parts = encoded.split('$') // ['pbkdf2','10000','<salt>','<hash>']
    if (parts.length !== 4) return false
    const iter = Number(parts[1])
    if (!Number.isInteger(iter) || iter < 1000 || iter > 1000000) return false
    const salt = fromBase64(parts[2])
    const want = fromBase64(parts[3])
    const got = await pbkdf2(pw, salt, iter, want.length)
    return constantEqual(got, want)
  } catch {
    return false
  }
}

function verifyArgon(encoded: string, pw: string): boolean {
  try {
    const rest = encoded.slice(ARGON_PREFIX.length)
    const parts = rest.split('$')
    if (parts.length !== 2) return false
    const salt = fromBase64(parts[0])
    const want = fromBase64(parts[1])
    const got = argon2id(toBytes(pw), salt, { t: 2, m: 65536, p: 4, dkLen: want.length })
    return constantEqual(got, want)
  } catch {
    return false
  }
}

// ---------- JWT (HS256) ----------

export interface AccessClaims {
  sub: string
  typ: string
  iat: number
  exp: number
}

const JWT_HEADER = toBase64Url(toBytes('{"alg":"HS256","typ":"JWT"}'))

async function jwtSign(jwtSecret: Uint8Array, input: string): Promise<string> {
  const sig = await hmacSha256(jwtSecret, toBytes(input))
  return toBase64Url(sig)
}

export async function signAccess(jwtSecret: Uint8Array, userID: string, ttlSeconds: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const payload: AccessClaims = { sub: userID, typ: 'access', iat: now, exp: now + ttlSeconds }
  const body = toBase64Url(toBytes(JSON.stringify(payload)))
  const input = `${JWT_HEADER}.${body}`
  return `${input}.${await jwtSign(jwtSecret, input)}`
}

export async function verifyAccess(jwtSecret: Uint8Array, token: string): Promise<AccessClaims | null> {
  if (!token) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const input = `${parts[0]}.${parts[1]}`
  const expected = await jwtSign(jwtSecret, input)
  if (!constantEqual(expected, parts[2])) return null
  if (parts[0] !== JWT_HEADER) return null
  try {
    const claims = JSON.parse(fromBytes(fromBase64Url(parts[1]))) as AccessClaims
    const now = Math.floor(Date.now() / 1000)
    if (claims.typ !== 'access' || now >= claims.exp) return null
    return claims
  } catch {
    return null
  }
}

// ---------- Refresh Token ----------

export function newRefresh(): { plain: string; hash: Uint8Array } {
  const plain = toBase64Url(randomBytes(32))
  return { plain, hash: sha256(toBytes(plain)) }
}

export function hashRefresh(plain: string): Uint8Array {
  return sha256(toBytes(plain))
}

// ---------- 配置密钥 ----------

export function loadSecrets(env: { MASTER_KEY: string; JWT_SECRET: string }): { master: Uint8Array; jwt: Uint8Array } {
  try {
    return {
      master: parseKey(env.MASTER_KEY, 'MASTER_KEY'),
      jwt: parseKey(env.JWT_SECRET, 'JWT_SECRET'),
    }
  } catch (e) {
    // parseKey 抛的是普通 Error（如 "JWT_SECRET 未配置"/"必须是 32 字节"）。
    // 包成 ConfigError，让上层 mapErr 能区分"配置问题"与真正的服务器故障。
    throw new ConfigError(e instanceof Error ? e.message : String(e))
  }
}
