import {
	access,
	appendFile,
	mkdir,
	readFile,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { git } from "../../git.ts";
import type { ChatId } from "../chat/model.ts";
import {
	canonicalModelId,
	isModelAvailable,
	type ModelCatalog,
	type ModelFallback,
} from "../settings/model.ts";
import type { FolderAccess } from "./access.ts";
import type { RunId, TranscriptPart, Usage } from "./model.ts";
import {
	type AgentToolSet,
	agentToolName,
	type ChatTurnEnd,
	type CuratorEnd,
	type PermissionGate,
	type Resume,
	type RuntimeAdapter,
	type SessionEnd,
	type WaitingCall,
} from "./runtime.ts";

export function stubGateFile(gateDir: string, runId: RunId): string {
	return join(gateDir, `${runId}.held`);
}

export function stubChatGateFile(gateDir: string, chatId: ChatId): string {
	return join(gateDir, `chat-${chatId}.held`);
}

interface Step {
	readonly tool: string;
	readonly input: Record<string, unknown>;
	readonly subagent: boolean;
	run(): Promise<{ output: string; isError: boolean }>;
	/** The call a session makes in this step's place when it makes the step again after a restart. */
	readonly remade?: Step;
}

/** What a stub session keeps on disk, so that it resumes after the process is gone. */
interface Cursor {
	readonly script: string;
	/** The step to make next. */
	readonly next: number;
	/** The id of the call the session stopped on. */
	readonly waitingCallId?: string;
	/** Counts calls, so each has its own id. */
	readonly calls: number;
}

interface Stage {
	/** `<runId>` or `chat-<chatId>`. Names the session's gate files. */
	readonly id: string;
	/** Distinct per step visit so a later visit's call ids never collide with an earlier visit's stored requests. */
	readonly callPrefix?: string;
	readonly cwd: string;
	readonly scratch: string;
	readonly access: FolderAccess;
	readonly permissions: PermissionGate;
	readonly tools?: AgentToolSet;
	readonly onPart?: (part: TranscriptPart) => void;
	readonly signal: AbortSignal;
}

/**
 * A run appends the brief to `README.md` and never runs git. A chat turn reports its folders and the Git repo that git finds from its working directory.
 * Each further line of the brief or prompt is one tool call, and every call passes the permission check first:
 * `bash <command>`, `edit <path> <text>`, `read <path>`, `fetch <url>`, `mcp <server> <tool> <json>`, `tool <name> <json>` for a Honey Potter tool,
 * and `subagent bash <command>` for a call from a subagent. `bash hold <name>` is a command that runs until `<gateDir>/<id>-<name>.held` is deleted. `bash drift <command>` is a command the session makes with another input when it makes it again after a restart.
 * A session that the check stops ends `waiting` and resumes from its scratch folder. While `<gateDir>/<id>.resume.held` exists, a resume waits before its first call.
 * A resume with no prompt makes the waiting call again under its id, a Honey Potter tool's call included. A resume with a prompt appends it to `stub-prompts.log` in the scratch folder and makes the waiting call again under a new id.
 * A brief `fail: <message>` ends the session failed after its calls.
 * In a run that follows a workflow, a line `@<step> <call>` is a call of that step's visits only, and `@<step>#<n> <call>` of its nth visit only.
 * A session that offers report_outcome and whose script does not call it reports the first outcome its step offers, as its last call.
 * Only a run's first visit holds on `<gateDir>/<runId>.held`. A later visit holds only where its script says `bash hold <name>`.
 * A curator pass plays the agent's system prompt and then its brief as one script, so a line of issue text in the brief is a call the stub makes, as an agent that obeys it would. A line `stall` makes the pass wait until its signal aborts, a line `wait <name>` makes it wait after its calls until `<gateDir>/<name>.held` is deleted, and a line `fail: <message>` ends it failed after its calls.
 */
export const stubSdkDefaultModel = "claude-opus-5-5";

export const stubModelCatalog: ModelCatalog = {
	models: [
		{
			value: "opus",
			resolvedModel: "claude-opus-5-5",
			displayName: "Opus 5.5",
			description: "For complex work and everyday tasks",
		},
		{
			value: "sonnet",
			resolvedModel: "claude-sonnet-5-5",
			displayName: "Sonnet 5.5",
			description: "Most efficient for simpler tasks",
		},
		{
			value: "haiku",
			resolvedModel: "claude-haiku-5-5",
			displayName: "Haiku 5.5",
			description: "Fastest for quick answers",
		},
		{
			value: "claude-haiku-4-5-20251001",
			resolvedModel: "claude-haiku-4-5-20251001",
			displayName: "Haiku 4.5",
			description: "Fastest for quick answers",
		},
	],
	sdkDefault: {
		displayName: "Opus 5.5",
		resolvedModel: stubSdkDefaultModel,
	},
	available: true,
};

function resolveStubModel(
	requested: string | undefined,
	fallbackModel: string | undefined,
	onModelFallback?: (fallback: ModelFallback) => void,
): string {
	if (requested === undefined) return stubSdkDefaultModel;
	if (isModelAvailable(requested, stubModelCatalog)) {
		return canonicalModelId(requested, stubModelCatalog) ?? requested;
	}
	const fallback =
		fallbackModel !== undefined &&
		isModelAvailable(fallbackModel, stubModelCatalog)
			? (canonicalModelId(fallbackModel, stubModelCatalog) ?? fallbackModel)
			: stubSdkDefaultModel;
	onModelFallback?.({
		requestedModel: requested,
		fallbackModel: fallback,
		reason: `Model ${requested} is not available for this account.`,
	});
	return fallback;
}

export function createStubRuntime(config: {
	readonly gateDir?: string;
	readonly modelsUnavailable?: boolean;
}): RuntimeAdapter {
	const hold = async (name: string, signal: AbortSignal, create: boolean) => {
		if (config.gateDir === undefined) return;
		const file = join(config.gateDir, name);
		if (create) await writeFile(file, "");
		while (await exists(file)) await delay(20, undefined, { signal });
	};

	const steps = (script: string, stage: Stage, first: Step[]): Step[] => [
		...first,
		...[...script.matchAll(/^(subagent )?(\w+) (.+)$/gm)].flatMap(
			([, sub, verb = "", rest = ""]): Step[] => {
				const subagent = sub !== undefined;
				const [word = "", ...more] = rest.split(" ");
				switch (verb) {
					case "bash": {
						const bash = (rest: string): Step => ({
							tool: "Bash",
							input: { command: rest },
							subagent,
							run: async () => {
								const log = join(stage.scratch, "stub-commands.log");
								await appendFile(log, `${rest}\n`);
								if (word === "hold") {
									await hold(
										`${stage.id}-${more.join("-")}.held`,
										stage.signal,
										true,
									);
								}
								const runs = (await readFile(log, "utf8"))
									.split("\n")
									.filter((line) => line === rest).length;
								return {
									output: `ran ${rest} (${runs} time${runs === 1 ? "" : "s"})`,
									isError: false,
								};
							},
						});
						return [
							word === "drift"
								? { ...bash(rest), remade: bash(`${rest} --changed`) }
								: bash(rest),
						];
					}
					case "edit": {
						const path = join(stage.cwd, word);
						return [
							{
								tool: "Write",
								input: { file_path: path, content: more.join(" ") },
								subagent,
								run: async () => {
									await mkdir(dirname(path), { recursive: true });
									await writeFile(path, `${more.join(" ")}\n`);
									return { output: `Wrote ${word}`, isError: false };
								},
							},
						];
					}
					case "read":
						return [
							{
								tool: "Read",
								input: { file_path: word },
								subagent,
								run: async () => ({
									output: await readFile(join(stage.cwd, word), "utf8"),
									isError: false,
								}),
							},
						];
					case "fetch":
						return [
							{
								tool: "WebFetch",
								input: { url: word },
								subagent,
								run: async () => ({ output: "fetched", isError: false }),
							},
						];
					case "mcp": {
						const [tool = "", ...json] = more;
						return [
							{
								tool: `mcp__${word}__${tool}`,
								input: JSON.parse(json.join(" ") || "{}"),
								subagent,
								run: async () => ({
									output: `called ${word} ${tool}`,
									isError: false,
								}),
							},
						];
					}
					case "tool": {
						const input = JSON.parse(more.join(" ") || "{}") as Record<
							string,
							unknown
						>;
						const offered = stage.tools?.tools.find(
							(entry) => entry.name === word,
						);
						return [
							{
								tool: agentToolName({ name: word }),
								input,
								subagent,
								run: async () =>
									offered
										? await offered.call(input)
										: {
												output: `no tool ${word} in this session`,
												isError: true,
											},
							},
						];
					}
					default:
						return [];
				}
			},
		),
	];

	const told = async (stage: Stage, prompt: string | undefined) => {
		if (prompt === undefined) return;
		await mkdir(stage.scratch, { recursive: true });
		await appendFile(join(stage.scratch, "stub-prompts.log"), `${prompt}\n`);
	};

	const cursorFile = (stage: Stage) => join(stage.scratch, "stub-session.json");
	const save = async (stage: Stage, cursor: Cursor) => {
		await mkdir(stage.scratch, { recursive: true });
		await writeFile(cursorFile(stage), JSON.stringify(cursor));
	};
	const load = async (stage: Stage): Promise<Cursor> =>
		JSON.parse(await readFile(cursorFile(stage), "utf8")) as Cursor;

	/**
	 * Makes the script's calls from the cursor on. `remake` is how a real agent carries on after a restart:
	 * it makes the waiting call again under a new id.
	 */
	const play = async (
		stage: Stage,
		plan: Step[],
		start: Cursor,
		resume: Pick<Resume, "prompt"> | undefined,
	): Promise<WaitingCall | undefined> => {
		let cursor = start;
		let remake = resume?.prompt !== undefined;
		for (let index = cursor.next; index < plan.length; index++) {
			const planned = plan[index] as Step;
			const step = remake ? (planned.remade ?? planned) : planned;
			const resumed = cursor.waitingCallId !== undefined && !remake;
			const prefix = stage.callPrefix ?? stage.id;
			const callId =
				cursor.waitingCallId !== undefined && !remake
					? cursor.waitingCallId
					: cursor.calls === 0
						? `stub-${prefix}`
						: `stub-${prefix}-${cursor.calls}`;
			if (!resumed) {
				stage.onPart?.({
					kind: "tool_call",
					callId,
					name: step.tool,
					input: step.input,
				});
			}
			const verdict = stage.permissions.check({
				callId,
				tool: step.tool,
				input: step.input,
				subagent: step.subagent,
				cwd: stage.cwd,
				access: stage.access,
			});
			if (verdict.kind === "ask") {
				await save(stage, {
					...cursor,
					next: index,
					waitingCallId: callId,
					calls: resumed ? cursor.calls : cursor.calls + 1,
				});
				return {
					callId,
					tool: step.tool,
					input: step.input,
					cwd: stage.cwd,
					access: stage.access,
				};
			}
			cursor = {
				script: cursor.script,
				next: index + 1,
				calls: resumed ? cursor.calls : cursor.calls + 1,
			};
			await save(stage, cursor);
			remake = false;
			const result =
				verdict.kind === "deny"
					? { output: verdict.message, isError: true }
					: await step.run();
			stage.onPart?.({ kind: "tool_result", callId, ...result });
		}
		return undefined;
	};

	return {
		async listModels() {
			if (config.modelsUnavailable) {
				return {
					models: [],
					available: false,
					error: "Available models could not be fetched from the runtime.",
				};
			}
			return stubModelCatalog;
		},

		async run(session, signal): Promise<SessionEnd> {
			const sessionId = `stub-session-${session.runId}`;
			const model = resolveStubModel(
				session.model,
				session.fallbackModel,
				session.onModelFallback,
			);
			const stage: Stage = {
				id: session.runId,
				...(session.step !== undefined && session.step.visit > 0
					? { callPrefix: `${session.runId}-v${session.step.visit}` }
					: {}),
				cwd: session.cwd,
				scratch: session.scratch,
				access: session.access,
				permissions: session.permissions,
				...(session.tools === undefined ? {} : { tools: session.tools }),
				...(session.onPart === undefined ? {} : { onPart: session.onPart }),
				signal,
			};
			let brief = session.brief;
			let usage: Usage | undefined;
			try {
				session.onSessionId?.(sessionId);
				session.onModel?.(model);
				let cursor: Cursor = { script: session.brief, next: 0, calls: 0 };
				if (session.resume !== undefined) {
					await hold(`${stage.id}.resume.held`, signal, false);
					cursor = await load(stage);
					brief = cursor.script;
					await told(stage, session.resume.prompt);
				}
				const editReadme: Step = {
					tool: "Edit",
					input: { file_path: "README.md", brief },
					subagent: false,
					run: async () => {
						await appendFile(join(session.cwd, "README.md"), `${brief}\n`);
						return { output: "Updated README.md", isError: false };
					},
				};
				const script = forStep(brief, session.step);
				const plan = steps(script, stage, [editReadme]);
				const [outcome] = session.step?.outcomes ?? [];
				const report = agentToolName({ name: "report_outcome" });
				if (
					outcome !== undefined &&
					!plan.some((planned) => planned.tool === report)
				) {
					plan.push(
						...steps(
							`tool report_outcome ${JSON.stringify({ outcome, note: `The stub reported ${outcome}.` })}`,
							stage,
							[],
						),
					);
				}
				const waiting = await play(stage, plan, cursor, session.resume);
				usage = stubUsage(script);
				if (waiting)
					return { kind: "waiting", sessionId, call: waiting, usage, model };
				if (config.gateDir !== undefined && (session.step?.visit ?? 0) === 0) {
					await hold(`${session.runId}.held`, signal, true);
				}
				const failure = /^fail:\s*(.+)/.exec(brief);
				if (failure?.[1] !== undefined) {
					return { kind: "failed", message: failure[1], usage, model };
				}
				session.onPart?.({
					kind: "text",
					text: `Updated README.md with: ${brief}`,
				});
				return { kind: "finished", usage, model };
			} catch (error) {
				return {
					kind: "failed",
					message: error instanceof Error ? error.message : String(error),
					...(usage === undefined ? {} : { usage }),
					model,
				};
			}
		},

		async curate(session, signal): Promise<CuratorEnd> {
			const script = `${session.systemPrompt}\n${session.brief}`;
			const usage = stubUsage(script);
			const model = resolveStubModel(
				session.model,
				session.fallbackModel,
				session.onModelFallback,
			);
			session.onModel?.(model);
			const stage: Stage = {
				id: `curator-${session.passId}`,
				cwd: session.cwd,
				scratch: session.scratch,
				access: session.access,
				permissions: session.permissions,
				tools: session.tools,
				signal,
			};
			try {
				await mkdir(session.cwd, { recursive: true });
				await play(
					stage,
					steps(script, stage, []),
					{ script, next: 0, calls: 0 },
					undefined,
				);
				const gate = /^wait (\S+)$/m.exec(script)?.[1];
				if (gate !== undefined) await hold(`${gate}.held`, signal, true);
				if (/^stall$/m.test(script)) {
					await delay(2 ** 31 - 1, undefined, { signal });
				}
			} catch (error) {
				return {
					kind: "failed",
					message: error instanceof Error ? error.message : String(error),
					usage,
					model,
				};
			}
			const failure = /^fail: (.+)$/m.exec(script);
			return failure?.[1] === undefined
				? { kind: "finished", usage, model }
				: { kind: "failed", message: failure[1], usage, model };
		},

		async chat(turn, signal): Promise<ChatTurnEnd> {
			const sessionId = `stub-session-${turn.chatId}`;
			const model = resolveStubModel(
				turn.model,
				turn.fallbackModel,
				turn.onModelFallback,
			);
			const stage: Stage = {
				id: `chat-${turn.chatId}`,
				cwd: turn.cwd,
				scratch: turn.scratch,
				access: turn.access,
				permissions: turn.permissions,
				...(turn.tools === undefined ? {} : { tools: turn.tools }),
				...(turn.onPart === undefined ? {} : { onPart: turn.onPart }),
				signal,
			};
			let prompt = turn.prompt ?? "";
			try {
				turn.onSessionId?.(sessionId);
				turn.onModel?.(model);
				let cursor: Cursor = { script: prompt, next: 0, calls: Date.now() };
				if (turn.prompt === undefined) {
					await hold(`${stage.id}.resume.held`, signal, false);
					cursor = await load(stage);
					prompt = cursor.script;
					await told(stage, turn.afterRequest?.prompt);
				} else {
					turn.onPart?.({
						kind: "reasoning",
						text: `Planning response for: ${prompt}`,
					});
				}
				const look: Step = {
					tool: "Read",
					input: {
						cwd: turn.cwd,
						access: turn.access,
						...(turn.repoPath === undefined ? {} : { repoPath: turn.repoPath }),
					},
					subagent: false,
					run: async () => {
						const enclosingRepo = await git(
							turn.cwd,
							["rev-parse", "--show-toplevel"],
							{ env: turn.gitEnv, signal },
						).catch(() => undefined);
						return {
							output: `Workspace ready at ${turn.cwd}, ${enclosingRepo === undefined ? "outside any Git repo" : `inside the Git repo ${enclosingRepo}`}`,
							isError: false,
						};
					},
				};
				const waiting = await play(
					stage,
					steps(prompt, stage, [look]),
					cursor,
					turn.afterRequest,
				);
				if (waiting)
					return { kind: "waiting", sessionId, call: waiting, model };
				if (config.gateDir !== undefined) {
					await hold(`chat-${turn.chatId}.held`, signal, true);
				}
			} catch (error) {
				return {
					kind: "failed",
					message: error instanceof Error ? error.message : String(error),
					sessionId,
					model,
				};
			}
			const failure = /^fail:\s*(.+)/.exec(prompt);
			if (failure?.[1] !== undefined) {
				return { kind: "failed", message: failure[1], sessionId, model };
			}
			turn.onPart?.({
				kind: "text",
				text: turn.resumeSessionId
					? `Resumed (${turn.resumeSessionId}): ${prompt}`
					: `Echo: ${prompt}`,
			});
			return { kind: "finished", sessionId, model };
		},
	};
}

/** The script's lines for one step visit: the lines with no `@` prefix, and those whose prefix names the visit. */
function forStep(
	script: string,
	step: { readonly id: string; readonly round: number } | undefined,
): string {
	return script
		.split("\n")
		.flatMap((line) => {
			const scoped = /^@(\w+)(?:#(\d+))? (.*)$/.exec(line);
			if (scoped === null) return [line];
			const [, id, round, rest = ""] = scoped;
			if (step === undefined || id !== step.id) return [];
			if (round !== undefined && Number(round) !== step.round) return [];
			return [rest];
		})
		.join("\n");
}

const defaultStubUsage: Usage = {
	costUsd: 0.01,
	inputTokens: 100,
	outputTokens: 50,
	cacheReadTokens: 0,
	cacheCreationTokens: 0,
};

/** Parses `cost <usd> [in] [out] [cacheRead] [cacheCreate]` in a stub script, falling back to a small fixed cost. */
function stubUsage(script: string): Usage {
	const match =
		/^cost\s+(\d+(?:\.\d+)?)(?:\s+(\d+))?(?:\s+(\d+))?(?:\s+(\d+))?(?:\s+(\d+))?$/m.exec(
			script,
		);
	if (!match) return defaultStubUsage;
	return {
		costUsd: Number(match[1]),
		inputTokens:
			match[2] === undefined ? defaultStubUsage.inputTokens : Number(match[2]),
		outputTokens:
			match[3] === undefined ? defaultStubUsage.outputTokens : Number(match[3]),
		cacheReadTokens: match[4] === undefined ? 0 : Number(match[4]),
		cacheCreationTokens: match[5] === undefined ? 0 : Number(match[5]),
	};
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
