import { z } from "zod";
import { ApiError } from "../../http.ts";
import type { BotId } from "../bots/model.ts";
import type { Bots } from "../bots/store.ts";
import {
	type Project,
	type ProjectId,
	RepoKey,
	repoKey,
} from "../projects/model.ts";
import type { Projects } from "../projects/store.ts";
import {
	type AgentToolResult,
	type AgentToolSet,
	agentTool,
} from "../runs/runtime.ts";
import { type Chat, ChatId, type ChatMessage } from "./model.ts";

export interface ThreadToolsDeps {
	readonly threadId: ChatId;
	readonly botId: BotId;
	readonly bots: Bots;
	readonly projects: Projects;
	readonly startWorker: (input: {
		readonly parentThreadId: ChatId;
		readonly botId: BotId;
		readonly projectId: ProjectId;
		readonly repo?: RepoKey;
		readonly message: string;
	}) => { readonly chat: Chat };
	readonly listWorkers: (parentThreadId: ChatId) => Chat[];
	readonly getChat: (id: ChatId) => {
		readonly chat: Chat;
		readonly messages: ChatMessage[];
	};
}

export const threadSystemGuidance = `# Thread tools

You are talking with the owner in a bot thread. You have Honey Potter tools to inspect projects, start worker chats in a project, check worker chat progress, and save notes to your own memory:
- list_projects: list available projects, their repos, and which project is your home project.
- start_worker_chat: start a separate Claude worker chat in a project (defaults to your home project if omitted). Worker chats run asynchronously with normal project folder limits and report their results back into this thread when they finish.
- list_worker_chats: list worker chats started from this thread and their current status.
- get_worker_chat: read the status and transcript of a worker chat started from this thread.
- list_memory_notes: read your stored memory notes.
- save_memory_note: create or update one of your named memory notes (marked as written by you).`;

function answer(value: object): AgentToolResult {
	return {
		output: JSON.stringify(value, null, 2),
		isError: false,
	};
}

function fail(message: string): AgentToolResult {
	return { output: message, isError: true };
}

function resolveProject(
	projects: readonly Project[],
	query: string,
): Project | AgentToolResult {
	const wanted = query.trim().toLowerCase();
	const exactId = projects.find((p) => p.id.toLowerCase() === wanted);
	if (exactId) return exactId;
	const exactName = projects.filter((p) => p.name.toLowerCase() === wanted);
	if (exactName.length === 1 && exactName[0]) return exactName[0];
	if (exactName.length > 1) {
		return fail(
			`More than one project matches "${query}": ${exactName.map((p) => `${p.name} (${p.id})`).join(", ")}. Pass the project id.`,
		);
	}
	return fail(
		projects.length === 0
			? `No project named "${query}", and no projects exist in Honey Potter yet.`
			: `No project named "${query}". Available projects: ${projects.map((p) => `${p.name} (${p.id})`).join(", ")}.`,
	);
}

function latestReplyPreview(messages: readonly ChatMessage[]): string | null {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role !== "assistant") continue;
		const text = message.parts
			.filter(
				(part): part is Extract<typeof part, { kind: "text" }> =>
					part.kind === "text",
			)
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text !== "") return text.slice(0, 500);
	}
	return null;
}

export function threadTools(deps: ThreadToolsDeps): AgentToolSet {
	const { threadId, botId, bots, projects, startWorker, listWorkers, getChat } =
		deps;

	const projectNameById = (projectId: ProjectId | undefined): string | null => {
		if (projectId === undefined) return null;
		try {
			return projects.get(projectId).name;
		} catch {
			return null;
		}
	};

	const botHomeProjectId = (): ProjectId | undefined => {
		try {
			return bots.getBot(botId).homeProjectId;
		} catch {
			return undefined;
		}
	};

	return {
		instructions: threadSystemGuidance,
		tools: [
			agentTool({
				name: "list_projects",
				description:
					"Lists every project in Honey Potter, its repos, and whether it is this bot's home project.",
				input: {},
				run: () => {
					const homeId = botHomeProjectId();
					const all = projects.list().map((summary) => {
						const project = projects.get(summary.id);
						return {
							id: project.id,
							name: project.name,
							is_home_project: project.id === homeId,
							repos: project.repos.map((r) => ({
								key: repoKey(r),
								kind: r.kind,
								default_branch: r.defaultBranch,
							})),
						};
					});
					return answer({
						home_project_id: homeId ?? null,
						projects: all,
					});
				},
			}),
			agentTool({
				name: "start_worker_chat",
				description:
					"Starts a worker chat (a separate Claude session) in a project to carry out work. Defaults to the bot's home project when project is omitted. Runs asynchronously with normal chat folder limits and reports its result back into this thread.",
				input: {
					message: z
						.string()
						.trim()
						.min(1)
						.max(100_000)
						.describe("The work instructions to send to the worker chat."),
					project: z
						.string()
						.trim()
						.min(1)
						.optional()
						.describe(
							"Target project id or name. Omit to use this bot's home project.",
						),
					repo: z
						.string()
						.trim()
						.min(1)
						.optional()
						.describe(
							"Optional repo key (owner/name or local path) inside the project.",
						),
				},
				run: (input) => {
					const allProjects = projects.list().map((p) => projects.get(p.id));
					let target: Project;
					if (input.project !== undefined) {
						const resolved = resolveProject(allProjects, input.project);
						if ("isError" in resolved) return resolved;
						target = resolved;
					} else {
						const homeId = botHomeProjectId();
						if (homeId === undefined) {
							return fail(
								allProjects.length === 0
									? "This bot has no home project and no projects exist in Honey Potter yet."
									: `This bot has no home project set. Pass one of these projects: ${allProjects.map((p) => `${p.name} (${p.id})`).join(", ")}.`,
							);
						}
						const home = allProjects.find((p) => p.id === homeId);
						if (!home) {
							return fail(
								"This bot's home project no longer exists. Pass a project name or id.",
							);
						}
						target = home;
					}

					let parsedRepo: RepoKey | undefined;
					if (input.repo !== undefined) {
						const parsed = RepoKey.safeParse(input.repo);
						if (!parsed.success) {
							return fail(`Invalid repo key "${input.repo}".`);
						}
						parsedRepo = parsed.data;
					}

					try {
						const { chat } = startWorker({
							parentThreadId: threadId,
							botId,
							projectId: target.id,
							...(parsedRepo === undefined ? {} : { repo: parsedRepo }),
							message: input.message,
						});
						return answer({
							chat_id: chat.id,
							title: chat.title,
							project_id: target.id,
							project_name: target.name,
							repo: chat.repo ? repoKey(chat.repo) : null,
							status: chat.status,
						});
					} catch (error) {
						if (error instanceof ApiError)
							return fail(error.body.error.message);
						return fail(error instanceof Error ? error.message : String(error));
					}
				},
			}),
			agentTool({
				name: "list_worker_chats",
				description:
					"Lists worker chats started from this thread with their project, status, and latest reply preview.",
				input: {},
				run: () => {
					const workers = listWorkers(threadId).map((worker) => {
						const detail = getChat(worker.id);
						return {
							chat_id: worker.id,
							title: worker.title,
							project_id: worker.projectId ?? null,
							project_name: projectNameById(worker.projectId),
							repo: worker.repo ? repoKey(worker.repo) : null,
							status: worker.status,
							error: worker.error ?? null,
							latest_reply: latestReplyPreview(detail.messages),
							updated_at: worker.updatedAt,
						};
					});
					return answer({ workers });
				},
			}),
			agentTool({
				name: "get_worker_chat",
				description:
					"Reads the full status and text messages of a worker chat started from this thread.",
				input: {
					chat_id: z.string().trim().min(1).describe("The worker chat's id."),
				},
				run: (input) => {
					const parsed = ChatId.safeParse(input.chat_id);
					if (!parsed.success) return fail("chat_id must be a valid chat id.");
					let detail: { readonly chat: Chat; readonly messages: ChatMessage[] };
					try {
						detail = getChat(parsed.data);
					} catch {
						return fail(`No worker chat with id "${input.chat_id}".`);
					}
					if (
						detail.chat.kind !== "worker" ||
						detail.chat.parentThreadId !== threadId
					) {
						return fail(
							`Chat "${input.chat_id}" is not a worker chat started from this thread.`,
						);
					}
					return answer({
						chat_id: detail.chat.id,
						title: detail.chat.title,
						project_id: detail.chat.projectId ?? null,
						project_name: projectNameById(detail.chat.projectId),
						repo: detail.chat.repo ? repoKey(detail.chat.repo) : null,
						status: detail.chat.status,
						error: detail.chat.error ?? null,
						messages: detail.messages.map((message) => ({
							role: message.role,
							status: message.status,
							text: message.parts
								.filter(
									(part): part is Extract<typeof part, { kind: "text" }> =>
										part.kind === "text",
								)
								.map((part) => part.text)
								.join("\n"),
						})),
					});
				},
			}),
			agentTool({
				name: "list_memory_notes",
				description: "Reads all memory notes stored for this bot.",
				input: {},
				run: () => {
					try {
						const bot = bots.getBot(botId);
						return answer({
							notes: bot.memory.map((note) => ({
								id: note.id,
								name: note.name,
								body: note.body,
								source: note.source,
								updated_at: note.updatedAt,
							})),
						});
					} catch (error) {
						return fail(error instanceof Error ? error.message : String(error));
					}
				},
			}),
			agentTool({
				name: "save_memory_note",
				description:
					"Creates a new named memory note or updates an existing note with the same name (case-insensitive), marked as written by the bot.",
				input: {
					name: z
						.string()
						.trim()
						.min(1)
						.max(120)
						.describe("Short name identifying the memory note."),
					body: z
						.string()
						.trim()
						.min(1)
						.max(20_000)
						.describe("The markdown or plain text content of the note."),
				},
				run: (input) => {
					try {
						const note = bots.upsertNoteByName(
							botId,
							{ name: input.name, body: input.body },
							"bot",
						);
						return answer({
							id: note.id,
							name: note.name,
							source: note.source,
							updated_at: note.updatedAt,
						});
					} catch (error) {
						if (error instanceof ApiError)
							return fail(error.body.error.message);
						return fail(error instanceof Error ? error.message : String(error));
					}
				},
			}),
		],
	};
}
