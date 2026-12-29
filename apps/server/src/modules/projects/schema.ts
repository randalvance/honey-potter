import { sql } from "drizzle-orm";
import {
	check,
	integer,
	primaryKey,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import type {
	ContextId,
	LocalOrigin,
	ProjectId,
	RepoKey,
	RepoRef,
} from "./model.ts";

export const projects = sqliteTable("projects", {
	id: text("id").$type<ProjectId>().primaryKey(),
	name: text("name").notNull(),
	/** Whether runs on this project may reach package registries. Default true. Chats always have full network deny. */
	runsCanInstallPackages: integer("runs_can_install_packages", {
		mode: "boolean",
	})
		.notNull()
		.default(true),
	/** Whether npm install scripts may run in this project's runs. Default false. pnpm keeps its own default. */
	allowNpmInstallScripts: integer("allow_npm_install_scripts", {
		mode: "boolean",
	})
		.notNull()
		.default(false),
	/**
	 * Command run in the worktree before the first step under the same limits.
	 * Null means auto-detect from the repo's lockfile; empty string disables setup.
	 */
	setupCommand: text("setup_command"),
});

export const projectRepos = sqliteTable(
	"project_repos",
	{
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		kind: text("kind").$type<RepoRef["kind"]>().notNull(),
		key: text("key").$type<RepoKey>().notNull(),
		defaultBranch: text("default_branch").notNull(),
		/** A local repo's `origin` remote as last read. Null for a GitHub repo and for a folder not read yet. */
		origin: text("origin", { mode: "json" }).$type<LocalOrigin>(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.key] }),
		check(
			"project_repo_kind_key",
			sql`(kind = 'github' and substr(key, 1, 1) <> '/') or (kind = 'local' and substr(key, 1, 1) = '/')`,
		),
	],
);

export const contextEntries = sqliteTable("context_entries", {
	id: text("id").$type<ContextId>().primaryKey(),
	projectId: text("project_id")
		.$type<ProjectId>()
		.notNull()
		.references(() => projects.id),
	title: text("title").notNull(),
	body: text("body").notNull(),
});
