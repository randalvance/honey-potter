import { z } from "zod";
import { BotId } from "../bots/model.ts";
import { ProjectId, RepoKey, type RepoRef } from "../projects/model.ts";
import type { TranscriptPart } from "../runs/model.ts";

export const ChatId = z.uuid().brand<"ChatId">();
export type ChatId = z.infer<typeof ChatId>;

export const ChatMessageId = z.uuid().brand<"ChatMessageId">();
export type ChatMessageId = z.infer<typeof ChatMessageId>;

export const ChatKind = z.enum(["chat", "thread", "worker"]);
export type ChatKind = z.infer<typeof ChatKind>;

export const ChatBot = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("companion") }),
	z.strictObject({
		kind: z.literal("bot"),
		botId: BotId,
		name: z.string().min(1),
		avatarUrl: z.string().min(1).optional(),
	}),
]);
export type ChatBot = z.infer<typeof ChatBot>;

export const ChatBotInput = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("companion") }),
	z.strictObject({ kind: z.literal("bot"), botId: BotId }),
]);
export type ChatBotInput = z.infer<typeof ChatBotInput>;

export const ChatStatus = z.enum(["idle", "running", "waiting", "failed"]);
export type ChatStatus = z.infer<typeof ChatStatus>;

export const ChatMessageStatus = z.enum([
	"streaming",
	"done",
	"error",
	"stopped",
]);
export type ChatMessageStatus = z.infer<typeof ChatMessageStatus>;

export interface Chat {
	readonly id: ChatId;
	readonly kind: ChatKind;
	readonly title: string;
	readonly bot: ChatBot;
	readonly projectId?: ProjectId;
	readonly repo?: RepoRef;
	readonly parentThreadId?: ChatId;
	readonly parentThreadTitle?: string;
	readonly claudeSessionId?: string;
	readonly status: ChatStatus;
	readonly error?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ChatMessage {
	readonly id: ChatMessageId;
	readonly chatId: ChatId;
	readonly role: "user" | "assistant";
	readonly parts: readonly TranscriptPart[];
	readonly status: ChatMessageStatus;
	/** The model actually used for an assistant turn, as reported by the runtime. */
	readonly model?: string;
	readonly createdAt: string;
}

export const NewChat = z.strictObject({
	kind: z.enum(["chat", "thread"]).default("chat"),
	bot: ChatBotInput.default({ kind: "companion" }),
	projectId: ProjectId.optional(),
	repo: RepoKey.optional(),
	message: z.string().trim().min(1).max(100_000),
});
export type NewChat = z.infer<typeof NewChat>;

export const SendChatMessage = z.strictObject({
	message: z.string().trim().min(1).max(100_000),
});
export type SendChatMessage = z.infer<typeof SendChatMessage>;
