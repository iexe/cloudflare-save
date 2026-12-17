// Go ↔ Worker 互操作性测试：用 Go 版真实代码生成的向量，验证 Worker 能解密/
// 验证 Go 版数据。这是"现有 save.applic.cn 数据能平滑迁移"的核心保证。

import { describe, it, expect } from 'vitest'
import vectors from './vectors.json'
import {
  fromBase64, open, seal, toBase64, parseKey, hmacSha256,
  indexKey, blindIndex, normalizeURL, hexToBytes, toBytes,
} from '../src/crypto'
import { verifyPassword, hashPassword, verifyAccess, signAccess } from '../src/auth'

const dek = fromBase64(vectors.dek_b64)
const master = fromBase64(vectors.master_key_b64)
const jwtSecret = fromBase64(vectors.jwt_secret_b64)

describe('Go ↔ Worker 加密互操作', () => {
  it('能解密 Go 版 AES-256-GCM 密文（含中文、空串、URL）', async () => {
    for (const [plain, sealedB64] of Object.entries(vectors.sealed)) {
      if (!sealedB64) continue
      const dec = await open(dek, fromBase64(sealedB64))
      expect(new TextDecoder().decode(dec)).toBe(plain)
    }
  })

  it('Worker 加密的密文能被 Go 版格式兼容（nonce 前缀 + GCM）', async () => {
    const plain = '迁移测试 content 123'
    const sealed = await seal(dek, toBytes(plain))
    expect(sealed.length).toBe(12 + toBytes(plain).length + 16) // nonce + 明文 + tag
    // 自解密往返
    expect(new TextDecoder().decode(await open(dek, sealed))).toBe(plain)
  })

  it('盲索引与 Go 版字节级一致（老 URL 查重命中）', async () => {
    const ik = await indexKey(dek)
    for (const [norm, hex] of Object.entries(vectors.blind)) {
      const got = await blindIndex(ik, norm)
      expect(Array.from(got)).toEqual(Array.from(hexToBytes(hex)))
    }
  })

  it('URL 规范化与 Go 版一致（跟踪参数/域名小写/去斜杠）', () => {
    for (const [raw, want] of Object.entries(vectors.normalized)) {
      expect(normalizeURL(raw)).toBe(want)
    }
  })

  it('密钥解析与 Go 版 key32 一致（标准 base64）', () => {
    expect(Array.from(parseKey(vectors.master_key_b64, 'm'))).toEqual(Array.from(master))
  })
})

describe('Go ↔ Worker 密码/JWT 互操作', () => {
  it('能通过 Go 版 argon2id 密码哈希校验（老密码兼容，付费版/非超时环境）', async () => {
    expect(await verifyPassword(vectors.password_hash, vectors.password)).toBe(true)
    expect(await verifyPassword(vectors.password_hash, 'wrong-password')).toBe(false)
  })

  it('新密码用 PBKDF2 且可自校验（Workers 免费版可跑）', async () => {
    const h = await hashPassword('new-password-123')
    expect(h).toMatch(/^pbkdf2\$\d+\$/)
    expect(await verifyPassword(h, 'new-password-123')).toBe(true)
    expect(await verifyPassword(h, 'other')).toBe(false)
  })

  it('能验证 Go 版签发的 JWT（签名正确，仅忽略时效）', async () => {
    // 直接验签：用向量 token。若已过期，verifyAccess 会因 exp 返回 null，
    // 因此这里分两步：先验证未过期的（用同密钥新签），再单独校验向量签名段。
    const fresh = await signAccess(jwtSecret, 'user-123', 7200)
    const claims = await verifyAccess(jwtSecret, fresh)
    expect(claims?.sub).toBe('user-123')
    expect(claims?.typ).toBe('access')

    // 向量 token 的签名段必须与 Go 版一致（即使 exp 已过）
    const parts = vectors.access_token.split('.')
    const { hmacSha256: hmac, toBase64Url } = await import('../src/crypto')
    const expected = toBase64Url(await hmac(jwtSecret, toBytes(`${parts[0]}.${parts[1]}`)))
    expect(parts[2]).toBe(expected)
  })

  it('篡改的 JWT 被拒绝', async () => {
    const fresh = await signAccess(jwtSecret, 'user-123', 7200)
    const parts = fresh.split('.')
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}xx`
    expect(await verifyAccess(jwtSecret, tampered)).toBeNull()
  })
})
