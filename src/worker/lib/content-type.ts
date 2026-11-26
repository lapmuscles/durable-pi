/**
 * 檔案 Content-Type 與檢視型別判定（v1.3.0）：下載 / 預覽 / 上傳共用。
 * Cloudflare Worker 與 src/server（Neon + 物件存儲）兩端共用同一份判定，
 * 前端依 `previewKind` 決定用 <img> / iframe / Markdown / 原始碼顯示。
 */

const BY_EXTENSION: Record<string, string> = {
	// 文字
	".txt": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".markdown": "text/markdown; charset=utf-8",
	".mdown": "text/markdown; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".ts": "text/javascript; charset=utf-8",
	".tsx": "text/javascript; charset=utf-8",
	".jsx": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/csv; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".yml": "text/yaml; charset=utf-8",
	".yaml": "text/yaml; charset=utf-8",
	".toml": "text/plain; charset=utf-8",
	".py": "text/x-python; charset=utf-8",
	".sh": "text/x-shellscript; charset=utf-8",
	".sql": "text/x-sql; charset=utf-8",
	".svg": "image/svg+xml",
	// 圖片
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".bmp": "image/bmp",
	".avif": "image/avif",
	// 文件
	".pdf": "application/pdf",
	".zip": "application/zip",
	".gz": "application/gzip",
	".tar": "application/x-tar",
	".7z": "application/x-7z-compressed",
	// 音訊 / 影片
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
};

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif", ".svg"]);

const TEXTY_EXTENSIONS = new Set([
	".txt", ".log", ".csv", ".tsv", ".toml", ".yml", ".yaml",
	".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".sh", ".sql", ".css",
]);

export type PreviewKind = "image" | "pdf" | "html" | "markdown" | "text" | "binary";

/** 依副檔名推斷 Content-Type；override 存在且形如 `type/subtype` 時優先。 */
export function contentTypeForName(name: string, override?: string): string {
	const candidate = (override ?? "").trim();
	if (candidate && /^[a-z0-9][a-z0-9!#$&^_.+-]+\/[a-z0-9][a-z0-9!#$&^_.+-]*(;.*)?$/i.test(candidate)) {
		return candidate;
	}
	const base = name.toLowerCase();
	const dot = base.lastIndexOf(".");
	if (dot > 0) {
		const hit = BY_EXTENSION[base.slice(dot)];
		if (hit) return hit;
	}
	return "application/octet-stream";
}

/** 依檔名 + Content-Type 決定前端檢視方式。 */
export function previewKindForName(name: string, contentType: string): PreviewKind {
	const base = name.toLowerCase();
	const dot = base.lastIndexOf(".");
	const ext = dot > 0 ? base.slice(dot) : "";
	const plain = contentType.split(";")[0].trim().toLowerCase();
	const unknown = plain === "application/octet-stream";
	if (plain.startsWith("image/") || (unknown && IMAGE_EXTENSIONS.has(ext))) return "image";
	if (plain === "application/pdf" || (unknown && ext === ".pdf")) return "pdf";
	if (plain.includes("html") || ext === ".html" || ext === ".htm") return "html";
	if (plain.includes("markdown") || ext === ".md" || ext === ".markdown" || ext === ".mdown") return "markdown";
	if (plain.startsWith("text/") || plain.includes("json") || plain.includes("xml") || (unknown && TEXTY_EXTENSIONS.has(ext))) {
		return "text";
	}
	return "binary";
}

/** 能否直接內嵌預覽（對話框 <img> / iframe 或取文本渲染皆可）。 */
export function canPreviewInline(contentType: string): boolean {
	return previewKindForName("", contentType) !== "binary";
}

/** 上傳前的快速提示：副檔名像文字檔（Cloudflare 部署只收文字檔）。 */
export function isTextLikeName(name: string): boolean {
	const base = name.toLowerCase();
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return false;
	return (
		TEXTY_EXTENSIONS.has(base.slice(dot)) ||
		[".md", ".markdown", ".mdown", ".html", ".htm", ".json", ".xml", ".csv", ".tsv"].includes(base.slice(dot))
	);
}
