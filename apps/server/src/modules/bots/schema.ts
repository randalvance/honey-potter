import { sql } from "drizzle-orm";
import {
	check,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ProjectId } from "../projects/model.ts";
import { projects } from "../projects/schema.ts";
import type {
	BotId,
	BotProfile,
	MemoryNoteId,
	MemoryNoteSource,
} from "./model.ts";

/** One row at most. Before the first save there is none, and the companion reads as `emptyProfile` with no picked bot. */
export const companion = sqliteTable(
	"companion",
	{
		id: integer("id").primaryKey(),
		profile: text("profile", { mode: "json" }).$type<BotProfile>().notNull(),
		botId: text("bot_id")
			.$type<BotId>()
			.references(() => bots.id, { onDelete: "set null" }),
	},
	() => [check("one_companion", sql`id = 1`)],
);

export const bots = sqliteTable(
	"bots",
	{
		id: text("id").$type<BotId>().primaryKey(),
		name: text("name").notNull(),
		/** Optional model alias or id. Null uses the app-wide default (or SDK default). */
		model: text("model"),
		/** Editable markdown persona text. */
		soul: text("soul").notNull().default(""),
		/** Optional home project where worker chats default to running. */
		homeProjectId: text("home_project_id")
			.$type<ProjectId>()
			.references(() => projects.id, { onDelete: "set null" }),
		/** Stored avatar image filename inside Honey Potter's avatars folder. */
		avatarFile: text("avatar_file"),
		avatarMediaType: text("avatar_media_type"),
		profile: text("profile", { mode: "json" }).$type<BotProfile>().notNull(),
	},
	(t) => [uniqueIndex("bots_name").on(sql`lower(${t.name})`)],
);

export const memoryNotes = sqliteTable(
	"memory_notes",
	{
		id: text("id").$type<MemoryNoteId>().primaryKey(),
		botId: text("bot_id")
			.$type<BotId>()
			.notNull()
			.references(() => bots.id),
		name: text("name").notNull(),
		body: text("body").notNull(),
		source: text("source").$type<MemoryNoteSource>().notNull().default("user"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [uniqueIndex("memory_notes_name").on(t.botId, sql`lower(${t.name})`)],
);
