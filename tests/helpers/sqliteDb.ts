/**
 * 測試用 Db：以 node:sqlite（SQLite）實作可移植 Runtime 的 `Db` 介面。
 *
 * 可移植端目標是 Neon（Postgres），SQL 佔位用 `$1, $2, ...`；SQLite 用 `?1, ?2, ...`。
 * 本 adapter 做兩件純機械翻轉，不改語意：
 *   1. `$n` → `?n`（編號佔位，參數以陣列傳入）
 *   2. `ILIKE` → `LIKE`（SQLite 的 LIKE 對 ASCII 本就大小寫不敏感，與 ILIKE 等效）
 *
 * schema.ts 的 DDL 是 IF NOT EXISTS 且只用 SQLite 也支援的型別 / UPSERT，可直接執行。
 */
import { DatabaseSync } from "node:sqlite";
import { ensureSchema, __resetSchemaMemo } from "../../src/server/schema";
import type { Db, Row } from "../../src/server/types";

function translate(text: string): string {
	return text.replace(/\$(\d+)/g, (_m, n: string) => `?${n}`).replace(/\bILIKE\b/gi, "LIKE");
}

/** node:sqlite 可接受的參數型別（本專案 SQL 只用這些；參見 @types/node 的 SQLInputValue）。 */
type SqlInput = null | number | bigint | string | Uint8Array;

/** 建立一個獨立 in-memory Db（每個測試一個，互不干擾）。 */
export async function createSqliteTestDb(): Promise<Db> {
	__resetSchemaMemo();
	const sync = new DatabaseSync(":memory:");
	sync.exec("PRAGMA journal_mode = MEMORY;");
	const db: Db = {
		async all(text: string, params?: unknown[]): Promise<Row[]> {
			const stmt = sync.prepare(translate(text));
			const rows = stmt.all(...(params ?? []) as SqlInput[]) as Row[];
			return Array.isArray(rows) ? rows : [];
		},
		async run(text: string, params?: unknown[]): Promise<{ rowCount: number }> {
			const stmt = sync.prepare(translate(text));
			const info = stmt.run(...(params ?? []) as SqlInput[]);
			return { rowCount: Number(info.changes) };
		},
	};
	await ensureSchema(db);
	return db;
}
