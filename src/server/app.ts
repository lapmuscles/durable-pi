/**
 * 可移植 Runtime 的 HTTP 核心（v1.3.0）：同一份 fetch handler 跑在
 * Netlify Function / Vercel Function / 本機 Node server（src/server/dev-server.ts）。
 *
 * 與 Cloudflare 端（worker.ts）的關係：
 * - 登入 / 使用者 / 設定 / 供應商 / 模型 / 檔案（含上傳下載預覽刪除）/ 首屏聚合：契約逐字對齊；
 * - 依賴 Durable Object 的 agent 域（對話、知識庫、分享頁、技能、自動化…）：503 `unavailable`，
 *   錯誤文案指向 Cloudflare 部署，前端按錯誤提示處理。
 */

import { AppError, toResponse } from "../worker/http/errors";
import {
	OWNER_ID,
	SESSION_COOKIE,
	SESSION_MAX_AGE,
	accessToken,
	authorizedUser,
	timingSafeEqualStr,
	userAccessSig,
} from "../worker/lib/auth";
import { demoShareUrl } from "../worker/lib/share-render";
import { previewKindForName } from "../worker/lib/content-type";
import { collectBootstrap } from "../worker/bootstrap";
import {
	DEFAULT_MODEL_ID,
	splitModels,
	settingsView,
	type SettingsEnv,
	type SettingsUpdateBody,
} from "../worker/services/settings-service";
import { MAX_SHARE_TTL } from "../worker/services/share-service";
import { kernelInfo, type KernelSettings } from "../worker/services/kernel-service";
import { sanitizeUploadName } from "../worker/services/file-service";
import type { AppDeps } from "./types";
import { ensureSchema } from "./schema";
import {
	createFileStore,
	createProviderStore,
	createSessionStore,
	createSettingsStore,
	createUserStore,
	requireStorage,
} from "./services";

/** 上傳上限：平台 Function body 限制通常 5–50MB，這裡先設 20MB 攔截。 */
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** 依賴 Durable Object 的功能在可移植 Runtime 上的統一文案。 */
const DO_ONLY_MESSAGE = "此功能需要在 Cloudflare 部署（Durable Object）環境運行；本部署提供檔案管理、設定、供應商與使用者管理。";

function doOnlyError(): AppError {
	return new AppError("unavailable", 503, DO_ONLY_MESSAGE, true);
}

/** 統一安全頭（與 worker.ts 的 SECURITY_HEADERS 保持一致；修改需兩邊同步）。 */
const SECURITY_HEADERS: Record<string, string> = {
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "no-referrer",
	"permissions-policy": "geolocation=(), microphone=(), camera=(), payment=()",
	"cross-origin-opener-policy": "same-origin",
	"content-security-policy":
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function withSecurityHeaders(res: Response): Response {
	const headers = new Headers(res.headers);
	for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
		if (!headers.has(key)) headers.set(key, value);
	}
	const body = res.status === 204 || res.status === 304 ? null : res.body;
	return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

function sessionResponse(token: string, payload: Record<string, unknown>): Response {
	return new Response(JSON.stringify(payload), {
		headers: {
			"content-type": "application/json",
			"set-cookie": `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`,
		},
	});
}

function clientIp(request: Request): string {
	return (
		(request.headers.get("cf-connecting-ip") ?? "").trim() ||
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
		"unknown"
	);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
	return (await request.json().catch(() => ({}))) as Record<string, unknown>;
}

/** utf-8 解碼（寬容模式；文字類檔案用）。 */
function decodeText(bytes: Uint8Array): string {
	return new TextDecoder("utf-8").decode(bytes);
}

export function createApp(deps: AppDeps) {
	const { db, env } = deps;
	const files = createFileStore({ db, storage: deps.storage });
	const settingsStore = createSettingsStore(db);
	const providerStore = createProviderStore(db);
	const sessionStore = createSessionStore(db);
	const users = createUserStore(db);

	const settingsEnv: SettingsEnv = { AI: undefined, KB_VEC: undefined };

	/** 每次請求先保證 schema（冪等、memoize）。 */
	let schemaReady = false;
	const ensureReady = async (): Promise<void> => {
		if (!schemaReady) {
			await ensureSchema(db);
			schemaReady = true;
		}
	};

	/** 供應商 / 模型解析（portable 版：providers 表 + user_settings.active_provider）。 */
	const modelState = async (userId: string) => {
		const rows = await providerStore.list(userId);
		const activeId = await settingsStore.get(userId, "active_provider", "");
		const row = (activeId ? rows.find((r) => r.id === activeId) : undefined) ?? (rows.length === 1 ? rows[0] : undefined);
		return {
			provider: row?.id ?? "",
			models: row ? splitModels(row.models) : [],
			rows,
		};
	};

	async function handleRequest(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// 平台健康檢查：不需要任何憑證（部署平台用）。
		if (url.pathname === "/api/health" && request.method === "GET") {
			return Response.json({
				ok: true,
				name: "durable-pi",
				platform: "portable",
				build: env.BUILD,
				storage: env.storageMode,
			});
		}

		// v1.1.0 同款 fail-closed：沒有密碼又沒顯式開放模式時整站拒絕。
		const password = env.ACCESS_PASSWORD;
		if (!password && env.PI_ALLOW_OPEN !== "1") {
			return new Response(
				[
					"durable-pi: 未配置 ACCESS_PASSWORD，已拒絕服務。",
					"",
					"生產部署：在 Netlify / Vercel 環境變數設定 ACCESS_PASSWORD（建議 20 位以上隨機串）",
					"本地開發：在環境變數寫 PI_ALLOW_OPEN=1（僅限本機除錯）",
				].join("\n"),
				{ status: 503, headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "3600" } },
			);
		}
		const protect = Boolean(password);
		// 登入 / 使用者端點都會查 Neon（login_failures、users），先保證 schema。
		await ensureReady();
		const userId = (await authorizedUser(request, password, (id) => users.has(id))) ?? undefined;
		const who = userId ?? OWNER_ID;

		// ---- 公開端點 ----
		if (url.pathname === "/api/auth" && request.method === "GET") {
			const demo = demoShareUrl(env.DEMO_SHARE_URL);
			return Response.json({
				required: protect,
				authenticated: protect ? Boolean(userId) : true,
				owner: !protect || userId === OWNER_ID,
				platform: "portable",
				...(demo ? { demoUrl: demo } : {}),
			});
		}
		if (url.pathname === "/api/login" && request.method === "POST") {
			return handleLogin(request, password, protect);
		}
		if (url.pathname === "/api/logout" && request.method === "POST") {
			return new Response(JSON.stringify({ ok: true }), {
				headers: {
					"content-type": "application/json",
					"set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
				},
			});
		}

		// ---- 使用者管理：僅主人 ----
		const userPath =
			url.pathname === "/api/users" ||
			url.pathname === "/api/users/reset" ||
			url.pathname === "/api/users/export" ||
			url.pathname === "/api/users/data";
		if (userPath && (request.method === "GET" || request.method === "POST" || request.method === "DELETE")) {
			if (protect && !userId) return Response.json({ error: "未登入" }, { status: 401 });
			if (protect && userId !== OWNER_ID) return Response.json({ error: "只有主人可以管理使用者" }, { status: 403 });
			return handleUsers(request);
		}

		// ---- 分享頁：需要 Durable Object ----
		if (url.pathname.startsWith("/s/")) {
			return toResponse(doOnlyError());
		}

		// ---- 其餘 API：需登入 ----
		if (url.pathname.startsWith("/api/")) {
			if (protect && !userId) return Response.json({ error: "未登入" }, { status: 401 });
			return handleApi(request, who);
		}

		if (url.pathname === "/" && request.method === "GET") {
			return Response.json({ ok: true, name: "durable-pi" });
		}
		return Response.json({ error: "not found" }, { status: 404 });
	}

	async function handleLogin(request: Request, password: string, protect: boolean): Promise<Response> {
		// 開放模式（無密碼）：與 Cloudflare 端一致，直接回登入成功。
		if (!protect) return Response.json({ ok: true, required: false, owner: true });
		const ip = clientIp(request);
		const guard = await users.loginGuard(ip, "check");
		if (guard.blocked) {
			return Response.json(
				{ error: `嘗試次數過多，請 ${guard.retryAfter} 秒後再試` },
				{ status: 429, headers: { "retry-after": String(guard.retryAfter) } },
			);
		}
		const body = await readJsonBody(request);
		const input = String(body.password ?? body.code ?? "").trim();
		if (!input) return Response.json({ error: "請輸入密碼或邀請碼" }, { status: 400 });
		if (timingSafeEqualStr(input, password)) {
			await users.loginGuard(ip, "reset");
			return sessionResponse(await accessToken(password), { ok: true, owner: true });
		}
		const result = await users.verifyCode(input.toLowerCase());
		if (result.ok && result.userId) {
			await users.loginGuard(ip, "reset");
			const token = `${result.userId}.${await userAccessSig(password, result.userId)}`;
			return sessionResponse(token, { ok: true, owner: false, name: result.name ?? "" });
		}
		const after = await users.loginGuard(ip, "fail");
		if (after.blocked) {
			return Response.json(
				{ error: `嘗試次數過多，請 ${after.retryAfter} 秒後再試` },
				{ status: 429, headers: { "retry-after": String(after.retryAfter) } },
			);
		}
		return Response.json({ error: "密碼或邀請碼不正確" }, { status: 401 });
	}

	async function handleUsers(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const id = (url.searchParams.get("id") ?? "").trim();
		const now = new Date().toISOString();
		try {
			if (url.pathname === "/api/users/export" && request.method === "GET") {
				const uid = id || OWNER_ID;
				const [userRows, settingRows, providerRows, sessionRows, fileRows] = await Promise.all([
					users.list(),
					settingsStore.listAll(uid),
					providerStore.list(uid),
					sessionStore.list(uid),
					files.listForBackup(uid),
				]);
				const user = userRows.find((r) => r.id === uid);
				const payload = {
					ok: true,
					id: uid,
					name: user?.name ?? (uid === OWNER_ID ? "主人" : ""),
					exportedAt: now,
					/** 可移植 Runtime 匯出不含會話正文 / 知識庫（留在 Cloudflare 部署的 SQLite）。 */
					portable: true,
					settings: settingRows,
					providers: providerRows.map((p) => ({ id: p.id, name: p.name, baseUrl: p.base_url, models: p.models, apiKey: p.api_key })),
					sessions: sessionRows,
					files: fileRows.map((f) => ({ sessionId: String(f.session_id), name: String(f.name), size: Number(f.size), contentType: String(f.content_type), updatedAt: String(f.updated_at) })),
				};
				return new Response(JSON.stringify(payload), {
					headers: {
						"content-type": "application/json; charset=utf-8",
						"content-disposition": `attachment; filename="user-${uid ? encodeURIComponent(uid) : "unknown"}-backup.json"`,
					},
				});
			}
			if (url.pathname === "/api/users/data" && request.method === "DELETE") {
				const uid = id || OWNER_ID;
				const confirm = url.searchParams.get("confirm");
				if (confirm !== "purge") throw new AppError("bad_request", 400, "需要 confirm=purge");
				const fileCount = await files.deleteAllForUser(uid);
				await settingsStore.deleteAllForUser(uid);
				await providerStore.deleteAllForUser(uid);
				await sessionStore.deleteAllForUser(uid);
				return Response.json({ ok: true, id: uid, purged: { files: fileCount } });
			}
			if (url.pathname === "/api/users" && request.method === "GET") {
				return Response.json({ users: await users.list() });
			}
			if (url.pathname === "/api/users" && request.method === "POST") {
				const body = await readJsonBody(request);
				const created = await users.create(String(body.name ?? ""));
				return Response.json(created);
			}
			if (url.pathname === "/api/users/reset" && request.method === "POST") {
				const body = await readJsonBody(request);
				const result = await users.reset(String(body.id ?? ""));
				if (!result.ok) return Response.json({ ok: false, error: result.error }, { status: 404 });
				return Response.json(result);
			}
			if (url.pathname === "/api/users" && request.method === "DELETE") {
				if (!id) throw new AppError("bad_request", 400, "缺少 id");
				const result = await users.removeWithCascade(id, {
					files: () => files.deleteAllForUser(id),
					settings: () => settingsStore.deleteAllForUser(id),
					providers: () => providerStore.deleteAllForUser(id),
					sessions: () => sessionStore.deleteAllForUser(id),
				});
				return Response.json({ ok: true, id, ...result });
			}
			return Response.json({ error: "not found" }, { status: 404 });
		} catch (err) {
			return toResponse(err);
		}
	}

	async function handleApi(request: Request, userId: string): Promise<Response> {
		const url = new URL(request.url);
		const method = request.method;
		const param = (name: string): string => url.searchParams.get(name) ?? "";

		try {
			// ---- 首屏聚合 ----
			if (url.pathname === "/api/bootstrap" && method === "GET") {
				const raw = param("sessionId").trim();
				const sessionId = raw || "1";
				if (!/^[1-9]\d{0,15}$/.test(sessionId)) {
					throw new AppError("bad_request", 400, "sessionId 必須是正整數");
				}
				await sessionStore.ensureDefault(userId);
				return Response.json(await bootstrapPayload(userId, sessionId));
			}

			// ---- 檔案域 ----
			if (url.pathname === "/api/files" && method === "GET") {
				return Response.json({ files: await files.list(userId, param("sessionId") || "1") });
			}
			if (url.pathname === "/api/files/content" && method === "GET") {
				const name = param("name");
				const sessionId = param("sessionId") || "1";
				const file = await files.read(userId, sessionId, name);
				if (!file) throw new AppError("not_found", 404, "檔案不存在");
				const kind = previewKindForName(file.name, file.contentType);
				if (kind === "binary") throw new AppError("unsupported_type", 415, "二進位檔案請用預覽或下載介面");
				return Response.json({ name: file.name, content: decodeText(file.bytes) });
			}
			if ((url.pathname === "/api/files/download" || url.pathname === "/api/files/preview") && method === "GET") {
				const name = param("name");
				if (!name) throw new AppError("bad_request", 400, "缺少 name");
				const sessionId = param("sessionId") || "1";
				const file = await files.read(userId, sessionId, name);
				if (!file) throw new AppError("not_found", 404, "檔案不存在");
				const disposition = url.pathname.endsWith("/download") ? "attachment" : "inline";
				const asciiName = /^[\x20-\x7e]*$/.test(file.name) ? file.name.replace(/"/g, "").slice(0, 100) : "download";
				return new Response(file.bytes as unknown as BodyInit, {
					headers: {
						"content-type": file.contentType,
						"content-disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
						"cache-control": "no-store",
					},
				});
			}
			if (url.pathname === "/api/files/upload" && method === "POST") {
				return await handleUpload(request, userId);
			}
			if (url.pathname === "/api/files" && method === "DELETE") {
				const name = param("name");
				const sessionId = param("sessionId") || "1";
				await files.remove(userId, sessionId, name);
				return Response.json({ ok: true });
			}
			if (url.pathname === "/api/files/all" && method === "GET") {
				const query = (param("q") ?? "").trim().slice(0, 100).toLowerCase();
				const rows = await files.listAll(userId, query);
				// 與 Cloudflare 端 AllFileRow 逐字一致：{ sessionId, name, size, updatedAt, sessionTitle }。
				return Response.json({
					files: rows.map((row) => ({
						sessionId: row.sessionId,
						name: row.name,
						size: row.size,
						updatedAt: row.updatedAt,
						sessionTitle: row.sessionTitle,
					})),
				});
			}

			// ---- 會話域（無會話正文：建立 / 改名 / 刪除 / 列表可用，對話在 Cloudflare 端） ----
			if (url.pathname === "/api/sessions" && method === "GET") {
				await sessionStore.ensureDefault(userId);
				return Response.json({ sessions: await sessionStore.list(userId) });
			}
			if (url.pathname === "/api/sessions" && method === "POST") {
				const created = await sessionStore.create(userId);
				return Response.json(created);
			}
			if (url.pathname === "/api/sessions" && method === "PATCH") {
				const body = await readJsonBody(request);
				const id = String(body.id ?? "");
				const title = String(body.title ?? "").trim().slice(0, 60);
				if (!id || !title) throw new AppError("bad_request", 400, "缺少 id 或標題");
				await db.run(
					`INSERT INTO sessions_meta (user_id, id, title, created_at, updated_at)
					 VALUES ($1, $2, $3, $4, $4)
					 ON CONFLICT (user_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
					[userId, id, title, new Date().toISOString()],
				);
				return Response.json({ ok: true });
			}
			if (url.pathname === "/api/sessions" && method === "DELETE") {
				const id = param("id");
				if (!id) throw new AppError("bad_request", 400, "缺少 id");
				const fileCount = await files.deleteSession(userId, id);
				await db.run("DELETE FROM sessions_meta WHERE user_id = $1 AND id = $2", [userId, id]);
				return Response.json({ ok: true, deleted: { files: fileCount } });
			}

			// ---- 設定 / 供應商 / 模型 ----
			if (url.pathname === "/api/settings" && method === "GET") {
				const view = await settingsPayload(userId);
				return Response.json(view);
			}
			if (url.pathname === "/api/settings" && method === "POST") {
				const body = (await readJsonBody(request)) as unknown as SettingsUpdateBody;
				const view = await updateSettings(userId, body);
				return Response.json({ ok: true, ...view });
			}
			if (url.pathname === "/api/providers" && method === "GET") {
				const state = await modelState(userId);
				// 與 Cloudflare 端 effectiveProviderId 一致：顯式選中優先、單一供應商自動生效。
				const active = state.provider;
				return Response.json({
					active,
					providers: state.rows.map((row) => ({
						id: row.id,
						name: row.name,
						baseUrl: row.base_url,
						models: splitModels(row.models),
						hasKey: Boolean(row.api_key),
						keyHint: row.api_key ? "••••" + row.api_key.slice(-4) : "",
						active: row.id === active,
					})),
				});
			}
			if (url.pathname === "/api/providers" && method === "POST") {
				const body = await readJsonBody(request);
				const name = String(body.name ?? "").trim().slice(0, 40);
				const baseUrl = String(body.baseUrl ?? "").trim().replace(/\/+$/, "");
				if (!name || !/^https?:\/\//.test(baseUrl)) throw new AppError("bad_request", 400, "需要名稱與 http(s) 地址");
				const modelList = (Array.isArray(body.models) ? body.models : splitModels(String(body.models ?? "")))
					.map((m) => String(m).trim())
					.filter(Boolean)
					.slice(0, 20);
				const id =
					String(body.id ?? "").trim() ||
					baseUrl.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase().slice(0, 24) ||
					"p" + Date.now().toString(36);
				const existing = await providerStore.find(userId, id);
				const apiKey = String(body.apiKey ?? "").trim() || existing?.api_key || "";
				if (!apiKey) throw new AppError("bad_request", 400, "需要 API Key");
				await providerStore.upsert(userId, {
					id,
					name,
					base_url: baseUrl,
					api_key: apiKey,
					models: modelList.join(","),
					createdAt: new Date().toISOString(),
				});
				return Response.json({ ok: true, id, models: modelList });
			}
			if (url.pathname === "/api/providers" && method === "DELETE") {
				const id = param("id");
				await providerStore.remove(userId, id);
				const state = await modelState(userId);
				if (id && state.provider === id) await settingsStore.set(userId, "active_provider", "");
				return Response.json({ ok: true });
			}
			if (url.pathname === "/api/providers/activate" && method === "POST") {
				const body = await readJsonBody(request);
				const id = String(body.id ?? "").trim();
				if (id && !(await providerStore.find(userId, id))) throw new AppError("not_found", 404, "供應商不存在");
				await settingsStore.set(userId, "active_provider", id);
				const state = await modelState(userId);
				return Response.json({ ok: true, active: id, provider: state.provider, models: state.models });
			}
			if (url.pathname === "/api/models" && method === "GET") {
				const state = await modelState(userId);
				return Response.json({ models: state.models, default: state.models[0] ?? DEFAULT_MODEL_ID, provider: state.provider });
			}
			if (url.pathname === "/api/model" && method === "POST") {
				const body = await readJsonBody(request);
				const sessionId = String(body.sessionId ?? "");
				const modelId = String(body.modelId ?? "");
				const state = await modelState(userId);
				if (!state.models.includes(modelId)) throw new AppError("bad_request", 400, "不支援的模型");
				if (!sessionId) throw new AppError("bad_request", 400, "缺少 sessionId");
				await sessionStore.upsertModel(userId, sessionId, modelId, new Date().toISOString());
				return Response.json({ ok: true, modelId });
			}

			// ---- 版本 ----
			if (url.pathname === "/api/version" && method === "GET") {
				return Response.json({ build: env.BUILD ?? "dev", images: true, search: true, platform: "portable" });
			}

			// ---- pi 核心版本：與 Cloudflare 端同一實現（查 npm 最新版本，快取 6 小時） ----
			if (url.pathname === "/api/kernel" && method === "GET") {
				return Response.json(await kernelPayload(userId, method === "GET" && param("refresh") === "1"));
			}
			// ---- 其餘：agent 域，只在 Cloudflare 部署可用 ----
			throw doOnlyError();
		} catch (err) {
			return toResponse(err);
		}

		/* ---- 子處理 ---- */

		async function bootstrapPayload(uid: string, sessionId: string) {
			const unavailable = () => Promise.reject(doOnlyError());
			return collectBootstrap({
				session: () => ({ ok: true, name: "durable-pi" }),
				entries: unavailable,
				sessions: async () => (await sessionStore.list(uid)).map((row) => ({ ...row })),
				files: () => files.list(uid, sessionId),
				memories: unavailable,
				approvals: unavailable,
				settings: async () => settingsPayload(uid),
				plan: unavailable,
				goal: unavailable,
				questions: unavailable,
				prompts: unavailable,
				rules: unavailable,
				customTools: unavailable,
				skills: unavailable,
				automations: unavailable,
				mcpServers: unavailable,
				models: async () => {
					const state = await modelState(uid);
					return { models: state.models, default: state.models[0] ?? DEFAULT_MODEL_ID, provider: state.provider };
				},
			});
		}

		async function settingsPayload(uid: string) {
			// settingsView 的 get 是「同步」契約；可移植端先快照整批設定，再以 Map 提供同步讀取。
			const rows = await settingsStore.listAll(uid);
			const snap = new Map(rows.map((r) => [r.key, r.value]));
			const get = (key: string, fallback: string) => {
				const hit = snap.get(key);
				return hit === undefined ? fallback : hit;
			};
			return settingsView(get, settingsEnv);
		}

		async function kernelPayload(uid: string, refresh: boolean) {
			// kernelInfo 的埠也是「同步 get / 即返 set」；同樣以快照 + 回寫排程橋接 async DB。
			const rows = await settingsStore.listAll(uid);
			const snap = new Map(rows.map((r) => [r.key, r.value]));
			const pending: Promise<unknown>[] = [];
			const settings: KernelSettings = {
				get: (key, fallback) => {
					const hit = snap.get(key);
					return hit === undefined ? fallback : hit;
				},
				set: (key, value) => {
					snap.set(key, value);
					pending.push(settingsStore.set(uid, key, value));
				},
			};
			const info = await kernelInfo({ settings, refresh });
			await Promise.all(pending);
			return info;
		}

		async function updateSettings(uid: string, body: SettingsUpdateBody): Promise<ReturnType<typeof settingsView>> {
			// 可移植端 DB 寫入是 async；收集全部寫入並一次性 await，再回讀設定。
			const pending: Promise<unknown>[] = [];
			const set = (key: string, value: string) => {
				pending.push(settingsStore.set(uid, key, value));
			};
			if (typeof body.webSearch === "boolean") set("web_search", body.webSearch ? "1" : "0");
			if (typeof body.kbPrefetch === "boolean") set("kb_prefetch", body.kbPrefetch ? "1" : "0");
			if (body.toolbox && typeof body.toolbox === "object") {
				const t = body.toolbox;
				if (typeof t.baseUrl === "string") {
					const baseUrl = t.baseUrl.trim().replace(/\/+$/, "");
					if (baseUrl && !/^https?:\/\//.test(baseUrl)) throw new AppError("bad_request", 400, "工具箱端點需以 http(s):// 開頭");
					set("tool_base_url", baseUrl);
				}
				if (t.clearKey === true) set("tool_api_key", "");
				const key = typeof t.apiKey === "string" ? t.apiKey.trim() : "";
				if (key) set("tool_api_key", key);
				if (typeof t.model === "string") set("tool_model", t.model.trim().slice(0, 80));
			}
			if (body.kbRetrieval === "fts" || body.kbRetrieval === "vector" || body.kbRetrieval === "hybrid") {
				set("kb_retrieval", body.kbRetrieval);
			}
			if (body.thinkingLevel === "off" || body.thinkingLevel === "low" || body.thinkingLevel === "high") {
				set("thinking_level", body.thinkingLevel);
			}
			if (typeof body.displayName === "string") set("display_name", body.displayName.trim().slice(0, 40));
			if (typeof body.shareTtlSeconds === "number" && Number.isFinite(body.shareTtlSeconds) && body.shareTtlSeconds >= 0) {
				set("share_ttl_seconds", String(Math.min(Math.floor(body.shareTtlSeconds), MAX_SHARE_TTL)));
			}
			if (body.approval && typeof body.approval === "object") {
				for (const level of ["read", "write", "exec"] as const) {
					const value = body.approval[level];
					if (value === "allow" || value === "ask" || value === "deny") set(`approval_${level}`, value);
				}
			}
			if (body.approvalTools && typeof body.approvalTools === "object") {
				for (const [name, value] of Object.entries(body.approvalTools)) {
					if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(name)) continue;
					if (value === "follow" || value === "allow" || value === "ask" || value === "deny") {
						set(`approval_tool_${name}`, value);
					}
				}
			}
			if (body.compaction && typeof body.compaction === "object") {
				const c = body.compaction;
				if (typeof c.enabled === "boolean") set("compaction_enabled", c.enabled ? "1" : "0");
				for (const [patchKey, settingKey, min] of [
					["reserveTokens", "compaction_reserve", 1024],
					["keepRecentTokens", "compaction_keep_recent", 0],
					["backgroundTokens", "compaction_background", 0],
				] as const) {
					const raw = Number(c[patchKey]);
					if (Number.isFinite(raw) && raw >= min) {
						set(settingKey, String(Math.floor(raw)));
					}
				}
			}
			await Promise.all(pending);
			return settingsPayload(uid);
		}

		async function handleUpload(request: Request, uid: string): Promise<Response> {
			// 未配置物件存儲時直接 503，避免解析完才失敗（requireStorage 會拋錯）。
			requireStorage(deps.storage);
			let form: FormData;
			try {
				form = await request.formData();
			} catch {
				throw new AppError("bad_request", 400, "請用 multipart/form-data 上傳（欄位名 file）");
			}
			const sessionId = String(form.get("sessionId") ?? "").trim().slice(0, 64) || "1";
			await sessionStore.ensureDefault(uid);
			// 契約與 Cloudflare 端一致：uploaded 為去重後的檔名清單（string[]）。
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
					skipped.push({ name: original, reason: `超過 ${Math.floor(MAX_UPLOAD_BYTES / 1024 / 1024)} MB 上限` });
					continue;
				}
				const bytes = new Uint8Array(await item.arrayBuffer());
				try {
					await files.upsert(uid, sessionId, name, bytes, item.type);
					// 同名檔覆寫；uploaded 清單去重
					if (!uploaded.includes(name)) uploaded.push(name);
				} catch (err) {
					if (err instanceof AppError) {
						skipped.push({ name: original, reason: err.message });
						continue;
					}
					throw err;
				}
			}
			if (uploaded.length === 0 && skipped.length === 0) {
				throw new AppError("bad_request", 400, "沒有可上傳的檔案（欄位名 file）");
			}
			return Response.json({ ok: true, sessionId, uploaded, skipped });
		}
	}

	return async (request: Request): Promise<Response> => {
		let response: Response;
		try {
			response = await handleRequest(request);
		} catch (err) {
			response = toResponse(err);
		}
		return withSecurityHeaders(response);
	};
}

export type { AppDeps };
