// 业务 handlers：集锦/卡片 CRUD、排序、搜索、导入导出、增量同步。
// 仅处理参数校验与响应格式，加解密全部在 db 层收口。

import type { Env, UserCtx } from '../types'
import { ok, created, noContent, fail, mapErr } from '../respond'
import * as db from '../db'
import * as favicon from '../favicon'

function str(v: unknown): string { return typeof v === 'string' ? v : '' }

// ---------- 集锦 ----------

export async function listCollections(env: Env, u: UserCtx): Promise<Response> {
  try { return ok({ collections: await db.collections(env.DB, u) }) } catch (e) { return mapErr(e) }
}

export async function createCollection(env: Env, u: UserCtx, req: Request): Promise<Response> {
  try {
    const b = await req.json() as { title?: string; icon?: string }
    if (!str(b.title).trim()) return fail(400, '集锦名称不能为空')
    return created(await db.createCollection(env.DB, u, str(b.title), str(b.icon)))
  } catch (e) { return mapErr(e) }
}

export async function updateCollection(env: Env, u: UserCtx, req: Request, id: string): Promise<Response> {
  try {
    const b = await req.json() as { title?: string; icon?: string }
    await db.updateCollection(env.DB, u, id, str(b.title), str(b.icon))
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

export async function deleteCollection(env: Env, u: UserCtx, id: string): Promise<Response> {
  try { await db.deleteCollection(env.DB, u, id); return noContent() } catch (e) { return mapErr(e) }
}

export async function reorderCollections(env: Env, u: UserCtx, req: Request): Promise<Response> {
  try {
    const b = await req.json() as { ids?: string[] }
    if (!Array.isArray(b.ids) || b.ids.length === 0) return fail(400, '缺少 ids')
    await db.reorderCollections(env.DB, u, b.ids)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

// ---------- 卡片 ----------

export async function listCards(env: Env, u: UserCtx, collectionID: string, url: URL): Promise<Response> {
  try {
    let limit = 500
    const v = url.searchParams.get('limit')
    if (v && /^\d+$/.test(v) && Number(v) > 0) limit = Number(v)
    return ok({ cards: await db.cards(env.DB, u, collectionID, limit) })
  } catch (e) { return mapErr(e) }
}

export async function addCard(env: Env, u: UserCtx, req: Request, collectionID: string, ctx?: ExecutionContext): Promise<Response> {
  try {
    const b = await req.json() as db.CardInput & { at_top?: boolean; favicon?: string }
    const isText = b.kind === 'text'
    if (isText) {
      if (![b.title, b.excerpt, b.note].some(x => str(x).trim())) {
        return fail(400, '文本标签内容不能为空')
      }
    } else if (!str(b.url).trim()) {
      return fail(400, '缺少 url')
    }
    const card = await db.addCard(env.DB, u, collectionID, b, !!b.at_top)
    // 图标落地公共缓存：与 Go 版一致——扩展带 favIconUrl 时直接用它，异步执行不拖慢收藏。
    // 网页端没传图标时，前端渲染 /favicon/{host} 会触发服务端按需抓取，等价于 Go 版 Warm。
    if (ctx && !isText && card.host && str(b.favicon)) {
      ctx.waitUntil(favicon.put(env, card.host, str(b.favicon)))
    }
    return created(card)
  } catch (e) { return mapErr(e) }
}

export async function updateCard(env: Env, u: UserCtx, req: Request, collectionID: string, cardID: string): Promise<Response> {
  try {
    const b = await req.json() as Record<string, unknown>
    const patch: db.CardPatch = {}
    // 指针语义：缺省=不改，显式 null/""=清空
    for (const k of ['title', 'excerpt', 'note', 'url'] as const) {
      if (k in b) patch[k] = b[k] == null ? '' : String(b[k])
    }
    await db.updateCard(env.DB, u, collectionID, cardID, patch)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

export async function removeCard(env: Env, u: UserCtx, collectionID: string, cardID: string): Promise<Response> {
  try { await db.removeCard(env.DB, u, collectionID, cardID); return noContent() } catch (e) { return mapErr(e) }
}

export async function moveCard(env: Env, u: UserCtx, req: Request, cardID: string): Promise<Response> {
  try {
    const b = await req.json() as { from_collection_id?: string; to_collection_id?: string; at_top?: boolean }
    if (!b.from_collection_id || !b.to_collection_id) return fail(400, '缺少集锦 id')
    await db.moveCard(env.DB, u, cardID, b.from_collection_id, b.to_collection_id, !!b.at_top)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

export async function reorderCards(env: Env, u: UserCtx, req: Request, collectionID: string): Promise<Response> {
  try {
    const b = await req.json() as { card_ids?: string[] }
    if (!Array.isArray(b.card_ids) || b.card_ids.length === 0) return fail(400, '缺少 card_ids')
    await db.reorderCards(env.DB, u, collectionID, b.card_ids)
    return ok({ ok: true })
  } catch (e) { return mapErr(e) }
}

// ---------- 搜索 / 导出 / 导入 ----------

export async function search(env: Env, u: UserCtx, url: URL): Promise<Response> {
  try { return ok({ cards: await db.search(env.DB, u, url.searchParams.get('q') || '') }) } catch (e) { return mapErr(e) }
}

function escapeHTML(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function encodeFilename(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

export async function exportData(env: Env, u: UserCtx, url: URL): Promise<Response> {
  try {
    const data = await db.exportAll(env.DB, u)
    const name = '集锦备份-' + new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const format = url.searchParams.get('format')
    if (format === 'bookmarks' || format === 'html') {
      let h = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n'
      for (const c of data) {
        h += `  <DT><H3>${escapeHTML(c.title)}</H3>\n  <DL><p>\n`
        for (const card of c.cards) {
          if (!card.url.trim()) continue
          h += `    <DT><A HREF="${escapeHTML(card.url)}" ADD_DATE="${Math.floor(new Date(card.created_at).getTime() / 1000)}">${escapeHTML(card.title || card.url)}</A>\n`
        }
        h += '  </DL><p>\n'
      }
      h += '</DL><p>\n'
      return new Response(h, { headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeFilename(name)}.html`,
      } })
    }
    if (format === 'csv') {
      let csv = '\ufeff集锦,类型,标题,网址,文本,备注,域名\n'
      const cell = (s: string) => '"' + s.replace(/"/g, '""') + '"'
      for (const c of data) for (const card of c.cards) {
        csv += [c.title, card.kind === 'text' ? '文本' : '网页', card.title, card.url, card.excerpt, card.note, card.host]
          .map(cell).join(',') + '\n'
      }
      return new Response(csv, { headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeFilename(name)}.csv`,
      } })
    }
    return new Response(JSON.stringify({ version: 1, collections: data }), { headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeFilename(name)}.json`,
    } })
  } catch (e) { return mapErr(e) }
}

export async function importData(env: Env, u: UserCtx, req: Request): Promise<Response> {
  try {
    const b = await req.json() as db.ImportPayload
    if (!Array.isArray(b?.collections) || b.collections.length === 0) return fail(400, '没有可导入的集锦')
    if (b.collections.length > 500) return fail(400, '一次最多导入 500 个集锦')
    return ok(await db.importData(env.DB, u, b))
  } catch (e) { return mapErr(e) }
}

// ---------- 增量同步 ----------

export async function syncSnapshot(env: Env, u: UserCtx, url: URL): Promise<Response> {
  try {
    const version = await db.syncVersion(env.DB, u.id)
    const sinceRaw = url.searchParams.get('since')
    const since = sinceRaw && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : 0
    if (since > 0 && since >= version) {
      return ok({ version, unchanged: true }, { 'Cache-Control': 'no-store' })
    }
    const cols = await db.collections(env.DB, u)
    const cardsByCol: Record<string, unknown> = {}
    for (const c of cols) cardsByCol[c.id] = await db.cards(env.DB, u, c.id, 500)
    return ok({ version, unchanged: false, collections: cols, cards_by_collection: cardsByCol }, { 'Cache-Control': 'no-store' })
  } catch (e) { return mapErr(e) }
}
