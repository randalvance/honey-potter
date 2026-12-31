import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Database, Reader } from "../../db.ts";
import type { ServerEvent } from "../../events.ts";
import { agentGitEnv } from "../../git.ts";
import { ApiError, notFound } from "../../http.ts";
import type { Boards } from "../boards/store.ts";
import { boardTools } from "../boards/tools.ts";
import { botAvatarUrl } from "../bots/avatars.ts";
import { type BotId, emptyProfile, type MemoryNote } from "../bots/model.ts";
import { bots as botsTable } from "../bots/schema.ts";
import type { Bots } from "../bots/store.ts";
import type { RequestOwner } from "../permissions/model.ts";
import type { GateScope, PermissionsStore } from "../permissions/store.ts";
import {
	type Project,
	type ProjectId,
	type RepoKey,
	type RepoRef,
	repoKey,
	repoRef,
	sameRepoKey,
} from "../projects/model.ts";
import type { Projects } from "../projects/store.ts";
import type { QuestionsStore } from "../questions/store.ts";
import { TranscriptPart } from "../runs/model.ts";
import {
	type AgentToolSet,
	type ChatTurn,
	joinTools,
	type RuntimeAdapter,
} from "../runs/runtime.ts";
import { resolveSessionModels } from "../settings/model.ts";
import type { Settings } from "../settings/store.ts";
import {
	type Chat,
	type ChatBot,
	ChatId,
	type ChatMessage,
	ChatMessageId,
	ChatMessageStatus,
	type NewChat,
	type SendChatMessage,
} from "./model.ts";
import { chatMessages, chats } from "./schema.ts";
import { threadSystemGuidance, threadTools } from "./thread-tools.ts";

export interface ChatDetail {
	readonly chat: Chat;
	readonly messages: ChatMessage[];
	/** Worker chats started from this thread, newest first. Empty for non-threads. */
	readonly workers: Chat[];
}

export interface StartWorkerChat {
	readonly parentThreadId: ChatId;
	readonly botId: BotId;
	readonly projectId: ProjectId;
	readonly repo?: RepoKey;
	readonly message: string;
}

export interface CompanionToolContext {
	readonly chatId: ChatId;
	readonly projectId?: ProjectId;
	readonly companionBotId?: BotId;
}

export interface Chats {
	/** Ordered newest `updatedAt` first. */
	list(): Chat[];
	/** Worker chats started from one thread, newest `updatedAt` first. */
	listWorkers(parentThreadId: ChatId): Chat[];
	/** Throws `not_found` for a missing chat. */
	get(id: ChatId): ChatDetail;
	/** Creates a chat or bot thread, appends the first user message and streaming assistant message, and starts the first turn. */
	create(input: NewChat): ChatDetail;
	/** Starts a worker chat in a project linked back to its parent thread. */
	startWorker(input: StartWorkerChat): ChatDetail;
	/** Appends a follow-up user message and starts a resumed turn. Threads always accept messages (interrupting any active turn); normal and worker chats throw `conflict` while running or waiting. */
	send(id: ChatId, input: SendChatMessage): ChatDetail;
	/** Stops a running or waiting turn, marks its streaming message `stopped`, and withdraws its request. Throws `not_found` for a missing chat. */
	stop(id: ChatId): Chat;
	/** Deletes a chat and its messages, and withdraws its request. Idempotent. */
	remove(id: ChatId): void;
	/** Carries a waiting chat's turn on once its request has an answer. Does nothing for any other chat. Idempotent. */
	carryOn(id: ChatId): void;
	/** Attaches the companion's Honey Potter tools provider once the dependent stores exist. */
	attachCompanionTools(
		build: (context: CompanionToolContext) => AgentToolSet,
	): void;
	/**
	 * Settles every chat a previous process left unfinished. A chat that waits for an answer keeps waiting.
	 * A chat whose answer the agent never got carries on and applies it once. A chat that was working fails
	 * and its streaming message becomes `stopped`. The error says so when an allowed action was running,
	 * because nobody knows whether it finished. Idempotent.
	 */
	recover(): void;
	/** Aborts every live turn without writing and resolves once all in-flight turns settle. */
	close(): Promise<void>;
}

const rowid = sql`rowid`;
const maxWorkerReportChars = 8_000;

export function createChats(deps: {
	readonly db: Database;
	readonly projects: Projects;
	readonly bots: Bots;
	readonly boards: Boards;
	readonly permissions: PermissionsStore;
	readonly questions: QuestionsStore;
	readonly workspaceDir: string;
	readonly runtime: RuntimeAdapter;
	readonly settings: Settings;
}): Chats {
	const {
		db,
		projects,
		bots,
		boards,
		permissions,
		questions,
		runtime,
		settings,
	} = deps;
	const workspaceRoot = resolve(deps.workspaceDir);
	const live = new Map<
		ChatId,
		{ readonly controller: AbortController; readonly settled: Promise<void> }
	>();
	const generations = new Map<ChatId, number>();
	const pendingUserPrompts = new Map<ChatId, string[]>();
	const pendingWorkerReports = new Map<ChatId, string[]>();
	const inFlight = new Set<Promise<void>>();
	let closing: Promise<void> | undefined;
	let buildCompanionTools:
		| ((context: CompanionToolContext) => AgentToolSet)
		| undefined;

	const nextGeneration = (id: ChatId): number => {
		const next = (generations.get(id) ?? 0) + 1;
		generations.set(id, next);
		return next;
	};

	const changed = (
		chatId: ChatId,
		parentThreadId?: ChatId | null,
	): ServerEvent[] => [
		{ type: "chat.changed", chatId },
		...(parentThreadId != null
			? [{ type: "chat.changed" as const, chatId: parentThreadId }]
			: []),
	];

	const hydrateChats = (
		read: Reader,
		rows: readonly (typeof chats.$inferSelect)[],
	): Chat[] => {
		if (rows.length === 0) return [];
		const botIds = [
			...new Set(
				rows.map((row) => row.botId).filter((id): id is BotId => id !== null),
			),
		];
		const avatarByBot = new Map<BotId, string>();
		if (botIds.length > 0) {
			const botRows = read
				.select({ id: botsTable.id, avatarFile: botsTable.avatarFile })
				.from(botsTable)
				.where(inArray(botsTable.id, botIds))
				.all();
			for (const botRow of botRows) {
				const url = botAvatarUrl(botRow.id, botRow.avatarFile);
				if (url !== undefined) avatarByBot.set(botRow.id, url);
			}
		}

		const parentIds = [
			...new Set(
				rows
					.map((row) => row.parentThreadId)
					.filter((id): id is ChatId => id !== null),
			),
		];
		const titleByParent = new Map<ChatId, string>();
		if (parentIds.length > 0) {
			const parentRows = read
				.select({ id: chats.id, title: chats.title })
				.from(chats)
				.where(inArray(chats.id, parentIds))
				.all();
			for (const parentRow of parentRows) {
				titleByParent.set(parentRow.id, parentRow.title);
			}
		}

		return rows.map((row) => toChat(row, avatarByBot, titleByParent));
	};

	const hydrateChat = (read: Reader, row: typeof chats.$inferSelect): Chat => {
		const [chat] = hydrateChats(read, [row]);
		if (!chat) throw new Error("expected hydrated chat");
		return chat;
	};

	const listWorkers = (parentThreadId: ChatId): Chat[] => {
		const rows = db.read
			.select()
			.from(chats)
			.where(
				and(eq(chats.kind, "worker"), eq(chats.parentThreadId, parentThreadId)),
			)
			.orderBy(desc(chats.updatedAt), desc(rowid))
			.all();
		return hydrateChats(db.read, rows);
	};

	const get = (id: ChatId): ChatDetail => {
		const row = requireChat(db.read, id);
		const messages = db.read
			.select()
			.from(chatMessages)
			.where(eq(chatMessages.chatId, id))
			.orderBy(asc(rowid))
			.all()
			.map(toMessage);
		const chat = hydrateChat(db.read, row);
		const workers = chat.kind === "thread" ? listWorkers(id) : [];
		return { chat, messages, workers };
	};

	const buildTurnContext = (chat: Chat) => {
		let profile = emptyProfile;
		let soul = "";
		let memory: readonly MemoryNote[] = [];
		let botModel: string | undefined;
		let homeProjectId: ProjectId | undefined;
		if (chat.bot.kind === "companion") {
			const comp = bots.companionRuntime();
			profile = comp.profile;
			soul = comp.soul;
			memory = comp.memory;
			botModel = comp.bot?.model;
		} else {
			try {
				const bot = bots.getBot(chat.bot.botId);
				profile = bot.profile;
				soul = bot.soul;
				memory = bot.memory;
				botModel = bot.model;
				homeProjectId = bot.homeProjectId;
			} catch (error) {
				if (
					!(error instanceof ApiError && error.body.error.code === "not_found")
				) {
					throw error;
				}
			}
		}
		let project: Project | undefined;
		if (chat.projectId !== undefined) {
			try {
				project = projects.get(chat.projectId);
			} catch (error) {
				if (
					!(error instanceof ApiError && error.body.error.code === "not_found")
				) {
					throw error;
				}
			}
		}
		const sections: string[] = [];
		if (soul.trim() !== "") {
			sections.push(`# Soul\n\n${soul}`);
		}
		if (profile.systemPrompt !== "") {
			sections.push(profile.systemPrompt);
		}
		if (chat.kind === "thread") {
			let homeNote = "";
			if (homeProjectId !== undefined) {
				try {
					const home = projects.get(homeProjectId);
					homeNote = `\n\nYour home project is ${home.name} (${home.id}).`;
				} catch {
					// Home project was deleted; omit it.
				}
			}
			sections.push(`${threadSystemGuidance}${homeNote}`);
		}
		if (project !== undefined && project.context.length > 0) {
			sections.push(
				`# Context for the project ${project.name}`,
				...project.context.map((entry) => `## ${entry.title}\n\n${entry.body}`),
			);
		}
		if (chat.repo !== undefined) {
			const repoSummary =
				chat.repo.kind === "github"
					? `${chat.repo.owner}/${chat.repo.name} (default branch ${chat.repo.defaultBranch})`
					: `${chat.repo.path} (default branch ${chat.repo.defaultBranch}). You may read this folder and you may not change it. Your working directory is a separate empty folder, so name files here by absolute path. ${
							readablePath(chat.repo) === undefined
								? "Read it with the Read, Glob, and Grep tools. Bash and git cannot reach it."
								: `Run git as \`git -C "${chat.repo.path}"\` with \`status\`, \`diff\`, or \`log\`. No other git command is allowed, and neither is \`cd\` into the folder before git.`
						}`;
			sections.push(`# Repo\n\n${repoSummary}`);
		}
		if (memory.length > 0) {
			sections.push(
				"# Your memory notes",
				...memory.map((note) => `## ${note.name}\n\n${note.body}`),
			);
		}
		return {
			systemPrompt: sections.filter((section) => section !== "").join("\n\n"),
			skills: profile.skills,
			mcpServers: profile.mcpServers,
			botModel,
		};
	};

	const ownerOf = (id: ChatId): RequestOwner => ({ kind: "chat", chatId: id });
	const scopeOf = (chat: Chat): GateScope => ({
		subject: chat.bot.kind === "bot" ? chat.bot.botId : "companion",
		botName:
			chat.bot.kind === "bot"
				? chat.bot.name
				: (bots.companion().bot?.name ?? "Companion"),
		owner: ownerOf(chat.id),
		ownerLabel: chat.title,
		...(chat.projectId === undefined ? {} : { projectId: chat.projectId }),
	});

	const startWorker = (input: StartWorkerChat): ChatDetail => {
		if (closing !== undefined) throw new Error("the chats store is closed");
		const parent = requireChat(db.read, input.parentThreadId);
		if (parent.kind !== "thread") {
			throw new ApiError({
				code: "invalid_request",
				message: "worker chats can only be started from a bot thread",
				issues: [{ path: "parentThreadId", message: "must be a thread" }],
			});
		}
		const project = projects.get(input.projectId);
		let repo: RepoRef | undefined;
		if (input.repo !== undefined) {
			const requestedRepo = input.repo;
			const matched = project.repos.find((r) =>
				sameRepoKey(repoKey(r), requestedRepo),
			);
			if (!matched) {
				throw new ApiError({
					code: "not_found",
					message: `the project has no repo ${input.repo}`,
				});
			}
			repo = matched;
		} else if (project.repos.length > 0) {
			repo = project.repos.find((r) => r.kind === "local") ?? project.repos[0];
		}

		const botRecord = bots.getBot(input.botId);
		const id = ChatId.parse(randomUUID());
		const userMessageId = ChatMessageId.parse(randomUUID());
		const assistantMessageId = ChatMessageId.parse(randomUUID());
		const now = new Date().toISOString();
		db.commit((tx) => {
			tx.insert(chats)
				.values({
					id,
					kind: "worker",
					title: chatTitle(input.message),
					botKind: "bot",
					botId: botRecord.id,
					botName: botRecord.name,
					projectId: project.id,
					parentThreadId: parent.id,
					workerReportedAt: null,
					repoKind: repo?.kind ?? null,
					repoKey: repo ? repoKey(repo) : null,
					repoDefaultBranch: repo?.defaultBranch ?? null,
					claudeSessionId: null,
					status: "running",
					error: null,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			tx.insert(chatMessages)
				.values([
					{
						id: userMessageId,
						chatId: id,
						role: "user",
						parts: [{ kind: "text", text: input.message }],
						status: "done",
						createdAt: now,
					},
					{
						id: assistantMessageId,
						chatId: id,
						role: "assistant",
						parts: [],
						status: "streaming",
						createdAt: now,
					},
				])
				.run();
			return { value: undefined, events: changed(id, parent.id) };
		});
		const detail = get(id);
		launchTurn(
			detail.chat,
			assistantMessageId,
			{ prompt: input.message },
			undefined,
		);
		return detail;
	};

	const flushWorkerReports = (threadId: ChatId) => {
		if (closing !== undefined || live.has(threadId)) return;
		const queued = pendingWorkerReports.get(threadId);
		if (!queued || queued.length === 0) return;
		const parent = db.read
			.select()
			.from(chats)
			.where(eq(chats.id, threadId))
			.get();
		if (
			parent?.kind !== "thread" ||
			parent.status === "running" ||
			parent.status === "waiting"
		) {
			return;
		}
		pendingWorkerReports.delete(threadId);
		const reportPrompt = queued.join("\n\n---\n\n");
		const userMessageId = ChatMessageId.parse(randomUUID());
		const assistantMessageId = ChatMessageId.parse(randomUUID());
		const now = new Date().toISOString();
		const gen = nextGeneration(threadId);
		const committed = db.commit((tx) => {
			const row = tx.select().from(chats).where(eq(chats.id, threadId)).get();
			if (!row || row.status === "running" || row.status === "waiting") {
				return { value: undefined, events: [] };
			}
			tx.update(chats)
				.set({ status: "running", error: null, updatedAt: now })
				.where(eq(chats.id, threadId))
				.run();
			tx.insert(chatMessages)
				.values([
					{
						id: userMessageId,
						chatId: threadId,
						role: "user",
						parts: [{ kind: "text", text: reportPrompt }],
						status: "done",
						createdAt: now,
					},
					{
						id: assistantMessageId,
						chatId: threadId,
						role: "assistant",
						parts: [],
						status: "streaming",
						createdAt: now,
					},
				])
				.run();
			return {
				value: { resumeSessionId: row.claudeSessionId ?? undefined },
				events: changed(threadId),
			};
		});
		if (committed === undefined) {
			const existing = pendingWorkerReports.get(threadId) ?? [];
			pendingWorkerReports.set(threadId, [reportPrompt, ...existing]);
			return;
		}
		const fresh = db.read
			.select()
			.from(chats)
			.where(eq(chats.id, threadId))
			.get();
		if (!fresh) return;
		launchTurn(
			hydrateChat(db.read, fresh),
			assistantMessageId,
			{ prompt: reportPrompt },
			committed.resumeSessionId,
			gen,
		);
	};

	const reportWorkerToThread = (workerRow: typeof chats.$inferSelect) => {
		const parentThreadId = workerRow.parentThreadId;
		if (
			closing !== undefined ||
			workerRow.kind !== "worker" ||
			parentThreadId === null ||
			workerRow.workerReportedAt !== null
		) {
			return;
		}
		const claimed = db.commit((tx) => {
			const { changes } = tx
				.update(chats)
				.set({ workerReportedAt: new Date().toISOString() })
				.where(and(eq(chats.id, workerRow.id), isNull(chats.workerReportedAt)))
				.run();
			return {
				value: changes > 0,
				events: changes > 0 ? changed(parentThreadId) : [],
			};
		});
		if (!claimed) return;

		const parent = db.read
			.select()
			.from(chats)
			.where(eq(chats.id, parentThreadId))
			.get();
		if (parent?.kind !== "thread") return;

		let projectLabel = "";
		if (workerRow.projectId !== null) {
			try {
				projectLabel = ` in ${projects.get(workerRow.projectId).name}`;
			} catch {
				// Project deleted; omit name.
			}
		}

		let reportText: string;
		if (workerRow.status === "failed") {
			const reason = quoteLines(workerRow.error ?? "Unknown error");
			reportText = `Worker chat "${workerRow.title}"${projectLabel} failed (${workerRow.id}):\n\n${reason}`;
		} else {
			const messages = db.read
				.select()
				.from(chatMessages)
				.where(
					and(
						eq(chatMessages.chatId, workerRow.id),
						eq(chatMessages.role, "assistant"),
						eq(chatMessages.status, "done"),
					),
				)
				.orderBy(desc(rowid))
				.all()
				.map(toMessage);
			const latest = messages[0];
			const rawText =
				latest?.parts
					.filter(
						(part): part is Extract<typeof part, { kind: "text" }> =>
							part.kind === "text",
					)
					.map((part) => part.text)
					.join("\n\n")
					.trim() ?? "";
			const trimmed =
				rawText.length > maxWorkerReportChars
					? `${rawText.slice(0, maxWorkerReportChars)}\n\n...(truncated)`
					: rawText;
			const body = trimmed === "" ? "> (No text output.)" : quoteLines(trimmed);
			reportText = `Worker chat "${workerRow.title}"${projectLabel} finished (${workerRow.id}):\n\n${body}`;
		}

		const queue = pendingWorkerReports.get(parentThreadId) ?? [];
		queue.push(reportText);
		pendingWorkerReports.set(parentThreadId, queue);
		flushWorkerReports(parentThreadId);
	};

	const driveTurn = async (
		chat: Chat,
		messageId: ChatMessageId,
		input: TurnInput,
		resumeSessionId: string | undefined,
		signal: AbortSignal,
	): Promise<"waiting" | undefined> => {
		const scope = scopeOf(chat);
		const chatDir = join(workspaceRoot, "chats", `chat-${chat.id}`);
		const cwd = join(chatDir, "cwd");
		const scratch = join(chatDir, "scratch");
		const context = buildTurnContext(chat);
		const repoPath = chat.repo && readablePath(chat.repo);
		const companionBotId =
			chat.bot.kind === "companion" ? bots.companion().bot?.id : undefined;
		const projectBoardTools =
			chat.projectId === undefined
				? undefined
				: boardTools(
						boards,
						chat.projectId,
						chat.bot.kind === "bot" ? chat.bot.botId : undefined,
					);
		const builtInTools =
			chat.bot.kind === "companion" && buildCompanionTools !== undefined
				? buildCompanionTools({
						chatId: chat.id,
						...(chat.projectId === undefined
							? {}
							: { projectId: chat.projectId }),
						...(companionBotId === undefined ? {} : { companionBotId }),
					})
				: chat.kind === "thread" && chat.bot.kind === "bot"
					? joinTools(
							threadTools({
								threadId: chat.id,
								botId: chat.bot.botId,
								bots,
								projects,
								startWorker,
								listWorkers,
								getChat: get,
							}),
							projectBoardTools,
						)
					: projectBoardTools;
		const tools = joinTools(builtInTools, questions.tools(scope.owner));

		const failTurn = (message: string, sessionId?: string) => {
			if (signal.aborted) return;
			db.commit((tx) => {
				const now = new Date().toISOString();
				tx.update(chatMessages)
					.set({ status: "error" })
					.where(
						and(
							eq(chatMessages.id, messageId),
							eq(chatMessages.status, "streaming"),
						),
					)
					.run();
				const { changes } = tx
					.update(chats)
					.set({
						status: "failed",
						error: message,
						...(sessionId === undefined ? {} : { claudeSessionId: sessionId }),
						updatedAt: now,
					})
					.where(and(eq(chats.id, chat.id), eq(chats.status, "running")))
					.run();
				return {
					value: undefined,
					events: changes > 0 ? changed(chat.id, chat.parentThreadId) : [],
				};
			});
		};

		try {
			await mkdir(cwd, { recursive: true });
			await mkdir(scratch, { recursive: true });
		} catch (error) {
			failTurn(error instanceof Error ? error.message : String(error));
			return undefined;
		}

		const recordMessageModel = (model: string) => {
			if (signal.aborted) return;
			db.commit((tx) => {
				const row = tx
					.select({ model: chatMessages.model })
					.from(chatMessages)
					.where(eq(chatMessages.id, messageId))
					.get();
				if (!row || row.model === model)
					return { value: undefined, events: [] };
				tx.update(chatMessages)
					.set({ model })
					.where(eq(chatMessages.id, messageId))
					.run();
				return { value: undefined, events: [] };
			});
		};

		const turnModels = resolveSessionModels(
			context.botModel,
			settings.get().defaultModel,
		);
		const end = await runtime.chat(
			{
				...turnModels,
				chatId: chat.id,
				cwd,
				scratch,
				access: {
					write: [cwd],
					read: chat.repo?.kind === "local" ? [chat.repo.path] : [],
					commands: { read: [], write: [] },
				},
				...(repoPath === undefined ? {} : { repoPath }),
				gitEnv: {
					...agentGitEnv(),
					GIT_CEILING_DIRECTORIES: chatDir,
					// `git status` otherwise rewrites the index of the folder it reads.
					GIT_OPTIONAL_LOCKS: "0",
				},
				...(resumeSessionId === undefined ? {} : { resumeSessionId }),
				systemPrompt: context.systemPrompt,
				skills: context.skills,
				mcpServers: context.mcpServers,
				...input,
				permissions: permissions.gate(scope),
				...(tools === undefined ? {} : { tools }),
				onSessionId: (sessionId) => {
					if (signal.aborted) return;
					db.commit((tx) => {
						tx.update(chats)
							.set({
								claudeSessionId: sessionId,
								updatedAt: new Date().toISOString(),
							})
							.where(eq(chats.id, chat.id))
							.run();
						return { value: undefined, events: [] };
					});
				},
				onModel: recordMessageModel,
				onPart: (part) => {
					if (signal.aborted) return;
					db.commit((tx) => {
						const row = tx
							.select({ parts: chatMessages.parts })
							.from(chatMessages)
							.where(
								and(
									eq(chatMessages.id, messageId),
									eq(chatMessages.status, "streaming"),
								),
							)
							.get();
						if (!row) return { value: undefined, events: [] };
						const nextParts = [...row.parts, part];
						tx.update(chatMessages)
							.set({ parts: nextParts })
							.where(eq(chatMessages.id, messageId))
							.run();
						tx.update(chats)
							.set({ updatedAt: new Date().toISOString() })
							.where(eq(chats.id, chat.id))
							.run();
						return {
							value: undefined,
							events: [
								{
									type: "chat.part",
									chatId: chat.id,
									messageId,
									part,
								},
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

		if (signal.aborted) return;
		if (end.model !== undefined) {
			recordMessageModel(end.model);
		}
		if (end.kind === "waiting") {
			// The request first: a stop between the two writes leaves a running chat with a waiting request, which `recover` reads as waiting.
			permissions.ask(scope, end.call);
			db.commit((tx) => {
				const { changes } = tx
					.update(chats)
					.set({
						status: "waiting",
						claudeSessionId: end.sessionId,
						updatedAt: new Date().toISOString(),
					})
					.where(and(eq(chats.id, chat.id), eq(chats.status, "running")))
					.run();
				return {
					value: undefined,
					events: changes > 0 ? changed(chat.id, chat.parentThreadId) : [],
				};
			});
			return "waiting";
		}
		permissions.endTurn(scope.owner);
		if (end.kind === "failed") {
			failTurn(end.message, end.sessionId);
			return undefined;
		}
		db.commit((tx) => {
			const now = new Date().toISOString();
			tx.update(chatMessages)
				.set({ status: "done" })
				.where(
					and(
						eq(chatMessages.id, messageId),
						eq(chatMessages.status, "streaming"),
					),
				)
				.run();
			const { changes } = tx
				.update(chats)
				.set({
					status: "idle",
					error: null,
					...(end.sessionId === undefined
						? {}
						: { claudeSessionId: end.sessionId }),
					updatedAt: now,
				})
				.where(and(eq(chats.id, chat.id), eq(chats.status, "running")))
				.run();
			return {
				value: undefined,
				events: changes > 0 ? changed(chat.id, chat.parentThreadId) : [],
			};
		});
		return undefined;
	};

	const launchTurn = (
		chat: Chat,
		messageId: ChatMessageId,
		input: TurnInput,
		resumeSessionId: string | undefined,
		generation?: number,
	) => {
		const turnGen = generation ?? nextGeneration(chat.id);
		const controller = new AbortController();
		const settled: Promise<void> = driveTurn(
			chat,
			messageId,
			input,
			resumeSessionId,
			controller.signal,
		)
			.catch((error: unknown) => {
				console.error(`chat ${chat.id} turn failed unexpectedly`, error);
				return undefined;
			})
			.then((state) => {
				if (live.get(chat.id)?.controller === controller) {
					live.delete(chat.id);
				}
				inFlight.delete(settled);
				if (controller.signal.aborted || generations.get(chat.id) !== turnGen) {
					return;
				}
				// The answer can arrive before the chat says it waits.
				if (state === "waiting") {
					carryOn(chat.id);
					return;
				}
				if (closing !== undefined) return;
				const latestRow = db.read
					.select()
					.from(chats)
					.where(eq(chats.id, chat.id))
					.get();
				if (!latestRow) return;
				if (
					latestRow.kind === "worker" &&
					(latestRow.status === "idle" || latestRow.status === "failed")
				) {
					reportWorkerToThread(latestRow);
				} else if (latestRow.kind === "thread" && latestRow.status === "idle") {
					flushWorkerReports(latestRow.id);
				}
			});
		live.set(chat.id, { controller, settled });
		inFlight.add(settled);
	};

	/** The assistant message the turn was writing when it stopped to ask. */
	const openMessage = (id: ChatId): ChatMessageId | undefined =>
		db.read
			.select({ id: chatMessages.id })
			.from(chatMessages)
			.where(
				and(eq(chatMessages.chatId, id), eq(chatMessages.status, "streaming")),
			)
			.orderBy(desc(rowid))
			.get()?.id;

	const carryOn = (id: ChatId) => {
		if (closing !== undefined || live.has(id)) return;
		const row = db.read.select().from(chats).where(eq(chats.id, id)).get();
		if (row?.status !== "waiting") return;
		const unsettled = permissions.unsettled(ownerOf(id));
		if (unsettled?.kind === "waiting") return;
		const messageId = openMessage(id);
		const { claudeSessionId } = row;
		if (messageId === undefined || claudeSessionId === null) return;
		const resumed = db.commit((tx) => {
			const { changes } = tx
				.update(chats)
				.set({ status: "running", updatedAt: new Date().toISOString() })
				.where(and(eq(chats.id, id), eq(chats.status, "waiting")))
				.run();
			return {
				value: changes > 0,
				events: changes > 0 ? changed(id, row.parentThreadId) : [],
			};
		});
		if (!resumed) return;
		launchTurn(
			hydrateChat(db.read, requireChat(db.read, id)),
			messageId,
			{ afterRequest: {} },
			claudeSessionId,
		);
	};

	return {
		list() {
			const rows = db.read
				.select()
				.from(chats)
				.orderBy(desc(chats.updatedAt), desc(rowid))
				.all();
			return hydrateChats(db.read, rows);
		},

		listWorkers,

		get,

		create(input) {
			if (closing !== undefined) throw new Error("the chats store is closed");
			const kind = input.kind ?? "chat";
			if (kind === "thread" && input.bot.kind !== "bot") {
				throw new ApiError({
					code: "invalid_request",
					message: "a thread must belong to a bot",
					issues: [{ path: "bot", message: "must be a bot" }],
				});
			}
			if (input.repo !== undefined && input.projectId === undefined) {
				throw new ApiError({
					code: "invalid_request",
					message: "repo requires projectId",
					issues: [{ path: "repo", message: "requires projectId" }],
				});
			}
			let repo: RepoRef | undefined;
			if (input.projectId !== undefined) {
				const project = projects.get(input.projectId);
				const requestedRepo = input.repo;
				if (requestedRepo !== undefined) {
					const matched = project.repos.find((r) =>
						sameRepoKey(repoKey(r), requestedRepo),
					);
					if (!matched) {
						throw new ApiError({
							code: "not_found",
							message: `the project has no repo ${requestedRepo}`,
						});
					}
					repo = matched;
				}
			}
			let bot: ChatBot;
			if (input.bot.kind === "bot") {
				const { id, name, avatarUrl } = bots.getBot(input.bot.botId);
				bot = {
					kind: "bot",
					botId: id,
					name,
					...(avatarUrl === undefined ? {} : { avatarUrl }),
				};
			} else {
				bot = { kind: "companion" };
			}

			const id = ChatId.parse(randomUUID());
			const userMessageId = ChatMessageId.parse(randomUUID());
			const assistantMessageId = ChatMessageId.parse(randomUUID());
			const now = new Date().toISOString();
			db.commit((tx) => {
				tx.insert(chats)
					.values({
						id,
						kind,
						title: chatTitle(input.message),
						botKind: bot.kind,
						botId: bot.kind === "bot" ? bot.botId : null,
						botName: bot.kind === "bot" ? bot.name : null,
						projectId: input.projectId ?? null,
						parentThreadId: null,
						workerReportedAt: null,
						repoKind: repo?.kind ?? null,
						repoKey: repo ? repoKey(repo) : null,
						repoDefaultBranch: repo?.defaultBranch ?? null,
						claudeSessionId: null,
						status: "running",
						error: null,
						createdAt: now,
						updatedAt: now,
					})
					.run();
				tx.insert(chatMessages)
					.values([
						{
							id: userMessageId,
							chatId: id,
							role: "user",
							parts: [{ kind: "text", text: input.message }],
							status: "done",
							createdAt: now,
						},
						{
							id: assistantMessageId,
							chatId: id,
							role: "assistant",
							parts: [],
							status: "streaming",
							createdAt: now,
						},
					])
					.run();
				return { value: undefined, events: changed(id) };
			});
			const detail = get(id);
			launchTurn(
				detail.chat,
				assistantMessageId,
				{ prompt: input.message },
				undefined,
			);
			return detail;
		},

		startWorker,

		send(id, input) {
			if (closing !== undefined) throw new Error("the chats store is closed");
			const existing = requireChat(db.read, id);
			const userMessageId = ChatMessageId.parse(randomUUID());
			const assistantMessageId = ChatMessageId.parse(randomUUID());

			if (existing.kind !== "thread") {
				const { resumeSessionId, parentThreadId } = db.commit((tx) => {
					const row = requireChat(tx, id);
					if (row.status === "running") {
						throw new ApiError({
							code: "conflict",
							message: "chat already has a running turn",
						});
					}
					if (row.status === "waiting") {
						throw new ApiError({
							code: "conflict",
							message: "the chat is waiting for your answer to a request",
						});
					}
					const now = new Date().toISOString();
					tx.update(chats)
						.set({ status: "running", error: null, updatedAt: now })
						.where(eq(chats.id, id))
						.run();
					tx.insert(chatMessages)
						.values([
							{
								id: userMessageId,
								chatId: id,
								role: "user",
								parts: [{ kind: "text", text: input.message }],
								status: "done",
								createdAt: now,
							},
							{
								id: assistantMessageId,
								chatId: id,
								role: "assistant",
								parts: [],
								status: "streaming",
								createdAt: now,
							},
						])
						.run();
					return {
						value: {
							resumeSessionId: row.claudeSessionId ?? undefined,
							parentThreadId: row.parentThreadId,
						},
						events: changed(id, row.parentThreadId),
					};
				});
				const detail = get(id);
				launchTurn(
					detail.chat,
					assistantMessageId,
					{ prompt: input.message },
					resumeSessionId,
				);
				void parentThreadId;
				return detail;
			}

			// Threads always accept new messages: interrupt any active or waiting turn and resume immediately with the new message.
			const gen = nextGeneration(id);
			const prev = live.get(id);
			prev?.controller.abort();
			permissions.withdraw(
				ownerOf(id),
				"Superseded by a new message in the thread.",
			);
			db.commit((tx) => {
				requireChat(tx, id);
				const now = new Date().toISOString();
				tx.update(chatMessages)
					.set({ status: "stopped" })
					.where(
						and(
							eq(chatMessages.chatId, id),
							eq(chatMessages.status, "streaming"),
						),
					)
					.run();
				tx.update(chats)
					.set({ status: "running", error: null, updatedAt: now })
					.where(eq(chats.id, id))
					.run();
				tx.insert(chatMessages)
					.values([
						{
							id: userMessageId,
							chatId: id,
							role: "user",
							parts: [{ kind: "text", text: input.message }],
							status: "done",
							createdAt: now,
						},
						{
							id: assistantMessageId,
							chatId: id,
							role: "assistant",
							parts: [],
							status: "streaming",
							createdAt: now,
						},
					])
					.run();
				return { value: undefined, events: changed(id) };
			});

			const queued = pendingUserPrompts.get(id) ?? [];
			queued.push(input.message);
			pendingUserPrompts.set(id, queued);

			const startWhenReady = () => {
				if (closing !== undefined || generations.get(id) !== gen) return;
				const fresh = db.read
					.select()
					.from(chats)
					.where(eq(chats.id, id))
					.get();
				if (fresh?.status !== "running") return;
				const prompts = pendingUserPrompts.get(id) ?? [];
				pendingUserPrompts.delete(id);
				const prompt = prompts.join("\n\n") || input.message;
				launchTurn(
					hydrateChat(db.read, fresh),
					assistantMessageId,
					{ prompt },
					fresh.claudeSessionId ?? undefined,
					gen,
				);
			};

			if (prev !== undefined) {
				const wait: Promise<void> = prev.settled
					.catch(() => {})
					.then(() => {
						inFlight.delete(wait);
						startWhenReady();
					});
				inFlight.add(wait);
			} else {
				startWhenReady();
			}

			return get(id);
		},

		stop(id) {
			const existing = requireChat(db.read, id);
			nextGeneration(id);
			pendingUserPrompts.delete(id);
			pendingWorkerReports.delete(id);
			live.get(id)?.controller.abort();
			permissions.withdraw(ownerOf(id), "The chat was stopped.");
			db.commit((tx) => {
				const now = new Date().toISOString();
				tx.update(chatMessages)
					.set({ status: "stopped" })
					.where(
						and(
							eq(chatMessages.chatId, id),
							eq(chatMessages.status, "streaming"),
						),
					)
					.run();
				const { changes } = tx
					.update(chats)
					.set({ status: "idle", error: null, updatedAt: now })
					.where(
						and(
							eq(chats.id, id),
							inArray(chats.status, ["running", "waiting"]),
						),
					)
					.run();
				return {
					value: undefined,
					events: changes > 0 ? changed(id, existing.parentThreadId) : [],
				};
			});
			return hydrateChat(db.read, requireChat(db.read, id));
		},

		remove(id) {
			const existing = db.read
				.select({ parentThreadId: chats.parentThreadId })
				.from(chats)
				.where(eq(chats.id, id))
				.get();
			nextGeneration(id);
			pendingUserPrompts.delete(id);
			pendingWorkerReports.delete(id);
			live.get(id)?.controller.abort();
			permissions.withdraw(ownerOf(id), "The chat was deleted.");
			db.commit((tx) => {
				const { changes } = tx.delete(chats).where(eq(chats.id, id)).run();
				return {
					value: undefined,
					events:
						changes > 0 ? changed(id, existing?.parentThreadId ?? null) : [],
				};
			});
		},

		carryOn,

		attachCompanionTools(build) {
			buildCompanionTools = build;
		},

		recover() {
			const unfinished = db.read
				.select()
				.from(chats)
				.where(inArray(chats.status, ["running", "waiting"]))
				.all();
			for (const row of unfinished) {
				if (live.has(row.id)) continue;
				if (row.status === "waiting") {
					carryOn(row.id);
					continue;
				}
				const unsettled = permissions.unsettled(ownerOf(row.id));
				if (unsettled?.kind === "waiting") {
					db.commit((tx) => {
						tx.update(chats)
							.set({ status: "waiting" })
							.where(and(eq(chats.id, row.id), eq(chats.status, "running")))
							.run();
						return {
							value: undefined,
							events: changed(row.id, row.parentThreadId),
						};
					});
					continue;
				}
				const messageId = openMessage(row.id);
				if (
					unsettled?.kind === "answered" &&
					row.claudeSessionId !== null &&
					messageId !== undefined
				) {
					launchTurn(
						hydrateChat(db.read, row),
						messageId,
						{
							afterRequest:
								unsettled.prompt === undefined
									? {}
									: { prompt: unsettled.prompt },
						},
						row.claudeSessionId,
					);
					continue;
				}
				if (unsettled?.kind === "unknown") {
					permissions.lostTrack(unsettled.request.id);
				}
				db.commit((tx) => {
					tx.update(chatMessages)
						.set({ status: "stopped" })
						.where(
							and(
								eq(chatMessages.chatId, row.id),
								eq(chatMessages.status, "streaming"),
							),
						)
						.run();
					tx.update(chats)
						.set({
							status: "failed",
							error:
								unsettled?.kind === "unknown"
									? `the server stopped while an action you allowed was running: ${unsettled.request.action.target}. It is not known whether it finished`
									: "the server stopped during the turn",
							updatedAt: new Date().toISOString(),
						})
						.where(and(eq(chats.id, row.id), eq(chats.status, "running")))
						.run();
					return {
						value: undefined,
						events: changed(row.id, row.parentThreadId),
					};
				});
			}
		},

		close() {
			closing ??= (async () => {
				for (const { controller } of live.values()) controller.abort();
				await Promise.all([...inFlight]);
			})();
			return closing;
		},
	};
}

type TurnInput = Pick<ChatTurn, "prompt"> | Pick<ChatTurn, "afterRequest">;

/**
 * The folder a chat may read with Bash and git, or undefined for a GitHub repo and for a path with a character
 * that a permission rule or a double-quoted shell word would not take literally. Such a chat gets no rule at all.
 */
function readablePath(repo: RepoRef): string | undefined {
	return repo.kind === "local" && /^[\w /.@+=,:~%-]+$/.test(repo.path)
		? repo.path
		: undefined;
}

function requireChat(read: Reader, id: ChatId) {
	const row = read.select().from(chats).where(eq(chats.id, id)).get();
	if (!row) throw new ApiError(notFound("chat").error);
	return row;
}

function chatTitle(message: string): string {
	const firstLine = message.split("\n")[0]?.trim() ?? "";
	return [...firstLine].slice(0, 80).join("");
}

function quoteLines(text: string): string {
	return text
		.split("\n")
		.map((line) => (line === "" ? ">" : `> ${line}`))
		.join("\n");
}

function toChat(
	row: typeof chats.$inferSelect,
	avatarByBot: ReadonlyMap<BotId, string>,
	titleByParent: ReadonlyMap<ChatId, string>,
): Chat {
	const avatarUrl = row.botId !== null ? avatarByBot.get(row.botId) : undefined;
	const bot: ChatBot =
		row.botKind === "bot" && row.botId !== null && row.botName !== null
			? {
					kind: "bot",
					botId: row.botId,
					name: row.botName,
					...(avatarUrl === undefined ? {} : { avatarUrl }),
				}
			: { kind: "companion" };
	const repo =
		row.repoKind !== null &&
		row.repoKey !== null &&
		row.repoDefaultBranch !== null
			? repoRef(row.repoKind, row.repoKey, row.repoDefaultBranch)
			: undefined;
	const parentThreadTitle =
		row.parentThreadId !== null
			? titleByParent.get(row.parentThreadId)
			: undefined;
	return {
		id: row.id,
		kind: row.kind,
		title: row.title,
		bot,
		...(row.projectId === null ? {} : { projectId: row.projectId }),
		...(repo === undefined ? {} : { repo }),
		...(row.parentThreadId === null
			? {}
			: { parentThreadId: row.parentThreadId }),
		...(parentThreadTitle === undefined ? {} : { parentThreadTitle }),
		...(row.claudeSessionId === null
			? {}
			: { claudeSessionId: row.claudeSessionId }),
		status: row.status,
		...(row.error === null ? {} : { error: row.error }),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

function toMessage(row: typeof chatMessages.$inferSelect): ChatMessage {
	return {
		id: row.id,
		chatId: row.chatId,
		role: row.role,
		parts: row.parts.map((part) => TranscriptPart.parse(part)),
		status: ChatMessageStatus.parse(row.status),
		...(row.model === null ? {} : { model: row.model }),
		createdAt: row.createdAt,
	};
}
