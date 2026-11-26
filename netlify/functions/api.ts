/**
 * Netlify Function（classic，v1.3.0）：/api/* 全部路由到此單一 function。
 *
 * 部署管線（Netlify build）會用 esbuild 打包本檔及 src/server 閉包，
 * 不需要本地 build 步驟；S3 / Neon client 在 bundle 內隨包安裝。
 * netlify.toml 的 redirect 把 /api/* 200 轉到 /.netlify/functions/api，
 * req.url 保留原路徑，createApp 直接按 /api/* 路由。
 */

import type { IncomingMessage } from "node:http";
import { createHandler } from "../../src/server/entry";
import { toNetlifyResponse, toWebRequest } from "../../src/server/http-shim";

const handler = createHandler();

export default async function netlifyHandler(req: IncomingMessage): Promise<{ statusCode: number; headers: Record<string, string>; body: string | Buffer }> {
	try {
		const request = toWebRequest(req, "localhost");
		const response = await handler(request);
		return await toNetlifyResponse(response);
	} catch {
		return { statusCode: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "internal_error" }) };
	}
}
