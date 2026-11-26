/**
 * 可移植 Runtime 環境變數解析（v1.3.0）。
 *
 * | 變數 | 必填 | 說明 |
 * |---|---|---|
 * | ACCESS_PASSWORD | 是* | 主人密碼；缺省且 PI_ALLOW_OPEN ≠ 1 時整站 503（與 Cloudflare 端一致的 fail-closed） |
 * | PI_ALLOW_OPEN | 否 | "1" 時允許無密碼開放模式（僅本機開發） |
 * | DATABASE_URL | 是 | Neon 連線字串（postgres://...，用 pgbouncer 的 6543 埠 URL 最佳） |
 * | S3_ENDPOINT / S3_BUCKET | 否* | 物件存儲（R2 / MinIO / S3 皆可）；兩個都有值才啟用位元組存儲 |
 * | S3_REGION / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY / S3_FORCE_PATH_STYLE | 否 | R2 建議 region=auto、path-style 預設開啟 |
 * | PI_MEMORY_STORAGE | 否 | "1" 時用記憶體存儲（僅本地開發） |
 * | BUILD / DEMO_SHARE_URL / REPO_URL | 否 | 與 wrangler.jsonc vars 同義 |
 */

import type { ObjectStorage, ServerEnv } from "./types";
import { resolveObjectStorage } from "./object-storage";

export type PlatformEnvInput = Record<string, string | undefined>;

export type ResolvedPlatformEnv = {
	env: ServerEnv;
	databaseUrl: string;
	storage: ObjectStorage | null;
};

export function readServerEnv(env: PlatformEnvInput = process.env): ResolvedPlatformEnv {
	const read = (key: string): string => (typeof env[key] === "string" ? env[key].trim() : "");
	const storage = resolveObjectStorage(env);
	return {
		databaseUrl: read("DATABASE_URL"),
		storage: storage.storage,
		env: {
			ACCESS_PASSWORD: read("ACCESS_PASSWORD"),
			PI_ALLOW_OPEN: read("PI_ALLOW_OPEN"),
			BUILD: read("BUILD") || "dev",
			DEMO_SHARE_URL: read("DEMO_SHARE_URL"),
			REPO_URL: read("REPO_URL"),
			storageMode: storage.mode,
		},
	};
}
