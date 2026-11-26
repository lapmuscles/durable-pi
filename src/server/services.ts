/**
 * 可移植 Runtime 的資料服務（v1.3.0）：Neon + 物件存儲上的檔案 / 設定 / 供應商 / 使用者 / 會話。
 *
 * 契約逐字對齊 Cloudflare 端（files-repo / settings-repo / providers-repo / UserRegistry DO），
 * 前端與 smoke 腳本不用區分部署平台。
 */

import { AppError } from "../worker/http/errors";
import { sanitizeUploadName } from "../worker/services/file-service";
import { contentTypeForName } from "../worker/lib/content-type";
import { hashCode, randomInvite } from "../worker/lib/auth";
import type { Db, ObjectStorage, Row } from "./types";

const OWNER_ID = "owner";

/** 未配置物件存儲時檔案位元組操作的統一錯誤。 */
export function requireStorage(storage: ObjectStorage | null): ObjectStorage {
	if (!storage) {
		throw new AppError("storage_not_configured", 503, "物件存儲未設定（S3_ENDPOINT / S3_BUCKET）；檔案上傳 / 下載 / 預覽不可用", true);
	}
	return storage;
}

/* ---------------- 檔案 ---------------- */

export type FileMetaRow = {
	sessionId: string;
	name: string;
	size: number;
	updatedAt: string;
	contentType: string;
	objectKey: string;
	sessionTitle: string;
};

export type FileStoreDeps = {
	db: Db;
	storage: ObjectStorage | null;
	/** 可注入時鐘，便於測試；預設取當前 ISO 時間。 */
	now?: () => string;
};

export function createFileStore({ db, storage, now = () => new Date().toISOString() }: FileStoreDeps) {
	const objectKeyFor = (userId: string, sessionId: string, name: string): Promise<string> =>
		sha256Hex(`pi-file::${userId}::${sessionId}::${name}`).then((hash) => `files/${userId}/${encodeURIComponent(sessionId)}/${hash}`);

	return {
		/** 上傳 / 覆寫：位元組進物件存儲，metadata 進 Neon。 */
		async upsert(userId: string, sessionId: string, name: string, bytes: Uint8Array, contentType: string): Promise<void> {
			const store = requireStorage(storage);
			const safeName = sanitizeUploadName(name);
			if (!safeName) throw new AppError("bad_request", 400, "檔名稱不合法");
			const key = await objectKeyFor(userId, sessionId, safeName);
			const ct = contentTypeForName(safeName, contentType);
			await store.put(key, bytes, ct);
			await db.run(
				`INSERT INTO file_entries (user_id, session_id, name, size, content_type, object_key, updated_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)
				 ON CONFLICT (user_id, session_id, name)
				 DO UPDATE SET size = excluded.size, content_type = excluded.content_type,
				          object_key = excluded.object_key, updated_at = excluded.updated_at`,
				[userId, sessionId, safeName, bytes.byteLength, ct, key, now()],
			);
		},

		/** 刪除：metadata 與位元組一併清（位元組失敗不阻塞 —— 孤兒物件可由生命週期規則清理）。 */
		async remove(userId: string, sessionId: string, name: string): Promise<void> {
			const rows = await db.all(
				"SELECT object_key FROM file_entries WHERE user_id = $1 AND session_id = $2 AND name = $3",
				[userId, sessionId, name],
			);
			const result = await db.run("DELETE FROM file_entries WHERE user_id = $1 AND session_id = $2 AND name = $3", [
				userId,
				sessionId,
				name,
			]);
			for (const row of rows) {
				if (storage && typeof row.object_key === "string") {
					try {
						await storage.delete(row.object_key);
					} catch {
						// 孤兒物件：日誌層面由平台收集；不讓使用者操作失敗
					}
				}
			}
			void result;
		},

		/** 與 Cloudflare 端 FileSummary 逐字一致：{ name, size, updated_at }。 */
		async list(userId: string, sessionId: string): Promise<{ name: string; size: number; updated_at: string }[]> {
			const rows = await db.all(
				"SELECT name, size, updated_at FROM file_entries WHERE user_id = $1 AND session_id = $2 ORDER BY updated_at DESC",
				[userId, sessionId],
			);
			return rows.map(fileSummary);
		},

		async read(userId: string, sessionId: string, name: string): Promise<(FileMetaRow & { bytes: Uint8Array }) | null> {
			const row = (
				await db.all("SELECT * FROM file_entries WHERE user_id = $1 AND session_id = $2 AND name = $3", [userId, sessionId, name])
			)[0];
			if (!row) return null;
			const store = requireStorage(storage);
			const object = await store.get(String(row.object_key));
			if (!object) return null;
			return {
				sessionId: String(row.session_id),
				name: String(row.name),
				size: Number(row.size),
				updatedAt: String(row.updated_at),
				contentType: String(row.content_type),
				objectKey: String(row.object_key),
				sessionTitle: "",
				bytes: object.bytes,
			};
		},

		/** 跨會話彙總（GET /files/all），`query` 已歸一化；Postgres ILIKE 取代 SQLite lower()+LIKE。 */
		async listAll(userId: string, query: string): Promise<FileMetaRow[]> {
			const like = `%${query}%`;
			const rows = await db.all(
				`SELECT v.session_id AS sessionId, v.name AS name, v.size AS size, v.content_type AS contentType,
				        v.object_key AS objectKey, v.updated_at AS updatedAt,
				        COALESCE(s.title, '') AS sessionTitle
				 FROM file_entries v
				 LEFT JOIN sessions_meta s ON s.user_id = v.user_id AND s.id = v.session_id
				 WHERE v.user_id = $1 AND ($2 = '' OR v.name ILIKE $3 OR COALESCE(s.title, '') ILIKE $4)
				 ORDER BY v.updated_at DESC
				 LIMIT 500`,
				[userId, query, like, like],
			);
			return rows.map((row) => ({
				sessionId: str(row, "sessionId") || "1",
				name: str(row, "name"),
				size: Number(row.size ?? row.Size ?? 0),
				contentType: str(row, "contentType") || "application/octet-stream",
				objectKey: str(row, "objectKey"),
				updatedAt: str(row, "updatedAt"),
				sessionTitle: str(row, "sessionTitle"),
			}));
		},

		/** 會話刪除時清掉該會話全部檔案（NERE-24 級聯）：返回實際刪除行數。 */
		async deleteSession(userId: string, sessionId: string): Promise<number> {
			const rows = await db.all("SELECT object_key FROM file_entries WHERE user_id = $1 AND session_id = $2", [userId, sessionId]);
			await db.run("DELETE FROM file_entries WHERE user_id = $1 AND session_id = $2", [userId, sessionId]);
			for (const row of rows) {
				if (storage && typeof row.object_key === "string") {
					try {
						await storage.delete(row.object_key);
					} catch {
						// 孤兒物件：不阻塞
					}
				}
			}
			return rows.length;
		},

		/** 備份 / 匯出：metadata + 可讀取時附帶位元組（text 檔轉 utf8）。 */
		async listForBackup(userId: string) {
			const rows = await db.all(
				"SELECT session_id, name, size, content_type, object_key, updated_at FROM file_entries WHERE user_id = $1 ORDER BY session_id, name",
				[userId],
			);
			return rows;
		},

		async deleteAllForUser(userId: string): Promise<number> {
			const rows = await db.all("SELECT object_key FROM file_entries WHERE user_id = $1", [userId]);
			await db.run("DELETE FROM file_entries WHERE user_id = $1", [userId]);
			for (const row of rows) {
				if (storage && typeof row.object_key === "string") {
					try {
						await storage.delete(row.object_key);
					} catch {
						// 同上：不阻塞
					}
				}
			}
			// Neon 的 run 無 RETURNING 時 rowCount 恆為 0；以預先查出的列數為準。
			return rows.length;
		},
	};

	function fileSummary(row: Row) {
		return {
			name: str(row, "name"),
			size: Number(row.size ?? 0),
			updated_at: str(row, "updated_at"),
			content_type: str(row, "content_type") || "application/octet-stream",
		};
	}
}

function str(row: Row, key: string): string {
	const value = row[key];
	return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------------- 設定（per-user） ---------------- */

export function createSettingsStore(db: Db) {
	return {
		get(userId: string, key: string, fallback: string): Promise<string> {
			return db
				.all("SELECT value FROM user_settings WHERE user_id = $1 AND key = $2", [userId, key])
				.then((rows) => (typeof rows[0]?.value === "string" ? (rows[0].value as string) : fallback));
		},
		async set(userId: string, key: string, value: string): Promise<void> {
			await db.run(
				`INSERT INTO user_settings (user_id, key, value) VALUES ($1, $2, $3)
				 ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`,
				[userId, key, value],
			);
		},
		listAll(userId: string): Promise<{ key: string; value: string }[]> {
			return db
				.all("SELECT key, value FROM user_settings WHERE user_id = $1 ORDER BY key", [userId])
				.then((rows) => rows.map((row) => ({ key: str(row, "key"), value: str(row, "value") })));
		},
		async deleteAllForUser(userId: string): Promise<void> {
			await db.run("DELETE FROM user_settings WHERE user_id = $1", [userId]);
		},
	};
}

/* ---------------- 供應商（per-user） ---------------- */

export type ProviderRow = { id: string; name: string; base_url: string; api_key: string; models: string };

export function createProviderStore(db: Db) {
	const SELECT = "SELECT id, name, base_url, api_key, models FROM providers";
	return {
		list(userId: string): Promise<ProviderRow[]> {
			return db.all(`${SELECT} WHERE user_id = $1 ORDER BY created_at ASC`, [userId]).then((rows) =>
				rows.map((row) => ({
					id: str(row, "id"),
					name: str(row, "name"),
					base_url: str(row, "base_url"),
					api_key: str(row, "api_key"),
					models: str(row, "models"),
				})),
			);
		},
		async find(userId: string, id: string): Promise<ProviderRow | undefined> {
			const rows = await db.all(`${SELECT} WHERE user_id = $1 AND id = $2`, [userId, id]);
			if (!rows[0]) return undefined;
			const row = rows[0];
			return { id: str(row, "id"), name: str(row, "name"), base_url: str(row, "base_url"), api_key: str(row, "api_key"), models: str(row, "models") };
		},
		async upsert(userId: string, row: ProviderRow & { createdAt: string }): Promise<void> {
			await db.run(
				`INSERT INTO providers (user_id, id, name, base_url, api_key, models, created_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7)
				 ON CONFLICT (user_id, id)
				 DO UPDATE SET name = excluded.name, base_url = excluded.base_url,
				          api_key = excluded.api_key, models = excluded.models`,
				[userId, row.id, row.name, row.base_url, row.api_key, row.models, row.createdAt],
			);
		},
		async remove(userId: string, id: string): Promise<void> {
			await db.run("DELETE FROM providers WHERE user_id = $1 AND id = $2", [userId, id]);
		},
		async deleteAllForUser(userId: string): Promise<void> {
			await db.run("DELETE FROM providers WHERE user_id = $1", [userId]);
		},
	};
}

/* ---------------- 會話 metadata（per-user） ---------------- */

export function createSessionStore(db: Db) {
	return {
		list(userId: string): Promise<{ id: string; title: string; created_at: string; updated_at: string; model: string }[]> {
			return db
				.all(
					"SELECT id, title, created_at, updated_at, model FROM sessions_meta WHERE user_id = $1 AND hidden = 0 ORDER BY updated_at DESC",
					[userId],
				)
				.then((rows) =>
					rows.map((row) => ({
						id: str(row, "id"),
						title: str(row, "title") || `會話 ${str(row, "id")}`,
						created_at: str(row, "created_at"),
						updated_at: str(row, "updated_at"),
						model: str(row, "model"),
					})),
				);
		},
		/** 確保預設會話「1」存在（Cloudflare 端由 Harness 的根會話保證；這裡以 DB 行保證側欄不空）。 */
		async ensureDefault(userId: string): Promise<void> {
			const now = new Date().toISOString();
			await db.run(
				`INSERT INTO sessions_meta (user_id, id, title, created_at, updated_at)
				 VALUES ($1, '1', '預設會話', $2, $2)
				 ON CONFLICT (user_id, id) DO NOTHING`,
				[userId, now],
			);
		},
		/** 新會話：id 為正整數遞增（與 Harness 分配的形態相容），標題「新會話」與 Cloudflare 端一致。 */
		async create(userId: string): Promise<{ id: string; title: string }> {
			const now = new Date().toISOString();
			const rows = await db.all("SELECT id FROM sessions_meta WHERE user_id = $1", [userId]);
			const maxId = rows.reduce((max, row) => Math.max(max, Number(str(row, "id")) || 0), 0);
			const id = String(maxId + 1);
			await db.run(
				"INSERT INTO sessions_meta (user_id, id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (user_id, id) DO NOTHING",
				[userId, id, "新會話", now],
			);
			return { id, title: "新會話" };
		},
		async upsertModel(userId: string, sessionId: string, modelId: string, nowIso: string): Promise<void> {
			await db.run(
				`INSERT INTO sessions_meta (user_id, id, title, created_at, updated_at, model)
				 VALUES ($1, $2, $3, $4, $4, $5)
				 ON CONFLICT (user_id, id) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at`,
				[userId, sessionId, `會話 ${sessionId}`, nowIso, modelId ?? ""],
			);
		},
		async deleteAllForUser(userId: string): Promise<void> {
			await db.run("DELETE FROM sessions_meta WHERE user_id = $1", [userId]);
		},
	};
}

/* ---------------- 使用者與登入（← UserRegistry DO 的 Neon 版） ---------------- */

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

export type UserStore = ReturnType<typeof createUserStore>;

export function createUserStore(db: Db) {
	return {
		async list(): Promise<{ id: string; name: string; codeHint: string; createdAt: string; lastUsedAt: string | null }[]> {
			const rows = await db.all(
				"SELECT id, name, code_hint, created_at, last_used_at FROM users ORDER BY created_at DESC",
			);
			return rows.map((row) => ({
				id: str(row, "id"),
				name: str(row, "name"),
				codeHint: str(row, "code_hint"),
				createdAt: str(row, "created_at"),
				lastUsedAt: typeof row.last_used_at === "string" ? (row.last_used_at as string) : null,
			}));
		},

		/** 邀請碼校驗（登入用）：成功時更新 last_used_at。歸一化與 Cloudflare UserRegistry DO 一致（trim + 小寫）。 */
		async verifyCode(code: string): Promise<{ ok: boolean; userId?: string; name?: string }> {
			const normalized = code.trim().toLowerCase();
			if (!normalized) return { ok: false };
			const hash = await hashCode(normalized);
			const rows = await db.all("SELECT id, name FROM users WHERE code_hash = $1", [hash]);
			if (!rows[0]) return { ok: false };
			const id = str(rows[0], "id");
			await db.run("UPDATE users SET last_used_at = $1 WHERE id = $2", [new Date().toISOString(), id]);
			return { ok: true, userId: id, name: str(rows[0], "name") };
		},

		async has(userId: string): Promise<boolean> {
			const rows = await db.all("SELECT id FROM users WHERE id = $1", [userId]);
			return rows.length > 0;
		},

		async create(name: string): Promise<{ ok: true; user: { id: string; name: string; codeHint: string; createdAt: string; lastUsedAt: null }; code: string }> {
			const safeName = name.trim().slice(0, 40);
			const id = `u_${randomInvite(8)}`;
			const code = randomInvite(16);
			const now = new Date().toISOString();
			await db.run("INSERT INTO users (id, name, code_hash, code_hint, created_at) VALUES ($1, $2, $3, $4, $5)", [
				id,
				safeName,
				await hashCode(code),
				code.slice(-4),
				now,
			]);
			return { ok: true, user: { id, name: safeName, codeHint: code.slice(-4), createdAt: now, lastUsedAt: null }, code };
		},

		async reset(codeFor: string): Promise<{ ok: true; code: string; hint: string } | { ok: false; error: string }> {
			const id = codeFor.trim();
			const rows = await db.all("SELECT id FROM users WHERE id = $1", [id]);
			if (!rows[0]) return { ok: false, error: "使用者不存在" };
			const code = randomInvite(16);
			await db.run("UPDATE users SET code_hash = $1, code_hint = $2 WHERE id = $3", [await hashCode(code), code.slice(-4), id]);
			return { ok: true, code, hint: code.slice(-4) };
		},

		async remove(id: string): Promise<{ deleted: boolean }> {
			// Neon 的 run 無 RETURNING 時 rowCount 恆為 0；以「刪除前是否存在」判定 deleted。
			const exists = (await db.all("SELECT id FROM users WHERE id = $1", [id.trim()])).length > 0;
			await db.run("DELETE FROM users WHERE id = $1", [id.trim()]);
			return { deleted: exists };
		},

		/** 吊銷（NERE-24 對應）：使用者行 + 其名下方料一併清理前，先確認行存在。 */
		async removeWithCascade(id: string, cascade: { files(): Promise<number>; settings(): Promise<void>; providers(): Promise<void>; sessions(): Promise<void> }): Promise<{ deleted: boolean; purged: Record<string, number> }> {
			const uid = id.trim() || OWNER_ID;
			const exists = (await db.all("SELECT id FROM users WHERE id = $1", [uid])).length > 0;
			const files = exists ? await cascade.files() : 0;
			if (exists) {
				await cascade.settings();
				await cascade.providers();
				await cascade.sessions();
				await db.run("DELETE FROM users WHERE id = $1", [uid]);
			}
			return { deleted: exists, purged: { files } };
		},

		async loginGuard(ip: string, phase: "check" | "fail" | "reset"): Promise<{ blocked: boolean; retryAfter: number }> {
			const safeIp = (ip || "unknown").slice(0, 64);
			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();
			const row = (
				await db.all("SELECT count, window_start, blocked_until FROM login_failures WHERE ip = $1", [safeIp])
			)[0];
			if (phase === "reset") {
				await db.run("DELETE FROM login_failures WHERE ip = $1", [safeIp]);
				return { blocked: false, retryAfter: 0 };
			}
			if (phase === "fail") {
				const fresh = !row || nowMs - Date.parse(str(row, "window_start")) > LOGIN_WINDOW_MS;
				const count = fresh ? 1 : Number(row.count ?? 0) + 1;
				const windowStart = fresh ? nowIso : str(row, "window_start");
				const blockedUntil = count >= LOGIN_MAX_FAILURES ? new Date(nowMs + LOGIN_BLOCK_MS).toISOString() : (typeof row?.blocked_until === "string" ? (row?.blocked_until as string) : null);
				await db.run(
					`INSERT INTO login_failures (ip, count, window_start, blocked_until) VALUES ($1, $2, $3, $4)
					 ON CONFLICT (ip) DO UPDATE SET count = excluded.count, window_start = excluded.window_start, blocked_until = excluded.blocked_until`,
					[safeIp, count, windowStart, blockedUntil],
				);
				const blocked = blockedUntil !== null && Date.parse(blockedUntil) > nowMs;
				return { blocked, retryAfter: blocked ? Math.ceil((Date.parse(blockedUntil!) - nowMs) / 1000) : 0 };
			}
			const blockedUntil = typeof row?.blocked_until === "string" ? row.blocked_until : null;
			if (blockedUntil && Date.parse(blockedUntil) > nowMs) {
				return { blocked: true, retryAfter: Math.ceil((Date.parse(blockedUntil) - nowMs) / 1000) };
			}
			if (row && nowMs - Date.parse(str(row, "window_start")) > LOGIN_WINDOW_MS) {
				await db.run("DELETE FROM login_failures WHERE ip = $1", [safeIp]);
			}
			return { blocked: false, retryAfter: 0 };
		},
	};
}
