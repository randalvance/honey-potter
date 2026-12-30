import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { Database, Reader, Tx } from "../../db.ts";
import type { ServerEventType } from "../../events.ts";
import { ApiError, notFound } from "../../http.ts";
import { events as eventRows } from "../../schema.ts";
import type { AgentId, AgentSummary } from "../agents/model.ts";
import { agents as agentRows } from "../agents/schema.ts";
import type { Agents } from "../agents/store.ts";
import type { BoardId, BoardTask, TaskId } from "../boards/model.ts";
import {
	boards as boardRows,
	taskEvents,
	tasks as taskRows,
} from "../boards/schema.ts";
import type { Boards } from "../boards/store.ts";
import {
	applyTrustProfile,
	type LevelTable,
	type TrustProfile,
} from "../permissions/model.ts";
import type { PermissionsStore } from "../permissions/store.ts";
import {
	bugFixPlaybook,
	type Playbook,
	type PlaybookId,
} from "../playbooks/model.ts";
import { allPlaybooks, playbookOf } from "../playbooks/store.ts";
import type { ProjectId, RepoRef } from "../projects/model.ts";
import { repoKey, sameRepoKey } from "../projects/model.ts";
import type { Projects } from "../projects/store.ts";
import type { PullRequests } from "../pull-requests/store.ts";
import type { QuestionsStore } from "../questions/store.ts";
import type { Run, RunId, TaskRun, Usage } from "../runs/model.ts";
import type { RuntimeAdapter } from "../runs/runtime.ts";
import { runs as runRows, runSteps as runStepRows } from "../runs/schema.ts";
import type { Runs } from "../runs/store.ts";
import { resolveSessionModels } from "../settings/model.ts";
import type { Settings } from "../settings/store.ts";
import {
	type StepId,
	stepOf,
	type Workflow,
	type WorkflowId,
} from "../workflows/model.ts";
import { allWorkflows, workflowOf } from "../workflows/store.ts";
import {
	type CuratedTask,
	curatorBrief,
	curatorGate,
	curatorSystemPrompt,
	curatorTools,
	type Decisions,
	fingerprint,
	noDecisions,
	ownerKept,
	planOrder,
} from "./curator.ts";
import {
	type AllFactoriesLimit,
	type AllFactoriesLimitChange,
	type AskingAgent,
	type Curator,
	CuratorPassId,
	choosePlaybookByRule,
	type DailyBudget,
	type DailyBudgetChange,
	defaultAllFactoriesRunLimit,
	defaultPlaybookRules,
	defaultRunLimit,
	type Factory,
	type FactoryChange,
	type FactoryDetail,
	FactoryId,
	type FactoryInbox,
	type FactoryState,
	type FactorySummary,
	type FactoryTask,
	type FactoryTaskState,
	type InboxFactoryTask,
	type LedgerChange,
	type LedgerEntry,
	type LedgerTask,
	localDay,
	type NewFactory,
	type PauseChange,
	type QueueMove,
	type SizeNote,
	type StartTaskInput,
	type StartTaskResult,
	type TaskPlaybook,
	type TaskPlaybookOverride,
	taskBrief,
} from "./model.ts";
import { type FinishReport, finishReport } from "./report.ts";
import {
	curatorPasses,
	factories,
	factoryCompanionStarts,
	factoryCurators,
	factoryHolds,
	factoryLedger,
	factoryQueueRanks,
	factoryRetries,
	factorySettings,
	factoryStepAgents,
	factoryTakeOuts,
	factoryTaskPlaybooks,
	factoryTaskSizes,
} from "./schema.ts";
import { stepAgent } from "./staff.ts";

/** Every method that misses a factory throws `not_found`. */
export interface Factories {
	/** In the order they were made. `paused` is Pause all. `budget` is the daily spend limit across all factories. */
	list(): {
		factories: FactorySummary[];
		limit: AllFactoriesLimit;
		paused: boolean;
		budget: DailyBudget;
	};
	get(id: FactoryId): FactoryDetail;
	/** Makes the board's factory, off and at the default run limit. A board has one factory at most, so a second is a `conflict`. */
	create(input: NewFactory): Factory;
	/** Turning a factory off starts nothing new and lets its live runs finish. */
	update(id: FactoryId, change: FactoryChange): Factory;
	setLimit(change: AllFactoriesLimitChange): AllFactoriesLimit;
	/** Pause all. While it is set no factory starts a run, live runs carry on to the end, and every queue keeps its order. */
	setPaused(change: PauseChange): { paused: boolean };
	/** Sets the daily budget across all factories in USD, or turns it off with null. Clears any same-day override. */
	setBudget(change: DailyBudgetChange): DailyBudget;
	/** Lifts the daily budget pause until local midnight. Conflicts if the daily budget has not been reached. */
	keepGoingToday(): DailyBudget;
	/**
	 * Puts a blocked task first in the queue. It does not start a run: pickup does, when a slot is free. A task that
	 * is not blocked, or that pickup could not take because it is not assigned, open, and ready, is a `conflict`.
	 */
	retry(id: FactoryId, taskId: TaskId): FactoryDetail;
	/** Moves a queued task to another place in the queue. Only the moved task's place is stored. A task that is not queued is a `conflict`. */
	move(id: FactoryId, taskId: TaskId, move: QueueMove): FactoryDetail;
	/**
	 * Takes a task out of the factory until a person assigns it again: unassigns it, and stops its live run. A run it
	 * stops, or a blocked run, no longer blocks the task. A finished task is a `conflict`.
	 */
	takeOut(id: FactoryId, taskId: TaskId): FactoryDetail;
	/** Puts a task the curator held back in the queue. The curator never holds it again until the owner hands it back. A task that is not held is a `conflict`. */
	release(id: FactoryId, taskId: TaskId): FactoryDetail;
	/**
	 * Lets the curator place and hold a task again that the owner placed or released. The task keeps its place until
	 * the curator's next pass. A task the owner kept neither way is a `conflict`.
	 */
	handBack(id: FactoryId, taskId: TaskId): FactoryDetail;
	/**
	 * Sets an owner playbook override for one task in this factory, or clears an owner override when `playbookId` is
	 * null so label rules or the curator decide again.
	 */
	setTaskPlaybook(
		id: FactoryId,
		taskId: TaskId,
		input: TaskPlaybookOverride,
	): FactoryDetail;
	/**
	 * Starts a task on this factory as the owner's own act (so it does not need the ready label): assigns it if
	 * needed, sets its playbook with a reason unless the owner already overrode it, places it at the front of the
	 * queue, and claims through the same path pickup uses so limits and the daily budget apply.
	 */
	startTask(
		id: FactoryId,
		taskId: TaskId,
		input: StartTaskInput,
	): StartTaskResult;
	/** What the Inbox lists from every factory. */
	inbox(): FactoryInbox;
	/**
	 * A finish report for each of the task's factory runs that ended, from any factory, newest first. A task Honeypot
	 * does not have is `not_found`.
	 */
	reports(id: FactoryId, taskId: TaskId): FinishReport[];
	/** What happened in the factory, newest first. */
	ledger(id: FactoryId): LedgerEntry[];
	/**
	 * Starts pickup: once now, after every event that can change what it would start, and on a slow timer. The
	 * server calls it once, after `runs.recover()`, so pickup never sees a run that a previous process left. It also
	 * starts the timed sync, which syncs each board whose factory is on once a sync period has passed since its last sync.
	 */
	start(): void;
	/** Stops pickup. Every call returns the first call's promise. */
	close(): Promise<void>;
}

/** The events after which pickup looks again. */
const pickupAfter: ReadonlySet<ServerEventType> = new Set([
	"factory.changed",
	"run.changed",
	"task.assigned",
	"tasks.synced",
	"board.changed",
	"project.changed",
]);

const pickupEveryMs = 60_000;

/** How often the curator timer looks for a factory whose curator is due. */
const curatorTickMs = 60_000;

export const defaultCuratorPassMs = 5 * 60_000;

/** How long past its limit a running pass waits before another wake takes it for a stopped process's. */
const staleGraceMs = 60_000;

const stalePass = "Honeypot stopped during the pass";

export const defaultSyncEveryMs = 10 * 60_000;

/** How many entries a ledger shows, and how many finished tasks the Inbox lists. */
const ledgerLength = 50;
const inboxFinished = 20;

/** Below every assignment's id, so a retry with no stored place still sorts first, oldest first. */
const retriedBefore = 1e13;

type FactoryRow = typeof factories.$inferSelect;

const rowid = sql`rowid`;

export function createFactories(deps: {
	readonly db: Database;
	readonly boards: Boards;
	readonly projects: Projects;
	readonly runs: Runs;
	readonly permissions: PermissionsStore;
	readonly questions: QuestionsStore;
	readonly pullRequests: PullRequests;
	readonly agents: Agents;
	readonly runtime: RuntimeAdapter;
	readonly settings: Settings;
	/** Each curator pass gets an empty folder of its own under `<workspaceDir>/curators`. */
	readonly workspaceDir: string;
	/** The sync period of the timed sync. */
	readonly syncEveryMs?: number;
	/** How long a curator pass may run before it fails. */
	readonly curatorPassMs?: number;
	readonly now?: () => Date;
}): Factories {
	const {
		db,
		boards,
		projects,
		runs,
		permissions,
		questions,
		pullRequests,
		agents,
		runtime,
		settings,
	} = deps;
	const syncEveryMs = deps.syncEveryMs ?? defaultSyncEveryMs;
	const curatorPassMs = deps.curatorPassMs ?? defaultCuratorPassMs;
	const now = deps.now ?? (() => new Date());
	/** The passes this process runs, by factory, so a factory never has two at once here. */
	const passing = new Map<
		FactoryId,
		{ controller: AbortController; done: Promise<void> }
	>();
	/** When this process last woke each factory's curator, so a wake that found nothing new waits for the next period. */
	const woken = new Map<FactoryId, number>();
	/** Factories woken while their pass ran here, mapped to whether the wake bypasses the fingerprint check. */
	const wakeAgain = new Map<FactoryId, boolean>();
	let curatorTimer: NodeJS.Timeout | undefined;
	let midnightTimer: NodeJS.Timeout | undefined;
	let wakeScheduled = false;
	let started = false;
	let closing: Promise<void> | undefined;
	let stopListening: (() => void) | undefined;
	let timer: NodeJS.Timeout | undefined;
	let syncTimer: NodeJS.Timeout | undefined;
	let scheduled = false;
	/** When this process last started a timed sync of each board, so a sync that writes nothing is not asked again at once. */
	const syncTried = new Map<BoardId, number>();

	const liveEverywhere = (read: Reader): number =>
		[...liveRuns(read).values()].reduce((a, b) => a + b, 0);

	const allLimit = (read: Reader): number =>
		read.select().from(factorySettings).get()?.runLimit ??
		defaultAllFactoriesRunLimit;

	const isPaused = (read: Reader): boolean =>
		read.select().from(factorySettings).get()?.paused ?? false;

	const budgetOf = (read: Reader): DailyBudget => {
		const day = localDay(now());
		const settings = read.select().from(factorySettings).get();
		const stepSpend =
			read
				.select({
					total: sql<number>`coalesce(sum(${runStepRows.costUsd}), 0)`,
				})
				.from(runStepRows)
				.where(
					and(
						isNotNull(runStepRows.costUsd),
						gte(runStepRows.usageAt, day.startIso),
						lt(runStepRows.usageAt, day.nextStartIso),
					),
				)
				.get()?.total ?? 0;
		const passAt = sql`coalesce(${curatorPasses.endedAt}, ${curatorPasses.startedAt})`;
		const curatorSpend =
			read
				.select({
					total: sql<number>`coalesce(sum(${curatorPasses.costUsd}), 0)`,
				})
				.from(curatorPasses)
				.where(
					and(
						isNotNull(curatorPasses.costUsd),
						sql`${passAt} >= ${day.startIso}`,
						sql`${passAt} < ${day.nextStartIso}`,
					),
				)
				.get()?.total ?? 0;
		const spentUsd = Math.round((stepSpend + curatorSpend) * 1e6) / 1e6;
		const limitUsd = settings?.dailyBudgetUsd ?? undefined;
		const reached = limitUsd !== undefined && spentUsd >= limitUsd;
		const keepGoingToday = settings?.budgetOverrideDay === day.key;
		return {
			...(limitUsd === undefined ? {} : { limitUsd }),
			spentUsd,
			reached,
			keepGoingToday,
			paused: reached && !keepGoingToday,
			day: day.key,
			resetsAt: day.nextStartIso,
		};
	};

	/** `running` and `waiting` factory runs, by factory. A run counts while it waits on the owner. */
	const liveRuns = (read: Reader): Map<FactoryId, number> => {
		const live = new Map<FactoryId, number>();
		for (const row of read
			.select({ factoryId: runRows.factoryId })
			.from(runRows)
			.where(and(eq(runRows.state, "running"), isNotNull(runRows.factoryId)))
			.all()) {
			if (row.factoryId === null) continue;
			live.set(row.factoryId, (live.get(row.factoryId) ?? 0) + 1);
		}
		return live;
	};

	/**
	 * The newest factory run of each task, whichever factory started it, and the rowid of its retry if a person retried
	 * it, newest run first. Row order says which run is newest, because a clock can step back. A failed run that a person
	 * took the task out after is no run at all: the task starts over when it is assigned again.
	 */
	const newestRuns = (
		read: Reader,
		taskIds: readonly TaskId[],
	): Map<TaskId, { run: Run; retried?: number }> => {
		const newest = new Map<TaskId, { run: Run; retried?: number }>();
		if (taskIds.length === 0) return newest;
		const rows = read
			.select({
				id: runRows.id,
				taskId: runRows.taskId,
				retried: sql<number | null>`${factoryRetries}.rowid`,
				takenOutAt: factoryTakeOuts.at,
			})
			.from(runRows)
			.leftJoin(factoryRetries, eq(factoryRetries.runId, runRows.id))
			.leftJoin(factoryTakeOuts, eq(factoryTakeOuts.runId, runRows.id))
			.where(inArray(runRows.taskId, [...taskIds]))
			.orderBy(desc(sql`${runRows}.rowid`))
			.all();
		const seen = new Set<TaskId>();
		for (const row of rows) {
			if (row.taskId === null || seen.has(row.taskId)) continue;
			seen.add(row.taskId);
			const run = runs.get(row.id);
			if (row.takenOutAt !== null && run.state.kind === "failed") continue;
			newest.set(row.taskId, {
				run,
				...(row.retried === null ? {} : { retried: row.retried }),
			});
		}
		return newest;
	};

	/** The place a person moved each task to, or Retry put it, for the assignment it was stored with. */
	const queueRanks = (
		read: Reader,
		factoryId: FactoryId,
	): Map<TaskId, { assignedSeq: number; rank: number; byOwner: boolean }> =>
		new Map(
			read
				.select()
				.from(factoryQueueRanks)
				.where(eq(factoryQueueRanks.factoryId, factoryId))
				.all()
				.map((row) => [row.taskId, row]),
		);

	const holdsOf = (read: Reader, factoryId: FactoryId) =>
		new Map(
			read
				.select()
				.from(factoryHolds)
				.where(eq(factoryHolds.factoryId, factoryId))
				.all()
				.map((row) => [row.taskId, row]),
		);

	const sizesOf = (read: Reader, factoryId: FactoryId) =>
		new Map(
			read
				.select()
				.from(factoryTaskSizes)
				.where(eq(factoryTaskSizes.factoryId, factoryId))
				.all()
				.map((row): [TaskId, SizeNote] => [
					row.taskId,
					{ size: row.size, reason: row.reason, at: row.at },
				]),
		);

	const taskPlaybooksOf = (read: Reader, factoryId: FactoryId) =>
		new Map(
			read
				.select()
				.from(factoryTaskPlaybooks)
				.where(eq(factoryTaskPlaybooks.factoryId, factoryId))
				.all()
				.map((row) => [row.taskId, row]),
		);

	const companionStartsOf = (read: Reader, factoryId: FactoryId): Set<TaskId> =>
		new Set(
			read
				.select({ taskId: factoryCompanionStarts.taskId })
				.from(factoryCompanionStarts)
				.where(eq(factoryCompanionStarts.factoryId, factoryId))
				.all()
				.map((row) => row.taskId),
		);

	/** When a person last assigned each task, as the seq of its activity entry. */
	const assignedOrder = (
		read: Reader,
		taskIds: readonly TaskId[],
	): Map<TaskId, number> =>
		new Map(
			taskIds.length === 0
				? []
				: read
						.select({
							taskId: taskEvents.taskId,
							at: sql<number>`max(${taskEvents.id})`,
						})
						.from(taskEvents)
						.where(
							and(
								inArray(taskEvents.taskId, [...taskIds]),
								eq(taskEvents.kind, "assigned"),
							),
						)
						.groupBy(taskEvents.taskId)
						.all()
						.map((row) => [row.taskId, row.at]),
		);

	const defaultPlaybookOf = (read: Reader, id: PlaybookId): Playbook => {
		try {
			return playbookOf(read, id);
		} catch (error) {
			if (error instanceof ApiError && error.status === 404) {
				return bugFixPlaybook;
			}
			throw error;
		}
	};

	const toFactory = (
		read: Reader,
		row: FactoryRow,
		boardName: string,
	): Factory => {
		const defaultPlaybook = defaultPlaybookOf(read, row.defaultPlaybookId);
		return {
			id: row.id,
			board: { id: row.boardId, name: boardName },
			on: row.on,
			runLimit: row.runLimit,
			createdAt: row.createdAt,
			workflow: workflowOf(read, defaultPlaybook.workflow),
			defaultPlaybookId: defaultPlaybook.id,
			playbookRules: row.playbookRules ?? [...defaultPlaybookRules],
			fixRounds: row.fixRounds,
			trustProfile: row.trustProfile,
			stepAgents: Object.fromEntries(
				read
					.select({
						stepId: factoryStepAgents.stepId,
						id: agentRows.id,
						name: agentRows.name,
					})
					.from(factoryStepAgents)
					.innerJoin(agentRows, eq(agentRows.id, factoryStepAgents.agentId))
					.where(eq(factoryStepAgents.factoryId, row.id))
					.all()
					.map(({ stepId, id, name }): [StepId, AgentSummary] => [
						stepId,
						{ id, name },
					]),
			),
			...curatorOf(read, row.id),
		};
	};

	const curatorOf = (
		read: Reader,
		factoryId: FactoryId,
	): { curator?: Curator } => {
		const row = read
			.select({
				id: agentRows.id,
				name: agentRows.name,
				everyMinutes: factoryCurators.everyMinutes,
			})
			.from(factoryCurators)
			.innerJoin(agentRows, eq(agentRows.id, factoryCurators.agentId))
			.where(eq(factoryCurators.factoryId, factoryId))
			.get();
		if (row === undefined) return {};
		const last = read
			.select()
			.from(curatorPasses)
			.where(eq(curatorPasses.factoryId, factoryId))
			.orderBy(desc(rowid))
			.limit(1)
			.get();
		return {
			curator: {
				agent: { id: row.id, name: row.name },
				everyMinutes: row.everyMinutes,
				...(last === undefined
					? {}
					: {
							lastPass: {
								id: last.id,
								state: last.state,
								startedAt: last.startedAt,
								...(last.endedAt === null ? {} : { endedAt: last.endedAt }),
								...(last.failure === null ? {} : { failure: last.failure }),
								...(last.model === null ? {} : { model: last.model }),
							},
						}),
			},
		};
	};

	/**
	 * The one place that says what a factory would start and what it shows for each task. Pickup and every read of a
	 * factory call it. Inside a commit it reads that commit's transaction, because every store shares one connection.
	 */
	const detail = (read: Reader, row: FactoryRow): FactoryDetail =>
		build(read, row).detail;

	/** `detail`, with each queued task's place on the queue's scale and the id of each task's newest assignment. */
	const build = (
		read: Reader,
		row: FactoryRow,
	): {
		detail: FactoryDetail;
		keys: Map<TaskId, number>;
		assigned: Map<TaskId, number>;
	} => {
		const { board, tasks } = boards.get(row.boardId);
		const companionStarts = companionStartsOf(read, row.id);
		const eligible = (task: BoardTask) =>
			task.agent !== undefined &&
			task.issue.state === "open" &&
			(task.status === "ready" || companionStarts.has(task.id));
		const ids = tasks.map((task) => task.id);
		const newest = newestRuns(read, ids);
		const assigned = assignedOrder(read, ids);
		const ranks = queueRanks(read, row.id);
		const holds = holdsOf(read, row.id);
		const sizes = sizesOf(read, row.id);
		const keys = new Map<TaskId, number>();
		const keyOf = (taskId: TaskId, retried?: number): number => {
			const seq = assigned.get(taskId);
			const moved = ranks.get(taskId);
			if (moved !== undefined && moved.assignedSeq === seq) return moved.rank;
			if (retried !== undefined) return retried - retriedBefore;
			return seq ?? Number.MAX_SAFE_INTEGER;
		};
		/** A person moved it or retried it for this assignment, so the curator orders around it. */
		const placedByOwner = (taskId: TaskId, retried?: number): boolean => {
			const moved = ranks.get(taskId);
			if (moved !== undefined && moved.assignedSeq === assigned.get(taskId)) {
				return moved.byOwner;
			}
			return retried !== undefined;
		};
		const factory = toFactory(read, row, board.name);
		const playbooksById = new Map(
			allPlaybooks(read).map((playbook) => [playbook.id, playbook]),
		);
		const storedPlaybooks = taskPlaybooksOf(read, row.id);
		const resolvePlaybook = (task: BoardTask): TaskPlaybook => {
			const stored = storedPlaybooks.get(task.id);
			if (stored !== undefined) {
				const matched = playbooksById.get(stored.playbookId);
				if (matched !== undefined) {
					return {
						id: matched.id,
						name: matched.name,
						workflowId: matched.workflow,
						source: stored.byOwner ? "owner" : "curator",
						...(stored.reason === null ? {} : { reason: stored.reason }),
						at: stored.at,
					};
				}
			}
			return choosePlaybookByRule(
				task.labels,
				factory.playbookRules,
				factory.defaultPlaybookId,
				playbooksById,
			);
		};
		const held: FactoryTask[] = [];
		/** A task pickup could take: queued, or held when the curator held it and the owner has not released it. */
		const wouldQueue = (task: BoardTask, run?: Run, retried?: number) => {
			const hold = holds.get(task.id);
			const size = sizes.get(task.id);
			const base = {
				task,
				playbook: resolvePlaybook(task),
				...(run === undefined ? {} : { run }),
				...(size === undefined ? {} : { size }),
			};
			keys.set(task.id, keyOf(task.id, retried));
			if (hold !== undefined && hold.releasedAt === null) {
				held.push({
					state: "held",
					...base,
					hold: { reason: hold.reason, at: hold.heldAt },
				});
				return;
			}
			queue.push({
				state: "queued",
				...base,
				...(placedByOwner(task.id, retried) ? { ownerPlaced: true } : {}),
				...(hold === undefined ? {} : { ownerReleased: true }),
			});
		};
		const pulls = pullRequests.of(
			read,
			[...newest.values()].flatMap(({ run }) =>
				run.state.kind === "succeeded" ? [run.id] : [],
			),
		);
		const queue: FactoryTask[] = [];
		const rest: FactoryTask[] = [];
		const readyWithoutAgent: BoardTask[] = [];
		for (const task of tasks) {
			const found = newest.get(task.id);
			if (found === undefined) {
				if (eligible(task)) {
					wouldQueue(task);
				} else if (
					task.agent === undefined &&
					task.issue.state === "open" &&
					task.status === "ready"
				) {
					readyWithoutAgent.push(task);
				}
				continue;
			}
			const { run, retried } = found;
			const size = sizes.get(task.id);
			const common = {
				playbook: resolvePlaybook(task),
				...(size === undefined ? {} : { size }),
			};
			switch (run.state.kind) {
				case "running":
					rest.push({ state: "in_flight", task, run, ...common });
					break;
				case "waiting":
					rest.push({ state: "waiting", task, run, ...common });
					break;
				case "succeeded":
					rest.push({
						state: "finished",
						task,
						run,
						pullRequest: pulls.get(run.id) ?? { state: "opening" },
						...common,
					});
					break;
				case "failed":
					if (retried !== undefined && eligible(task)) {
						wouldQueue(task, run, retried);
					} else {
						rest.push({ state: "blocked", task, run, ...common });
					}
					break;
			}
		}
		const keyFor = (entry: FactoryTask) =>
			keys.get(entry.task.id) ?? Number.MAX_SAFE_INTEGER;
		const byKey = (a: FactoryTask, b: FactoryTask) =>
			keyFor(a) - keyFor(b) || a.task.issue.number - b.task.issue.number;
		queue.sort(byKey);
		held.sort(byKey);
		const age = new Map([...newest.keys()].map((id, index) => [id, index]));
		rest.sort((a, b) => (age.get(a.task.id) ?? 0) - (age.get(b.task.id) ?? 0));
		const ordered = [...queue, ...held, ...rest];
		const counts: Record<FactoryTaskState, number> = {
			queued: 0,
			held: 0,
			in_flight: 0,
			waiting: 0,
			blocked: 0,
			finished: 0,
		};
		for (const entry of ordered) counts[entry.state]++;
		const live = liveRuns(read).get(row.id) ?? 0;
		const state: FactoryState = !row.on
			? "off"
			: isPaused(read)
				? "paused"
				: budgetOf(read).paused
					? "budget_reached"
					: counts.queued > 0 &&
							(live >= row.runLimit || liveEverywhere(read) >= allLimit(read))
						? "at_limit"
						: live > 0
							? "running"
							: "idle";
		const attention =
			ordered.find((entry) => entry.state === "waiting") ??
			ordered.find((entry) => entry.state === "blocked");
		const workflowsById = new Map(
			allWorkflows(read).map((workflow) => [workflow.id, workflow]),
		);
		return {
			detail: {
				...factory,
				state,
				live,
				counts,
				...(attention === undefined ? {} : { attention }),
				tasks: ordered,
				readyWithoutAgent,
				asking: askingAgents(
					ordered.flatMap((entry) => {
						const assignee =
							entry.state === "queued" || entry.state === "held"
								? entry.task.agent
								: entry.state === "in_flight" || entry.state === "waiting"
									? entry.run.agent
									: undefined;
						if (assignee === undefined) return [];
						const taskWorkflow =
							workflowsById.get(
								entry.run?.workflow?.id ?? entry.playbook.workflowId,
							) ?? factory.workflow;
						// Every agent that will staff a step of the task: the assignee, and the agent the factory names for each factory-staffed step of its workflow.
						return [
							assignee,
							...taskWorkflow.steps.flatMap((step) => {
								if (step.staff !== "factory") return [];
								const agent = factory.stepAgents[step.id];
								return agent === undefined ? [] : [agent];
							}),
						].map((agent) => ({ agent, projectId: entry.task.projectId }));
					}),
					permissions,
					factory.trustProfile,
				),
			},
			keys,
			assigned,
		};
	};

	const requireFactory = (read: Reader, id: FactoryId): FactoryRow => {
		const row = read.select().from(factories).where(eq(factories.id, id)).get();
		if (!row) throw new ApiError(notFound("factory").error);
		return row;
	};

	const getDetail = (id: FactoryId) =>
		detail(db.read, requireFactory(db.read, id));

	/** The repo a task's run works in. A project that has the issue's GitHub repo both as itself and as a local repo's origin uses the GitHub repo. */
	const repoFor = (
		projectId: ProjectId,
		task: BoardTask,
	): RepoRef | undefined => {
		const issueRepo = repoKey({
			kind: "github",
			owner: task.issue.repo.owner,
			name: task.issue.repo.name,
			defaultBranch: "",
		});
		const repos = projects.get(projectId).repos;
		return (
			repos.find(
				(repo) =>
					repo.kind === "github" && sameRepoKey(repoKey(repo), issueRepo),
			) ??
			repos.find(
				(repo) =>
					repo.kind === "local" &&
					repo.origin?.kind === "github" &&
					repo.origin.repo.toLowerCase() === issueRepo.toLowerCase(),
			)
		);
	};

	/** Reads every factory that is on and returns the runs to start, in the transaction the runs are claimed in. */
	const pick = (read: Reader): TaskRun[] => {
		const picked: TaskRun[] = [];
		if (isPaused(read) || budgetOf(read).paused) return picked;
		const claimed = new Set<TaskId>();
		const live = liveRuns(read);
		let everywhere = liveEverywhere(read);
		const limit = allLimit(read);
		const on = read
			.select()
			.from(factories)
			.where(eq(factories.on, true))
			.orderBy(asc(rowid))
			.all();
		for (const row of on) {
			let mine = live.get(row.id) ?? 0;
			for (const entry of detail(read, row).tasks) {
				if (entry.state !== "queued") break;
				if (mine >= row.runLimit || everywhere >= limit) break;
				const { task } = entry;
				const repo = repoFor(task.projectId, task);
				if (task.agent === undefined || repo === undefined) continue;
				if (claimed.has(task.id)) continue;
				claimed.add(task.id);
				const playbook = playbookOf(read, entry.playbook.id);
				const workflow = workflowOf(read, playbook.workflow);
				// A retried run carries on at the step the blocked run was at only when the workflow and playbook still match.
				// Runs from before playbooks existed implicitly ran Bug fix.
				const samePlaybook =
					(entry.run?.playbook?.id ?? bugFixPlaybook.id) === playbook.id;
				const last =
					entry.run?.workflow?.id === workflow.id && samePlaybook
						? entry.run.workflow.steps.at(-1)
						: undefined;
				const carried =
					last !== undefined &&
					workflow.steps.some((step) => step.id === last.step)
						? last
						: undefined;
				const step = stepOf(workflow, carried?.step ?? workflow.entry);
				picked.push({
					taskId: task.id,
					factoryId: row.id,
					projectId: task.projectId,
					repo,
					agent: task.agent,
					brief: taskBrief(task),
					workflowId: workflow.id,
					playbook: {
						id: playbook.id,
						name: playbook.name,
						briefs: playbook.briefs,
					},
					first: {
						step: step.id,
						agent: stepAgent(read, row.id, step, task.agent),
						...(carried?.base === undefined ? {} : { base: carried.base }),
					},
					...(carried === undefined || entry.run === undefined
						? {}
						: { resumedFrom: entry.run.id }),
				});
				mine++;
				everywhere++;
			}
		}
		return picked;
	};

	const pickup = () => {
		if (!started || closing !== undefined) return;
		try {
			runs.startEach(pick);
		} catch (error) {
			console.error("pickup failed", error);
		}
	};

	const schedule = () => {
		if (scheduled) return;
		scheduled = true;
		setImmediate(() => {
			scheduled = false;
			pickup();
		});
	};

	return {
		list() {
			const rows = db.read.select().from(factories).orderBy(asc(rowid)).all();
			return {
				factories: rows.map((row) => {
					const {
						tasks: _tasks,
						readyWithoutAgent: _ready,
						asking: _asking,
						...summary
					} = detail(db.read, row);
					return summary;
				}),
				limit: allLimitOf(),
				paused: isPaused(db.read),
				budget: budgetOf(db.read),
			};
		},

		get: getDetail,

		create(input) {
			const id = FactoryId.parse(randomUUID());
			db.commit((tx) => {
				const board = tx
					.select({ id: boardRows.id })
					.from(boardRows)
					.where(eq(boardRows.id, input.boardId))
					.get();
				if (!board) throw new ApiError(notFound("board").error);
				const existing = tx
					.select({ id: factories.id })
					.from(factories)
					.where(eq(factories.boardId, input.boardId))
					.get();
				if (existing) {
					throw new ApiError({
						code: "conflict",
						message: "this board already has a factory",
					});
				}
				tx.insert(factories)
					.values({
						id,
						boardId: input.boardId,
						on: false,
						runLimit: defaultRunLimit,
						createdAt: new Date().toISOString(),
					})
					.run();
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			return factoryOf(id);
		},

		update(id, change) {
			let curatorChanged = false;
			db.commit((tx) => {
				const row = requireFactory(tx, id);
				if (change.defaultPlaybookId !== undefined) {
					playbookOf(tx, change.defaultPlaybookId);
				}
				let nextPlaybookRules = row.playbookRules;
				let rulesChanged = false;
				if (change.playbookRules !== undefined) {
					const seen = new Set<string>();
					const issues: { path: string; message: string }[] = [];
					change.playbookRules.forEach((rule, index) => {
						const folded = rule.label.trim().toLowerCase();
						if (seen.has(folded)) {
							issues.push({
								path: `playbookRules.${index}.label`,
								message: `duplicate label rule for ${rule.label}`,
							});
						}
						seen.add(folded);
					});
					if (issues.length > 0) {
						throw new ApiError({
							code: "invalid_request",
							message: "duplicate label rules",
							issues,
						});
					}
					for (const rule of change.playbookRules) {
						playbookOf(tx, rule.playbookId);
					}
					const beforeRules = row.playbookRules ?? [...defaultPlaybookRules];
					if (
						JSON.stringify(beforeRules) !== JSON.stringify(change.playbookRules)
					) {
						rulesChanged = true;
						nextPlaybookRules = [...change.playbookRules];
					}
				}
				const next = {
					on: change.on ?? row.on,
					runLimit: change.runLimit ?? row.runLimit,
					fixRounds: change.fixRounds ?? row.fixRounds,
					trustProfile: change.trustProfile ?? row.trustProfile,
					defaultPlaybookId: change.defaultPlaybookId ?? row.defaultPlaybookId,
					playbookRules: nextPlaybookRules,
				};
				const workflows = allWorkflows(tx);
				let staffed = false;
				for (const [stepId, agentId] of Object.entries(
					change.stepAgents ?? {},
				) as [StepId, AgentId | null][]) {
					const matchingSteps = workflows.flatMap((workflow) =>
						workflow.steps.filter((candidate) => candidate.id === stepId),
					);
					if (
						matchingSteps.length === 0 ||
						!matchingSteps.some((step) => step.staff === "factory")
					) {
						const message = `the factory names no agent for the step ${stepId}: ${matchingSteps.length === 0 ? "the workflow has no such step" : "the task's assignee staffs it"}`;
						throw new ApiError({
							code: "invalid_request",
							message,
							issues: [{ path: `stepAgents.${stepId}`, message }],
						});
					}
					const before = tx
						.select({ agentId: factoryStepAgents.agentId })
						.from(factoryStepAgents)
						.where(
							and(
								eq(factoryStepAgents.factoryId, id),
								eq(factoryStepAgents.stepId, stepId),
							),
						)
						.get()?.agentId;
					if ((before ?? null) === agentId) continue;
					staffed = true;
					if (agentId === null) {
						tx.delete(factoryStepAgents)
							.where(
								and(
									eq(factoryStepAgents.factoryId, id),
									eq(factoryStepAgents.stepId, stepId),
								),
							)
							.run();
						continue;
					}
					const agent = tx
						.select({ id: agentRows.id })
						.from(agentRows)
						.where(eq(agentRows.id, agentId))
						.get();
					if (!agent) throw new ApiError(notFound("agent").error);
					tx.insert(factoryStepAgents)
						.values({ factoryId: id, stepId, agentId })
						.onConflictDoUpdate({
							target: [factoryStepAgents.factoryId, factoryStepAgents.stepId],
							set: { agentId },
						})
						.run();
				}
				if (change.curator !== undefined) {
					const before = tx
						.select()
						.from(factoryCurators)
						.where(eq(factoryCurators.factoryId, id))
						.get();
					if (change.curator === null) {
						if (before) {
							tx.delete(factoryCurators)
								.where(eq(factoryCurators.factoryId, id))
								.run();
							staffed = true;
						}
					} else if (
						before?.agentId !== change.curator.agentId ||
						before.everyMinutes !== change.curator.everyMinutes
					) {
						const agent = tx
							.select({ id: agentRows.id })
							.from(agentRows)
							.where(eq(agentRows.id, change.curator.agentId))
							.get();
						if (!agent) throw new ApiError(notFound("agent").error);
						const values = { factoryId: id, ...change.curator };
						tx.insert(factoryCurators)
							.values(values)
							.onConflictDoUpdate({
								target: factoryCurators.factoryId,
								set: change.curator,
							})
							.run();
						staffed = true;
						curatorChanged = before?.agentId !== change.curator.agentId;
					}
				}
				if (
					!staffed &&
					!rulesChanged &&
					next.on === row.on &&
					next.runLimit === row.runLimit &&
					next.fixRounds === row.fixRounds &&
					next.trustProfile === row.trustProfile &&
					next.defaultPlaybookId === row.defaultPlaybookId
				) {
					return { value: undefined, events: [] };
				}
				tx.update(factories).set(next).where(eq(factories.id, id)).run();
				return {
					value: undefined,
					events: [
						{
							type: "factory.changed",
							factoryId: id,
							...(next.on === row.on ? {} : { on: next.on }),
						},
					],
				};
			});
			// A new curator looks at the queue at once, rather than at its first timer or sync.
			if (curatorChanged) wake(id);
			return factoryOf(id);
		},

		setLimit({ runLimit }) {
			db.commit((tx) => {
				if (allLimit(tx) === runLimit) return { value: undefined, events: [] };
				tx.insert(factorySettings)
					.values({ id: 1, runLimit })
					.onConflictDoUpdate({ target: factorySettings.id, set: { runLimit } })
					.run();
				return { value: undefined, events: [{ type: "factory.changed" }] };
			});
			return allLimitOf();
		},

		setPaused({ paused }) {
			db.commit((tx) => {
				if (isPaused(tx) === paused) return { value: undefined, events: [] };
				tx.insert(factorySettings)
					.values({ id: 1, runLimit: allLimit(tx), paused })
					.onConflictDoUpdate({ target: factorySettings.id, set: { paused } })
					.run();
				return {
					value: undefined,
					events: [{ type: "factory.changed", paused }],
				};
			});
			return { paused: isPaused(db.read) };
		},

		setBudget({ limitUsd }) {
			const wasPaused = budgetOf(db.read).paused;
			db.commit((tx) => {
				const current = tx.select().from(factorySettings).get();
				if (
					(current?.dailyBudgetUsd ?? null) === limitUsd &&
					(current?.budgetOverrideDay ?? null) === null
				) {
					return { value: undefined, events: [] };
				}
				tx.insert(factorySettings)
					.values({
						id: 1,
						runLimit: allLimit(tx),
						paused: isPaused(tx),
						dailyBudgetUsd: limitUsd,
						budgetOverrideDay: null,
					})
					.onConflictDoUpdate({
						target: factorySettings.id,
						set: { dailyBudgetUsd: limitUsd, budgetOverrideDay: null },
					})
					.run();
				return { value: undefined, events: [{ type: "factory.changed" }] };
			});
			const next = budgetOf(db.read);
			if (wasPaused && !next.paused) wakeDue();
			return next;
		},

		keepGoingToday() {
			const wasPaused = budgetOf(db.read).paused;
			db.commit((tx) => {
				const current = budgetOf(tx);
				if (!current.reached) {
					throw new ApiError({
						code: "conflict",
						message: "the daily budget has not been reached",
					});
				}
				if (current.keepGoingToday) return { value: undefined, events: [] };
				tx.insert(factorySettings)
					.values({
						id: 1,
						runLimit: allLimit(tx),
						paused: isPaused(tx),
						dailyBudgetUsd: current.limitUsd ?? null,
						budgetOverrideDay: current.day,
					})
					.onConflictDoUpdate({
						target: factorySettings.id,
						set: { budgetOverrideDay: current.day },
					})
					.run();
				return {
					value: undefined,
					events: [{ type: "factory.changed", budgetKeptGoing: true }],
				};
			});
			const next = budgetOf(db.read);
			if (wasPaused && !next.paused) wakeDue();
			return next;
		},

		retry(id, taskId) {
			db.commit((tx) => {
				const row = requireFactory(tx, id);
				const built = build(tx, row);
				const entry = built.detail.tasks.find(
					(candidate) => candidate.task.id === taskId,
				);
				if (!entry) throw new ApiError(notFound("task").error);
				if (entry.state !== "blocked") {
					throw new ApiError({
						code: "conflict",
						message: "only a blocked task can be retried",
					});
				}
				const { task } = entry;
				if (
					task.agent === undefined ||
					task.issue.state !== "open" ||
					task.status !== "ready"
				) {
					throw new ApiError({
						code: "conflict",
						message:
							"pickup takes only a task that is assigned to an agent, open, and in the ready column, so assign it and keep it in ready before you retry it",
					});
				}
				tx.insert(factoryRetries)
					.values({ runId: entry.run.id, at: new Date().toISOString() })
					.onConflictDoNothing()
					.run();
				const assignedSeq = built.assigned.get(taskId);
				if (assignedSeq !== undefined) {
					const first = Math.min(...built.keys.values());
					setRank(
						tx,
						id,
						taskId,
						assignedSeq,
						Number.isFinite(first) ? first - 1 : 0,
					);
				}
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			return getDetail(id);
		},

		move(id, taskId, { to }) {
			db.commit((tx) => {
				const {
					detail: built,
					keys,
					assigned,
				} = build(tx, requireFactory(tx, id));
				const queue = built.tasks.filter((entry) => entry.state === "queued");
				const from = queue.findIndex((entry) => entry.task.id === taskId);
				const assignedSeq = assigned.get(taskId);
				if (from === -1 || assignedSeq === undefined) {
					throw new ApiError({
						code: "conflict",
						message: "only a queued task can be moved",
					});
				}
				const others = queue.filter((_, index) => index !== from);
				const place = Math.min(to, others.length);
				if (place === from) return { value: undefined, events: [] };
				const keyOf = (entry: FactoryTask | undefined) =>
					entry === undefined ? undefined : keys.get(entry.task.id);
				const before = keyOf(others[place - 1]);
				const after = keyOf(others[place]);
				const rank =
					before === undefined
						? after === undefined
							? 0
							: after - 1
						: after === undefined
							? before + 1
							: (before + after) / 2;
				if (
					(before === undefined || before < rank) &&
					(after === undefined || rank < after)
				) {
					setRank(tx, id, taskId, assignedSeq, rank);
				} else {
					// Two neighbours share a place, or halving ran out of precision, so every queued task gets a fresh one.
					const order: FactoryTask[] = [...others];
					order.splice(place, 0, queue[from] as FactoryTask);
					order.forEach((entry, index) => {
						const seq = assigned.get(entry.task.id);
						if (seq === undefined) return;
						const owner =
							entry.task.id === taskId ||
							(entry.state === "queued" && entry.ownerPlaced === true);
						setRank(tx, id, entry.task.id, seq, index, owner);
					});
				}
				record(tx, id, taskId, {
					kind: "moved",
					from: from + 1,
					to: place + 1,
				});
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			return getDetail(id);
		},

		takeOut(id, taskId) {
			const entry = getDetail(id).tasks.find(
				(candidate) => candidate.task.id === taskId,
			);
			if (!entry) throw new ApiError(notFound("task").error);
			if (entry.state === "finished") {
				throw new ApiError({
					code: "conflict",
					message: "a finished task stays finished",
				});
			}
			// Unassigned first: a stop between the steps then leaves the task out of the queue, never queued again.
			boards.assign(taskId, null);
			db.commit((tx) => {
				const { changes } = tx
					.delete(factoryCompanionStarts)
					.where(
						and(
							eq(factoryCompanionStarts.factoryId, id),
							eq(factoryCompanionStarts.taskId, taskId),
						),
					)
					.run();
				return {
					value: undefined,
					events:
						changes > 0 ? [{ type: "factory.changed", factoryId: id }] : [],
				};
			});
			const { run } = entry;
			if (run !== undefined) {
				db.commit((tx) => {
					tx.insert(factoryTakeOuts)
						.values({ runId: run.id, at: new Date().toISOString() })
						.onConflictDoNothing()
						.run();
					return {
						value: undefined,
						events: [{ type: "factory.changed", factoryId: id }],
					};
				});
				if (entry.state === "in_flight" || entry.state === "waiting") {
					try {
						runs.cancel(run.id);
					} catch (error) {
						// The run ended on its own first. A failed one is out with the task, and a finished one stays finished.
						if (!(error instanceof ApiError && error.status === 409))
							throw error;
					}
				}
			}
			return getDetail(id);
		},

		release(id, taskId) {
			db.commit((tx) => {
				const entry = build(tx, requireFactory(tx, id)).detail.tasks.find(
					(candidate) => candidate.task.id === taskId,
				);
				if (entry?.state !== "held") {
					throw new ApiError({
						code: "conflict",
						message: "only a held task can be released",
					});
				}
				tx.update(factoryHolds)
					.set({ releasedAt: new Date().toISOString() })
					.where(
						and(
							eq(factoryHolds.factoryId, id),
							eq(factoryHolds.taskId, taskId),
						),
					)
					.run();
				record(tx, id, taskId, { kind: "released" });
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			return getDetail(id);
		},

		handBack(id, taskId) {
			db.commit((tx) => {
				const built = build(tx, requireFactory(tx, id));
				const entry = built.detail.tasks.find(
					(candidate) => candidate.task.id === taskId,
				);
				if (
					entry?.state !== "queued" ||
					(entry.ownerPlaced !== true && entry.ownerReleased !== true)
				) {
					throw new ApiError({
						code: "conflict",
						message:
							"only a queued task you placed or released can be handed back to the curator",
					});
				}
				const seq = built.assigned.get(taskId);
				const key = built.keys.get(taskId);
				if (entry.ownerPlaced && seq !== undefined && key !== undefined) {
					setRank(tx, id, taskId, seq, key, false);
				}
				if (entry.ownerReleased) {
					tx.delete(factoryHolds)
						.where(
							and(
								eq(factoryHolds.factoryId, id),
								eq(factoryHolds.taskId, taskId),
							),
						)
						.run();
				}
				record(tx, id, taskId, { kind: "handed_back" });
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			return getDetail(id);
		},

		setTaskPlaybook(id, taskId, { playbookId }) {
			const cleared = db.commit((tx) => {
				const row = requireFactory(tx, id);
				const built = build(tx, row).detail;
				const entry = built.tasks.find(
					(candidate) => candidate.task.id === taskId,
				);
				const boardTask =
					entry?.task ??
					boards
						.get(row.boardId)
						.tasks.find((candidate) => candidate.id === taskId);
				if (entry === undefined && boardTask === undefined) {
					throw new ApiError(notFound("task").error);
				}
				const existing = tx
					.select()
					.from(factoryTaskPlaybooks)
					.where(
						and(
							eq(factoryTaskPlaybooks.factoryId, id),
							eq(factoryTaskPlaybooks.taskId, taskId),
						),
					)
					.get();
				if (playbookId === null) {
					if (existing?.byOwner !== true) {
						return { value: false, events: [] };
					}
					tx.delete(factoryTaskPlaybooks)
						.where(
							and(
								eq(factoryTaskPlaybooks.factoryId, id),
								eq(factoryTaskPlaybooks.taskId, taskId),
							),
						)
						.run();
					record(tx, id, taskId, { kind: "playbook_cleared" });
					return {
						value: true,
						events: [{ type: "factory.changed", factoryId: id }],
					};
				}
				const chosen = playbookOf(tx, playbookId);
				if (existing?.byOwner === true && existing.playbookId === playbookId) {
					return { value: false, events: [] };
				}
				const prev =
					entry?.playbook ??
					choosePlaybookByRule(
						boardTask?.labels ?? [],
						row.playbookRules ?? [...defaultPlaybookRules],
						row.defaultPlaybookId,
						new Map(
							allPlaybooks(tx).map((playbook) => [playbook.id, playbook]),
						),
					);
				const at = new Date().toISOString();
				tx.insert(factoryTaskPlaybooks)
					.values({
						factoryId: id,
						taskId,
						playbookId: chosen.id,
						byOwner: true,
						reason: null,
						at,
					})
					.onConflictDoUpdate({
						target: [
							factoryTaskPlaybooks.factoryId,
							factoryTaskPlaybooks.taskId,
						],
						set: {
							playbookId: chosen.id,
							byOwner: true,
							reason: null,
							at,
						},
					})
					.run();
				record(
					tx,
					id,
					taskId,
					{
						kind: "playbook_overridden",
						playbook: { id: chosen.id, name: chosen.name },
						...(prev.id === chosen.id
							? {}
							: { from: { id: prev.id, name: prev.name } }),
					},
					undefined,
					at,
				);
				return {
					value: false,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});
			if (cleared) wake(id, true);
			return getDetail(id);
		},

		startTask(id, taskId, input) {
			const initialRow = requireFactory(db.read, id);
			const initialBoard = boards.get(initialRow.boardId);
			const initialTask = initialBoard.tasks.find(
				(candidate) => candidate.id === taskId,
			);
			if (!initialTask) throw new ApiError(notFound("task").error);
			if (initialTask.issue.state !== "open") {
				throw new ApiError({
					code: "conflict",
					message: "only an open task can be started",
				});
			}
			const initialEntry = getDetail(id).tasks.find(
				(candidate) => candidate.task.id === taskId,
			);
			if (
				initialEntry?.state === "in_flight" ||
				initialEntry?.state === "waiting"
			) {
				throw new ApiError({
					code: "conflict",
					message: "this task already has a live run",
				});
			}
			if (initialEntry?.state === "finished") {
				throw new ApiError({
					code: "conflict",
					message: "this task already finished",
				});
			}
			// Validate playbook existence before mutating task assignment so an invalid playbook leaves no partial state.
			if (input.playbookId !== undefined) {
				playbookOf(db.read, input.playbookId);
			}
			if (input.agentId !== undefined) {
				if (initialTask.agent?.id !== input.agentId) {
					boards.assign(taskId, input.agentId);
				}
			} else if (initialTask.agent === undefined) {
				throw new ApiError({
					code: "conflict",
					message: "assign the task to an agent before starting it",
				});
			}

			db.commit((tx) => {
				const row = requireFactory(tx, id);
				const at = new Date().toISOString();
				const builtBefore = build(tx, row);
				const entryBefore = builtBefore.detail.tasks.find(
					(candidate) => candidate.task.id === taskId,
				);
				if (input.playbookId !== undefined) {
					const chosen = playbookOf(tx, input.playbookId);
					const existing = tx
						.select()
						.from(factoryTaskPlaybooks)
						.where(
							and(
								eq(factoryTaskPlaybooks.factoryId, id),
								eq(factoryTaskPlaybooks.taskId, taskId),
							),
						)
						.get();
					// Respect an existing owner playbook override; otherwise save the companion's pick with its reason.
					if (existing?.byOwner !== true) {
						const prev =
							entryBefore?.playbook ??
							choosePlaybookByRule(
								initialTask.labels,
								row.playbookRules ?? [...defaultPlaybookRules],
								row.defaultPlaybookId,
								new Map(
									allPlaybooks(tx).map((playbook) => [playbook.id, playbook]),
								),
							);
						tx.insert(factoryTaskPlaybooks)
							.values({
								factoryId: id,
								taskId,
								playbookId: chosen.id,
								byOwner: true,
								reason: input.reason ?? null,
								at,
							})
							.onConflictDoUpdate({
								target: [
									factoryTaskPlaybooks.factoryId,
									factoryTaskPlaybooks.taskId,
								],
								set: {
									playbookId: chosen.id,
									byOwner: true,
									reason: input.reason ?? null,
									at,
								},
							})
							.run();
						const companionAgent = agents.companion().agent;
						record(
							tx,
							id,
							taskId,
							input.reason !== undefined && companionAgent !== undefined
								? {
										kind: "playbook_picked",
										playbook: { id: chosen.id, name: chosen.name },
										...(prev.id === chosen.id
											? {}
											: { from: { id: prev.id, name: prev.name } }),
										reason: input.reason,
									}
								: {
										kind: "playbook_overridden",
										playbook: { id: chosen.id, name: chosen.name },
										...(prev.id === chosen.id
											? {}
											: { from: { id: prev.id, name: prev.name } }),
									},
							input.reason !== undefined ? companionAgent : undefined,
							at,
						);
					}
				}
				if (entryBefore?.state === "held") {
					tx.update(factoryHolds)
						.set({ releasedAt: at })
						.where(
							and(
								eq(factoryHolds.factoryId, id),
								eq(factoryHolds.taskId, taskId),
							),
						)
						.run();
					record(tx, id, taskId, { kind: "released" }, undefined, at);
				}
				if (entryBefore?.state === "blocked") {
					tx.insert(factoryRetries)
						.values({ runId: entryBefore.run.id, at })
						.onConflictDoNothing()
						.run();
				}
				// Mark as started via companion so it is eligible without the ready label.
				tx.insert(factoryCompanionStarts)
					.values({ factoryId: id, taskId, at })
					.onConflictDoUpdate({
						target: [
							factoryCompanionStarts.factoryId,
							factoryCompanionStarts.taskId,
						],
						set: { at },
					})
					.run();
				// Place at the front of the queue so pickup claims it first (or keeps it first if no slot is free).
				const built = build(tx, row);
				const assignedSeq = built.assigned.get(taskId);
				if (assignedSeq !== undefined) {
					const first = Math.min(...built.keys.values());
					setRank(
						tx,
						id,
						taskId,
						assignedSeq,
						Number.isFinite(first) ? first - 1 : 0,
						true,
					);
				}
				return {
					value: undefined,
					events: [{ type: "factory.changed", factoryId: id }],
				};
			});

			// Claim through the exact same transaction pickup uses so factory limits, global limits, pause all, and daily budget apply.
			const startedRuns = runs.startEach(pick);
			const directRun = startedRuns.find((run) => run.task?.id === taskId);
			const after = getDetail(id);
			const entry = after.tasks.find(
				(candidate) => candidate.task.id === taskId,
			);
			const liveRun =
				directRun ??
				(entry?.state === "in_flight" || entry?.state === "waiting"
					? entry.run
					: undefined);
			if (liveRun !== undefined && entry !== undefined) {
				return {
					status: "started",
					factoryId: after.id,
					factoryName: after.board.name,
					taskId,
					run: liveRun,
					playbook: entry.playbook,
				};
			}
			const queue = after.tasks.filter(
				(candidate) => candidate.state === "queued",
			);
			const queueIndex = queue.findIndex(
				(candidate) => candidate.task.id === taskId,
			);
			const paused = isPaused(db.read);
			const budget = budgetOf(db.read);
			const reason = !after.on
				? "the factory is off"
				: paused
					? "all factories are paused"
					: budget.paused
						? "the daily budget has been reached"
						: after.live >= after.runLimit
							? `the factory run limit (${after.runLimit}) is reached`
							: `the limit across all factories (${allLimit(db.read)}) is reached`;
			if (!entry) {
				throw new ApiError({
					code: "conflict",
					message: "the task could not be queued on this factory",
				});
			}
			return {
				status: "queued",
				factoryId: after.id,
				factoryName: after.board.name,
				taskId,
				position: queueIndex === -1 ? 1 : queueIndex + 1,
				reason,
				playbook: entry.playbook,
			};
		},

		inbox() {
			const blocked: InboxFactoryTask[] = [];
			const finished: InboxFactoryTask[] = [];
			const toReview: InboxFactoryTask[] = [];
			for (const row of db.read
				.select()
				.from(factories)
				.orderBy(asc(rowid))
				.all()) {
				const found = detail(db.read, row);
				const factory = { id: found.id, name: found.board.name };
				for (const entry of found.tasks) {
					if (entry.state === "blocked") blocked.push({ ...entry, factory });
					if (entry.state !== "finished") continue;
					finished.push({ ...entry, factory });
					if (["open", "opening", "failed"].includes(entry.pullRequest.state)) {
						toReview.push({ ...entry, factory });
					}
				}
			}
			const endedAt = (entry: InboxFactoryTask) =>
				entry.run !== undefined && "at" in entry.run.state
					? entry.run.state.at
					: "";
			const newestFirst = (a: InboxFactoryTask, b: InboxFactoryTask) =>
				endedAt(b).localeCompare(endedAt(a));
			return {
				blocked: blocked.sort(newestFirst),
				finished: finished.sort(newestFirst).slice(0, inboxFinished),
				pullRequests: toReview.sort(newestFirst),
				budget: budgetOf(db.read),
			};
		},

		reports(id, taskId) {
			requireFactory(db.read, id);
			const task = db.read
				.select({
					taskId: taskRows.id,
					repoKey: taskRows.repoKey,
					number: taskRows.number,
					title: taskRows.title,
					url: taskRows.issueUrl,
				})
				.from(taskRows)
				.where(eq(taskRows.id, taskId))
				.get();
			if (!task) throw new ApiError(notFound("task").error);
			const rows = db.read
				.select({
					id: runRows.id,
					factoryId: runRows.factoryId,
					factoryName: boardRows.name,
				})
				.from(runRows)
				.leftJoin(factories, eq(factories.id, runRows.factoryId))
				.leftJoin(boardRows, eq(boardRows.id, factories.boardId))
				.where(and(eq(runRows.taskId, taskId), isNotNull(runRows.factoryId)))
				.orderBy(asc(sql`${runRows}.rowid`))
				.all();
			const ran = rows.map((row) => ({ row, run: runs.get(row.id) }));
			const pulls = pullRequests.of(
				db.read,
				ran.flatMap(({ run }) =>
					run.state.kind === "succeeded" ? [run.id] : [],
				),
			);
			const reports = ran.flatMap(({ row, run }, index) => {
				const owner = { kind: "run", runId: run.id } as const;
				const report = finishReport({
					run,
					attempt: index + 1,
					task: { ...ledgerTask(task), url: task.url },
					factory: {
						id: row.factoryId as FactoryId,
						name: row.factoryName ?? "A deleted factory",
					},
					...(run.workflow && {
						workflow: workflowOf(db.read, run.workflow.id),
					}),
					questions: questions.list({ owner }).reverse(),
					requests: permissions.requests({ owner }).reverse(),
					pullRequest: pulls.get(run.id),
				});
				return report ? [report] : [];
			});
			return reports.reverse();
		},

		ledger(id) {
			requireFactory(db.read, id);
			const entries: LedgerEntry[] = [];
			const named = (
				rows: {
					runId: RunId;
					at: string;
					number: number;
					repoKey: string;
					title: string;
					taskId: TaskId;
				}[],
				kind: "retried" | "taken_out",
			) => {
				for (const row of rows) {
					entries.push({
						at: row.at,
						kind,
						task: ledgerTask(row),
						runId: row.runId,
						agent: runs.get(row.runId).agent,
					});
				}
			};
			const taskColumns = {
				taskId: taskRows.id,
				number: taskRows.number,
				repoKey: taskRows.repoKey,
				title: taskRows.title,
			};
			for (const row of db.read
				.select({
					runId: runRows.id,
					takenOutAt: factoryTakeOuts.at,
					...taskColumns,
				})
				.from(runRows)
				.innerJoin(taskRows, eq(taskRows.id, runRows.taskId))
				.leftJoin(factoryTakeOuts, eq(factoryTakeOuts.runId, runRows.id))
				.where(eq(runRows.factoryId, id))
				.orderBy(desc(runRows.startedAt), desc(sql`${runRows}.rowid`))
				.limit(ledgerLength)
				.all()) {
				const run = runs.get(row.runId);
				const task = ledgerTask(row);
				const about = { task, runId: run.id, agent: run.agent };
				entries.push({ at: run.startedAt, kind: "started", ...about });
				for (const visit of run.workflow?.steps ?? []) {
					if (visit.report === undefined || visit.handoff === undefined)
						continue;
					entries.push({
						at: visit.handoff.at,
						kind: "handoff",
						task,
						runId: run.id,
						agent: visit.agent,
						from: visit.step,
						outcome: visit.report.outcome,
						to: visit.handoff.to,
					});
				}
				if (run.state.kind === "succeeded") {
					entries.push({ at: run.state.at, kind: "finished", ...about });
				} else if (
					run.state.kind === "failed" &&
					// A Stop records the take-out before it cancels the run, and the take-out says what happened.
					!(row.takenOutAt !== null && row.takenOutAt <= run.state.at)
				) {
					entries.push({
						at: run.state.at,
						kind: "blocked",
						...about,
						reason: run.state.reason,
					});
				}
			}
			for (const [table, kind] of [
				[factoryRetries, "retried"],
				[factoryTakeOuts, "taken_out"],
			] as const) {
				named(
					db.read
						.select({ runId: table.runId, at: table.at, ...taskColumns })
						.from(table)
						.innerJoin(runRows, eq(runRows.id, table.runId))
						.innerJoin(taskRows, eq(taskRows.id, runRows.taskId))
						.where(eq(runRows.factoryId, id))
						.orderBy(desc(table.at))
						.limit(ledgerLength)
						.all(),
					kind,
				);
			}
			for (const row of db.read
				.select({ at: eventRows.at, data: eventRows.data })
				.from(eventRows)
				.where(
					and(
						eq(eventRows.type, "factory.changed"),
						or(
							and(
								sql`json_extract(${eventRows.data}, '$.factoryId') = ${id}`,
								sql`json_extract(${eventRows.data}, '$.on') is not null`,
							),
							sql`json_extract(${eventRows.data}, '$.paused') is not null`,
							sql`json_extract(${eventRows.data}, '$.budgetKeptGoing') is not null`,
						),
					),
				)
				.orderBy(desc(eventRows.seq))
				.limit(ledgerLength)
				.all()) {
				const data = row.data as {
					on?: boolean;
					paused?: boolean;
					budgetKeptGoing?: boolean;
				};
				if (data.on !== undefined) {
					entries.push({ at: row.at, kind: "switched", on: data.on });
				} else if (data.paused !== undefined) {
					entries.push({ at: row.at, kind: "paused", paused: data.paused });
				} else if (data.budgetKeptGoing) {
					entries.push({ at: row.at, kind: "budget_kept_going" });
				}
			}
			for (const row of db.read
				.select({
					at: factoryLedger.at,
					agentId: factoryLedger.agentId,
					agentName: factoryLedger.agentName,
					change: factoryLedger.change,
					taskId: taskRows.id,
					number: taskRows.number,
					repoKey: taskRows.repoKey,
					title: taskRows.title,
				})
				.from(factoryLedger)
				.leftJoin(taskRows, eq(taskRows.id, factoryLedger.taskId))
				.where(eq(factoryLedger.factoryId, id))
				.orderBy(desc(factoryLedger.id))
				.limit(ledgerLength)
				.all()) {
				const { change } = row;
				const agent =
					row.agentId === null
						? undefined
						: { id: row.agentId, name: row.agentName ?? "A deleted agent" };
				if (change.kind === "curator_failed") {
					if (agent) entries.push({ at: row.at, agent, ...change });
					continue;
				}
				if (
					row.taskId === null ||
					row.number === null ||
					row.repoKey === null ||
					row.title === null
				) {
					continue;
				}
				const task = ledgerTask({
					...row,
					taskId: row.taskId,
					number: row.number,
					repoKey: row.repoKey,
					title: row.title,
				});
				switch (change.kind) {
					case "sized":
					case "placed":
					case "held":
					case "playbook_picked":
						if (agent) entries.push({ at: row.at, task, agent, ...change });
						break;
					default:
						entries.push({ at: row.at, task, ...change });
				}
			}
			return entries
				.sort((a, b) => b.at.localeCompare(a.at))
				.slice(0, ledgerLength);
		},

		start() {
			if (started) return;
			started = true;
			recoverPasses();
			stopListening = db.onCommit((types) => {
				if (types.has("tasks.synced") || types.has("playbook.changed")) {
					scheduleWakes();
				}
				for (const type of types) {
					if (pickupAfter.has(type)) return schedule();
				}
			});
			timer = setInterval(pickup, pickupEveryMs);
			timer.unref();
			syncTimer = setInterval(syncDue, Math.max(1, syncEveryMs / 10));
			syncTimer.unref();
			curatorTimer = setInterval(wakeDue, curatorTickMs);
			curatorTimer.unref();
			scheduleMidnight();
			pickup();
			syncDue();
			wakeDue();
		},

		close() {
			closing ??= (async () => {
				clearInterval(timer);
				clearInterval(syncTimer);
				clearInterval(curatorTimer);
				clearTimeout(midnightTimer);
				stopListening?.();
				const live = [...passing.values()];
				for (const pass of live) pass.controller.abort();
				await Promise.all(live.map((pass) => pass.done));
			})();
			return closing;
		},
	};

	function scheduleMidnight() {
		clearTimeout(midnightTimer);
		if (!started || closing !== undefined) return;
		const current = now();
		const delayMs = Math.max(
			50,
			Math.min(
				2 ** 31 - 1,
				Date.parse(localDay(current).nextStartIso) - current.getTime() + 50,
			),
		);
		midnightTimer = setTimeout(() => {
			if (!started || closing !== undefined) return;
			const settings = db.read.select().from(factorySettings).get();
			if (
				settings?.dailyBudgetUsd !== null &&
				settings?.dailyBudgetUsd !== undefined
			) {
				db.commit(() => ({
					value: undefined,
					events: [{ type: "factory.changed" }],
				}));
			}
			pickup();
			wakeDue();
			scheduleMidnight();
		}, delayMs);
		midnightTimer.unref();
	}

	/**
	 * A running pass that started longer ago than a pass may run belongs to a process that stopped, because a live
	 * process ends its passes at the limit. A younger one may belong to another server on the same file, so it stays.
	 */
	function isStale(pass: { startedAt: string }): boolean {
		return (
			now().getTime() - Date.parse(pass.startedAt) >
			curatorPassMs + staleGraceMs
		);
	}

	/** The running passes that a stopped process left. Their decisions were only in memory. */
	function recoverPasses() {
		db.commit((tx) => {
			const stale = tx
				.select()
				.from(curatorPasses)
				.where(eq(curatorPasses.state, "running"))
				.all()
				.filter(isStale);
			for (const pass of stale) {
				failPass(tx, pass, stalePass);
			}
			return {
				value: undefined,
				events: [...new Set(stale.map((pass) => pass.factoryId))].map(
					(factoryId) => ({ type: "factory.changed" as const, factoryId }),
				),
			};
		});
	}

	function failPass(
		tx: Tx,
		pass: { id: CuratorPassId; factoryId: FactoryId; agentId: AgentId },
		message: string,
		usage?: Usage,
		model?: string,
	) {
		const at = now().toISOString();
		tx.update(curatorPasses)
			.set({
				state: "failed",
				endedAt: at,
				failure: message,
				...usageColumns(usage),
				...(model === undefined ? {} : { model }),
			})
			.where(eq(curatorPasses.id, pass.id))
			.run();
		const agent = tx
			.select({ id: agentRows.id, name: agentRows.name })
			.from(agentRows)
			.where(eq(agentRows.id, pass.agentId))
			.get() ?? { id: pass.agentId, name: "A deleted agent" };
		record(
			tx,
			pass.factoryId,
			null,
			{ kind: "curator_failed", message },
			agent,
			at,
		);
	}

	/** After a board sync, every curator looks again. A wake whose tasks did not change does nothing. */
	function scheduleWakes() {
		if (wakeScheduled) return;
		wakeScheduled = true;
		setImmediate(() => {
			wakeScheduled = false;
			for (const { factoryId } of db.read
				.select({ factoryId: factoryCurators.factoryId })
				.from(factoryCurators)
				.all()) {
				wake(factoryId);
			}
		});
	}

	/** Wakes each curator whose period has passed since its last pass started, or since this process last woke it. */
	function wakeDue() {
		if (!started || closing !== undefined) return;
		const current = now().getTime();
		for (const row of db.read.select().from(factoryCurators).all()) {
			const last = db.read
				.select({ startedAt: curatorPasses.startedAt })
				.from(curatorPasses)
				.where(eq(curatorPasses.factoryId, row.factoryId))
				.orderBy(desc(rowid))
				.limit(1)
				.get();
			const since = Math.max(
				last ? Date.parse(last.startedAt) : 0,
				woken.get(row.factoryId) ?? 0,
			);
			if (current - since >= row.everyMinutes * 60_000) wake(row.factoryId);
		}
	}

	/**
	 * Starts a curator pass when the factory has a curator, no pass of it runs, and its eligible tasks changed since its
	 * last finished pass. The pass row is the claim: it is inserted in one commit only while no pass of the factory runs,
	 * so a second server on the same file does not start another.
	 */
	function wake(factoryId: FactoryId, force = false) {
		if (!started || closing !== undefined) return;
		if (passing.has(factoryId)) {
			wakeAgain.set(factoryId, (wakeAgain.get(factoryId) ?? false) || force);
			return;
		}
		if (budgetOf(db.read).paused) return;
		woken.set(factoryId, now().getTime());
		const claimed = db.commit((tx) => {
			if (budgetOf(tx).paused) return { value: undefined, events: [] };
			const curator = tx
				.select()
				.from(factoryCurators)
				.where(eq(factoryCurators.factoryId, factoryId))
				.get();
			if (!curator) return { value: undefined, events: [] };
			const running = tx
				.select()
				.from(curatorPasses)
				.where(
					and(
						eq(curatorPasses.factoryId, factoryId),
						eq(curatorPasses.state, "running"),
					),
				)
				.get();
			if (running && !isStale(running)) {
				return { value: undefined, events: [] };
			}
			if (running) failPass(tx, running, stalePass);
			const row = requireFactory(tx, factoryId);
			const built = build(tx, row).detail;
			const tasks = built.tasks.filter(
				(entry): entry is CuratedTask =>
					entry.state === "queued" || entry.state === "held",
			);
			if (tasks.length === 0) return { value: undefined, events: [] };
			const playbooks = allPlaybooks(tx);
			const workflows = new Map(
				allWorkflows(tx).map((workflow) => [workflow.id, workflow]),
			);
			const print = fingerprint(tasks, playbooks);
			const lastFinished = tx
				.select({ fingerprint: curatorPasses.fingerprint })
				.from(curatorPasses)
				.where(
					and(
						eq(curatorPasses.factoryId, factoryId),
						eq(curatorPasses.state, "finished"),
					),
				)
				.orderBy(desc(rowid))
				.limit(1)
				.get();
			if (!force && lastFinished?.fingerprint === print) {
				return { value: undefined, events: [] };
			}
			const pass = {
				id: CuratorPassId.parse(randomUUID()),
				factoryId,
				agentId: curator.agentId,
			};
			tx.insert(curatorPasses)
				.values({
					...pass,
					startedAt: now().toISOString(),
					state: "running",
					fingerprint: print,
				})
				.run();
			return {
				value: {
					pass,
					tasks,
					board: built.board.name,
					playbooks,
					workflows,
				},
				events: [{ type: "factory.changed", factoryId }],
			};
		});
		if (claimed === undefined) return;
		const controller = new AbortController();
		const done = curate(claimed, controller.signal).finally(() => {
			passing.delete(factoryId);
			const nextForce = wakeAgain.get(factoryId);
			if (nextForce !== undefined) {
				wakeAgain.delete(factoryId);
				wake(factoryId, nextForce);
			}
		});
		passing.set(factoryId, { controller, done });
	}

	async function curate(
		{
			pass,
			tasks,
			board,
			playbooks,
			workflows,
		}: {
			pass: { id: CuratorPassId; factoryId: FactoryId; agentId: AgentId };
			tasks: CuratedTask[];
			board: string;
			playbooks: Playbook[];
			workflows: Map<WorkflowId, Workflow>;
		},
		stop: AbortSignal,
	): Promise<void> {
		const decisions = noDecisions();
		const tools = curatorTools(tasks, playbooks, decisions);
		const timeout = AbortSignal.timeout(curatorPassMs);
		const signal = AbortSignal.any([stop, timeout]);
		const dir = join(deps.workspaceDir, "curators", pass.id);
		let failure: string | undefined;
		let usage: Usage | undefined;
		let model: string | undefined;
		try {
			const agent = agents.getAgent(pass.agentId);
			const curatorModels = resolveSessionModels(
				agent.model,
				settings.get().defaultModel,
			);
			const end = await runtime.curate(
				{
					...curatorModels,
					passId: pass.id,
					cwd: join(dir, "cwd"),
					scratch: join(dir, "scratch"),
					access: {
						write: [join(dir, "cwd")],
						read: [],
						commands: { read: [], write: [] },
					},
					systemPrompt: curatorSystemPrompt(agent),
					brief: curatorBrief(board, tasks, playbooks, workflows),
					tools,
					permissions: curatorGate(tools),
					onModel: (observed) => {
						model = observed;
					},
				},
				signal,
			);
			usage = end.usage;
			model = end.model ?? model;
			if (end.kind === "failed") failure = end.message;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		if (timeout.aborted) {
			failure = `the pass ran past its limit of ${Math.round(curatorPassMs / 1000)} seconds`;
		} else if (stop.aborted) {
			failure = "Honeypot stopped during the pass";
		}
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		try {
			db.commit((tx) => {
				const row = tx
					.select()
					.from(curatorPasses)
					.where(eq(curatorPasses.id, pass.id))
					.get();
				if (row?.state !== "running") return { value: undefined, events: [] };
				const events = [
					{ type: "factory.changed" as const, factoryId: pass.factoryId },
				];
				if (failure !== undefined) {
					failPass(tx, pass, failure, usage, model);
					return { value: undefined, events };
				}
				const factory = tx
					.select()
					.from(factories)
					.where(eq(factories.id, pass.factoryId))
					.get();
				if (factory) apply(tx, factory, pass, decisions);
				tx.update(curatorPasses)
					.set({
						state: "finished",
						endedAt: now().toISOString(),
						...usageColumns(usage),
						...(model === undefined ? {} : { model }),
					})
					.where(eq(curatorPasses.id, pass.id))
					.run();
				return { value: undefined, events };
			});
		} catch (error) {
			console.error(`curator pass ${pass.id} could not be recorded`, error);
		}
	}

	/**
	 * Applies a finished pass's decisions to the factory as it is now, in the commit that ends the pass. A decision about
	 * a task that left the queue, or that the owner placed or released meanwhile, is dropped.
	 */
	function apply(
		tx: Tx,
		row: FactoryRow,
		pass: { factoryId: FactoryId; agentId: AgentId },
		decisions: Decisions,
	) {
		const at = new Date().toISOString();
		const id = row.id;
		const agentRow = tx
			.select({ id: agentRows.id, name: agentRows.name })
			.from(agentRows)
			.where(eq(agentRows.id, pass.agentId))
			.get();
		const agent = agentRow ?? { id: pass.agentId, name: "A deleted agent" };
		const built = build(tx, row);
		const entries = new Map(
			built.detail.tasks.flatMap((entry): [TaskId, CuratedTask][] =>
				entry.state === "queued" || entry.state === "held"
					? [[entry.task.id, entry]]
					: [],
			),
		);
		const held = new Set<TaskId>();
		for (const [taskId, reason] of decisions.holds) {
			const entry = entries.get(taskId);
			if (entry?.state !== "queued" || ownerKept(entry)) continue;
			held.add(taskId);
			tx.insert(factoryHolds)
				.values({ factoryId: id, taskId, reason, heldAt: at, releasedAt: null })
				.onConflictDoUpdate({
					target: [factoryHolds.factoryId, factoryHolds.taskId],
					set: { reason, heldAt: at, releasedAt: null },
				})
				.run();
			record(tx, id, taskId, { kind: "held", reason }, agent, at);
		}
		for (const [taskId, { size, reason }] of decisions.sizes) {
			const entry = entries.get(taskId);
			if (entry === undefined) continue;
			if (entry.size?.size === size && entry.size.reason === reason) continue;
			tx.insert(factoryTaskSizes)
				.values({ factoryId: id, taskId, size, reason, at })
				.onConflictDoUpdate({
					target: [factoryTaskSizes.factoryId, factoryTaskSizes.taskId],
					set: { size, reason, at },
				})
				.run();
			record(
				tx,
				id,
				taskId,
				{
					kind: "sized",
					size,
					...(entry.size === undefined ? {} : { from: entry.size.size }),
					reason,
				},
				agent,
				at,
			);
		}
		if (decisions.playbooks.size > 0) {
			const playbooksById = new Map(
				allPlaybooks(tx).map((playbook) => [playbook.id, playbook]),
			);
			const storedPlaybooks = taskPlaybooksOf(tx, id);
			for (const [taskId, { playbookId, reason }] of decisions.playbooks) {
				const entry = entries.get(taskId);
				if (entry === undefined) continue;
				const pb = playbooksById.get(playbookId);
				if (pb === undefined) continue;
				const stored = storedPlaybooks.get(taskId);
				if (stored?.byOwner === true) continue;
				if (
					entry.playbook.source === "curator" &&
					entry.playbook.id === pb.id &&
					entry.playbook.reason === reason
				) {
					continue;
				}
				tx.insert(factoryTaskPlaybooks)
					.values({
						factoryId: id,
						taskId,
						playbookId: pb.id,
						byOwner: false,
						reason,
						at,
					})
					.onConflictDoUpdate({
						target: [
							factoryTaskPlaybooks.factoryId,
							factoryTaskPlaybooks.taskId,
						],
						set: {
							playbookId: pb.id,
							byOwner: false,
							reason,
							at,
						},
					})
					.run();
				record(
					tx,
					id,
					taskId,
					{
						kind: "playbook_picked",
						playbook: { id: pb.id, name: pb.name },
						...(entry.playbook.id === pb.id
							? {}
							: {
									from: {
										id: entry.playbook.id,
										name: entry.playbook.name,
									},
								}),
						reason,
					},
					agent,
					at,
				);
			}
		}
		if (decisions.order === undefined) return;
		const queue = built.detail.tasks.filter(
			(entry): entry is Extract<CuratedTask, { state: "queued" }> =>
				entry.state === "queued" && !held.has(entry.task.id),
		);
		const current = queue.map((entry) => entry.task.id);
		const planned = planOrder(
			queue.map((entry) => ({ id: entry.task.id, kept: ownerKept(entry) })),
			decisions.order.tasks,
		);
		if (planned.every((taskId, index) => current[index] === taskId)) return;
		planned.forEach((taskId, index) => {
			const entry = queue.find((candidate) => candidate.task.id === taskId);
			const seq = built.assigned.get(taskId);
			if (entry === undefined || seq === undefined) return;
			setRank(tx, id, taskId, seq, index, entry.ownerPlaced === true);
			const from = current.indexOf(taskId);
			// Only the tasks the curator named: the others moved because those did.
			if (from !== index && decisions.order?.tasks.includes(taskId)) {
				record(
					tx,
					id,
					taskId,
					{
						kind: "placed",
						from: from + 1,
						to: index + 1,
						reason: decisions.order?.reason ?? "",
					},
					agent,
					at,
				);
			}
		});
	}

	/**
	 * The timed sync. A board whose factory is on syncs once a sync period has passed since its last sync, failed or
	 * not, and not before a rate limit's reset. `boards.sync` joins a sync already in flight and stops at a spent
	 * rate limit, so a timed sync and a person's sync never read GitHub twice at once.
	 */
	function syncDue() {
		if (!started || closing !== undefined) return;
		const now = Date.now();
		const time = (at: string | null | undefined) => (at ? Date.parse(at) : 0);
		for (const row of db.read
			.select({
				boardId: boardRows.id,
				lastSyncedAt: boardRows.lastSyncedAt,
				syncFailure: boardRows.syncFailure,
			})
			.from(factories)
			.innerJoin(boardRows, eq(boardRows.id, factories.boardId))
			.where(eq(factories.on, true))
			.all()) {
			const last = Math.max(
				time(row.lastSyncedAt),
				time(row.syncFailure?.at),
				syncTried.get(row.boardId) ?? 0,
			);
			const resetAt = Math.max(
				0,
				...(row.syncFailure?.failures ?? []).map((failure) =>
					time(failure.retryAt),
				),
			);
			if (now - last < syncEveryMs || now < resetAt) continue;
			syncTried.set(row.boardId, now);
			try {
				boards.sync(row.boardId).catch((error: unknown) => {
					console.error(`the timed sync of board ${row.boardId} failed`, error);
				});
			} catch (error) {
				console.error(`the timed sync of board ${row.boardId} failed`, error);
			}
		}
	}

	function setRank(
		tx: Tx,
		factoryId: FactoryId,
		taskId: TaskId,
		assignedSeq: number,
		rank: number,
		byOwner = true,
	) {
		tx.insert(factoryQueueRanks)
			.values({ factoryId, taskId, assignedSeq, rank, byOwner })
			.onConflictDoUpdate({
				target: [factoryQueueRanks.factoryId, factoryQueueRanks.taskId],
				set: { assignedSeq, rank, byOwner },
			})
			.run();
	}

	/** Stores a ledger row: the curator's when `agent` is given, else the owner's. */
	function record(
		tx: Tx,
		factoryId: FactoryId,
		taskId: TaskId | null,
		change: LedgerChange,
		agent?: AgentSummary,
		at = new Date().toISOString(),
	) {
		tx.insert(factoryLedger)
			.values({
				factoryId,
				at,
				taskId,
				change,
				agentId: agent?.id ?? null,
				agentName: agent?.name ?? null,
			})
			.run();
	}

	function allLimitOf(): AllFactoriesLimit {
		return { runLimit: allLimit(db.read), live: liveEverywhere(db.read) };
	}

	function factoryOf(id: FactoryId): Factory {
		const row = requireFactory(db.read, id);
		return toFactory(db.read, row, boards.get(row.boardId).board.name);
	}
}

function usageColumns(usage: Usage | undefined) {
	if (usage === undefined) return {};
	return {
		costUsd: usage.costUsd,
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		cacheReadTokens: usage.cacheReadTokens,
		cacheCreationTokens: usage.cacheCreationTokens,
	};
}

function ledgerTask(row: {
	taskId: TaskId;
	repoKey: string;
	number: number;
	title: string;
}): LedgerTask {
	return {
		id: row.taskId,
		ref: `${row.repoKey}#${row.number}`,
		title: row.title,
	};
}

/** D5: the agents of queued and live tasks that will stop and ask, so the owner can allow edits before they do. */
function askingAgents(
	work: readonly {
		readonly agent: { readonly id: AgentId; readonly name: string };
		readonly projectId: ProjectId;
	}[],
	permissions: PermissionsStore,
	trustProfile: TrustProfile,
): AskingAgent[] {
	const byAgent = new Map<
		AgentId,
		{ name: string; projects: Set<ProjectId> }
	>();
	for (const { agent, projectId } of work) {
		const entry = byAgent.get(agent.id) ?? {
			name: agent.name,
			projects: new Set<ProjectId>(),
		};
		entry.projects.add(projectId);
		byAgent.set(agent.id, entry);
	}
	const asking: AskingAgent[] = [];
	for (const [agentId, { name, projects }] of byAgent) {
		const subject = permissionsOf(permissions, agentId);
		// A live run can outlast its deleted agent until its next request cancels it.
		if (subject === undefined) continue;
		const { levels, rules } = subject;
		const table: LevelTable = Object.fromEntries(
			levels.map((row) => [row.kind, row.level]),
		);
		const effective = applyTrustProfile(table, trustProfile);
		const allowsEdits = (projectId: ProjectId) =>
			rules.some(
				(rule) =>
					rule.effect === "allow" &&
					rule.kind === "edit" &&
					rule.pattern === "*" &&
					(rule.scope.kind === "all" ||
						(rule.scope.kind === "project" &&
							rule.scope.projectId === projectId)),
			);
		const edit =
			effective.edit === "ask"
				? [...projects].filter((projectId) => !allowsEdits(projectId))
				: [];
		const command = effective.command === "ask";
		if (edit.length > 0 || command) {
			asking.push({ agent: { id: agentId, name }, edit, command });
		}
	}
	return asking;
}

function permissionsOf(permissions: PermissionsStore, agentId: AgentId) {
	try {
		return permissions.get(agentId);
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return undefined;
		throw error;
	}
}
