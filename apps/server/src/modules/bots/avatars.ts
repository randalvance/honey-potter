import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ApiError } from "../../http.ts";
import type { BotId } from "./model.ts";

export const maxAvatarBytes = 2 * 1024 * 1024;

export const avatarMediaTypes = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
] as const;
export type AvatarMediaType = (typeof avatarMediaTypes)[number];

const extensionFor: Record<AvatarMediaType, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

/**
 * Inspects file magic bytes so an uploaded avatar is always one of the allowed raster image formats,
 * regardless of the filename or Content-Type header the client sent.
 */
export function detectAvatarMediaType(
	bytes: Uint8Array,
): AvatarMediaType | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xff &&
		bytes[1] === 0xd8 &&
		bytes[2] === 0xff
	) {
		return "image/jpeg";
	}
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return undefined;
}

export function validateAvatarUpload(
	bytes: Uint8Array,
	declaredType?: string,
): AvatarMediaType {
	if (bytes.byteLength === 0) {
		throw new ApiError({
			code: "invalid_request",
			message: "avatar image is empty",
			issues: [{ path: "avatar", message: "is empty" }],
		});
	}
	if (bytes.byteLength > maxAvatarBytes) {
		throw new ApiError({
			code: "invalid_request",
			message: "avatar image must be 2 MiB or smaller",
			issues: [{ path: "avatar", message: "must be 2 MiB or smaller" }],
		});
	}
	const detected = detectAvatarMediaType(bytes);
	if (detected === undefined) {
		throw new ApiError({
			code: "invalid_request",
			message: "avatar must be a PNG, JPEG, WebP, or GIF image",
			issues: [
				{ path: "avatar", message: "must be a PNG, JPEG, WebP, or GIF image" },
			],
		});
	}
	const normalized = declaredType?.split(";")[0]?.trim().toLowerCase();
	if (
		normalized !== undefined &&
		normalized !== "" &&
		normalized !== "application/octet-stream" &&
		normalized !== detected
	) {
		throw new ApiError({
			code: "invalid_request",
			message: `avatar content does not match declared type ${normalized}`,
			issues: [
				{
					path: "avatar",
					message: `content does not match declared type ${normalized}`,
				},
			],
		});
	}
	return detected;
}

export function botAvatarUrl(
	botId: BotId,
	avatarFile: string | null | undefined,
): string | undefined {
	if (!avatarFile) return undefined;
	return `/api/bots/${botId}/avatar?v=${encodeURIComponent(avatarFile)}`;
}

export interface AvatarStore {
	save(
		botId: BotId,
		bytes: Uint8Array,
		mediaType: AvatarMediaType,
	): Promise<string>;
	read(file: string): Promise<Uint8Array | undefined>;
	remove(file: string): Promise<void>;
}

const safeFile = /^[0-9a-f-]+-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;

export function createAvatarStore(avatarsDir: string): AvatarStore {
	const filePath = (file: string): string | undefined => {
		const name = basename(file);
		if (name !== file || !safeFile.test(name)) return undefined;
		return join(avatarsDir, name);
	};

	return {
		async save(botId, bytes, mediaType) {
			await mkdir(avatarsDir, { recursive: true });
			const hash = createHash("sha256")
				.update(bytes)
				.digest("hex")
				.slice(0, 12);
			const file = `${botId}-${hash}.${extensionFor[mediaType]}`;
			await writeFile(join(avatarsDir, file), bytes);
			return file;
		},

		async read(file) {
			const target = filePath(file);
			if (target === undefined) return undefined;
			try {
				return new Uint8Array(await readFile(target));
			} catch {
				return undefined;
			}
		},

		async remove(file) {
			const target = filePath(file);
			if (target === undefined) return;
			await rm(target, { force: true }).catch(() => {});
		},
	};
}
