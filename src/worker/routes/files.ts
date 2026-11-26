import { createFileService, sanitizeUploadName } from "../services/file-service";
import { AppError } from "../http/errors";
import type { RequestContext } from "../http/context";
import type { Route } from "../http/router";
import { contentTypeForName } from "../lib/content-type";

/** 檔案域路由（ADR-0001 §1）：只讀/刪除 vfs_v2，不做 SQL。 */
function service(ctx: RequestContext) {
	return createFileService({ sql: ctx.sql() });
}

/** Cloudflare 部署（vfs 為 TEXT 欄位）收錄上傳的大小上限。 */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

function transferResponse(ctx: RequestContext, sessionId: string, name: string, mode: "attachment" | "inline"): Response {
	const file = service(ctx).read(sessionId, name);
	if (!file) throw new AppError("not_found", 404, "檔案不存在");
	const contentType = contentTypeForName(name);
	const asciiName = /^[\x20-\x7e]*$/.test(name) ? name.replace(/"/g, "").slice(0, 100) : "download";
	const disposition = mode === "attachment" ? "attachment" : "inline";
	return new Response(file.content, {
		headers: {
			"content-type": contentType,
			"content-disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
			"cache-control": "no-store",
		},
	});
}

export const fileRoutes: readonly Route[] = [
	{
		method: "GET",
		path: "/files",
		needsHarness: false,
		handle: async (ctx) => {
			const sessionId = ctx.url.searchParams.get("sessionId") ?? "1";
			return Response.json({ files: service(ctx).list(sessionId) });
		},
	},
	{
		method: "GET",
		path: "/files/content",
		needsHarness: false,
		handle: async (ctx) => {
			const name = ctx.url.searchParams.get("name") ?? "";
			const sessionId = ctx.url.searchParams.get("sessionId") ?? "1";
			const file = service(ctx).read(sessionId, name);
			if (!file) throw new AppError("not_found", 404, "檔案不存在");
			return Response.json(file);
		},
	},
	{
		// v1.3.0：下載（附檔）與預覽（inline）共用同一份內容，只換 Content-Disposition。
		method: "GET",
		path: "/files/download",
		needsHarness: false,
		handle: async (ctx) => {
			const sessionId = ctx.url.searchParams.get("sessionId") ?? "1";
			const name = ctx.url.searchParams.get("name") ?? "";
			if (!name) throw new AppError("bad_request", 400, "缺少 name");
			return transferResponse(ctx, sessionId, name, "attachment");
		},
	},
	{
		method: "GET",
		path: "/files/preview",
		needsHarness: false,
		handle: async (ctx) => {
			const sessionId = ctx.url.searchParams.get("sessionId") ?? "1";
			const name = ctx.url.searchParams.get("name") ?? "";
			if (!name) throw new AppError("bad_request", 400, "缺少 name");
			return transferResponse(ctx, sessionId, name, "inline");
		},
	},
	{
		// v1.3.0：手動上傳。vfs_v2 只存文字：非 UTF-8 的binary檔逐檔回報 skipped，不整批拒絕。
		method: "POST",
		path: "/files/upload",
		needsHarness: false,
		handle: async (ctx) => {
			let form: FormData;
			try {
				form = await ctx.req.formData();
			} catch {
				throw new AppError("bad_request", 400, "請用 multipart/form-data 上傳（欄位名 file）");
			}
			const sessionId = String(form.get("sessionId") ?? "").trim().slice(0, 64) || "1";
			const svc = service(ctx);
			const uploaded: string[] = [];
			const skipped: { name: string; reason: string }[] = [];
			for (const item of form.getAll("file")) {
				if (!(item instanceof File)) continue;
				const original = String(item.name || "upload");
				const name = sanitizeUploadName(original);
				if (!name) {
					skipped.push({ name: original || "（無檔名）", reason: "檔名稱不合法" });
					continue;
				}
				if (item.size > MAX_UPLOAD_BYTES) {
					skipped.push({ name: original, reason: `超過 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB 上限（Cloudflare 部署只收文字檔）` });
					continue;
				}
				let text: string;
				try {
					text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(await item.arrayBuffer()));
				} catch {
					skipped.push({ name: original, reason: "二進位檔案：Cloudflare 部署請改用 Netlify/Vercel（物件存儲）版本" });
					continue;
				}
				svc.write(sessionId, name, text);
				// 同名檔走 vfs upsert 覆蓋；uploaded 清單去重
				if (!uploaded.includes(name)) uploaded.push(name);
			}
			if (uploaded.length === 0 && skipped.length === 0) {
				throw new AppError("bad_request", 400, "沒有可上傳的檔案（欄位名 file，最多 2MB 文字檔）");
			}
			return Response.json({ ok: true, sessionId, uploaded, skipped });
		},
	},
	{
		method: "DELETE",
		path: "/files",
		needsHarness: false,
		handle: async (ctx) => {
			const sessionId = ctx.url.searchParams.get("sessionId") ?? "1";
			service(ctx).delete(sessionId, ctx.url.searchParams.get("name") ?? "");
			return Response.json({ ok: true });
		},
	},
	{
		method: "GET",
		path: "/files/all",
		needsHarness: false,
		handle: async (ctx) => Response.json({ files: service(ctx).listAll(ctx.url.searchParams.get("q") ?? "") }),
	},
];
