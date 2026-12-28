import { sql } from "drizzle-orm";
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { StepId, WorkflowId } from "../workflows/model.ts";
import { workflows } from "../workflows/schema.ts";
import type { PlaybookId } from "./model.ts";

/** One row per playbook. `briefs` holds one non-empty owner brief per step of its workflow. */
export const playbooks = sqliteTable(
	"playbooks",
	{
		id: text("id").$type<PlaybookId>().primaryKey(),
		name: text("name").notNull(),
		fits: text("fits").notNull(),
		workflowId: text("workflow_id")
			.$type<WorkflowId>()
			.notNull()
			.references(() => workflows.id),
		briefs: text("briefs", { mode: "json" })
			.notNull()
			.$type<Record<StepId, string>>(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [uniqueIndex("playbooks_name").on(sql`lower(${t.name})`)],
);
