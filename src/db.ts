// D1 数据访问层：复刻 Go 版 server/internal/store/sql.go 的全部行为。
// 约定与 Go 版一致：ID 为 UUID v4；时间 Unix 秒；密文/哈希 BLOB；
// 所有明文（标题/URL/摘要/备注）在 store 内部用用户 DEK 加解密，handler 只见明文。

import type { Env, UserRow, UserCtx, CollectionJSON, CardJSON, CardInput, UserStatsJSON } from './types'
import { ErrNotFound, ErrConflict, ErrForbidden, ErrBadInput, StoreError } from './types'
import {
  seal, open, sealTextRaw, openTextRaw, indexKey, blindIndex,
  normalizeURL, hostOf, newID, goTime, fromBytes, bytesToHex, toBytes,
} from './crypto'

// re-export 供 handlers 使用
export type { CardInput } from './types'

const now = () => Math.floor(Date.now() / 1000)

function toArrayBuffer(u: Uint8Array | ArrayBuffer | number[] | null): Uint8Array | null {
  if (u == null) return null
  if (u instanceof ArrayBuffer) return new Uint8Array(u)
  if (u instanceof Uint8Array) return u
  // Miniflare 的 D1 把 BLOB 返回成普通 number[]，生产环境是 ArrayBuffer
  if (Array.isArray(u)) return new Uint8Array(u)
  return u as unknown as Uint8Array
}

// D1 的 UNIQUE 冲突判断
function isUnique(err: unknown): boolean {
  const msg = String((err as Error)?.message || err)
  return msg.includes('UNIQUE constraint failed') || msg.includes('constraint failed')
}

// ---------- 用户 ----------

export async function createUser(db: D1Database, email: string, passwordHash: string): Promise<UserRow> {
  email = email.trim().toLowerCase()
  const id = newID()
  const t = now()
  try {
    await db.prepare(
      'INSERT INTO users(id,email,password_hash,status,created_at,updated_at) VALUES(?,?,?,1,?,?)',
    ).bind(id, email, passwordHash, t, t).run()
  } catch (e) {
    if (isUnique(e)) throw ErrConflict()
    throw e
  }
  return { id, email, password_hash: passwordHash, recovery_email: '', status: 1, is_admin: 0, last_login_at: null, created_at: t, updated_at: t }
}

export async function userByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return (await db.prepare(
    'SELECT id,email,password_hash,recovery_email,status,is_admin,last_login_at,created_at,updated_at FROM users WHERE email=?',
  ).bind(email.trim().toLowerCase()).first()) as UserRow | null
}

export async function userByID(db: D1Database, id: string): Promise<UserRow | null> {
  return (await db.prepare(
    'SELECT id,email,password_hash,recovery_email,status,is_admin,last_login_at,created_at,updated_at FROM users WHERE id=?',
  ).bind(id).first()) as UserRow | null
}

export async function countUsers(db: D1Database): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>()
  return r?.n ?? 0
}

export async function setPasswordHash(db: D1Database, userID: string, hash: string): Promise<void> {
  const r = await db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').bind(hash, now(), userID).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()
}

export async function setRecoveryEmail(db: D1Database, userID: string, email: string): Promise<void> {
  await db.prepare('UPDATE users SET recovery_email=?,updated_at=? WHERE id=?').bind(email.trim().toLowerCase(), now(), userID).run()
}

export async function setAdmin(db: D1Database, email: string, isAdmin: boolean): Promise<void> {
  await db.prepare('UPDATE users SET is_admin=?,updated_at=? WHERE email=?').bind(isAdmin ? 1 : 0, now(), email.trim().toLowerCase()).run()
}

export async function setUserStatus(db: D1Database, userID: string, status: number): Promise<void> {
  await db.prepare('UPDATE users SET status=?,updated_at=? WHERE id=?').bind(status, now(), userID).run()
}

export async function deleteUser(db: D1Database, userID: string): Promise<void> {
  // 手动级联（D1 外键默认可能未开启），顺序与 Go 版一致
  await db.prepare('DELETE FROM collection_cards WHERE card_id IN (SELECT id FROM cards WHERE user_id=?)').bind(userID).run()
  await db.prepare('DELETE FROM collection_cards WHERE collection_id IN (SELECT id FROM collections WHERE user_id=?)').bind(userID).run()
  await db.prepare('DELETE FROM cards WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM collections WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM user_keys WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM refresh_tokens WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM sync_state WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM sync_ops WHERE user_id=?').bind(userID).run()
  await db.prepare('DELETE FROM users WHERE id=?').bind(userID).run()
}

export async function touchLogin(db: D1Database, userID: string): Promise<void> {
  await db.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(now(), userID).run()
}

export async function listUsers(db: D1Database): Promise<Array<{
  id: string; email: string; status: number; is_admin: number; last_login_at: number | null;
  created_at: number; collections: number; cards: number;
}>> {
  const rs = await db.prepare(
    'SELECT id,email,status,is_admin,last_login_at,created_at FROM users ORDER BY created_at DESC',
  ).all<UserRow>()
  const rows = rs.results || []
  const out = []
  for (const u of rows) {
    const cc = await db.prepare('SELECT COUNT(*) AS n FROM collections WHERE user_id=? AND deleted_at=0').bind(u.id).first<{ n: number }>()
    const cd = await db.prepare('SELECT COUNT(*) AS n FROM cards WHERE user_id=? AND deleted_at=0').bind(u.id).first<{ n: number }>()
    out.push({ ...u, collections: cc?.n ?? 0, cards: cd?.n ?? 0 })
  }
  return out
}

export async function stats(db: D1Database): Promise<UserStatsJSON> {
  const today = now() - 86400
  const r = await db.prepare(`SELECT
    (SELECT COUNT(*) FROM users) AS users,
    (SELECT COUNT(*) FROM collections WHERE deleted_at=0) AS collections,
    (SELECT COUNT(*) FROM cards WHERE deleted_at=0) AS cards,
    (SELECT COUNT(*) FROM users WHERE created_at>=?) AS today_users,
    (SELECT COUNT(*) FROM cards WHERE created_at>=?) AS today_cards`).bind(today, today).first<UserStatsJSON>()
  return r ?? { users: 0, collections: 0, cards: 0, today_users: 0, today_cards: 0 }
}

// ---------- 用户密钥（DEK） ----------

export async function putUserKey(db: D1Database, userID: string, wrapped: Uint8Array, version: number): Promise<void> {
  await db.prepare(`INSERT INTO user_keys(user_id,wrapped_dek,dek_version,created_at,rotated_at)
    VALUES(?,?,?,?,NULL) ON CONFLICT(user_id) DO UPDATE SET
    wrapped_dek=excluded.wrapped_dek, dek_version=excluded.dek_version, rotated_at=excluded.created_at`)
    .bind(userID, wrapped, version, now()).run()
}

export async function userKey(db: D1Database, userID: string): Promise<{ wrapped: Uint8Array; version: number } | null> {
  const r = await db.prepare('SELECT wrapped_dek,dek_version FROM user_keys WHERE user_id=?').bind(userID).first<{
    wrapped_dek: Uint8Array | ArrayBuffer; dek_version: number
  }>()
  if (!r) return null
  return { wrapped: toArrayBuffer(r.wrapped_dek)!, version: r.dek_version }
}

// ---------- Refresh token ----------

export interface RefreshInput {
  id: string; userID: string; hash: Uint8Array; familyID: string
  deviceLabel: string; userAgent: string; ip: string; expiresAt: number
}

export interface RefreshRowExt {
  id: string; user_id: string; family_id: string; device_label: string; user_agent: string; ip: string
  expires_at: number; revoked_at: number | null; replaced_by: string | null; created_at: number
}

export async function createRefresh(db: D1Database, t: RefreshInput): Promise<void> {
  await db.prepare(`INSERT INTO refresh_tokens(id,user_id,token_hash,family_id,device_label,user_agent,ip,expires_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .bind(t.id, t.userID, t.hash, t.familyID, t.deviceLabel, t.userAgent, t.ip, t.expiresAt, now()).run()
}

export async function refreshByHash(db: D1Database, hash: Uint8Array): Promise<RefreshRowExt | null> {
  return (await db.prepare(`SELECT id,user_id,family_id,
    COALESCE(device_label,'') AS device_label, COALESCE(user_agent,'') AS user_agent, COALESCE(ip,'') AS ip,
    expires_at,revoked_at,replaced_by,created_at FROM refresh_tokens WHERE token_hash=?`)
    .bind(hash).first()) as RefreshRowExt | null
}

export async function rotateRefresh(db: D1Database, oldID: string, newID: string): Promise<void> {
  const r = await db.prepare('UPDATE refresh_tokens SET revoked_at=?, replaced_by=? WHERE id=? AND revoked_at IS NULL')
    .bind(now(), newID, oldID).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()
}

export async function revokeFamily(db: D1Database, familyID: string): Promise<void> {
  await db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL').bind(now(), familyID).run()
}

export async function revokeAllRefresh(db: D1Database, userID: string): Promise<void> {
  await db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').bind(now(), userID).run()
}

// ---------- 集锦 ----------

interface CollectionRow {
  id: string; title_enc: Uint8Array | ArrayBuffer; icon: string | null; sort_rank: number
  is_default: number; card_count: number; created_at: number; updated_at: number
}

export async function collections(db: D1Database, u: UserCtx): Promise<CollectionJSON[]> {
  const rs = await db.prepare(`SELECT c.id,c.title_enc,COALESCE(c.icon,'') AS icon,c.sort_rank,c.is_default,
    (SELECT COUNT(*) FROM collection_cards cc WHERE cc.collection_id=c.id) AS card_count,
    c.created_at,c.updated_at FROM collections c WHERE c.user_id=? AND c.deleted_at=0 ORDER BY c.sort_rank`)
    .bind(u.id).all<CollectionRow>()
  const out: CollectionJSON[] = []
  for (const c of rs.results || []) {
    const title = await openTextRaw(u.dek, toArrayBuffer(c.title_enc) || new Uint8Array())
    out.push({
      id: c.id, title, icon: c.icon || '', rank: c.sort_rank,
      is_default: c.is_default !== 0, card_count: c.card_count,
      created_at: goTime(c.created_at), updated_at: goTime(c.updated_at),
    })
  }
  return out
}

export async function createCollection(db: D1Database, u: UserCtx, title: string, icon: string): Promise<CollectionJSON> {
  if (!title.trim()) throw ErrBadInput()
  const enc = await sealTextRaw(u.dek, title)
  const max = await db.prepare('SELECT COALESCE(MAX(sort_rank),0) AS r, COUNT(*) AS n FROM collections WHERE user_id=? AND deleted_at=0')
    .bind(u.id).first<{ r: number; n: number }>()
  const rank = (max?.r ?? 0) + 1
  const isDefault = (max?.n ?? 0) === 0
  const c: CollectionJSON = {
    id: newID(), title, icon: icon || '', rank, is_default: isDefault, card_count: 0,
    created_at: goTime(now()), updated_at: goTime(now()),
  }
  const t = now()
  await db.prepare(`INSERT INTO collections(id,user_id,title_enc,icon,sort_rank,is_default,card_count,created_at,updated_at,deleted_at)
    VALUES(?,?,?,?,?,?,0,?,?,0)`)
    .bind(c.id, u.id, enc, icon || '', rank, isDefault ? 1 : 0, t, t).run()
  return c
}

export async function updateCollection(db: D1Database, u: UserCtx, id: string, title: string, icon: string): Promise<void> {
  let titleEnc: Uint8Array | null = null
  if (title) titleEnc = await sealTextRaw(u.dek, title)
  const r = await db.prepare(`UPDATE collections SET
    title_enc=COALESCE(?,title_enc), icon=COALESCE(NULLIF(?,''),icon), updated_at=?
    WHERE id=? AND user_id=? AND deleted_at=0`)
    .bind(titleEnc, icon, now(), id, u.id).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()
}

export async function deleteCollection(db: D1Database, u: UserCtx, id: string): Promise<void> {
  const r = await db.prepare('UPDATE collections SET deleted_at=? WHERE id=? AND user_id=? AND deleted_at=0')
    .bind(now(), id, u.id).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()
  // 删关联；再删不属于任何集锦的卡片
  await db.prepare('DELETE FROM collection_cards WHERE collection_id=?').bind(id).run()
  await db.prepare(`DELETE FROM cards WHERE user_id=? AND NOT EXISTS
    (SELECT 1 FROM collection_cards cc WHERE cc.card_id=cards.id)`).bind(u.id).run()
}

export async function reorderCollections(db: D1Database, u: UserCtx, ids: string[]): Promise<void> {
  const rs = await db.prepare('SELECT id FROM collections WHERE user_id=? AND deleted_at=0').bind(u.id).all<{ id: string }>()
  const owned = new Set((rs.results || []).map(r => r.id))
  if (owned.size !== ids.length) throw ErrBadInput()
  const seen = new Set<string>()
  for (const id of ids) {
    if (!owned.has(id)) throw ErrForbidden()
    if (seen.has(id)) throw ErrBadInput()
    seen.add(id)
  }
  // 逐个写；即使 rank 未变也照写（不依赖 changes，规避 MySQL 类似坑）
  for (let i = 0; i < ids.length; i++) {
    await db.prepare('UPDATE collections SET sort_rank=? WHERE id=? AND user_id=? AND deleted_at=0')
      .bind(i + 1, ids[i], u.id).run()
  }
}

async function ownsCollection(db: D1Database, userID: string, colID: string): Promise<void> {
  const r = await db.prepare('SELECT 1 FROM collections WHERE id=? AND user_id=? AND deleted_at=0')
    .bind(colID, userID).first()
  if (!r) throw ErrNotFound()
}

// ---------- 卡片 ----------

interface CardRow {
  id: string; collection_id: string; kind: number
  url_enc: Uint8Array | ArrayBuffer | null; title_enc: Uint8Array | ArrayBuffer | null
  excerpt_enc: Uint8Array | ArrayBuffer | null; url_host: string | null
  note_enc: Uint8Array | ArrayBuffer | null; sort_rank: number; created_at: number
}

async function scanCards(rows: CardRow[], dek: Uint8Array): Promise<CardJSON[]> {
  const out: CardJSON[] = []
  for (const r of rows) {
    out.push({
      id: r.id,
      collection_id: r.collection_id,
      kind: r.kind === 3 ? 'text' : 'link',
      url: await openTextRaw(dek, r.url_enc),
      title: await openTextRaw(dek, r.title_enc),
      excerpt: await openTextRaw(dek, r.excerpt_enc),
      note: await openTextRaw(dek, r.note_enc),
      host: r.url_host || '',
      rank: r.sort_rank,
      created_at: goTime(r.created_at),
    })
  }
  return out
}

export async function cards(db: D1Database, u: UserCtx, collectionID: string, limit = 500): Promise<CardJSON[]> {
  await ownsCollection(db, u.id, collectionID)
  if (limit <= 0 || limit > 1000) limit = 500
  const rs = await db.prepare(`SELECT c.id,cc.collection_id,c.kind,c.url_enc,c.title_enc,c.excerpt_enc,
    COALESCE(c.url_host,'') AS url_host,cc.note_enc,cc.sort_rank,c.created_at
    FROM collection_cards cc JOIN cards c ON c.id=cc.card_id
    WHERE cc.collection_id=? AND c.deleted_at=0 ORDER BY cc.sort_rank LIMIT ?`)
    .bind(collectionID, limit).all<CardRow>()
  return scanCards(rs.results || [], u.dek)
}

// sealURL 一次性做：规范化 + 加密 + 盲索引 + 域名，避免漏步骤（对齐 Go store.sealURL）
async function sealURL(dek: Uint8Array, raw: string) {
  const norm = normalizeURL(raw)
  const enc = await seal(dek, toBytes(norm))
  const ik = await indexKey(dek)
  const hash = await blindIndex(ik, norm)
  return { norm, enc, hash, host: hostOf(norm) }
}

export async function addCard(
  db: D1Database, u: UserCtx, collectionID: string, input: CardInput, atTop: boolean,
): Promise<CardJSON> {
  await ownsCollection(db, u.id, collectionID)
  const isText = input.kind === 'text'

  let urlEnc: Uint8Array | null = null
  let urlHash: Uint8Array | null = null
  let host = ''
  if (!isText) {
    const s = await sealURL(u.dek, input.url || '')
    urlEnc = s.enc; urlHash = s.hash; host = s.host
  }

  // 查重：同一用户相同 URL 复用已有 card（盲索引命中）
  let cardID = ''
  if (!isText && urlHash) {
    const found = await db.prepare('SELECT id FROM cards WHERE user_id=? AND url_hash=? AND deleted_at=0')
      .bind(u.id, urlHash).first<{ id: string }>()
    if (found) cardID = found.id
  }

  if (!cardID) {
    const titleEnc = await sealTextRaw(u.dek, input.title || '')
    const excerptEnc = await sealTextRaw(u.dek, input.excerpt || '')
    cardID = newID()
    const t = now()
    try {
      await db.prepare(`INSERT INTO cards(id,user_id,kind,url_enc,url_hash,url_host,title_enc,excerpt_enc,created_at,updated_at,deleted_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,0)`)
        .bind(cardID, u.id, isText ? 3 : 1, urlEnc, urlHash, host, titleEnc, excerptEnc, t, t).run()
    } catch (e) {
      if (isUnique(e)) throw ErrConflict()
      throw e
    }
  }

  const noteEnc = await sealTextRaw(u.dek, input.note || '')
  const rankRow = await db.prepare(
    atTop
      ? 'SELECT COALESCE(MIN(sort_rank),1)-1 AS r FROM collection_cards WHERE collection_id=?'
      : 'SELECT COALESCE(MAX(sort_rank),0)+1 AS r FROM collection_cards WHERE collection_id=?',
  ).bind(collectionID).first<{ r: number }>()
  const rank = rankRow?.r ?? 1

  await db.prepare(`INSERT INTO collection_cards(collection_id,card_id,sort_rank,note_enc,added_at)
    VALUES(?,?,?,?,?) ON CONFLICT(collection_id,card_id) DO UPDATE SET
    note_enc=COALESCE(excluded.note_enc,collection_cards.note_enc)`)
    .bind(collectionID, cardID, rank, noteEnc, now()).run()

  return {
    id: cardID, collection_id: collectionID, kind: isText ? 'text' : 'link',
    url: input.url || '', title: input.title || '', excerpt: input.excerpt || '',
    note: input.note || '', host, rank, created_at: goTime(now()),
  }
}

export interface CardPatch {
  title?: string | null
  excerpt?: string | null
  note?: string | null
  url?: string | null
}

export async function updateCard(db: D1Database, u: UserCtx, collectionID: string, cardID: string, patch: CardPatch): Promise<void> {
  await ownsCollection(db, u.id, collectionID)
  const row = await db.prepare('SELECT kind FROM cards WHERE id=? AND user_id=? AND deleted_at=0')
    .bind(cardID, u.id).first<{ kind: number }>()
  if (!row) throw ErrNotFound()
  const isText = row.kind === 3

  const sets: string[] = ['updated_at=?']
  const args: unknown[] = [now()]

  if ('title' in patch && patch.title != null) {
    let b = await sealTextRaw(u.dek, patch.title)
    if (b.length === 0) b = new Uint8Array()
    sets.push('title_enc=?'); args.push(b)
  }
  if ('excerpt' in patch && patch.excerpt != null) {
    let b = await sealTextRaw(u.dek, patch.excerpt)
    if (b.length === 0) b = new Uint8Array()
    sets.push('excerpt_enc=?'); args.push(b)
  }
  if ('url' in patch && patch.url != null) {
    if (isText) throw ErrBadInput()
    let s: { enc: Uint8Array; hash: Uint8Array; host: string }
    try { s = await sealURL(u.dek, patch.url) } catch { throw ErrBadInput() }
    // 查重（排除自己）
    const dup = await db.prepare('SELECT id FROM cards WHERE user_id=? AND url_hash=? AND deleted_at=0 AND id<>?')
      .bind(u.id, s.hash, cardID).first()
    if (dup) throw ErrConflict()
    sets.push('url_enc=?', 'url_hash=?', 'url_host=?'); args.push(s.enc, s.hash, s.host)
  }

  args.push(cardID, u.id)
  const r = await db.prepare(`UPDATE cards SET ${sets.join(',')} WHERE id=? AND user_id=? AND deleted_at=0`).bind(...args).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()

  if ('note' in patch && patch.note != null) {
    let b = await sealTextRaw(u.dek, patch.note)
    if (b.length === 0) b = new Uint8Array()
    const r2 = await db.prepare('UPDATE collection_cards SET note_enc=? WHERE collection_id=? AND card_id=?')
      .bind(b, collectionID, cardID).run()
    if ((r2?.meta?.changes ?? 0) === 0) throw ErrNotFound()
  }
}

export async function removeCard(db: D1Database, u: UserCtx, collectionID: string, cardID: string): Promise<void> {
  await ownsCollection(db, u.id, collectionID)
  const r = await db.prepare('DELETE FROM collection_cards WHERE collection_id=? AND card_id=?')
    .bind(collectionID, cardID).run()
  if ((r?.meta?.changes ?? 0) === 0) throw ErrNotFound()
  await db.prepare(`DELETE FROM cards WHERE id=? AND user_id=? AND NOT EXISTS
    (SELECT 1 FROM collection_cards cc WHERE cc.card_id=cards.id)`).bind(cardID, u.id).run()
}

export async function moveCard(db: D1Database, u: UserCtx, cardID: string, from: string, to: string, atTop: boolean): Promise<void> {
  await ownsCollection(db, u.id, from)
  await ownsCollection(db, u.id, to)
  const src = await db.prepare('SELECT note_enc FROM collection_cards WHERE collection_id=? AND card_id=?')
    .bind(from, cardID).first<{ note_enc: Uint8Array | ArrayBuffer | null }>()
  if (!src) throw ErrNotFound()
  await db.prepare('DELETE FROM collection_cards WHERE collection_id=? AND card_id=?').bind(from, cardID).run()
  const rankRow = await db.prepare(
    atTop
      ? 'SELECT COALESCE(MIN(sort_rank),1)-1 AS r FROM collection_cards WHERE collection_id=?'
      : 'SELECT COALESCE(MAX(sort_rank),0)+1 AS r FROM collection_cards WHERE collection_id=?',
  ).bind(to).first<{ r: number }>()
  await db.prepare(`INSERT INTO collection_cards(collection_id,card_id,sort_rank,note_enc,added_at)
    VALUES(?,?,?,?,?) ON CONFLICT(collection_id,card_id) DO UPDATE SET
    note_enc=COALESCE(excluded.note_enc,collection_cards.note_enc)`)
    .bind(to, cardID, rankRow?.r ?? 1, src.note_enc, now()).run()
}

export async function reorderCards(db: D1Database, u: UserCtx, collectionID: string, ids: string[]): Promise<void> {
  await ownsCollection(db, u.id, collectionID)
  for (let i = 0; i < ids.length; i++) {
    await db.prepare('UPDATE collection_cards SET sort_rank=? WHERE collection_id=? AND card_id=?')
      .bind(i + 1, collectionID, ids[i]).run()
  }
}

export async function search(db: D1Database, u: UserCtx, q: string): Promise<CardJSON[]> {
  const query = (q || '').trim().toLowerCase()
  if (!query) return []
  const rs = await db.prepare(`SELECT c.id,cc.collection_id,c.kind,c.url_enc,c.title_enc,c.excerpt_enc,
    COALESCE(c.url_host,'') AS url_host,cc.note_enc,cc.sort_rank,c.created_at
    FROM collection_cards cc JOIN cards c ON c.id=cc.card_id JOIN collections col ON col.id=cc.collection_id
    WHERE c.user_id=? AND c.deleted_at=0 AND col.deleted_at=0 ORDER BY c.created_at DESC`)
    .bind(u.id).all<CardRow>()
  const all = await scanCards(rs.results || [], u.dek)
  return all.filter(c =>
    `${c.title}\n${c.url}\n${c.note}\n${c.excerpt}`.toLowerCase().includes(query),
  )
}

// ---------- 导出 / 导入 ----------

export interface ExportCollection { title: string; cards: CardJSON[] }
export interface ImportPayload { collections: Array<{ title: string; cards: CardInput[] }> }
export interface ImportResult { collections: number; cards: number; skipped: number }

export async function exportAll(db: D1Database, u: UserCtx): Promise<ExportCollection[]> {
  const cols = await collections(db, u)
  const out: ExportCollection[] = []
  for (const c of cols) {
    out.push({ title: c.title, cards: await cards(db, u, c.id, 0) })
  }
  return out
}

export async function importData(db: D1Database, u: UserCtx, payload: ImportPayload): Promise<ImportResult> {
  const res: ImportResult = { collections: 0, cards: 0, skipped: 0 }
  for (const ic of payload.collections || []) {
    const title = (ic.title || '').trim() || '未命名集锦'
    const col = await createCollection(db, u, title, '')
    res.collections++
    for (const card of ic.cards || []) {
      if (card.kind !== 'text' && !(card.url || '').trim()) { res.skipped++; continue }
      try {
        await addCard(db, u, col.id, card, false)
        res.cards++
      } catch {
        res.skipped++
      }
    }
  }
  return res
}

// ---------- 增量同步 ----------

export async function syncVersion(db: D1Database, userID: string): Promise<number> {
  const r = await db.prepare('SELECT version FROM sync_state WHERE user_id=?').bind(userID).first<{ version: number }>()
  return r?.version ?? 0
}

export async function bumpSyncVersion(db: D1Database, userID: string): Promise<number> {
  await db.prepare(`INSERT INTO sync_state(user_id,version,updated_at) VALUES(?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET version=version+1, updated_at=excluded.updated_at`)
    .bind(userID, now()).run()
  return syncVersion(db, userID)
}

export async function findOp(db: D1Database, userID: string, clientID: string): Promise<{ status: number; body: Uint8Array | null } | null> {
  const r = await db.prepare('SELECT status,body FROM sync_ops WHERE user_id=? AND client_id=?')
    .bind(userID, clientID).first<{ status: number; body: Uint8Array | ArrayBuffer | null }>()
  if (!r) return null
  return { status: r.status, body: toArrayBuffer(r.body) }
}

export async function saveOp(db: D1Database, userID: string, clientID: string, status: number, body: Uint8Array): Promise<void> {
  await db.prepare(`INSERT INTO sync_ops(client_id,user_id,status,body,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(client_id,user_id) DO UPDATE SET status=excluded.status, body=excluded.body`)
    .bind(clientID, userID, status, body, now()).run()
}
