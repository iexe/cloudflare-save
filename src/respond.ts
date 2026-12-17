// HTTP 响应工具：与 Go 版 handlers.go 的 okJSON/failJSON/mapErr 一致。

import { StoreError } from './types'

export function json(v: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(v), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  })
}

export function ok(v: unknown, headers: Record<string, string> = {}): Response {
  return json(v, 200, headers)
}

export function created(v: unknown): Response {
  return json(v, 201)
}

export function noContent(): Response {
  return new Response(null, { status: 204 })
}

export function fail(status: number, msg: string): Response {
  return json({ error: msg }, status)
}

// 与 Go 版 mapErr 完全一致的状态码与文案
export function mapErr(err: unknown): Response {
  if (err instanceof StoreError) {
    switch (err.kind) {
      case 'not_found': return fail(404, '资源不存在')
      case 'conflict': return fail(409, '资源已存在')
      case 'forbidden': return fail(403, '无权操作该资源')
      case 'bad_input': return fail(400, '参数不合法')
    }
  }
  console.error('Unhandled error:', err)
  return fail(500, '服务器内部错误')
}

export async function readJSON<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T
  } catch {
    throw new StoreError('bad_input', '请求体格式错误')
  }
}
