-- Saves Cloudflare D1 schema
-- 与 Go 版 server/internal/store/schema.go 的 sqliteSchema 完全一致，
-- 因此现有 SQLite 数据库可直接导入，ID/密文/盲索引全部原样保留。
-- 时间统一 Unix 秒；排序用 sort_rank；密文/哈希为 BLOB。

CREATE TABLE IF NOT EXISTS users(
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    recovery_email TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL DEFAULT 1,
    is_admin INTEGER NOT NULL DEFAULT 0,
    last_login_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_keys(
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    wrapped_dek BLOB NOT NULL,
    dek_version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER
);

CREATE TABLE IF NOT EXISTS refresh_tokens(
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE,
    family_id TEXT NOT NULL,
    device_label TEXT,
    user_agent TEXT,
    ip TEXT,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    replaced_by TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);

CREATE TABLE IF NOT EXISTS collections(
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title_enc BLOB NOT NULL,
    icon TEXT,
    sort_rank REAL NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    card_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_collections_user ON collections(user_id, sort_rank);

CREATE TABLE IF NOT EXISTS cards(
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind INTEGER NOT NULL DEFAULT 1,
    url_enc BLOB,
    url_hash BLOB,
    url_host TEXT,
    title_enc BLOB,
    excerpt_enc BLOB,
    favicon_url TEXT,
    thumb_key TEXT,
    checked_at INTEGER,
    status_code INTEGER,
    check_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cards_user_url ON cards(user_id, url_hash)
    WHERE deleted_at=0 AND url_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cards_user ON cards(user_id, created_at);

CREATE TABLE IF NOT EXISTS collection_cards(
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    sort_rank REAL NOT NULL,
    note_enc BLOB,
    added_at INTEGER NOT NULL,
    PRIMARY KEY(collection_id, card_id)
);
CREATE INDEX IF NOT EXISTS idx_cc_rank ON collection_cards(collection_id, sort_rank);

CREATE TABLE IF NOT EXISTS sync_state(
    user_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_ops(
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    status INTEGER NOT NULL,
    body BLOB,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(client_id, user_id)
);
