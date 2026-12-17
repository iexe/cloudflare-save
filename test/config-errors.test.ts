// 配置错误可诊断性测试：运行时 Secret 缺失时必须给出可操作的提示，
// 而不是笼统的"服务器内部错误"。这是线上「注册/登录 500 却查不出原因」的根因防护。
import { describe, it, expect } from 'vitest'
import { loadSecrets } from '../src/auth'
import { mapErr } from '../src/respond'
import { ConfigError } from '../src/types'
import vectors from './vectors.json'

const MASTER_KEY = vectors.master_key_b64
const JWT_SECRET = vectors.jwt_secret_b64

describe('配置错误可诊断性', () => {
  it('密钥齐全时 loadSecrets 正常返回 32 字节', () => {
    const s = loadSecrets({ MASTER_KEY, JWT_SECRET } as any)
    expect(s.master.length).toBe(32)
    expect(s.jwt.length).toBe(32)
  })

  it('MASTER_KEY 缺失抛 ConfigError（而非普通 Error）', () => {
    expect(() => loadSecrets({ MASTER_KEY: '', JWT_SECRET } as any)).toThrow(ConfigError)
    expect(() => loadSecrets({ MASTER_KEY: '', JWT_SECRET } as any)).toThrow(/MASTER_KEY 未配置/)
  })

  it('JWT_SECRET 缺失抛 ConfigError', () => {
    expect(() => loadSecrets({ MASTER_KEY, JWT_SECRET: '' } as any)).toThrow(ConfigError)
  })

  it('密钥非 32 字节抛 ConfigError', () => {
    expect(() => loadSecrets({ MASTER_KEY: 'YWJj', JWT_SECRET } as any)).toThrow(ConfigError)
  })

  it('mapErr 对 ConfigError 返回含操作指引的 500', async () => {
    const resp = mapErr(new ConfigError('JWT_SECRET 未配置'))
    expect(resp.status).toBe(500)
    const body = await resp.json() as Record<string, string>
    expect(body.error).toContain('JWT_SECRET 未配置')
    expect(body.error).toContain('Variables and Secrets')
    expect(body.error).not.toBe('服务器内部错误')
  })

  it('mapErr 对未知错误仍是笼统 500（不泄露内部信息）', async () => {
    const resp = mapErr(new Error('something internal'))
    expect(resp.status).toBe(500)
    const body = await resp.json() as Record<string, string>
    expect(body.error).toBe('服务器内部错误')
  })
})
