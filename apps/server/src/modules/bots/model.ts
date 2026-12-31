import { z } from "zod";
import { ProjectId } from "../projects/model.ts";
import { ModelId } from "../settings/model.ts";

export const BotId = z.uuid().brand<"BotId">();
export type BotId = z.infer<typeof BotId>;
export const MemoryNoteId = z.uuid().brand<"MemoryNoteId">();
export type MemoryNoteId = z.infer<typeof MemoryNoteId>;

export const MemoryNoteSource = z.enum(["user", "bot"]);
export type MemoryNoteSource = z.infer<typeof MemoryNoteSource>;

/** A folder directly under the skills library. With no `/` or `.` allowed, a ref never leaves the library. */
export const SkillRef = z
	.string()
	.regex(
		/^[a-z0-9]+(-[a-z0-9]+)*$/,
		"use lowercase letters, digits, and single hyphens, such as tdd",
	)
	.max(64)
	.brand<"SkillRef">();
export type SkillRef = z.infer<typeof SkillRef>;

const required = (what: string) => (issue: { input: unknown }) =>
	issue.input === undefined || issue.input === ""
		? `is required for ${what}`
		: undefined;

/** zod reports a bad record key with its own generic message, so the record supplies one. */
function keyedBy<Value extends z.ZodType>(
	key: RegExp,
	keyMessage: string,
	value: Value,
) {
	return z.record(z.string().regex(key), value, {
		error: (issue) => (issue.code === "invalid_key" ? keyMessage : undefined),
	});
}

export const StdioServer = z.strictObject({
	// A `.mcp.json` stdio entry may leave out its type.
	type: z.literal("stdio").optional(),
	command: z
		.string({ error: required("a stdio server") })
		.trim()
		.min(1, "is required for a stdio server"),
	args: z.array(z.string()).optional(),
	env: keyedBy(
		/^[A-Za-z_][A-Za-z0-9_]*$/,
		"is not an environment variable name",
		z.string(),
	).optional(),
});

export const HttpServer = z.strictObject({
	type: z.literal("http"),
	url: z.url({
		protocol: /^https?$/,
		error: (issue) =>
			required("an http server")(issue) ?? "must be an http or https URL",
	}),
	headers: keyedBy(
		/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/,
		"is not a header name",
		z.string(),
	).optional(),
});

/** One `.mcp.json` `mcpServers` entry, and one value of the Agent SDK's `Options.mcpServers`. */
export const McpServerConfig = z.discriminatedUnion(
	"type",
	[StdioServer, HttpServer],
	{ error: "must be stdio or http" },
);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

// A leading letter keeps JavaScript from reordering the keys, so the editor's row order survives JSON.
export const McpServers = keyedBy(
	/^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
	"is not a server name: use a letter, then letters, digits, - or _",
	McpServerConfig,
);

export const BotProfile = z.strictObject({
	/** Editable instructions text (Prompt). */
	systemPrompt: z.string().max(100_000),
	skills: z
		.array(SkillRef)
		.max(50)
		.superRefine((refs, ctx) => {
			refs.forEach((ref, index) => {
				if (refs.indexOf(ref) !== index) {
					ctx.addIssue({
						code: "custom",
						path: [index],
						message: "is already in this profile",
					});
				}
			});
		}),
	mcpServers: McpServers,
});
export type BotProfile = z.infer<typeof BotProfile>;

export const emptyProfile: BotProfile = {
	systemPrompt: "",
	skills: [],
	mcpServers: {},
};

export const BotInput = z.strictObject({
	name: z.string().trim().min(1).max(80),
	model: ModelId.nullable().optional(),
	/** Editable markdown persona text. */
	soul: z.string().max(100_000).optional(),
	/** Optional home project where worker chats default to running. */
	homeProjectId: ProjectId.nullable().optional(),
	profile: BotProfile,
});
export type BotInput = z.infer<typeof BotInput>;

export const CompanionInput = z
	.strictObject({
		profile: BotProfile.optional(),
		botId: BotId.nullable().optional(),
	})
	.refine(
		(input) => input.profile !== undefined || input.botId !== undefined,
		"must set profile or botId",
	);
export type CompanionInput = z.infer<typeof CompanionInput>;

/** File-name safe, so a run can stage a note as `memory/<name>.md` without escaping. */
export const NoteName = z
	.string()
	.trim()
	.regex(
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
		"use letters, digits, dots, dashes, or underscores, such as conventions",
	);

export const NoteInput = z.strictObject({
	name: NoteName,
	body: z.string().max(100_000),
});
export type NoteInput = z.infer<typeof NoteInput>;

export interface Companion {
	/** The bot the owner picked as the companion, when one is chosen. Its profile, soul, and memory are used. */
	readonly bot?: BotSummary;
	readonly profile: BotProfile;
}

export interface CompanionRuntime {
	readonly bot?: BotSummary;
	readonly soul: string;
	readonly profile: BotProfile;
	readonly memory: readonly MemoryNote[];
}

export interface MemoryNote {
	readonly id: MemoryNoteId;
	readonly name: string;
	readonly body: string;
	readonly source: MemoryNoteSource;
	readonly updatedAt: string;
}

export interface Bot {
	readonly id: BotId;
	readonly name: string;
	/** Optional Claude model alias or id. Unset uses the app-wide default model (or the SDK default). */
	readonly model?: string;
	/** Editable markdown persona text. */
	readonly soul: string;
	/** Optional home project where worker chats default to running. */
	readonly homeProjectId?: ProjectId;
	/** URL path for the uploaded avatar image, when one is set. */
	readonly avatarUrl?: string;
	readonly profile: BotProfile;
	/** Ordered by name. */
	readonly memory: readonly MemoryNote[];
}

export type BotSummary = Pick<
	Bot,
	"id" | "name" | "model" | "homeProjectId" | "avatarUrl"
>;
