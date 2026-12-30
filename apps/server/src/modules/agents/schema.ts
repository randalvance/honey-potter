import { sql } from "drizzle-orm";
import {
	check,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AgentId, AgentProfile, MemoryNoteId } from "./model.ts";

/** One row at most. Before the first save there is none, and the companion reads as `emptyProfile` with no picked agent. */
export const companion = sqliteTable(
	"companion",
	{
		id: integer("id").primaryKey(),
		profile: text("profile", { mode: "json" }).$type<AgentProfile>().notNull(),
		agentId: text("agent_id")
			.$type<AgentId>()
			.references(() => agents.id, { onDelete: "set null" }),
	},
	() => [check("one_companion", sql`id = 1`)],
);

export const agents = sqliteTable(
	"agents",
	{
		id: text("id").$type<AgentId>().primaryKey(),
		name: text("name").notNull(),
		/** Optional model alias or id. Null uses the app-wide default (or SDK default). */
		model: text("model"),
		profile: text("profile", { mode: "json" }).$type<AgentProfile>().notNull(),
	},
	(t) => [uniqueIndex("agents_name").on(sql`lower(${t.name})`)],
);

export const memoryNotes = sqliteTable(
	"memory_notes",
	{
		id: text("id").$type<MemoryNoteId>().primaryKey(),
		agentId: text("agent_id")
			.$type<AgentId>()
			.notNull()
			.references(() => agents.id),
		name: text("name").notNull(),
		body: text("body").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("memory_notes_name").on(t.agentId, sql`lower(${t.name})`),
	],
);
