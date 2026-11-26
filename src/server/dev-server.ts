/**
 * 本機開發 server（v1.3.0）：把標準 fetch handler 掛到 node:http 上，
 * 讓前端 vite proxy 可打同一個 API 契約，不用先部署到 Netlify / Vercel 就能端對端驗證。
 *
 * 用法（需先設定 DATABASE_URL / S3_*；見 README）：
 *   npm run dev:server
 * 預設監聽 127.0.0.1:8787（與 `npm run dev` 的 vite proxy target 對齊），可用 PORT/HOST 覆蓋。
 *
 * 這裡只做「HTTP ↔ Web Request/Response」的膠水；業務邏輯全在 createApp。
 */

import { createServer } from "node:http";
import { createHandler } from "./entry";
import { toWebRequest, writeWebResponse } from "./http-shim";

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "127.0.0.1";
const handler = createHandler();

const server = createServer((req, res) => {
	(async () => {
		try {
			const request = toWebRequest(req, `${HOST}:${PORT}`);
			const response = await handler(request);
			await writeWebResponse(res, response);
		} catch {
			if (!res.headersSent) {
				res.statusCode = 500;
				res.setHeader("content-type", "application/json");
			}
			res.end(JSON.stringify({ error: "internal_error" }));
		}
	})();
});

server.listen(PORT, HOST, () => {
	const mode = process.env.S3_BUCKET ? "s3" : process.env.PI_MEMORY_STORAGE === "1" ? "memory" : "未配置";
	console.log(`durable-pi 可移植 Runtime：http://${HOST}:${PORT}（API /api/*，存儲 ${mode}）`);
});
