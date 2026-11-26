/**
 * Vercel Function（v1.3.0）：api/ 目錄 = /api 前綴，[[...path]] 收全部深層路徑。
 *
 * Vercel 部署時自動用 esbuild 打包本檔與 src/server 閉包（Node runtime），
 * 直接導出標準 Request → Response handler；靜態資產（dist-web）由 project
 * setting「Output Directory」指向，build 用 vercel.json 的 buildCommand。
 */

import { createHandler } from "../../src/server/entry";

const handler = createHandler();

export default function (request: Request): Promise<Response> {
	return handler(request);
}
