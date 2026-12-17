// favicon 公共缓存单元测试：host 归一化、别名、图片魔数、KV 缓存命中、
// Put(data:image/http) 落地、失败负面缓存与别名回退。不依赖外网抓取。

import { describe, it, expect } from 'vitest'
import {
  normalizeFaviconHost, faviconHostAlias, detectImage, base64ToBytes,
  load, put, serve,
} from '../src/favicon'

// 最小合法 PNG（仅魔数 + IHDR 头，足够 detectImage 识别）
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
function pngDataURI(): string {
  let s = ''
  for (const b of PNG) s += String.fromCharCode(b)
  return `data:image/png;base64,${btoa(s)}`
}

// 内存版 KV，模拟 Cloudflare KVNamespace 的 get/put/delete
class MemKV {
  store = new Map<string, string>()
  async get(k: string) { return this.store.get(k) ?? null }
  async put(k: string, v: string, _o?: { expirationTtl?: number }) { this.store.set(k, v) }
  async delete(k: string) { this.store.delete(k) }
}
function makeEnv(): any {
  return { KV: new MemKV() }
}

describe('favicon 工具函数', () => {
  it('host 归一化：小写、去端口、去尾点，保留 www', () => {
    expect(normalizeFaviconHost('WWW.Example.COM.:443')).toBe('www.example.com')
    expect(normalizeFaviconHost('example.com')).toBe('example.com')
    expect(normalizeFaviconHost('localhost')).toBe('')
    expect(normalizeFaviconHost('127.0.0.1')).toBe('127.0.0.1') // 字面量形态合法，后续 isBlockedHost 拦截
    expect(normalizeFaviconHost('a..com')).toBe('')
  })

  it('www 别名仅二级域名', () => {
    expect(faviconHostAlias('www.example.com')).toBe('example.com')
    expect(faviconHostAlias('example.com')).toBe('www.example.com')
    expect(faviconHostAlias('a.b.example.com')).toBe('')
  })

  it('图片魔数识别', () => {
    expect(detectImage(PNG)).toBe('image/png')
    expect(detectImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(detectImage(new Uint8Array([0x00, 0x00, 0x01, 0x00]))).toBe('image/x-icon')
    expect(detectImage(new TextEncoder().encode('<svg xmlns="x"><rect/></svg>'))).toBe('image/svg+xml')
    expect(detectImage(new TextEncoder().encode('<html>not an image</html>'))).toBe('')
    const svg = detectImage(new TextEncoder().encode('<?xml version="1.0"?><svg></svg>'))
    expect(svg).toBe('image/svg+xml')
  })

  it('base64 往返', () => {
    expect(Array.from(base64ToBytes(btoa(String.fromCharCode(...PNG))))).toEqual(Array.from(PNG))
  })
})

describe('favicon KV 缓存', () => {
  it('Put(data:image) 后 load 命中，且 bytes 一致', async () => {
    const env = makeEnv()
    await put(env, 'Example.com', pngDataURI())
    const got = await load(env, 'example.com', 'https://example.com/x')
    expect(got).not.toBeNull()
    expect(got!.ctype).toBe('image/png')
    expect(Array.from(got!.data)).toEqual(Array.from(PNG))
  })

  it('Put 非法图标被忽略', async () => {
    const env = makeEnv()
    // 用 .invalid 保留域名（RFC 2606），抓取必定失败且不访问真实站点
    await put(env, 'noimage.invalid', 'data:image/png;base64,' + btoa('not an image, just text'))
    expect(await env.KV.get('favicon:noimage.invalid')).toBeNull()
  })

  it('Put 拒绝内网 host', async () => {
    const env = makeEnv()
    await put(env, '127.0.0.1', pngDataURI())
    expect(env.KV.store.size).toBe(0)
  })

  it('失败负面缓存：抓取失败后标记，且 1 小时内不再尝试', async () => {
    const env = makeEnv()
    // .invalid 保留域名抓取必失败 → 写失败标记
    await load(env, 'missing.invalid', '')
    expect(await env.KV.get('favicon:fail:missing.invalid')).not.toBeNull()
  })

  it('别名回退：www 未缓存、裸域名有缓存时按别名命中', async () => {
    const env = makeEnv()
    await put(env, 'example.com', pngDataURI())
    // 标记 www.example.com 冷却，强制走 alias 回退
    await env.KV.put('favicon:fail:www.example.com', String(Date.now()))
    const got = await load(env, 'www.example.com', '')
    expect(got).not.toBeNull()
    expect(got!.ctype).toBe('image/png')
  })

  it('Serve：命中返回 200 + 图片与安全头；失败回 204', async () => {
    const env = makeEnv()
    await put(env, 'hit.com', pngDataURI())
    const okResp = await serve(env, 'hit.com', 'https://hit.com/')
    expect(okResp.status).toBe(200)
    expect(okResp.headers.get('Content-Type')).toBe('image/png')
    expect(okResp.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(okResp.headers.get('Cache-Control')).toContain('604800')

    const noResp = await serve(env, '127.0.0.1', '')
    expect(noResp.status).toBe(204)
  })
})
