/**
 * Neon（Postgres）DDL（v1.3.0）。
 *
 * 與 Cloudflare 端的 DO SQLite 對應關係：
 * - users / login_failures ← UserRegistry DO
 * - user_settings / providers / sessions_meta / file_entries ← SpikeAgent DO 的 per-user SQLite
 *
 * 全部 IF NOT EXISTS，重入安全；每個 serverless 實例首個請求時跑一次（memoize）。
 * Cloudflare 端的 DDL 仍只在 worker/db/migrations.ts（ADR-0001 §9.6），兩邊互不影響。
 */

import type { Db } from "./types";

export const DDL: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		code_hash TEXT NOT NULL,
		code_hint TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		last_used_at TEXT
	)`,
	`CREATE TABLE IF NOT EXISTS user_settings (
		user_id TEXT NOT NULL,
		key TEXT NOT NULL,
		value TEXT NOT NULL,
		PRIMARY KEY (user_id, key)
	)`,
	`CREATE TABLE IF NOT EXISTS providers (
		user_id TEXT NOT NULL,
		id TEXT NOT NULL,
		name TEXT NOT NULL,
		base_url TEXT NOT NULL,
		api_key TEXT NOT NULL,
		models TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		PRIMARY KEY (user_id, id)
	)`,
	`CREATE TABLE IF NOT EXISTS sessions_meta (
		user_id TEXT NOT NULL,
		id TEXT NOT NULL,
		title TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		model TEXT NOT NULL DEFAULT '',
		hidden INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (user_id, id)
	)`,
	`CREATE TABLE IF NOT EXISTS file_entries (
		user_id TEXT NOT NULL,
		session_id TEXT NOT NULL,
		name TEXT NOT NULL,
		size BIGINT NOT NULL DEFAULT 0,
		content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
		object_key TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		PRIMARY KEY (user_id, session_id, name)
	)`,
	`CREATE INDEX IF NOT EXISTS file_entries_user_updated_idx ON file_entries (user_id, updated_at DESC)`,
	`CREATE TABLE IF NOT EXISTS login_failures (
		ip TEXT PRIMARY KEY,
		count INTEGER NOT NULL DEFAULT 0,
		window_start TEXT NOT NULL,
		blocked_until TEXT
	)`,
];

let ready: Promise<void> | null = null;

/** 冪等地建立表結構；失敗時清掉 memo，下次請求重試。 */
export function ensureSchema(db: Db): Promise<void> {
	if (!ready) {
		ready = (async () => {
			for (const ddl of DDL) await db.run(ddl);
		})().catch((err) => {
			ready = null;
			throw err;
		});
	}
	return ready;
}

/** 測試用：重置 memoize（不同 Db 之間不共用 schema 狀態）。 */
export function __resetSchemaMemo(): void {
	ready = null;
}
