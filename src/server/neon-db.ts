/**
 * Neon（Postgres）Db 實現（v1.3.0）。
 *
 * @neondatabase/serverless 1.x：`neon(connectionString)` 回傳 SQL 介面，
 * `sql.query(text, params)` 走 pgbouncer 的 low-latency HTTP 連結，
 * 天然適合 serverless（Netlify / Vercel Function 無長駐連線）。
 *
 * neon handle 按連線字串的 memoize（serverless 實例內跨請求複用）。
 */

import { neon } from "@neondatabase/serverless";
import type { Db, Row } from "./types";

const handles = new Map<string, { query: (text: string, params?: unknown[]) => Promise<Row[]> }>();

function handle(databaseUrl: string) {
	let hit = handles.get(databaseUrl);
	if (!hit) {
		const sql = neon(databaseUrl);
		hit = {
			query: (text: string, params?: unknown[]) => sql.query(text, (params ?? []) as never[]) as Promise<Row[]>,
		};
		handles.set(databaseUrl, hit);
	}
	return hit;
}

export function createNeonDb(databaseUrl: string): Db {
	return {
		async all(text, params) {
			const rows = await handle(databaseUrl).query(text, params);
			return Array.isArray(rows) ? rows : [];
		},
		async run(text, params) {
			const rows = await handle(databaseUrl).query(text, params);
			return { rowCount: Array.isArray(rows) ? rows.length : 0 };
		},
	};
}
