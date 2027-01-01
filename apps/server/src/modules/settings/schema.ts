import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One row at most. Without it every app-wide setting uses its default. */
export const appSettings = sqliteTable(
	"app_settings",
	{
		id: integer("id").primaryKey(),
		/** App-wide default model used by any agent without its own model. Null uses the SDK default. */
		defaultModel: text("default_model"),
		/** Last parent folder path used when creating a project in a new folder. */
		lastProjectParent: text("last_project_parent"),
	},
	(t) => [check("app_settings_one_row", sql`${t.id} = 1`)],
);
