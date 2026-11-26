/**
 * 可移植 Runtime（v1.3.0）：同一套 REST 契約跑在 Netlify / Vercel Function 上，
 * 資料層改用 Neon（Postgres，存設定 / 檔案 metadata / 使用者）＋ S3 相容物件存儲（存檔案位元組）。
 *
 * Cloudflare 部署（worker.ts + Durable Object + SQLite）不受影響；
 * 兩端共用的純函式（auth、content-type、settings 契約）在 src/worker/lib 與 services。
 *
 * 這裡刻意不用 Cloudflare 的 Web API 型別（DurableObjectNamespace 等），
 * 只依賴 Node 22 原生全球（fetch / Request / Response / crypto / crypto.subtle）。
 */

/** 一列資料（欄位名 -> 值）。 */
export type Row = Record<string, unknown>;

/**
 * 最小 SQL 介面：Neon 的實現 + 測試用的假實現。
 * 佔位符一律 Postgres `$1, $2, ...`（參數化，禁止字串拼接使用者輸入）。
 */
export interface Db {
	/** SELECT（或 RETURNING）：回傳列陣列；無結果回傳 []。 */
	all(text: string, params?: unknown[]): Promise<Row[]>;
	/** INSERT / UPDATE / DELETE / DDL：rowCount 僅在有 RETURNING 時有意義。 */
	run(text: string, params?: unknown[]): Promise<{ rowCount: number }>;
}

/** 物件存儲中的一項。 */
export type StoredObject = {
	key: string;
	bytes: Uint8Array;
	contentType: string;
};

export interface ObjectStorage {
	put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
	/** 不存在回傳 null。 */
	get(key: string): Promise<StoredObject | null>;
	delete(key: string): Promise<void>;
}

export type StorageMode = "s3" | "memory" | "none";

/** 可移植 Runtime 的環境變數（見 env.ts：全部可選，行為 fail-closed）。 */
export type ServerEnv = {
	ACCESS_PASSWORD: string;
	PI_ALLOW_OPEN: string;
	BUILD: string;
	DEMO_SHARE_URL: string;
	REPO_URL: string;
	/** 檔案位元組存儲模式：s3（物件存儲）/ memory（本地開發）/ none（未配置）。 */
	storageMode: StorageMode;
};

/** 建應用時的依賴注入；測試直接傳假實現。 */
export type AppDeps = {
	db: Db;
	/** storageMode 為 none 時為 null：檔案位元組操作回 503，metadata 仍可寫（不建議）。 */
	storage: ObjectStorage | null;
	env: ServerEnv;
};
