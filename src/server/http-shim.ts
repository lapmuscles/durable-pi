/**
 * node:http ↔ Web Request/Response 膠水（v1.3.0）：dev-server 與 Netlify classic
 * Function 共用，保证「平台層」只做 IO 轉換、不混入業務。
 *
 * 輸入的 req 是 node:http IncomingMessage（Netlify classic 與本地 server 同構）。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

/** IncomingMessage → 標準 Request（非 GET/HEAD 時把 body 包成 web stream）。 */
export function toWebRequest(req: IncomingMessage, hostHeader: string): Request {
	const base = `http://${req.headers.host ?? hostHeader}`;
	const url = new URL(req.url ?? "/", base);
	const method = (req.method ?? "GET").toUpperCase();
	const hasBody = method !== "GET" && method !== "HEAD";

	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) for (const v of value) headers.append(key, v);
		else headers.set(key, value);
	}
	// 上游代理的真實 IP（與 worker 端 x-forwarded-for 語義一致）。
	const xff = req.headers["x-forwarded-for"];
	const clientIp =
		typeof xff === "string" ? xff.split(",")[0]!.trim() : Array.isArray(xff) && typeof xff[0] === "string" ? xff[0].trim() : "";
	if (clientIp) headers.set("x-forwarded-for", clientIp);

	if (!hasBody) return new Request(url, { method, headers });
	const webStream = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
	// duplex 是 Node/undici 的 RequestInit 擴充（Cloudflare workers-types 未含），運行時兩邊都支援。
	return new Request(url, { method, headers, body: webStream, duplex: "half" } as RequestInit);
}

/** 標準 Response → ServerResponse（流式寫回 body）。 */
export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
	res.statusCode = response.status;
	response.headers.forEach((value, key) => res.setHeader(key, value));
	if (response.body) {
		const nodeStream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
		nodeStream.pipe(res);
		return;
	}
	res.end();
}

/** 標準 Response → Netlify classic Function 的 {statusCode, headers, body} 契約。 */
export async function toNetlifyResponse(response: Response): Promise<{ statusCode: number; headers: Record<string, string>; body: string | Buffer }> {
	const headers: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		headers[key] = value;
	});
	const body = response.body ? Buffer.from(await response.arrayBuffer()) : "";
	return { statusCode: response.status, headers, body };
}
