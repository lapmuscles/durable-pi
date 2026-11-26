/**
 * S3 相容物件存儲（v1.3.0）：檔案位元層。
 *
 * 相容目標：AWS S3、Cloudflare R2（S3 相容端點）、MinIO、Vercel 上任何 S3 相容服務。
 * 未配置 S3 環境變數時回傳 mode=none：app 對檔案位元組操作回 503（metadata 仍可查詢）。
 * `PI_MEMORY_STORAGE=1` 時用記憶體實現（僅本地開發 / 測試）。
 */

import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { GetObjectCommandOutput } from "@aws-sdk/client-s3";
import type { ObjectStorage, StoredObject } from "./types";

export type S3Config = {
	endpoint: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	/** R2 / MinIO 等需要 path-style；AWS S3 預設 virtual-host 亦可。預設 true（最保險）。 */
	forcePathStyle: boolean;
};

export function s3ConfigFromEnv(env: Record<string, string | undefined> | NodeJS.ProcessEnv): S3Config {
	const read = (key: string): string => (typeof env[key] === "string" ? (env[key] as string).trim() : "");
	const endpoint = read("S3_ENDPOINT").replace(/\/+$/, "");
	const bucket = read("S3_BUCKET");
	if (!endpoint || !bucket) throw new Error("S3_ENDPOINT / S3_BUCKET 未配置");
	return {
		endpoint,
		bucket,
		region: read("S3_REGION") || "auto",
		accessKeyId: read("S3_ACCESS_KEY_ID"),
		secretAccessKey: read("S3_SECRET_ACCESS_KEY"),
		forcePathStyle: read("S3_FORCE_PATH_STYLE") !== "false",
	};
}

const clients = new Map<string, S3Client>();

function client(config: S3Config): S3Client {
	const key = [config.endpoint, config.bucket, config.region, config.forcePathStyle].join("|");
	let hit = clients.get(key);
	if (!hit) {
		hit = new S3Client({
			endpoint: config.endpoint,
			region: config.region,
			forcePathStyle: config.forcePathStyle,
			credentials: {
				accessKeyId: config.accessKeyId,
				secretAccessKey: config.secretAccessKey,
			},
			// serverless：避免預設的 3 次重試把 Function timeout 燒掉
			maxAttempts: 2,
		});
		clients.set(key, hit);
	}
	return hit;
}

export class S3ObjectStorage implements ObjectStorage {
	constructor(private readonly config: S3Config) {}

	private get c(): S3Client {
		return client(this.config);
	}

	async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
		await this.c.send(
			new PutObjectCommand({
				Bucket: this.config.bucket,
				Key: key,
				Body: bytes,
				ContentType: contentType,
			}),
		);
	}

	async get(key: string): Promise<StoredObject | null> {
		let result: GetObjectCommandOutput;
		try {
			const command = new GetObjectCommand({ Bucket: this.config.bucket, Key: key });
			result = await this.c.send(command);
		} catch (err) {
			// 404 / NoSuchKey → null；其餘錯誤照拋（上層轉 503/500）
			const name = (err as { name?: string }).name;
			if (name === "NoSuchKey" || name === "NotFound" || name === "404") return null;
			throw err;
		}
		const body = result.Body;
		if (!body) return { key, bytes: new Uint8Array(0), contentType: typeof result.ContentType === "string" ? result.ContentType : "application/octet-stream" };
		const arrayBuffer = await body.transformToByteArray();
		return {
			key,
			bytes: new Uint8Array(arrayBuffer),
			contentType: typeof result.ContentType === "string" ? result.ContentType : "application/octet-stream",
		};
	}

	async delete(key: string): Promise<void> {
		await this.c.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
	}
}

/** 記憶體實現：本地開發（PI_MEMORY_STORAGE=1）與單元測試用。 */
export class MemoryObjectStorage implements ObjectStorage {
	private readonly objects = new Map<string, StoredObject>();

	async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
		this.objects.set(key, { key, bytes: Uint8Array.from(bytes), contentType });
	}

	async get(key: string): Promise<StoredObject | null> {
		const hit = this.objects.get(key);
		return hit ? { key, bytes: Uint8Array.from(hit.bytes), contentType: hit.contentType } : null;
	}

	async delete(key: string): Promise<void> {
		this.objects.delete(key);
	}
}

export type ObjectStorageResolution = {
	mode: "s3" | "memory" | "none";
	storage: ObjectStorage | null;
};

/**
 * 依環境變數決定存儲模式：
 * - PI_MEMORY_STORAGE=1 → memory（優先，便於本地除錯）
 * - S3_ENDPOINT + S3_BUCKET → s3
 * - 其餘 → none（檔案位元組操作 503，設定 / 檔案清單仍可用）
 */
export function resolveObjectStorage(env: Record<string, string | undefined> | NodeJS.ProcessEnv): ObjectStorageResolution {
	if (env.PI_MEMORY_STORAGE === "1") return { mode: "memory", storage: new MemoryObjectStorage() };
	const read = (key: string): string => (typeof env[key] === "string" ? (env[key] as string).trim() : "");
	if (read("S3_ENDPOINT") && read("S3_BUCKET")) {
		try {
			return { mode: "s3", storage: new S3ObjectStorage(s3ConfigFromEnv(env)) };
		} catch {
			return { mode: "none", storage: null };
		}
	}
	return { mode: "none", storage: null };
}
