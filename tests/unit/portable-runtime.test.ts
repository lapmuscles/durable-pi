/**
 * 可移植 Runtime 端到端測試（v1.3.0）：createApp + sqlite 記憶體內 Db + 記憶體物件存儲，
 * 走完整 REST 表層。契約斷言與 Cloudflare 端（tests/api/*）逐字一致，前端不分平台。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/server/app";
import { MemoryObjectStorage } from "../../src/server/object-storage";
import type { ServerEnv } from "../../src/server/types";
import { createSqliteTestDb } from "../helpers/sqliteDb";

const OWNER_PASSWORD = "test-owner-password-long-enough";
const BASE = "http://portable.test";
type Handler = (request: Request) => Promise<Response>;

function makeEnv(overrides: Partial<ServerEnv> = {}): ServerEnv {
	return {
		ACCESS_PASSWORD: OWNER_PASSWORD,
		PI_ALLOW_OPEN: "",
		BUILD: "test-build",
		DEMO_SHARE_URL: "",
		REPO_URL: "",
		storageMode: "memory",
		...overrides,
	};
}

async function makeApp(env: ServerEnv = makeEnv(), storage: ObjectStorageLike = new MemoryObjectStorage()): Promise<Handler> {
	const db = await createSqliteTestDb();
	return createApp({ db, storage, env });
}

type ObjectStorageLike = InstanceType<typeof MemoryObjectStorage> | null;

function call(handler: Handler, path: string, init?: RequestInit): Promise<Response> {
	return handler(new Request(BASE + path, init));
}

function cookieFrom(res: Response): string | null {
	const setCookie = res.headers.get("set-cookie") ?? "";
	const match = setCookie.match(/pi_access=([^;]+)/);
	return match?.[1] ?? null;
}

async function login(handler: Handler, input: string): Promise<Response> {
	return call(handler, "/api/login", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password: input }),
	});
}

function authed(handler: Handler, cookie: string | null, path: string, init: RequestInit = {}): Promise<Response> {
	if (!cookie) throw new Error("測試缺 cookie：先前 login 未回 Set-Cookie");
	const headers = new Headers(init.headers);
	headers.set("cookie", `pi_access=${cookie}`);
	return call(handler, path, { ...init, headers });
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
	return (await res.json()) as Record<string, unknown>;
}

async function upload(handler: Handler, cookie: string | null, file: File, sessionId = "1"): Promise<Response> {
	const form = new FormData();
	form.append("sessionId", sessionId);
	form.append("file", file, file.name);
	return authed(handler, cookie, "/api/files/upload", { method: "POST", body: form });
}

const text = (s: string) => new TextEncoder().encode(s);

describe("fail-closed / fail-open", () => {
	it("無密碼且未開放：整站 503（health 例外，供平台探針）", async () => {
		const app = await makeApp(makeEnv({ ACCESS_PASSWORD: "", PI_ALLOW_OPEN: "" }));
		const root = await call(app, "/");
		expect(root.status).toBe(503);
		const bootstrap = await call(app, "/api/bootstrap?sessionId=1");
		expect(bootstrap.status).toBe(503);
		const health = await call(app, "/api/health");
		expect(health.status).toBe(200);
	});

	it("開放模式（無密碼 + PI_ALLOW_open=1）：免登入直達，且標記 required=false", async () => {
		const app = await makeApp(makeEnv({ ACCESS_PASSWORD: "", PI_ALLOW_OPEN: "1" }));
		const auth = await jsonOf(await call(app, "/api/auth"));
		expect(auth).toMatchObject({ required: false, authenticated: true, owner: true, platform: "portable" });
		const bootstrap = await call(app, "/api/bootstrap?sessionId=1");
		expect(bootstrap.status).toBe(200);
	});
});

describe("登入與保護（主人密碼 + 邀請碼）", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("/api/auth 未登入：required=true、authenticated=false", async () => {
		const app = await makeApp();
		const auth = await jsonOf(await call(app, "/api/auth"));
		expect(auth).toMatchObject({ required: true, authenticated: false, owner: false, platform: "portable" });
	});

	it("錯誤密碼 401；主人密碼換 cookie，後續受保護端點放行", async () => {
		const app = await makeApp();
		expect((await login(app, "wrong")).status).toBe(401);
		const ok = await login(app, OWNER_PASSWORD);
		expect(ok.status).toBe(200);
		const cookie = cookieFrom(ok);
		expect(cookie).toBeTruthy();
		expect(await jsonOf(ok)).toMatchObject({ ok: true, owner: true });

		expect((await call(app, "/api/bootstrap?sessionId=1")).status).toBe(401);
		const authedView = await jsonOf(await authed(app, cookie!, "/api/auth"));
		expect(authedView).toMatchObject({ authenticated: true, owner: true });
	});

	it("連續失敗觸發登入限制（第 5 次失敗起 429 + retry-after）", async () => {
		const app = await makeApp();
		for (let i = 0; i < 4; i++) expect((await login(app, `bad-${i}`)).status).toBe(401);
		const blocked = await login(app, `bad-${9}`);
		expect(blocked.status).toBe(429);
		expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
		// 限制生效期間連主人密碼也先擋（check 階段）
		expect((await login(app, OWNER_PASSWORD)).status).toBe(429);
	});

	it("logout 回清 cookie 的 Set-Cookie（token 為無狀態 HMAC，失效靠客戶端丟棄）", async () => {
		const app = await makeApp();
		await login(app, OWNER_PASSWORD);
		const out = await call(app, "/api/logout", { method: "POST" });
		expect(out.status).toBe(200);
		expect(out.headers.get("set-cookie") ?? "").toContain("pi_access=;");
		expect(out.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
	});
});

describe("首屏與版本", () => {
	it("bootstrap 聚合：DO 域回退 unavailable，本域資料照常", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const res = await authed(app, cookie!, "/api/bootstrap?sessionId=1");
		expect(res.status).toBe(200);
		const data = (await res.json()) as Record<string, unknown>;
		expect(Array.isArray(data.sessions)).toBe(true);
		expect(Array.isArray(data.files)).toBe(true);
		expect(data.settings).toMatchObject({ webSearch: true, displayName: "" });
		expect(data.models).toMatchObject({ models: [], provider: "" });
		// DO 依賴域明確標 unavailable（前端提示去 Cloudflare 端）
		expect(data.errors).toMatchObject({ entries: "unavailable", memories: "unavailable", skills: "unavailable" });
	});

	it("sessionId 非法 → 400", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		expect((await authed(app, cookie!, "/api/bootstrap?sessionId=abc")).status).toBe(400);
	});

	it("version / health / 安全頭", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		expect(await jsonOf(await authed(app, cookie!, "/api/version"))).toEqual({
			build: "test-build",
			images: true,
			search: true,
			platform: "portable",
		});
		expect(await jsonOf(await call(app, "/api/health"))).toEqual({
			ok: true,
			name: "durable-pi",
			platform: "portable",
			build: "test-build",
			storage: "memory",
		});
		const res = await call(app, "/api/health");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy") ?? "").toContain("default-src 'self'");
	});

	it("/s/ 分頁與對話域：可移植端一律 503 並指向 Cloudflare", async () => {
		const app = await makeApp();
		const share = await call(app, "/s/abc123");
		expect(share.status).toBe(503);
		const shareBody = await share.text();
		expect(shareBody).toContain("Cloudflare");
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const chat = await authed(app, cookie!, "/api/chat", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "hi", sessionId: "1" }),
		});
		expect(chat.status).toBe(503);
	});
});

describe("會話 CRUD", () => {
	it("建立遞增整數 id、改名、刪除", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const first = await jsonOf(await authed(app, cookie!, "/api/sessions", { method: "POST" }));
		expect(first).toEqual({ id: "1", title: "新會話" });
		const second = await jsonOf(await authed(app, cookie!, "/api/sessions", { method: "POST" }));
		expect(second.id).toBe("2");

		const renamed = await authed(app, cookie!, "/api/sessions", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "1", title: "我的專案" }),
		});
		expect(renamed.status).toBe(200);
		const list = await jsonOf(await authed(app, cookie!, "/api/sessions"));
		const session1 = (list.sessions as { id: string; title: string }[]).find((s) => s.id === "1")!;
		expect(session1.title).toBe("我的專案");

		// 缺字段的改名 → 400
		expect(
			(
				await authed(app, cookie!, "/api/sessions", {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id: "1" }),
				})
			).status,
		).toBe(400);

		const deleted = await jsonOf(await authed(app, cookie!, "/api/sessions?id=2", { method: "DELETE" }));
		expect(deleted).toEqual({ ok: true, deleted: { files: 0 } });
		const after = await jsonOf(await authed(app, cookie!, "/api/sessions"));
		expect((after.sessions as { id: string }[]).map((s) => s.id)).not.toContain("2");
	});
});

describe("檔案：上傳 / 列表 / 內容 / 下載 / 預覽 / 刪除", () => {
	it("上傳文字與二進位檔，逐檔列出且位元組往返一致", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const md = new File([text("# 報告\n內容")], "notes.md", { type: "text/markdown" });
		const binBytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff, 0x10]);
		const bin = new File([binBytes], "bin.dat", { type: "application/octet-stream" });

		const form = new FormData();
		form.append("sessionId", "1");
		form.append("file", md, "notes.md");
		form.append("file", bin, "bin.dat");
		const up = await jsonOf(await authed(app, cookie!, "/api/files/upload", { method: "POST", body: form }));
		expect(up).toEqual({ ok: true, sessionId: "1", uploaded: ["notes.md", "bin.dat"], skipped: [] });

		const list = await jsonOf(await authed(app, cookie!, "/api/files?sessionId=1"));
		const names = (list.files as { name: string }[]).map((f) => f.name).sort();
		expect(names).toEqual(["bin.dat", "notes.md"]);
		const mdRow = (list.files as { name: string; size: number; updated_at: string }[]).find((f) => f.name === "notes.md")!;
		expect(mdRow.size).toBe(text("# 報告\n內容").length);
		expect(typeof mdRow.updated_at).toBe("string");

		// 內容（文字）
		const content = await jsonOf(await authed(app, cookie!, "/api/files/content?sessionId=1&name=notes.md"));
		expect(content).toEqual({ name: "notes.md", content: "# 報告\n內容" });
		// 二進位走 content 應 415（改用下載 / 預覽）
		expect((await authed(app, cookie!, "/api/files/content?sessionId=1&name=bin.dat")).status).toBe(415);

		// 下載（attachment）
		const dl = await authed(app, cookie!, "/api/files/download?sessionId=1&name=bin.dat");
		expect(dl.status).toBe(200);
		expect(dl.headers.get("content-disposition")).toBe('attachment; filename="bin.dat"; filename*=UTF-8\'\'bin.dat');
		const dlBytes = new Uint8Array(await dl.arrayBuffer());
		expect(Array.from(dlBytes)).toEqual(Array.from(binBytes));

		// 預覽（inline）
		const pv = await authed(app, cookie!, "/api/files/preview?sessionId=1&name=bin.dat");
		expect(pv.headers.get("content-disposition")).toBe('inline; filename="bin.dat"; filename*=UTF-8\'\'bin.dat');

		// 跨會話彙總（AllFileRow 形狀）
		const all = await jsonOf(await authed(app, cookie!, "/api/files/all"));
		const row = (all.files as Record<string, unknown>[]).find((f) => f.name === "notes.md")!;
		expect(Object.keys(row).sort()).toEqual(["name", "sessionId", "sessionTitle", "size", "updatedAt"]);
		expect(row.sessionId).toBe("1");
	});

	it("同名覆寫；非法檔名進 skipped 而非整批失敗", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		await upload(app, cookie, new File([text("v1")], "a.txt", { type: "text/plain" }));
		const up = await upload(app, cookie, new File([text("v2-longer-content")], "a.txt", { type: "text/plain" }));
		const data = await jsonOf(up);
		expect(data.uploaded).toEqual(["a.txt"]);
		const list = await jsonOf(await authed(app, cookie!, "/api/files?sessionId=1"));
		expect(list.files).toHaveLength(1);
		expect((list.files as { size: number }[])[0].size).toBe(text("v2-longer-content").length);
		expect((await jsonOf(await authed(app, cookie!, "/api/files/content?sessionId=1&name=a.txt"))).content).toBe("v2-longer-content");

		// 混合一批：合法檔 + 非法檔名（sanitiz 後為空）→ 合法的上傳，非法的進 skipped
		const form = new FormData();
		form.append("sessionId", "1");
		form.append("file", new File([text("ok")], "ok.txt", { type: "text/plain" }), "ok.txt");
		form.append("file", new File([text("x")], ".."), "..");
		const mixed = await jsonOf(await authed(app, cookie!, "/api/files/upload", { method: "POST", body: form }));
		expect(mixed).toMatchObject({ ok: true, uploaded: ["ok.txt"] });
		expect(mixed.skipped).toHaveLength(1);
	});

	it("刪除：metadata 與位元組一併清", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		await upload(app, cookie, new File([text("x")], "gone.txt"));
		const del = await jsonOf(await authed(app, cookie!, "/api/files?sessionId=1&name=gone.txt", { method: "DELETE" }));
		expect(del).toEqual({ ok: true });
		const list = await jsonOf(await authed(app, cookie!, "/api/files?sessionId=1"));
		expect(list.files).toEqual([]);
		expect((await authed(app, cookie!, "/api/files/download?sessionId=1&name=gone.txt")).status).toBe(404);
	});

	it("未配置物件存儲：位元組操作 503，metadata 端點仍可用", async () => {
		const app = await makeApp(makeEnv({ storageMode: "none" }), null);
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const up = await upload(app, cookie, new File([text("x")], "x.txt"));
		expect(up.status).toBe(503);
		const list = await authed(app, cookie!, "/api/files?sessionId=1");
		expect(list.status).toBe(200);
	});

	it("會話刪除級聯清檔（deleted.files 計數）", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		await authed(app, cookie!, "/api/sessions", { method: "POST" }); // id=2
		await upload(app, cookie, new File([text("x")], "s2.txt"), "2");
		const del = await jsonOf(await authed(app, cookie!, "/api/sessions?id=2", { method: "DELETE" }));
		expect(del).toEqual({ ok: true, deleted: { files: 1 } });
		const list = await jsonOf(await authed(app, cookie!, "/api/files?sessionId=2"));
		expect(list.files).toEqual([]);
		expect((await authed(app, cookie!, "/api/files/download?sessionId=2&name=s2.txt")).status).toBe(404);
	});
});

describe("使用者管理（僅主人）", () => {
	it("建立邀請使用者、邀請碼登入、資料隔離、吊銷級聯", async () => {
		const app = await makeApp();
		const owner = cookieFrom(await login(app, OWNER_PASSWORD));

		// 主人上傳一份檔案，作為隔離基準
		await upload(app, owner!, new File([text("owner-only")], "secret.txt"));

		const created = await jsonOf(
			await authed(app, owner!, "/api/users", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "小美" }),
			}),
		);
		expect(created.ok).toBe(true);
		const user = (created as { user: { id: string } }).user;
		expect(user.id).toMatch(/^u_[a-z0-9]{8}$/);
		const code = (created as { code: string }).code;

		// 邀請碼登入（大小寫不敏感）
		const logged = await login(app, code.toUpperCase());
		expect(logged.status).toBe(200);
		expect(await jsonOf(logged)).toMatchObject({ ok: true, owner: false });
		const guest = cookieFrom(logged);
		expect(guest).toBeTruthy();

		const guestAuth = await jsonOf(await authed(app, guest!, "/api/auth"));
		expect(guestAuth).toMatchObject({ authenticated: true, owner: false });

		// 隔離：guest 看不到主人的檔案
		const guestFiles = await jsonOf(await authed(app, guest!, "/api/files/all"));
		expect(guestFiles.files).toEqual([]);

		// 使用者管理僅主人
		expect((await authed(app, guest!, "/api/users")).status).toBe(403);

		// guest 自己的檔案走同一套端點
		await upload(app, guest!, new File([text("guest")], "g.txt"));
		const guestAll = await jsonOf(await authed(app, guest!, "/api/files/all"));
		expect(guestAll.files).toHaveLength(1);

		// 主人吊銷 guest（級聯清檔）
		const removed = await jsonOf(await authed(app, owner!, `/api/users?id=${encodeURIComponent(user.id)}`, { method: "DELETE" }));
		expect(removed).toMatchObject({ ok: true, deleted: true, purged: { files: 1 } });

		// 吊銷後 guest 的舊 cookie 立刻失效（isUserEnabled 查不到行）
		expect((await jsonOf(await authed(app, guest!, "/api/auth"))).authenticated).toBe(false);
		expect((await authed(app, guest!, "/api/bootstrap?sessionId=1")).status).toBe(401);
	});
});

describe("供應商與模型", () => {
	it("新增 / 列出 / 啟用 / 設會話模型 / 刪除", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));

		// 缺 key → 400
		expect(
			(
				await authed(app, cookie!, "/api/providers", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ name: "A", baseUrl: "https://a.example.com/v1" }),
				})
			).status,
		).toBe(400);

		const p1 = await jsonOf(
			await authed(app, cookie!, "/api/providers", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "Alpha", baseUrl: "https://alpha.example.com/v1", apiKey: "sk-alpha", models: ["m1", "m2"] }),
			}),
		);
		expect(p1).toEqual({ ok: true, id: "alpha-example-com-v1", models: ["m1", "m2"] });

		// 單一供應商自動生效
		const listed = await jsonOf(await authed(app, cookie!, "/api/providers"));
		expect(listed.active).toBe("alpha-example-com-v1");
		expect(listed.providers).toHaveLength(1);
		expect((listed.providers as Record<string, unknown>[])[0]).toMatchObject({
			id: "alpha-example-com-v1",
			name: "Alpha",
			hasKey: true,
			active: true,
		});

		const models = await jsonOf(await authed(app, cookie!, "/api/models"));
		expect(models).toEqual({ models: ["m1", "m2"], default: "m1", provider: "alpha-example-com-v1" });

		// 設會話模型
		expect(
			(
				await authed(app, cookie!, "/api/model", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId: "1", modelId: "nope" }),
				})
			).status,
		).toBe(400);
		expect(
			await jsonOf(
				await authed(app, cookie!, "/api/model", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId: "1", modelId: "m1" }),
				}),
			),
		).toEqual({ ok: true, modelId: "m1" });

		// 第二家：沒有顯式選中時不再自動生效
		await authed(app, cookie!, "/api/providers", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Beta", baseUrl: "https://beta.example.com/v1", apiKey: "sk-beta", models: ["b1"] }),
		});
		expect((await jsonOf(await authed(app, cookie!, "/api/providers"))).active).toBe("");
		const activated = await jsonOf(
			await authed(app, cookie!, "/api/providers/activate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: "beta-example-com-v1" }),
			}),
		);
		expect(activated).toEqual({ ok: true, active: "beta-example-com-v1", provider: "beta-example-com-v1", models: ["b1"] });

		// 刪除非生效的一家
		const removed = await jsonOf(
			await authed(app, cookie!, "/api/providers?id=alpha-example-com-v1", { method: "DELETE" }),
		);
		expect(removed).toEqual({ ok: true });
	});

	it("刪除唯一供應商時清空 active_provider", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		await authed(app, cookie!, "/api/providers", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Only", baseUrl: "https://only.example.com", apiKey: "k", models: ["o1"] }),
		});
		await authed(app, cookie!, "/api/providers/activate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "only-example-com" }),
		});
		await authed(app, cookie!, "/api/providers?id=only-example-com", { method: "DELETE" });
		expect((await jsonOf(await authed(app, cookie!, "/api/models"))).provider).toBe("");
	});
});

describe("設定", () => {
	it("POST 回傳最新視圖；未知鍵不進庫", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const updated = await jsonOf(
			await authed(app, cookie!, "/api/settings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ displayName: "測試者", thinkingLevel: "high", webSearch: false }),
			}),
		);
		expect(updated).toMatchObject({ ok: true, displayName: "測試者", thinkingLevel: "high", webSearch: false });
		const again = await jsonOf(await authed(app, cookie!, "/api/settings"));
		expect(again.displayName).toBe("測試者");
		expect(again.webSearch).toBe(false);
		expect(again.thinkingLevel).toBe("high");
	});
});

describe("kernel（真實 npm 查版、6 小時快取）", () => {
	it("快取後二次請求不再打 registry", async () => {
		const app = await makeApp();
		const cookie = cookieFrom(await login(app, OWNER_PASSWORD));
		const calls: string[] = [];
		vi.stubGlobal(
			"fetch",
			async (url: unknown) => {
				calls.push(String(url));
				return Response.json({ version: "99.0.0" });
			},
		);
		const first = await jsonOf(await authed(app, cookie!, "/api/kernel"));
		expect(first.latest).toEqual({
			"@earendil-works/pi-durable": "99.0.0",
			"@earendil-works/pi-ai": "99.0.0",
			"@earendil-works/pi-mcp": "99.0.0",
			"@earendil-works/pi-codemode": "99.0.0",
		});
		expect(first.updateAvailable).toBe(true);
		expect(calls).toHaveLength(4);

		const second = await jsonOf(await authed(app, cookie!, "/api/kernel"));
		// 快取生效：不新增外部呼叫
		expect(calls).toHaveLength(4);
		expect(second.checkedAt).toBe(first.checkedAt);
	});
});
