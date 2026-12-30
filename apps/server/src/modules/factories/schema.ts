import { sql } from "drizzle-orm";
import {
	check,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AgentId } from "../agents/model.ts";
import { agents } from "../agents/schema.ts";
import type { BoardId, TaskId } from "../boards/model.ts";
import { boards, tasks } from "../boards/schema.ts";
import type { TrustProfile } from "../permissions/model.ts";
import { bugFixPlaybook, type PlaybookId } from "../playbooks/model.ts";
import { playbooks } from "../playbooks/schema.ts";
import type { RunId } from "../runs/model.ts";
import { runs } from "../runs/schema.ts";
import type { StepId } from "../workflows/model.ts";
import type {
	CuratorPassId,
	CuratorPassState,
	FactoryId,
	LedgerChange,
	PlaybookRule,
	TaskSize,
} from "./model.ts";

/** Deleting the board deletes its factory. The runs it started keep its id. */
export const factories = sqliteTable(
	"factories",
	{
		id: text("id").$type<FactoryId>().primaryKey(),
		boardId: text("board_id")
			.$type<BoardId>()
			.notNull()
			.references(() => boards.id, { onDelete: "cascade" }),
		on: integer("on", { mode: "boolean" }).notNull(),
		runLimit: integer("run_limit").notNull(),
		createdAt: text("created_at").notNull(),
		/** How many times a review may send a run's work back before the task is blocked. */
		fixRounds: integer("fix_rounds").notNull().default(2),
		/** Which permission levels apply to agents while working for this factory. */
		trustProfile: text("trust_profile")
			.$type<TrustProfile>()
			.notNull()
			.default("agent"),
		/** The playbook new tasks of this factory run with unless overridden. */
		defaultPlaybookId: text("default_playbook_id")
			.$type<PlaybookId>()
			.notNull()
			.default(bugFixPlaybook.id),
		/** Label-to-playbook rules. Null means the default rule (`bug -> Bug fix`). */
		playbookRules: text("playbook_rules", { mode: "json" }).$type<
			PlaybookRule[]
		>(),
	},
	(t) => [uniqueIndex("factories_board").on(t.boardId)],
);

/** The agent a factory names for a step that the factory staffs. A step with no row uses the task's assignee. Deleting the agent deletes its rows. */
export const factoryStepAgents = sqliteTable(
	"factory_step_agents",
	{
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		stepId: text("step_id").$type<StepId>().notNull(),
		agentId: text("agent_id")
			.$type<AgentId>()
			.notNull()
			.references(() => agents.id, { onDelete: "cascade" }),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.stepId] })],
);

/** One row at most. Without it the limit across every factory is the default. */
export const factorySettings = sqliteTable(
	"factory_settings",
	{
		id: integer("id").primaryKey(),
		runLimit: integer("run_limit").notNull(),
		/** Pause all: no factory starts a run while it is set. */
		paused: integer("paused", { mode: "boolean" }).notNull().default(false),
		/** Daily spend limit in USD across all factories and curator passes. Null means off. */
		dailyBudgetUsd: real("daily_budget_usd"),
		/** Local YYYY-MM-DD day for which the owner chose "Keep going today", lifting the budget pause until midnight. */
		budgetOverrideDay: text("budget_override_day"),
	},
	(t) => [check("factory_settings_one_row", sql`${t.id} = 1`)],
);

/** A person retried the task whose factory run this is. The task waits first in the queue until pickup starts it again. */
export const factoryRetries = sqliteTable("factory_retries", {
	runId: text("run_id")
		.$type<RunId>()
		.primaryKey()
		.references(() => runs.id),
	at: text("at").notNull(),
});

/**
 * Where a person put a queued task, or where Retry put it. A row counts only while the task's newest assignment is
 * the one in `assignedSeq`, the id of its `assigned` activity entry. `rank` shares one scale with that id, which
 * orders every task nobody moved, so the row needs no rank for any other task.
 */
export const factoryQueueRanks = sqliteTable(
	"factory_queue_ranks",
	{
		/** Two boards can show one task, so each factory keeps its own place for it. */
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		taskId: text("task_id")
			.$type<TaskId>()
			.notNull()
			.references(() => tasks.id),
		assignedSeq: integer("assigned_seq").notNull(),
		rank: real("rank").notNull(),
		/** A person moved the task or retried it, so the curator orders around it. False for a place the curator gave it. */
		byOwner: integer("by_owner", { mode: "boolean" }).notNull().default(true),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.taskId] })],
);

/** A person took the task out of its factory while this was its newest factory run. A failed run with a row no longer blocks the task, so assigning it again queues it. */
export const factoryTakeOuts = sqliteTable("factory_take_outs", {
	runId: text("run_id")
		.$type<RunId>()
		.primaryKey()
		.references(() => runs.id),
	at: text("at").notNull(),
});

/** The factory's curator: the agent that sizes, orders, and holds its eligible tasks. No row means the curator is off. Deleting the agent turns it off. */
export const factoryCurators = sqliteTable("factory_curators", {
	factoryId: text("factory_id")
		.$type<FactoryId>()
		.primaryKey()
		.references(() => factories.id, { onDelete: "cascade" }),
	agentId: text("agent_id")
		.$type<AgentId>()
		.notNull()
		.references(() => agents.id, { onDelete: "cascade" }),
	everyMinutes: integer("every_minutes").notNull(),
});

/** One wake of a curator that found something to look at. Only one pass of a factory is `running` at a time. */
export const curatorPasses = sqliteTable("curator_passes", {
	id: text("id").$type<CuratorPassId>().primaryKey(),
	factoryId: text("factory_id")
		.$type<FactoryId>()
		.notNull()
		.references(() => factories.id, { onDelete: "cascade" }),
	agentId: text("agent_id").$type<AgentId>().notNull(),
	startedAt: text("started_at").notNull(),
	endedAt: text("ended_at"),
	state: text("state").$type<CuratorPassState>().notNull(),
	failure: text("failure"),
	/** The eligible tasks' ids and words when the pass started. A wake whose tasks match the last finished pass's is skipped. */
	fingerprint: text("fingerprint").notNull(),
	/** Estimated cost and token use reported by the runtime for this pass. */
	costUsd: real("cost_usd"),
	inputTokens: integer("input_tokens"),
	outputTokens: integer("output_tokens"),
	cacheReadTokens: integer("cache_read_tokens"),
	cacheCreationTokens: integer("cache_creation_tokens"),
	/** The model actually used for this curator pass, as reported by the runtime. */
	model: text("model"),
});

/** The size the curator gave a task in one factory, and why. */
export const factoryTaskSizes = sqliteTable(
	"factory_task_sizes",
	{
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		taskId: text("task_id")
			.$type<TaskId>()
			.notNull()
			.references(() => tasks.id),
		size: text("size").$type<TaskSize>().notNull(),
		reason: text("reason").notNull(),
		at: text("at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.taskId] })],
);

/**
 * The curator held the task out of the factory's queue. With `releasedAt` set the owner released it, and the curator
 * never holds it again until the owner hands it back, which deletes the row.
 */
export const factoryHolds = sqliteTable(
	"factory_holds",
	{
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		taskId: text("task_id")
			.$type<TaskId>()
			.notNull()
			.references(() => tasks.id),
		reason: text("reason").notNull(),
		heldAt: text("held_at").notNull(),
		releasedAt: text("released_at"),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.taskId] })],
);

/** The playbook chosen for a task in one factory, by the owner (`byOwner: true`) or the curator (`byOwner: false`). */
export const factoryTaskPlaybooks = sqliteTable(
	"factory_task_playbooks",
	{
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		taskId: text("task_id")
			.$type<TaskId>()
			.notNull()
			.references(() => tasks.id),
		playbookId: text("playbook_id")
			.$type<PlaybookId>()
			.notNull()
			.references(() => playbooks.id, { onDelete: "cascade" }),
		byOwner: integer("by_owner", { mode: "boolean" }).notNull(),
		reason: text("reason"),
		at: text("at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.taskId] })],
);

/** Every curator decision and owner override, kept so the ledger shows what changed and why after later passes change it again. */
export const factoryLedger = sqliteTable("factory_ledger", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	factoryId: text("factory_id")
		.$type<FactoryId>()
		.notNull()
		.references(() => factories.id, { onDelete: "cascade" }),
	at: text("at").notNull(),
	/** The curator agent, kept by name too so the entry reads the same after the agent is deleted. Null for the owner. */
	agentId: text("agent_id").$type<AgentId>(),
	agentName: text("agent_name"),
	taskId: text("task_id")
		.$type<TaskId>()
		.references(() => tasks.id),
	change: text("change", { mode: "json" }).$type<LedgerChange>().notNull(),
});

/** A task the owner started through the companion. Counts as the owner's own act, so it is eligible in this factory without the ready label. */
export const factoryCompanionStarts = sqliteTable(
	"factory_companion_starts",
	{
		factoryId: text("factory_id")
			.$type<FactoryId>()
			.notNull()
			.references(() => factories.id, { onDelete: "cascade" }),
		taskId: text("task_id")
			.$type<TaskId>()
			.notNull()
			.references(() => tasks.id),
		at: text("at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.factoryId, t.taskId] })],
);
