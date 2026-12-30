import { randomUUID } from "node:crypto";
import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import type { Database, Reader, Tx } from "../../db.ts";
import { type ServerEvent, StoredEvent } from "../../events.ts";
import { ApiError, notFound } from "../../http.ts";
import { events as eventsTable } from "../../schema.ts";
import type { AgentId, AgentSummary } from "../agents/model.ts";
import type { Agents } from "../agents/store.ts";
import type { Boards } from "../boards/store.ts";
import { boardTools } from "../boards/tools.ts";
import { fixRoundsOf, stepAgent, trustProfileOf } from "../factories/staff.ts";
import type { RequestOwner } from "../permissions/model.ts";
import type { GateScope, PermissionsStore } from "../permissions/store.ts";
import { repoKey, repoRef, sameRepoKey } from "../projects/model.ts";
import type { Projects } from "../projects/store.ts";
import type { QuestionsStore } from "../questions/store.ts";
import { resolveSessionModels } from "../settings/model.ts";
import type { Settings } from "../settings/store.ts";
import {
	type HandoffIn,
	type Outcome,
	outcomesOf,
	type StepId,
	stepBrief,
	stepOf,
	transitionOf,
	type Workflow,
} from "../workflows/model.ts";
import { workflowOf } from "../workflows/store.ts";
import type { FolderAccess } from "./access.ts";
import {
	mergeUsage,
	type NewRun,
	type Run,
	type RunActivityEntry,
	RunFailure,
	RunId,
	type RunState,
	type RunStep,
	runBranch,
	type StoredTranscriptPart,
	type TaskRun,
	TranscriptPart,
	type Usage,
} from "./model.ts";
import {
	checkPackageManagerBypass,
	type DetectedInstall,
	detectInstallCommand,
	inspectDirectoryPackages,
	type PreparedRunPackages,
	prepareRunPackages,
	resolveSetupCommand,
} from "./packages.ts";
import { type RegistryProxy, startRegistryProxy } from "./registry-proxy.ts";
import {
	type AgentToolSet,
	agentTool,
	joinTools,
	type Resume,
	type RuntimeAdapter,
	type RuntimeConfig,
	type Session,
} from "./runtime.ts";
import { runSandboxedCommand } from "./sandbox.ts";
import { runParts, runSteps, runs } from "./schema.ts";
import { createWorktrees, type Worktree, type Worktrees } from "./worktrees.ts";

export interface Runs {
	/** Ordered newest `startedAt` first. */
	list(): Run[];
	/**
	 * Checks the project, that the project has the repo by its key, and the agent, and throws `not_found` for a missing one.
	 * Commits the run as `running`, starts the agent in the background, and returns at once.
	 */
	start(input: NewRun): Run;
	/**
	 * Commits the runs that `pick` returns in the same transaction as `pick`'s reads, then starts each agent in the
	 * background. Nothing can commit between what `pick` reads and the new rows, so a task it sees without a run
	 * gets one run. Does nothing once the store is closing.
	 */
	startEach(pick: (tx: Tx) => readonly TaskRun[]): Run[];
	/** Throws `not_found` for a missing run. */
	get(id: RunId): Run;
	/** Persisted transcript parts in order. Throws `not_found` for a missing run. */
	parts(id: RunId): StoredTranscriptPart[];
	/** Setup, package install, and refused network events recorded for the run, oldest first. Throws `not_found` for a missing run. */
	activity(id: RunId): RunActivityEntry[];
	/** Cancels a running or waiting run with reason `cancelled`, which withdraws its request. Throws `not_found` for a missing run or `conflict` if already ended. */
	cancel(id: RunId): Run;
	/** Cancels the agent's waiting runs, because a run cannot carry on without its agent. A run that is working goes on. */
	agentDeleted(id: AgentId): void;
	/** Carries a waiting run on once its request has an answer. Does nothing for any other run. Idempotent. */
	carryOn(id: RunId): void;
	/**
	 * Settles every run that a previous process left unfinished. A run that waits for an answer keeps waiting.
	 * A run whose answer the agent never got carries on and applies it once. A run that was working fails with
	 * the reason `interrupted`, and says so when an allowed action was running, because nobody knows whether it
	 * finished. Idempotent. It is the only writer of `interrupted`, and the server calls it once, after it listens.
	 */
	recover(): void;
	/**
	 * Stops every live run and resolves when each has settled. A stopped run writes nothing, so its row stays
	 * as it was until the next start's `recover`. Every call returns the first call's promise.
	 */
	close(): Promise<void>;
}

type Ended = Exclude<RunState, { kind: "running" | "waiting" }>;

type RunRow = typeof runs.$inferSelect;
type StepRow = typeof runSteps.$inferSelect;

const rowid = sql`rowid`;

const agentGone =
	"the agent was deleted while the run waited for permission, so the run cannot carry on";

export function createRuns(deps: {
	readonly db: Database;
	readonly projects: Projects;
	readonly agents: Agents;
	readonly boards: Boards;
	readonly permissions: PermissionsStore;
	readonly questions: QuestionsStore;
	readonly workspaceDir: string;
	readonly serverUrl: URL;
	readonly hiddenDirs: readonly string[];
	readonly runtimeConfig: RuntimeConfig;
	readonly runtime: RuntimeAdapter;
	readonly settings: Settings;
	readonly now?: () => Date;
}): Runs {
	const {
		db,
		projects,
		agents,
		boards,
		permissions,
		questions,
		runtime,
		settings,
	} = deps;
	const now = deps.now ?? (() => new Date());
	const worktrees = createWorktrees({
		dir: deps.workspaceDir,
		serverUrl: deps.serverUrl,
	});
	const live = new Map<
		RunId,
		{ readonly controller: AbortController; readonly settled: Promise<void> }
	>();
	let closing: Promise<void> | undefined;

	const changed = (runId: RunId): ServerEvent[] => [
		{ type: "run.changed", runId },
	];

	const stepRows = (read: Reader, runId: RunId): StepRow[] =>
		read
			.select()
			.from(runSteps)
			.where(eq(runSteps.runId, runId))
			.orderBy(asc(runSteps.visit))
			.all();

	const toRunOf = (read: Reader, row: RunRow): Run =>
		toRun(row, worktrees, stepRows(read, row.id));

	const get = (id: RunId): Run => toRunOf(db.read, requireRun(db.read, id));

	/** The run's step now: its newest visit. A run that follows no workflow has none. */
	const currentVisit = (read: Reader, runId: RunId): StepRow | undefined =>
		read
			.select()
			.from(runSteps)
			.where(eq(runSteps.runId, runId))
			.orderBy(desc(runSteps.visit))
			.limit(1)
			.get();

	/** Chronological chain of completed prior visits leading up to `(runId, beforeVisit)`, following `resumedFrom`. */
	const priorHandoffs = (
		read: Reader,
		runId: RunId,
		beforeVisit: number,
		visited: Set<RunId>,
	): HandoffIn[] => {
		if (visited.has(runId)) return [];
		visited.add(runId);
		const row = read.select().from(runs).where(eq(runs.id, runId)).get();
		if (row?.workflowId == null) return [];
		const workflow = workflowOf(read, row.workflowId);
		const chain: HandoffIn[] = [];
		if (row.resumedFrom !== null) {
			const last = currentVisit(read, row.resumedFrom);
			if (last !== undefined) {
				chain.push(
					...priorHandoffs(read, row.resumedFrom, last.visit, visited),
				);
			}
		}
		for (const previous of stepRows(read, runId)) {
			if (previous.visit >= beforeVisit) break;
			if (previous.outcome === null || previous.note === null) continue;
			chain.push({
				from: stepOf(workflow, previous.stepId),
				outcome: previous.outcome,
				note: previous.note,
			});
		}
		return chain;
	};

	/**
	 * The handoffs a visit starts from: the immediate prior visit as `handoff`, plus the newest earlier visit from each
	 * distinct earlier step (excluding the current step and `handoff.from`) in chronological order.
	 */
	const handoffsInto = (
		read: Reader,
		runId: RunId,
		visit: number,
		currentStepId: StepId,
	): {
		readonly handoff?: HandoffIn;
		readonly earlierHandoffs: readonly HandoffIn[];
	} => {
		const chain = priorHandoffs(read, runId, visit, new Set());
		const handoff = chain.at(-1);
		if (handoff === undefined) return { earlierHandoffs: [] };
		const candidates = chain
			.slice(0, -1)
			.filter(
				(entry) =>
					entry.from.id !== currentStepId && entry.from.id !== handoff.from.id,
			);
		const newestIndex = new Map<StepId, number>();
		candidates.forEach((entry, index) => {
			newestIndex.set(entry.from.id, index);
		});
		const earlierHandoffs = candidates.filter(
			(entry, index) => newestIndex.get(entry.from.id) === index,
		);
		return { handoff, earlierHandoffs };
	};

	/** The report_outcome tool of one visit. It writes only that visit's report, and only before the visit hands off. */
	const outcomeTools = (
		runId: RunId,
		visit: number,
		outcomes: readonly Outcome[],
	): AgentToolSet => ({
		instructions:
			"Honeypot runs this task through steps. report_outcome tells it how your step ended, which picks the next step. It is the only way to report, so call it once, as your last action, before you end your turn.",
		tools: [
			agentTool({
				name: "report_outcome",
				description: `Reports how your step ended: ${outcomes.join(", ")}. Call it once, as your last action. A second call replaces the first.`,
				input: {
					outcome: z
						.enum(outcomes as [Outcome, ...Outcome[]])
						.describe("How the step ended."),
					note: z
						.string()
						.trim()
						.min(1)
						.max(20_000)
						.describe(
							"What the next step needs to know: what you did and why, or each change to make.",
						),
				},
				run: ({ outcome, note }) => {
					const saved = db.commit((tx) => {
						const { changes } = tx
							.update(runSteps)
							.set({ outcome, note })
							.where(
								and(
									eq(runSteps.runId, runId),
									eq(runSteps.visit, visit),
									isNull(runSteps.endedAt),
								),
							)
							.run();
						return {
							value: changes > 0,
							events: changes > 0 ? changed(runId) : [],
						};
					});
					return saved
						? {
								output: `Reported ${outcome}. End your turn now.`,
								isError: false,
							}
						: { output: "This step has already ended.", isError: true };
				},
			}),
		],
	});

	/**
	 * Ends the visit with what its agent reported and the commit it left, and either starts the next visit or ends the
	 * run, in one commit. A second call for the same visit writes nothing, so a handoff is never recorded twice.
	 * Returns whether the run goes on to another visit.
	 */
	const handOff = (run: Run, visit: number, head: string): boolean =>
		db.commit((tx) => {
			const none = { value: false, events: [] };
			const row = tx.select().from(runs).where(eq(runs.id, run.id)).get();
			const current = tx
				.select()
				.from(runSteps)
				.where(and(eq(runSteps.runId, run.id), eq(runSteps.visit, visit)))
				.get();
			if (
				row?.state !== "running" ||
				row.workflowId === null ||
				current === undefined ||
				current.endedAt !== null
			) {
				return none;
			}
			const at = new Date().toISOString();
			const workflow = workflowOf(tx, row.workflowId);
			const step = stepOf(workflow, current.stepId);
			const end = (state: Ended) =>
				tx
					.update(runs)
					.set(endColumns(state))
					.where(and(eq(runs.id, run.id), eq(runs.state, "running")))
					.run();
			const to =
				current.outcome === null
					? undefined
					: transitionOf(workflow, current.stepId, current.outcome);
			if (
				current.outcome === null ||
				current.note === null ||
				to === undefined
			) {
				end({
					kind: "failed",
					reason: "agent_failed",
					message:
						current.outcome === null
							? `the ${step.name} agent ended without reporting an outcome with report_outcome`
							: `the ${step.name} step has no transition for the outcome ${current.outcome}`,
					at,
				});
				return { value: false, events: changed(run.id) };
			}
			tx.update(runSteps)
				.set({ to, head, endedAt: at })
				.where(
					and(
						eq(runSteps.runId, run.id),
						eq(runSteps.visit, visit),
						isNull(runSteps.endedAt),
					),
				)
				.run();
			const events: ServerEvent[] = [
				...changed(run.id),
				{
					type: "run.handoff",
					runId: run.id,
					visit,
					from: current.stepId,
					outcome: current.outcome,
					to,
				},
			];
			if (to === "done") {
				end({ kind: "succeeded", head, at });
				return { value: false, events };
			}
			if (to === "failed") {
				end({
					kind: "failed",
					reason: "agent_failed",
					message: `${step.name}: ${current.note}`,
					at,
				});
				return { value: false, events };
			}
			const next = stepOf(workflow, to);
			const factoryId = row.factoryId;
			const agent =
				factoryId === null
					? run.agent
					: stepAgent(tx, factoryId, next, run.agent);
			const nextBrief = row.playbookBriefs?.[next.id] ?? null;
			tx.insert(runSteps)
				.values({
					runId: run.id,
					visit: visit + 1,
					stepId: next.id,
					agentId: agent.id,
					agentName: agent.name,
					base: head,
					playbookBrief: nextBrief,
					startedAt: at,
				})
				.run();
			tx.update(runs)
				.set({ claudeSessionId: null, waitingSince: null })
				.where(eq(runs.id, run.id))
				.run();
			const fixRounds = factoryId === null ? 0 : fixRoundsOf(tx, factoryId);
			const round = stepRows(tx, run.id).filter(
				(candidate) => candidate.stepId === next.id,
			).length;
			if (round > fixRounds + 1) {
				end({
					kind: "failed",
					reason: "fix_rounds",
					message: `${step.name} sent the work back to ${next.name} ${round === 2 ? "once" : `${round - 1} times`}, and this factory allows ${fixRounds} fix round${fixRounds === 1 ? "" : "s"}`,
					at,
				});
				return { value: false, events };
			}
			events.push({
				type: "run.step.started",
				runId: run.id,
				visit: visit + 1,
				step: next.id,
				agentId: agent.id,
				...(row.playbookId === null ? {} : { playbookId: row.playbookId }),
				brief: nextBrief ?? "",
			});
			return { value: true, events };
		});

	/** The brief of a visit that starts a new session: the task, playbook brief, step, handoffs, and the change so far. */
	const visitBrief = async (
		run: Run,
		workflow: Workflow,
		visit: StepRow,
		diff: () => Promise<string>,
	): Promise<string> => {
		const step = stepOf(workflow, visit.stepId);
		const round = stepRows(db.read, run.id).filter(
			(candidate) =>
				candidate.stepId === visit.stepId && candidate.visit <= visit.visit,
		).length;
		const { handoff, earlierHandoffs } = handoffsInto(
			db.read,
			run.id,
			visit.visit,
			visit.stepId,
		);
		const row = requireRun(db.read, run.id);
		const playbook =
			visit.playbookBrief !== null && row.playbookName !== null
				? { name: row.playbookName, brief: visit.playbookBrief }
				: undefined;
		return stepBrief({
			taskBrief: run.brief,
			workflow,
			step,
			round,
			fixRounds:
				run.task === undefined ? 0 : fixRoundsOf(db.read, run.task.factoryId),
			...(playbook === undefined ? {} : { playbook }),
			...(handoff === undefined ? {} : { handoff }),
			...(earlierHandoffs.length === 0 ? {} : { earlierHandoffs }),
			...(handoff === undefined ? {} : { diff: await diff() }),
		});
	};

	const finish = (id: RunId, state: Ended) => {
		db.commit((tx) => {
			const { changes } = tx
				.update(runs)
				.set(endColumns(state))
				.where(and(eq(runs.id, id), eq(runs.state, "running")))
				.run();
			return { value: undefined, events: changes > 0 ? changed(id) : [] };
		});
	};

	const recordModel = (
		runId: RunId,
		visit: number | undefined,
		model: string,
	) => {
		db.commit((tx) => {
			if (visit !== undefined) {
				const existing = tx
					.select({ model: runSteps.model })
					.from(runSteps)
					.where(and(eq(runSteps.runId, runId), eq(runSteps.visit, visit)))
					.get();
				if (existing === undefined || existing.model === model) {
					return { value: undefined, events: [] };
				}
				tx.update(runSteps)
					.set({ model })
					.where(and(eq(runSteps.runId, runId), eq(runSteps.visit, visit)))
					.run();
				return { value: undefined, events: [] };
			}
			const existing = tx
				.select({ model: runs.model })
				.from(runs)
				.where(eq(runs.id, runId))
				.get();
			if (existing === undefined || existing.model === model) {
				return { value: undefined, events: [] };
			}
			tx.update(runs).set({ model }).where(eq(runs.id, runId)).run();
			return { value: undefined, events: [] };
		});
	};

	const recordStepUsage = (
		runId: RunId,
		visit: number,
		usage: Usage,
		notify = false,
	) => {
		db.commit((tx) => {
			const existing = tx
				.select()
				.from(runSteps)
				.where(and(eq(runSteps.runId, runId), eq(runSteps.visit, visit)))
				.get();
			if (existing === undefined) return { value: undefined, events: [] };
			const merged = mergeUsage(stepUsage(existing), usage);
			tx.update(runSteps)
				.set({
					costUsd: merged.costUsd,
					inputTokens: merged.inputTokens,
					outputTokens: merged.outputTokens,
					cacheReadTokens: merged.cacheReadTokens,
					cacheCreationTokens: merged.cacheCreationTokens,
					usageAt: now().toISOString(),
				})
				.where(and(eq(runSteps.runId, runId), eq(runSteps.visit, visit)))
				.run();
			return { value: undefined, events: notify ? changed(runId) : [] };
		});
	};

	const ownerOf = (id: RunId): RequestOwner => ({ kind: "run", runId: id });
	const scopeOf = (
		run: Run,
		agent: AgentSummary,
		allowNpmInstallScripts: boolean,
	): GateScope => ({
		subject: agent.id,
		agentName: agent.name,
		owner: ownerOf(run.id),
		ownerLabel: firstLine(run.brief),
		projectId: run.projectId,
		allowNpmInstallScripts,
		...(run.task === undefined
			? {}
			: {
					trustProfile: (read) =>
						trustProfileOf(
							read,
							(run.task as NonNullable<Run["task"]>).factoryId,
						),
				}),
	});

	const recordEvent = (event: ServerEvent) => {
		try {
			db.commit(() => ({ value: undefined, events: [event] }));
		} catch {
			// Ignore late callbacks firing after the database closed on shutdown.
		}
	};

	/**
	 * Runs the run's agent sessions until the run ends or waits. A run that follows a workflow runs one session per step
	 * visit in its worktree and hands off after each, until a handoff ends it. Resolves `settled` when a handoff already
	 * wrote the run's end, and `undefined` when the signal aborted.
	 */
	const drive = async (
		run: Run,
		resume: Resume | undefined,
		signal: AbortSignal,
	): Promise<Ended | "waiting" | "settled" | undefined> => {
		const failed = (reason: RunFailure, message: string): Ended => ({
			kind: "failed",
			reason,
			message,
			at: new Date().toISOString(),
		});
		let opened = false;
		let proxy: RegistryProxy | undefined;
		let prepared: PreparedRunPackages | undefined;
		const pendingInstalls = new Map<string, DetectedInstall>();
		try {
			for (;;) {
				const visit =
					run.workflow === undefined
						? undefined
						: currentVisit(db.read, run.id);
				const agentOf: AgentSummary =
					visit === undefined
						? run.agent
						: { id: visit.agentId, name: visit.agentName };
				let session: Pick<Session, "agent" | "project" | "tools" | "step">;
				let worktree: Worktree;
				let runAccess: FolderAccess;
				let allowNpmInstallScripts = false;
				let brief = run.brief;
				try {
					const project = projects.get(run.projectId);
					allowNpmInstallScripts = project.runSettings.allowNpmInstallScripts;
					const agent = agents.getAgent(agentOf.id);
					const workflow =
						run.workflow === undefined
							? undefined
							: workflowOf(db.read, run.workflow.id);
					const isFreshStart =
						resume === undefined && !opened && (visit?.visit ?? 0) === 0;
					worktree = isFreshStart
						? await worktrees.open(
								run.id,
								run.repo,
								agentOf,
								signal,
								visit?.base ?? undefined,
							)
						: worktrees.reopen(run.id, run.repo, agentOf);
					if (!opened) {
						const inspected = await inspectDirectoryPackages(worktree.path);
						prepared = await prepareRunPackages({
							scratch: worktree.scratch,
							config: {
								runsCanInstallPackages:
									project.runSettings.runsCanInstallPackages,
								allowNpmInstallScripts,
								allowedRegistries: inspected.allowedRegistries,
							},
							now: now(),
						});
						if (project.runSettings.runsCanInstallPackages) {
							proxy = await startRegistryProxy({
								allowedRegistries: inspected.allowedRegistries,
								onRefused: (refused) => {
									if (signal.aborted) return;
									recordEvent({
										type: "run.network.refused",
										runId: run.id,
										host: refused.host,
										...(refused.port === undefined
											? {}
											: { port: refused.port }),
										...(refused.method === undefined
											? {}
											: { method: refused.method }),
										reason: refused.reason,
										source: "proxy",
									});
								},
							});
						}
						runAccess = {
							...worktree.access,
							commands: {
								read: [...worktree.access.commands.read, ...prepared.readPaths],
								write: [
									...worktree.access.commands.write,
									...prepared.writePaths,
								],
							},
						};
						if (isFreshStart) {
							const setupCmd = resolveSetupCommand(
								project.runSettings.setupCommand,
								inspected.detectedSetupCommand,
							);
							if (setupCmd !== null) {
								const setupInstall = detectInstallCommand(setupCmd);
								const bypass = checkPackageManagerBypass(setupCmd, {
									allowNpmInstallScripts,
								});
								if (bypass !== undefined) {
									recordEvent({
										type: "run.setup",
										runId: run.id,
										command: setupCmd,
										status: "failed",
										exitCode: 1,
										output: bypass,
									});
									if (setupInstall !== undefined) {
										recordEvent({
											type: "run.install",
											runId: run.id,
											manager: setupInstall.manager,
											command: setupCmd,
											source: "setup",
											outcome: "refused",
											detail: bypass,
										});
									}
									return failed(
										"setup_failed",
										`Setup command refused: ${bypass}`,
									);
								}
								recordEvent({
									type: "run.setup",
									runId: run.id,
									command: setupCmd,
									status: "started",
								});
								if (setupInstall !== undefined) {
									recordEvent({
										type: "run.install",
										runId: run.id,
										manager: setupInstall.manager,
										command: setupCmd,
										source: "setup",
										outcome: "started",
									});
								}
								let result: Awaited<ReturnType<typeof runSandboxedCommand>>;
								try {
									result = await runSandboxedCommand({
										command: setupCmd,
										cwd: worktree.path,
										access: runAccess,
										hiddenDirs: deps.hiddenDirs,
										env: { ...worktree.env, ...prepared.env },
										...(proxy === undefined
											? {}
											: {
													httpProxyPort: proxy.httpPort,
													socksProxyPort: proxy.socksPort,
												}),
										requireSandbox: deps.runtimeConfig.kind === "claude",
										signal,
									});
								} catch (error) {
									if (signal.aborted) return undefined;
									const msg = describe(error);
									recordEvent({
										type: "run.setup",
										runId: run.id,
										command: setupCmd,
										status: "failed",
										exitCode: 1,
										output: msg,
									});
									if (setupInstall !== undefined) {
										recordEvent({
											type: "run.install",
											runId: run.id,
											manager: setupInstall.manager,
											command: setupCmd,
											source: "setup",
											outcome: "failed",
											detail: msg,
										});
									}
									return failed(
										"setup_failed",
										formatSetupFailure(setupCmd, 1, msg),
									);
								}
								if (signal.aborted) return undefined;
								recordEvent({
									type: "run.setup",
									runId: run.id,
									command: setupCmd,
									status: result.exitCode === 0 ? "succeeded" : "failed",
									exitCode: result.exitCode,
									output: result.output,
								});
								if (setupInstall !== undefined) {
									recordEvent({
										type: "run.install",
										runId: run.id,
										manager: setupInstall.manager,
										command: setupCmd,
										source: "setup",
										outcome: result.exitCode === 0 ? "succeeded" : "failed",
										...(result.exitCode === 0
											? {}
											: { detail: truncateText(result.output, 2000) }),
									});
								}
								if (result.exitCode !== 0) {
									return failed(
										"setup_failed",
										formatSetupFailure(
											setupCmd,
											result.exitCode,
											result.output,
										),
									);
								}
							}
						}
					} else {
						runAccess = {
							...worktree.access,
							commands: {
								read: [
									...worktree.access.commands.read,
									...(prepared?.readPaths ?? []),
								],
								write: [
									...worktree.access.commands.write,
									...(prepared?.writePaths ?? []),
								],
							},
						};
					}
					opened = true;
					let steps: AgentToolSet | undefined;
					let step: Session["step"];
					if (visit !== undefined && workflow !== undefined) {
						const outcomes = outcomesOf(workflow, visit.stepId);
						steps = outcomeTools(run.id, visit.visit, outcomes);
						step = {
							id: visit.stepId,
							visit: visit.visit,
							round: stepRows(db.read, run.id).filter(
								(candidate) =>
									candidate.stepId === visit.stepId &&
									candidate.visit <= visit.visit,
							).length,
							outcomes,
						};
						if (resume === undefined) {
							const tree = worktree;
							brief = await visitBrief(run, workflow, visit, () => tree.diff());
						}
					}
					const tools = joinTools(
						boardTools(boards, project.id, agent.id),
						questions.tools(ownerOf(run.id)),
						steps,
					);
					session = {
						agent,
						project: { name: project.name, context: project.context },
						...(tools === undefined ? {} : { tools }),
						...(step === undefined ? {} : { step }),
					};
				} catch (error) {
					return signal.aborted
						? undefined
						: failed("workspace_failed", describe(error));
				}
				const scope = scopeOf(run, agentOf, allowNpmInstallScripts);
				const recordedModel =
					resume === undefined
						? undefined
						: (visit?.model ?? requireRun(db.read, run.id).model ?? undefined);
				const sessionModels =
					recordedModel !== undefined
						? { model: recordedModel }
						: resolveSessionModels(
								session.agent.model,
								settings.get().defaultModel,
							);
				const end = await runtime.run(
					{
						...session,
						...sessionModels,
						runId: run.id,
						repo: run.repo,
						brief,
						cwd: worktree.path,
						branch: worktree.branch,
						scratch: worktree.scratch,
						access: runAccess,
						gitEnv: worktree.env,
						...(prepared === undefined ? {} : { packageEnv: prepared.env }),
						...(proxy === undefined
							? {}
							: {
									networkProxy: {
										httpPort: proxy.httpPort,
										socksPort: proxy.socksPort,
										allowedRegistries: proxy.allowedRegistries,
									},
								}),
						permissions: permissions.gate(scope),
						...(resume === undefined ? {} : { resume }),
						onSessionId: (sessionId) => {
							if (signal.aborted) return;
							db.commit((tx) => {
								tx.update(runs)
									.set({ claudeSessionId: sessionId })
									.where(eq(runs.id, run.id))
									.run();
								return { value: undefined, events: [] };
							});
						},
						onModel: (model) => {
							if (signal.aborted) return;
							recordModel(run.id, visit?.visit, model);
						},
						onModelFallback: (fallback) => {
							if (signal.aborted) return;
							recordEvent({
								type: "run.model.fallback",
								runId: run.id,
								...(visit === undefined ? {} : { visit: visit.visit }),
								requestedModel: fallback.requestedModel,
								fallbackModel: fallback.fallbackModel,
								reason: fallback.reason,
							});
						},
						onPart: (part) => {
							if (signal.aborted) return;
							const extraEvents: ServerEvent[] = [];
							if (
								part.kind === "tool_call" &&
								part.name === "Bash" &&
								typeof part.input.command === "string"
							) {
								const install = detectInstallCommand(part.input.command);
								if (install !== undefined) {
									pendingInstalls.set(part.callId, install);
									extraEvents.push({
										type: "run.install",
										runId: run.id,
										manager: install.manager,
										command: install.command,
										source: "agent",
										outcome: "started",
									});
								}
							} else if (part.kind === "tool_result") {
								const install = pendingInstalls.get(part.callId);
								if (install !== undefined) {
									pendingInstalls.delete(part.callId);
									extraEvents.push({
										type: "run.install",
										runId: run.id,
										manager: install.manager,
										command: install.command,
										source: "agent",
										outcome: part.isError ? "failed" : "succeeded",
										...(part.isError
											? { detail: truncateText(part.output, 2000) }
											: {}),
									});
								}
							}
							db.commit((tx) => {
								const inserted = tx
									.insert(runParts)
									.values({
										runId: run.id,
										part,
										at: new Date().toISOString(),
										visit: visit?.visit ?? null,
									})
									.returning({ id: runParts.id })
									.get();
								return {
									value: undefined,
									events: [
										{
											type: "run.part",
											runId: run.id,
											partId: inserted.id,
											part,
											...(visit === undefined ? {} : { visit: visit.visit }),
										},
										...extraEvents,
									],
								};
							});
							if (part.kind === "tool_result") {
								permissions.finished(scope.owner, part.callId);
							}
						},
					},
					signal,
				);
				if (end.model !== undefined) {
					recordModel(run.id, visit?.visit, end.model);
				}
				if (visit !== undefined && end.usage !== undefined) {
					recordStepUsage(run.id, visit.visit, end.usage, signal.aborted);
				}
				if (signal.aborted) return undefined;
				if (end.kind === "waiting") {
					if (!agents.listAgents().some((agent) => agent.id === agentOf.id)) {
						permissions.endTurn(scope.owner);
						return failed("cancelled", agentGone);
					}
					// The request first: a stop between the two writes leaves a working run with a waiting request, which `recover` reads as waiting.
					permissions.ask(scope, end.call);
					db.commit((tx) => {
						const { changes } = tx
							.update(runs)
							.set({
								claudeSessionId: end.sessionId,
								waitingSince: new Date().toISOString(),
							})
							.where(and(eq(runs.id, run.id), eq(runs.state, "running")))
							.run();
						return {
							value: undefined,
							events: changes > 0 ? changed(run.id) : [],
						};
					});
					return "waiting";
				}
				permissions.endTurn(scope.owner);
				if (end.kind === "failed") return failed("agent_failed", end.message);
				let head: string;
				try {
					head = await worktree.commitAll(commitMessage(run, visit?.stepId));
				} catch (error) {
					// Sealing is not abortable, so a throw here is a real failure even mid-shutdown.
					return failed("workspace_failed", describe(error));
				}
				if (visit === undefined) {
					return { kind: "succeeded", head, at: new Date().toISOString() };
				}
				if (!handOff(run, visit.visit, head)) return "settled";
				resume = undefined;
			}
		} finally {
			await proxy?.close();
		}
	};

	const stop = (id: RunId, message: string, withdrawn: string): boolean => {
		live.get(id)?.controller.abort();
		permissions.withdraw(ownerOf(id), withdrawn);
		return db.commit((tx) => {
			const { changes } = tx
				.update(runs)
				.set(
					endColumns({
						kind: "failed",
						reason: "cancelled",
						message,
						at: new Date().toISOString(),
					}),
				)
				.where(and(eq(runs.id, id), eq(runs.state, "running")))
				.run();
			return { value: changes > 0, events: changes > 0 ? changed(id) : [] };
		});
	};

	const launch = (run: Run, resume?: Resume) => {
		const controller = new AbortController();
		const settled = drive(run, resume, controller.signal)
			.then((state) => {
				if (state !== undefined && state !== "waiting" && state !== "settled") {
					finish(run.id, state);
				}
				return state;
			})
			.catch((error: unknown) => {
				console.error(`run ${run.id} ended without a state`, error);
				return undefined;
			})
			.then((state) => {
				live.delete(run.id);
				// The answer can arrive before the run says it waits.
				if (state === "waiting") carryOn(run.id);
			});
		live.set(run.id, { controller, settled });
	};

	const carryOn = (id: RunId) => {
		if (closing !== undefined || live.has(id)) return;
		const row = db.read.select().from(runs).where(eq(runs.id, id)).get();
		if (row?.state !== "running" || row.waitingSince === null) return;
		const unsettled = permissions.unsettled(ownerOf(id));
		if (unsettled?.kind === "waiting") return;
		const { claudeSessionId } = row;
		if (claudeSessionId === null) return;
		const resumed = db.commit((tx) => {
			const { changes } = tx
				.update(runs)
				.set({ waitingSince: null })
				.where(and(eq(runs.id, id), isNotNull(runs.waitingSince)))
				.run();
			return { value: changes > 0, events: changes > 0 ? changed(id) : [] };
		});
		if (!resumed) return;
		launch(get(id), { sessionId: claudeSessionId });
	};

	return {
		list() {
			const steps = new Map<RunId, StepRow[]>();
			for (const step of db.read
				.select()
				.from(runSteps)
				.orderBy(asc(runSteps.visit))
				.all()) {
				steps.set(step.runId, [...(steps.get(step.runId) ?? []), step]);
			}
			return db.read
				.select()
				.from(runs)
				.orderBy(desc(runs.startedAt), desc(rowid))
				.all()
				.map((row) => toRun(row, worktrees, steps.get(row.id) ?? []));
		},

		start(input) {
			if (closing !== undefined) throw new Error("the runs store is closed");
			const project = projects.get(input.projectId);
			const repo = project.repos.find((r) =>
				sameRepoKey(repoKey(r), input.repo),
			);
			if (!repo) {
				throw new ApiError({
					code: "not_found",
					message: `the project has no repo ${input.repo}`,
				});
			}
			const agent = agents.getAgent(input.agentId);
			const id = RunId.parse(randomUUID());
			db.commit((tx) => {
				tx.insert(runs)
					.values({
						id,
						projectId: project.id,
						repoKind: repo.kind,
						repoKey: repoKey(repo),
						repoDefaultBranch: repo.defaultBranch,
						agentId: agent.id,
						agentName: agent.name,
						brief: input.brief,
						state: "running",
						startedAt: new Date().toISOString(),
					})
					.run();
				return { value: undefined, events: changed(id) };
			});
			const run = get(id);
			launch(run);
			return run;
		},

		startEach(pick) {
			if (closing !== undefined) return [];
			const ids = db.commit((tx) => {
				const startedAt = new Date().toISOString();
				const events: ServerEvent[] = [];
				const ids = pick(tx).map((input) => {
					const id = RunId.parse(randomUUID());
					const firstBrief = input.playbook?.briefs[input.first.step] ?? null;
					tx.insert(runs)
						.values({
							id,
							projectId: input.projectId,
							repoKind: input.repo.kind,
							repoKey: repoKey(input.repo),
							repoDefaultBranch: input.repo.defaultBranch,
							agentId: input.agent.id,
							agentName: input.agent.name,
							brief: input.brief,
							state: "running",
							startedAt,
							taskId: input.taskId,
							factoryId: input.factoryId,
							workflowId: input.workflowId,
							resumedFrom: input.resumedFrom ?? null,
							playbookId: input.playbook?.id ?? null,
							playbookName: input.playbook?.name ?? null,
							playbookBriefs: input.playbook
								? { ...input.playbook.briefs }
								: null,
						})
						.run();
					tx.insert(runSteps)
						.values({
							runId: id,
							visit: 0,
							stepId: input.first.step,
							agentId: input.first.agent.id,
							agentName: input.first.agent.name,
							base: input.first.base ?? null,
							playbookBrief: firstBrief,
							startedAt,
						})
						.run();
					events.push(...changed(id), {
						type: "run.step.started",
						runId: id,
						visit: 0,
						step: input.first.step,
						agentId: input.first.agent.id,
						...(input.playbook === undefined
							? {}
							: { playbookId: input.playbook.id }),
						brief: firstBrief ?? "",
					});
					return id;
				});
				return { value: ids, events };
			});
			return ids.map((id) => {
				const run = get(id);
				launch(run);
				return run;
			});
		},

		get,

		parts(id) {
			requireRun(db.read, id);
			return db.read
				.select()
				.from(runParts)
				.where(eq(runParts.runId, id))
				.orderBy(asc(runParts.id))
				.all()
				.map((row) => ({
					id: row.id,
					part: TranscriptPart.parse(row.part),
					at: row.at,
					...(row.visit === null ? {} : { visit: row.visit }),
				}));
		},

		activity(id) {
			requireRun(db.read, id);
			const rows = db.read
				.select()
				.from(eventsTable)
				.where(
					inArray(eventsTable.type, [
						"run.setup",
						"run.install",
						"run.network.refused",
						"run.model.fallback",
					]),
				)
				.orderBy(asc(eventsTable.seq))
				.all();
			const entries: RunActivityEntry[] = [];
			for (const row of rows) {
				const parsed = StoredEvent.safeParse({
					...row.data,
					type: row.type,
					seq: row.seq,
					at: row.at,
				});
				if (!parsed.success) continue;
				const event = parsed.data;
				if (event.type === "run.setup" && event.runId === id) {
					entries.push({
						seq: event.seq,
						at: event.at,
						kind: "setup",
						command: event.command,
						status: event.status,
						...(event.exitCode === undefined
							? {}
							: { exitCode: event.exitCode }),
						...(event.output === undefined ? {} : { output: event.output }),
					});
				} else if (event.type === "run.install" && event.runId === id) {
					entries.push({
						seq: event.seq,
						at: event.at,
						kind: "install",
						manager: event.manager,
						command: event.command,
						source: event.source,
						outcome: event.outcome,
						...(event.detail === undefined ? {} : { detail: event.detail }),
					});
				} else if (event.type === "run.network.refused" && event.runId === id) {
					entries.push({
						seq: event.seq,
						at: event.at,
						kind: "network_refused",
						host: event.host,
						...(event.port === undefined ? {} : { port: event.port }),
						...(event.method === undefined ? {} : { method: event.method }),
						reason: event.reason,
						source: event.source,
					});
				} else if (event.type === "run.model.fallback" && event.runId === id) {
					entries.push({
						seq: event.seq,
						at: event.at,
						kind: "model_fallback",
						...(event.visit === undefined ? {} : { visit: event.visit }),
						requestedModel: event.requestedModel,
						fallbackModel: event.fallbackModel,
						reason: event.reason,
					});
				}
			}
			return entries;
		},

		cancel(id) {
			const row = requireRun(db.read, id);
			if (
				row.state !== "running" ||
				!stop(id, "cancelled by user", "The run was cancelled.")
			) {
				throw new ApiError({
					code: "conflict",
					message: "run has already ended",
				});
			}
			return get(id);
		},

		agentDeleted(agentId) {
			const waiting = db.read
				.select({ id: runs.id, agentId: runs.agentId })
				.from(runs)
				.where(and(eq(runs.state, "running"), isNotNull(runs.waitingSince)))
				.all();
			for (const { id, agentId: runAgent } of waiting) {
				const working = currentVisit(db.read, id)?.agentId ?? runAgent;
				if (working === agentId) stop(id, agentGone, "The agent was deleted.");
			}
		},

		carryOn(id) {
			carryOn(id);
		},

		recover() {
			const unfinished = db.read
				.select()
				.from(runs)
				.where(eq(runs.state, "running"))
				.all();
			for (const row of unfinished) {
				if (live.has(row.id)) continue;
				const unsettled = permissions.unsettled(ownerOf(row.id));
				if (row.waitingSince !== null) {
					carryOn(row.id);
					continue;
				}
				if (unsettled?.kind === "waiting") {
					db.commit((tx) => {
						tx.update(runs)
							.set({ waitingSince: new Date().toISOString() })
							.where(and(eq(runs.id, row.id), eq(runs.state, "running")))
							.run();
						return { value: undefined, events: changed(row.id) };
					});
					continue;
				}
				if (unsettled?.kind === "answered" && row.claudeSessionId !== null) {
					launch(toRunOf(db.read, row), {
						sessionId: row.claudeSessionId,
						...(unsettled.prompt === undefined
							? {}
							: { prompt: unsettled.prompt }),
					});
					continue;
				}
				if (unsettled?.kind === "unknown") {
					permissions.lostTrack(unsettled.request.id);
				}
				finish(row.id, {
					kind: "failed",
					reason: "interrupted",
					message:
						unsettled?.kind === "unknown"
							? `the server stopped while an action you allowed was running: ${unsettled.request.action.target}. It is not known whether it finished`
							: "the server stopped during the run",
					at: new Date().toISOString(),
				});
			}
		},

		close() {
			closing ??= (async () => {
				const drivers = [...live.values()];
				for (const { controller } of drivers) controller.abort();
				await Promise.all(drivers.map(({ settled }) => settled));
			})();
			return closing;
		},
	};
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function truncateText(text: string, limit: number): string {
	return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`;
}

function formatSetupFailure(
	command: string,
	exitCode: number,
	output: string,
): string {
	const header = `Setup command \`${command}\` failed with exit code ${exitCode}.`;
	const trimmed = output.trim();
	return trimmed === ""
		? header
		: `${header}\n\n${truncateText(trimmed, 8000)}`;
}

function requireRun(read: Reader, id: RunId) {
	const row = read.select().from(runs).where(eq(runs.id, id)).get();
	if (!row) throw new ApiError(notFound("run").error);
	return row;
}

function endColumns(state: Ended) {
	switch (state.kind) {
		case "succeeded":
			return {
				state: state.kind,
				head: state.head,
				endedAt: state.at,
				waitingSince: null,
			};
		case "failed":
			return {
				state: state.kind,
				waitingSince: null,
				reason: state.reason,
				message: state.message,
				endedAt: state.at,
			};
	}
}

function firstLine(text: string): string {
	const [line = ""] = text.split("\n");
	return [...line].slice(0, 72).join("");
}

function commitMessage(run: Run, step?: string): string {
	return `${firstLine(run.brief)}\n\nHoneypot-Run: ${run.id}${step === undefined ? "" : `\nHoneypot-Step: ${step}`}`;
}

function stepUsage(row: StepRow): Usage | undefined {
	if (row.costUsd === null) return undefined;
	return {
		costUsd: row.costUsd,
		inputTokens: row.inputTokens ?? 0,
		outputTokens: row.outputTokens ?? 0,
		cacheReadTokens: row.cacheReadTokens ?? 0,
		cacheCreationTokens: row.cacheCreationTokens ?? 0,
	};
}

function toRunStep(row: StepRow): RunStep {
	const usage = stepUsage(row);
	return {
		visit: row.visit,
		step: row.stepId,
		agent: { id: row.agentId, name: row.agentName },
		startedAt: row.startedAt,
		...(row.base === null ? {} : { base: row.base }),
		...(row.playbookBrief === null ? {} : { brief: row.playbookBrief }),
		...(row.outcome === null || row.note === null
			? {}
			: { report: { outcome: row.outcome, note: row.note } }),
		...(row.to === null || row.head === null || row.endedAt === null
			? {}
			: { handoff: { to: row.to, head: row.head, at: row.endedAt } }),
		...(usage === undefined ? {} : { usage }),
		...(row.model === null ? {} : { model: row.model }),
	};
}

function toRun(
	row: RunRow,
	worktrees: Worktrees,
	steps: readonly StepRow[],
): Run {
	return {
		id: row.id,
		projectId: row.projectId,
		repo: repoRef(row.repoKind, row.repoKey, row.repoDefaultBranch),
		agent: { id: row.agentId, name: row.agentName },
		brief: row.brief,
		branch: runBranch(row.id),
		worktree: worktrees.locate(row.id).path,
		state: toState(row),
		startedAt: row.startedAt,
		...(row.taskId !== null && row.factoryId !== null
			? { task: { id: row.taskId, factoryId: row.factoryId } }
			: {}),
		...(row.workflowId === null
			? {}
			: { workflow: { id: row.workflowId, steps: steps.map(toRunStep) } }),
		...(row.playbookId !== null && row.playbookName !== null
			? { playbook: { id: row.playbookId, name: row.playbookName } }
			: {}),
		...(row.resumedFrom === null ? {} : { resumedFrom: row.resumedFrom }),
		...(row.model === null ? {} : { model: row.model }),
	};
}

function toState(row: RunRow): RunState {
	const { state, head, reason, message, endedAt } = row;
	switch (state) {
		case "running":
			return row.waitingSince === null
				? { kind: state }
				: { kind: "waiting", since: row.waitingSince };
		case "succeeded":
			if (head !== null && endedAt !== null) {
				return { kind: state, head, at: endedAt };
			}
			break;
		case "failed":
			if (reason !== null && message !== null && endedAt !== null) {
				return {
					kind: state,
					reason: RunFailure.parse(reason),
					message,
					at: endedAt,
				};
			}
			break;
	}
	throw new Error(`run ${row.id} breaks the ${state} column check`);
}
