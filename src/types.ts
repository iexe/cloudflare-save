// 与 Go 版服务端一致的环境绑定与数据结构定义。

// 配置类错误：MASTER_KEY / JWT_SECRET 等运行时 Secret 缺失或格式错误。
// 单独成类，便于 mapErr 给出可操作的明确提示，而不是笼统的"服务器内部错误"。
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface Env {
  DB: D1Database
  KV: KVNamespace
  ASSETS: Fetcher
  MASTER_KEY: string // base64 32 字节，必须与 Go 版 security.master_key 相同
  JWT_SECRET: string // base64 32 字节，必须与 Go 版 security.jwt_secret 相同
  MAIL_API_URL: string // GoMailApi 根地址，如 https://mail.example.com
  MAIL_API_KEY: string // GoMailApi 的 gma_ Key
  ACCESS_TTL?: string
  REFRESH_TTL?: string
  CODE_TTL?: string
  RESEND_GAP?: string
  CODE_MAX_TRY?: string
  ADMIN_ACCOUNTS?: string
  CORS_ORIGINS?: string
}

// ---------- 数据库行 ----------

export interface UserRow {
  id: string
  email: string
  password_hash: string
  recovery_email: string
  status: number
  is_admin: number
  last_login_at: number | null
  created_at: number
  updated_at: number
}

export interface UserKeyRow {
  user_id: string
  wrapped_dek: Uint8Array | ArrayBuffer
  dek_version: number
  created_at: number
  rotated_at: number | null
}

export interface RefreshRow {
  id: string
  user_id: string
  token_hash: Uint8Array | ArrayBuffer
  family_id: string
  device_label: string | null
  user_agent: string | null
  ip: string | null
  expires_at: number
  revoked_at: number | null
  replaced_by: string | null
  created_at: number
}

// ---------- JSON 输出结构（字段名与 Go 版 json tag 完全一致） ----------

export interface CollectionJSON {
  id: string
  title: string
  icon: string
  rank: number
  is_default: boolean
  card_count: number
  created_at: string
  updated_at: string
}

export interface CardJSON {
  id: string
  collection_id: string
  kind: 'link' | 'text'
  url: string
  title: string
  excerpt: string
  note: string
  host: string
  rank: number
  created_at: string
}

export interface CardInput {
  kind?: string
  url?: string
  title?: string
  excerpt?: string
  note?: string
}

export interface UserStatsJSON {
  users: number
  collections: number
  cards: number
  today_users: number
  today_cards: number
}

// ---------- 业务上下文 ----------

export interface UserCtx {
  id: string
  dek: Uint8Array
}

// ---------- 存储层错误 ----------

export class StoreError extends Error {
  constructor(public kind: 'not_found' | 'conflict' | 'forbidden' | 'bad_input', message?: string) {
    super(message || kind)
  }
}

export const ErrNotFound = () => new StoreError('not_found')
export const ErrConflict = () => new StoreError('conflict')
export const ErrForbidden = () => new StoreError('forbidden')
export const ErrBadInput = () => new StoreError('bad_input')
