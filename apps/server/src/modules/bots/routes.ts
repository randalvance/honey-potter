import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Database } from "../../db.ts";
import { ApiError, errorStatus, jsonBodyLimit, validate } from "../../http.ts";
import { ChatId } from "../chat/model.ts";
import { listCompanionActions } from "../companion/history.ts";
import type { PermissionsStore } from "../permissions/store.ts";
import type { Runs } from "../runs/store.ts";
import { maxAvatarBytes } from "./avatars.ts";
import {
	BotId,
	BotInput,
	CompanionInput,
	MemoryNoteId,
	NoteInput,
} from "./model.ts";
import type { SkillsLibrary } from "./skills.ts";
import type { Bots } from "./store.ts";

const BotParam = z.object({ botId: BotId });
const NoteParam = z.object({ botId: BotId, noteId: MemoryNoteId });

const ActionsQuery = z.object({
	chatId: ChatId.optional(),
	limit: z.coerce.number().int().min(1).max(200).optional(),
});

// Allows multipart boundary overhead above the 2 MiB image cap.
const avatarBodyLimit = bodyLimit({
	maxSize: maxAvatarBytes + 64 * 1024,
	onError: (c) =>
		c.json(
			{
				error: {
					code: "invalid_request",
					message: "avatar image must be 2 MiB or smaller",
					issues: [{ path: "avatar", message: "must be 2 MiB or smaller" }],
				},
			},
			errorStatus.invalid_request,
		),
});

export function companionRoute(bots: Bots, db: Database) {
	return new Hono()
		.get("/", (c) => c.json({ companion: bots.companion() }, 200))
		.put("/", jsonBodyLimit, validate("json", CompanionInput), async (c) => {
			return c.json(
				{ companion: await bots.saveCompanion(c.req.valid("json")) },
				200,
			);
		})
		.get("/actions", validate("query", ActionsQuery), (c) => {
			const query = c.req.valid("query");
			return c.json(
				{
					actions: listCompanionActions(db, {
						...(query.chatId === undefined ? {} : { chatId: query.chatId }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
					}),
				},
				200,
			);
		});
}

export function botsRoute(
	bots: Bots,
	permissions: Pick<PermissionsStore, "forget">,
	runs: Pick<Runs, "botDeleted">,
) {
	return new Hono()
		.get("/", (c) => c.json({ bots: bots.listBots() }, 200))
		.post("/", jsonBodyLimit, validate("json", BotInput), async (c) =>
			c.json({ bot: await bots.createBot(c.req.valid("json")) }, 201),
		)
		.get("/:botId", validate("param", BotParam), (c) =>
			c.json({ bot: bots.getBot(c.req.valid("param").botId) }, 200),
		)
		.put(
			"/:botId",
			validate("param", BotParam),
			jsonBodyLimit,
			validate("json", BotInput),
			async (c) => {
				const { botId } = c.req.valid("param");
				const bot = await bots.saveBot(botId, c.req.valid("json"));
				return c.json({ bot }, 200);
			},
		)
		.delete("/:botId", validate("param", BotParam), (c) => {
			const { botId } = c.req.valid("param");
			bots.deleteBot(botId);
			runs.botDeleted(botId);
			permissions.forget(botId);
			return c.body(null, 204);
		})
		.get("/:botId/avatar", validate("param", BotParam), async (c) => {
			const { botId } = c.req.valid("param");
			const avatar = await bots.getAvatar(botId);
			return new Response(Buffer.from(avatar.bytes), {
				status: 200,
				headers: {
					"content-type": avatar.mediaType,
					"cache-control": "public, max-age=31536000, immutable",
					"x-content-type-options": "nosniff",
				},
			});
		})
		.post(
			"/:botId/avatar",
			validate("param", BotParam),
			avatarBodyLimit,
			async (c) => {
				const { botId } = c.req.valid("param");
				const contentType = c.req.header("content-type") ?? "";
				let bytes: Uint8Array;
				let declaredType: string | undefined;
				if (contentType.toLowerCase().includes("multipart/form-data")) {
					const form = await c.req.formData();
					const entry = form.get("avatar") ?? form.get("file");
					if (!(entry instanceof File)) {
						throw new ApiError({
							code: "invalid_request",
							message: "avatar file is required",
							issues: [{ path: "avatar", message: "is required" }],
						});
					}
					bytes = new Uint8Array(await entry.arrayBuffer());
					declaredType = entry.type || undefined;
				} else {
					bytes = new Uint8Array(await c.req.arrayBuffer());
					declaredType = contentType || undefined;
				}
				const bot = await bots.setAvatar(botId, bytes, declaredType);
				return c.json({ bot }, 200);
			},
		)
		.delete("/:botId/avatar", validate("param", BotParam), async (c) => {
			const { botId } = c.req.valid("param");
			const bot = await bots.deleteAvatar(botId);
			return c.json({ bot }, 200);
		})
		.post(
			"/:botId/memory",
			validate("param", BotParam),
			jsonBodyLimit,
			validate("json", NoteInput),
			(c) => {
				const { botId } = c.req.valid("param");
				return c.json(
					{ note: bots.addNote(botId, c.req.valid("json"), "user") },
					201,
				);
			},
		)
		.put(
			"/:botId/memory/:noteId",
			validate("param", NoteParam),
			jsonBodyLimit,
			validate("json", NoteInput),
			(c) => {
				const { botId, noteId } = c.req.valid("param");
				const note = bots.editNote(botId, noteId, c.req.valid("json"), "user");
				return c.json({ note }, 200);
			},
		)
		.delete("/:botId/memory/:noteId", validate("param", NoteParam), (c) => {
			const { botId, noteId } = c.req.valid("param");
			bots.deleteNote(botId, noteId);
			return c.body(null, 204);
		});
}

export function skillsRoute(library: SkillsLibrary) {
	return new Hono().get("/", async (c) =>
		c.json({ skills: await library.list() }, 200),
	);
}
