/**
 * 可移植 Runtime 入口（v1.3.0）：Netlify / Vercel Function 與本機 dev-server 共用。
 *
 * 平台差異只在這層以下（Request 組裝 / 響應回傳格式）；
 * handler 本身是標準的 `(Request) => Promise<Response>`，
 * 與 Cloudflare Worker 的 fetch 契約一致，前端不用區分平台。
 *
 * serverless 注意事項：
 * - 依賴全部 lazy：首個請求才建 Neon / S3 client（冷啟動計時內、失敗可重試）；
 * - 同實例內跨請求複用（module 層 memoize）；
 * - 不持有長駐連線：Neon 走 HTTP（pgbouncer 6543 URL），S3 走標準 client。
 */

import { createApp } from "./app";
import { createNeonDb } from "./neon-db";
import { readServerEnv } from "./env";
import type { AppDeps } from "./types";

export type AppFactory = (request: Request) => Promise<Response>;

/** 依環境變數組裝 AppDeps（每次呼叫都重新解析 env，但 client 在實例內 memoize）。 */
export function createServerDeps(env: Record<string, string | undefined> = process.env): AppDeps {
	const resolved = readServerEnv(env);
	if (!resolved.databaseUrl) {
		// 明確失敗：宁可在首個請求 502，也不要等到寫入時才報模糊錯誤。
		throw new Error("DATABASE_URL 未設定（Neon 連線字串；建議用 pgbouncer 的 -pooler 端點）");
	}
	return {
		db: createNeonDb(resolved.databaseUrl),
		storage: resolved.storage,
		env: resolved.env,
	};
}

/**
 * 建立平台無關的 handler。
 * 同一實例內只初始化一次 app（schema memoize 也已內建）；
 * 初始化失敗（例如 DATABASE_URL 錯誤）會每次請求重試，便於部署後修配置。
 */
export function createHandler(env: Record<string, string | undefined> = process.env): AppFactory {
	let cached: AppFactory | null = null;
	return async (request: Request): Promise<Response> => {
		if (!cached) {
			cached = createApp(createServerDeps(env));
		}
		return cached(request);
	};
}
