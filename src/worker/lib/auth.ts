/**
 * 訪問控制純函式（v1.3.0 起 Cloudflare Worker 與可移植 Runtime 共用）。
 *
 * 只依賴 Web Crypto / Web URL（Workers 與 Node 22 皆原生可用），
 * 不讀任何平台繫結，因此可以被 src/server（Netlify / Vercel Function）直接 import。
 *
 * 注意：HMAC 簽名輸入（`pi-harness-access-v1/v2`、`pi-harness-invite-v1`）是穩定契約，
 * 改了會讓所有既有登入 Cookie 失效、邀請碼全部作廢。
 */

export const SESSION_COOKIE = "pi_access";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

/** 主人（沿用舊版單一 token）與邀請使用者（u_ 字首）的區分（v0.43.0）。 */
export const OWNER_ID = "owner";

/** 邀請使用者 id 形如 u_ab12cd34。 */
export const USER_ID_RE = /^u_[a-z0-9]{6,16}$/;

/** 舊版主人令牌 = HMAC(ACCESS_PASSWORD, 固定串)，改密碼即全體失效。 */
export async function accessToken(password: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	// 標籤刻意保留舊名：它是簽名輸入的一部分，改了會讓所有既有登入 Cookie 失效。
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("pi-harness-access-v1")));
	return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 使用者令牌簽名 = HMAC(ACCESS_PASSWORD, "pi-harness-access-v2:<userId>")。 */
export async function userAccessSig(password: string, userId: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sig = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`pi-harness-access-v2:${userId}`)),
	);
	return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export function cookieValue(request: Request, name: string): string | null {
	const header = request.headers.get("cookie");
	if (!header) return null;
	for (const part of header.split(";")) {
		const [key, ...rest] = part.trim().split("=");
		if (key === name) return decodeURIComponent(rest.join("="));
	}
	return null;
}

/**
 * 解析登入態（v0.43.0）：
 * - 舊版 64 位 token → 主人；
 * - `<userId>.<sig>` → 對應邀請使用者（`isUserEnabled` 由呼叫方注入，
 *   Cloudflare 端查 UserRegistry DO，可移植 Runtime 查 Neon users 表）；
 * - 未配置 ACCESS_PASSWORD → 主人（本地開發/開放模式）。
 */
export async function authorizedUser(
	request: Request,
	password: string,
	isUserEnabled: ((userId: string) => Promise<boolean>) | null,
): Promise<string | null> {
	if (!password) return OWNER_ID;
	const token = cookieValue(request, SESSION_COOKIE);
	if (!token) return null;
	if (token.length === 64 && timingSafeEqualStr(token, await accessToken(password))) return OWNER_ID;
	const dot = token.lastIndexOf(".");
	if (dot <= 0) return null;
	const userId = token.slice(0, dot);
	const sig = token.slice(dot + 1);
	if (userId !== OWNER_ID && !USER_ID_RE.test(userId)) return null;
	if (!timingSafeEqualStr(sig, await userAccessSig(password, userId))) return null;
	if (userId === OWNER_ID) return OWNER_ID;
	if (!isUserEnabled) return null;
	return (await isUserEnabled(userId)) ? userId : null;
}

/* ---------------- 邀請碼與使用者 id ---------------- */

const INVITE_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** 無歧義隨機串（去掉 0/1/l/o）。 */
export function randomInvite(length: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return [...bytes].map((b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join("");
}

/** 邀請碼雜湊：碼本身高熵，SHA-256 足夠；庫裡不存明文。 */
export async function hashCode(code: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`pi-harness-invite-v1:${code}`));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
