#!/usr/bin/env python3
"""
把 Go 版 SQLite 数据库迁移为可导入 Cloudflare D1 的 SQL 文件。

关键保证：
- 所有 ID、密文(BLOB)、盲索引、argon2 密码哈希原样搬运，不做任何解密/重加密。
- 只要 Cloudflare 的 MASTER_KEY / JWT_SECRET 与 Go 版 security.master_key / jwt_secret
  相同，老用户无需重置密码，集锦/卡片数据原样可读。

用法：
  python scripts/migrate_sqlite_to_d1.py path/to/jj.db > d1-import.sql
  wrangler d1 execute saves --remote --file=d1-import.sql

注意：
- 导出会先 DELETE 目标表再插入，请确保 D1 是全新的库。
- D1 单条 SQL 有大小限制，脚本按表分批输出 INSERT，BLOB 用 X'hex' 表示。
"""
import sqlite3
import sys

TABLES = [
    "users", "user_keys", "refresh_tokens", "collections", "cards",
    "collection_cards", "sync_state", "sync_ops",
]

def q(v):
    """把 Python 值转成 SQLite/D1 SQL 字面量。"""
    if v is None:
        return "NULL"
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "X'" + bytes(v).hex() + "'"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v).replace("'", "''")
    return "'" + s + "'"

def main():
    if len(sys.argv) < 2:
        print("用法: python migrate_sqlite_to_d1.py <sqlite.db>", file=sys.stderr)
        sys.exit(1)
    src = sys.argv[1]
    con = sqlite3.connect(src)
    con.row_factory = sqlite3.Row
    cur = con.cursor()

    print("-- Saves SQLite -> D1 迁移数据")
    print("-- 生成时间由运行时刻决定；导入前请确认 D1 为空库")
    print("PRAGMA foreign_keys=OFF;")
    print("BEGIN TRANSACTION;")

    for table in TABLES:
        try:
            cur.execute(f"SELECT * FROM {table}")
        except sqlite3.OperationalError as e:
            print(f"-- 跳过 {table}: {e}", file=sys.stderr)
            continue
        rows = cur.fetchall()
        print(f"\n-- {table}: {len(rows)} 行")
        print(f"DELETE FROM {table};")
        if not rows:
            continue
        cols = rows[0].keys()
        col_sql = ", ".join(cols)
        # 分批 INSERT，每 50 行一条语句，避免单条 SQL 过大
        batch = []
        for r in rows:
            batch.append("(" + ", ".join(q(r[c]) for c in cols) + ")")
            if len(batch) >= 50:
                print(f"INSERT INTO {table} ({col_sql}) VALUES\n  " + ",\n  ".join(batch) + ";")
                batch = []
        if batch:
            print(f"INSERT INTO {table} ({col_sql}) VALUES\n  " + ",\n  ".join(batch) + ";")

    print("\nCOMMIT;")
    con.close()
    print("-- 迁移数据生成完毕", file=sys.stderr)

if __name__ == "__main__":
    main()
