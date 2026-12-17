// 认证：JWT(HS256)、refresh token、Argon2id 密码哈希。
// 全部与 Go 版 server/internal/auth + handlers.go 的密码逻辑兼容：
// - JWT claims {sub,typ,iat,exp}，header 固定 {"alg":"HS256","typ":"JWT"}，RawURLEncoding
// - refresh 明文为 32 字节随机数的 RawURL base64，库中存 SHA-256
// - 密码哈希格式 $argon2id$v=19$m=65536,t=2,p=4$<b64salt>$<b64key>

import { argon2id } from '@noble/hashes/argon2'
import { sha256 } from '@noble/hashes/sha256'
import {
  toBytes, fromBytes, toBase64Url, fromBase64Url, toBase64, fromBase64,
  hmacSha256, constantEqual, randomBytes, parseKey,
} from './crypto'

// ---------- 密码哈希（Argon2id） ----------

const ARGON = { t: 2, m: 65536, p: 4, dkLen: 32 } as const
const PREFIX = '$argon2id$v=19$m=65536,t=2,p=4$'

export function hashPassword(pw: string): string {
  const salt = randomBytes(16)
  const key = argon2id(toBytes(pw), salt, { ...ARGON })
  return `${PREFIX}${toBase64(salt)}$${toBase64(key)}`
}

export function verifyPassword(encoded: string, pw: string): boolean {
  if (!encoded || !encoded.startsWith(PREFIX)) return false
  const rest = encoded.slice(PREFIX.length)
  const parts = rest.split('$')
  if (parts.length !== 2) return false
  try {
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
  return {
    master: parseKey(env.MASTER_KEY, 'MASTER_KEY'),
    jwt: parseKey(env.JWT_SECRET, 'JWT_SECRET'),
  }
}
