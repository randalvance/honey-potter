import type {
	Answer,
	CompanionActionTool,
	Level,
	PermissionRequest,
	RuleScope,
} from "@honeypot/server/api";
import {
	Badge,
	Button,
	CodeBlock,
	Kbd,
	KbdGroup,
	Label,
	Textarea,
	Tool,
	ToolContent,
	ToolHeader,
	ToolInput,
} from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiRequestError, client, unwrap } from "@/lib/api";
import {
	chatKeys,
	permissionKeys,
	permissionQueries,
	runKeys,
} from "@/lib/queries";
import { RulePicker } from "@/permissions/rule-picker";
import {
	ago,
	companionActionOf,
	companionActionWords,
	decidedBy,
	isMcp,
	kindWords,
	levelWords,
	permissionsHref,
	subjectName,
} from "@/permissions/words";
import { FormError } from "@/projects/form-error";

const longWaitMs = 10 * 60 * 1000;
const undoMs = 5000;

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function CompanionActionView({
	tool,
	input,
}: {
	tool: CompanionActionTool;
	input: Record<string, unknown>;
}) {
	const heading =
		"text-xs font-medium tracking-wide text-muted-foreground uppercase";
	const row = (label: string, value: string) => (
		<div key={label} className="flex flex-col gap-0.5">
			<dt className="text-xs text-muted-foreground">{label}</dt>
			<dd className="text-sm whitespace-pre-wrap break-words">{value}</dd>
		</div>
	);
	const rows: ReturnType<typeof row>[] = [];
	const add = (label: string, value: string | undefined) => {
		if (value !== undefined) rows.push(row(label, value));
	};
	let effect = "";
	switch (tool) {
		case "create_task": {
			effect =
				"Opens a new GitHub issue on this repo through Honeypot and syncs it as a task.";
			add("Repository", text(input.repo));
			add("Project", text(input.project));
			add("Title", text(input.title));
			add("Body", text(input.body));
			if (Array.isArray(input.labels) && input.labels.length > 0) {
				add(
					"Labels",
					input.labels.filter((l) => typeof l === "string").join(", "),
				);
			}
			break;
		}
		case "assign_task": {
			const agent = text(input.agent);
			effect = agent
				? `Assigns this task to ${agent} in Honeypot.`
				: "Clears the assigned agent for this task in Honeypot.";
			add("Task", text(input.task));
			add("Agent", agent ?? "Unassign");
			break;
		}
		case "set_task_playbook": {
			const playbook = text(input.playbook);
			effect = playbook
				? `Sets the task's playbook on this factory to ${playbook}.`
				: "Clears the owner playbook override so label rules or the curator decide.";
			add("Factory", text(input.factory));
			add("Task", text(input.task));
			add("Playbook", playbook ?? "Reset to factory rules");
			add("Reason", text(input.reason));
			break;
		}
		case "start_task": {
			effect =
				"Starts a playbook run through the factory claim path if a slot and daily budget are free, or places the task at the front of the factory's queue.";
			add("Task", text(input.task));
			add("Factory", text(input.factory));
			add("Agent", text(input.agent));
			add("Playbook", text(input.playbook));
			add("Reason", text(input.reason));
			break;
		}
		case "cancel_run": {
			effect =
				"Cancels this run and withdraws any waiting request or question.";
			add("Run", text(input.run_id));
			break;
		}
		case "retry_task": {
			effect =
				"Puts this blocked task back at the front of its factory's queue.";
			add("Factory", text(input.factory));
			add("Task", text(input.task));
			break;
		}
		case "set_factory_enabled": {
			const on = input.on === true;
			effect = on
				? "Turns this factory on so pickup starts eligible queued tasks."
				: "Turns this factory off; live runs finish and nothing new starts.";
			add("Factory", text(input.factory));
			add("Switch", on ? "On" : "Off");
			break;
		}
		case "set_pause_all": {
			const paused = input.paused === true;
			effect = paused
				? "Pauses all factories; live runs finish and nothing new starts."
				: "Resumes all factories so pickup can start queued tasks again.";
			add("Pause all", paused ? "Pause" : "Resume");
			break;
		}
	}
	return (
		<div className="flex flex-col gap-2.5 p-3">
			<p className={heading}>What will happen</p>
			<p className="text-sm">{effect}</p>
			{rows.length > 0 && <dl className="flex flex-col gap-2">{rows}</dl>}
		</div>
	);
}

/** Exactly what the action will do: the whole command, the file and its change, or the tool and its input. */
function ActionView({ request }: { request: PermissionRequest }) {
	const { action, input, owner } = request;
	const companionAction = companionActionOf(action);
	if (companionAction !== undefined) {
		return <CompanionActionView tool={companionAction} input={input} />;
	}
	const heading =
		"text-xs font-medium tracking-wide text-muted-foreground uppercase";
	switch (action.kind) {
		case "command":
		case "commit":
			return (
				<div className="flex flex-col gap-2 p-3">
					<p className={heading}>Command</p>
					<div className="rounded-md bg-muted/50">
						<CodeBlock code={action.target} language="bash" />
					</div>
					<p className="text-xs text-muted-foreground">
						Runs in the folder of this {owner.kind}.
					</p>
				</div>
			);
		case "edit": {
			const before = text(input.old_string);
			const after = text(input.new_string) ?? text(input.content);
			return (
				<div className="flex flex-col gap-2 p-3">
					<p className={heading}>File and change</p>
					<p className="font-mono text-sm break-all">{action.target}</p>
					{before !== undefined && (
						<div className="rounded-md bg-muted/50">
							<p className="px-3 pt-2 text-xs text-muted-foreground">Removes</p>
							<CodeBlock code={before} language="diff" />
						</div>
					)}
					{after !== undefined && (
						<div className="rounded-md bg-muted/50">
							<p className="px-3 pt-2 text-xs text-muted-foreground">
								{before === undefined ? "Writes" : "Adds"}
							</p>
							<CodeBlock code={after} language="diff" />
						</div>
					)}
					{before === undefined && after === undefined && (
						<ToolInput input={input} />
					)}
				</div>
			);
		}
		case "read":
			return (
				<div className="flex flex-col gap-2 p-3">
					<p className={heading}>File</p>
					<p className="font-mono text-sm break-all">{action.target}</p>
				</div>
			);
		case "network":
			return (
				<div className="flex flex-col gap-2 p-3">
					<p className={heading}>Address</p>
					<p className="font-mono text-sm break-all">{action.target}</p>
				</div>
			);
		default:
			return (
				<div className="flex flex-col gap-2 p-3">
					<p className={heading}>{isMcp(action.kind) ? "MCP tool" : "Tool"}</p>
					<p className="text-sm">
						{kindWords(action.kind).label} ·{" "}
						<code className="font-mono">{action.tool ?? action.target}</code>
					</p>
					<ToolInput input={input} />
				</div>
			);
	}
}

function outcomeOf(
	request: PermissionRequest,
	isCompanionAction: boolean,
): {
	summary: string;
	detail?: string;
} {
	const { state } = request;
	switch (state.kind) {
		case "waiting":
			return { summary: "Waiting for you" };
		case "withdrawn":
			return { summary: "Withdrawn", detail: state.reason };
		case "denied": {
			const told = state.delivered
				? "The agent was told."
				: "The agent has not been told yet.";
			if (state.by.type === "person") {
				return {
					summary: isCompanionAction ? "You declined this" : "You denied this",
					detail:
						state.by.note === undefined
							? told
							: `Your note: “${state.by.note}” ${told}`,
				};
			}
			return { summary: `Denied · ${decidedBy(state.by)}`, detail: told };
		}
		case "allowed": {
			const run = {
				pending: "It has not run yet.",
				started: "It is running.",
				finished: "It ran.",
				unknown:
					"Honeypot stopped while it ran. It is not known whether it finished, and it was not run again.",
				unused: "The agent did not make the call again, so it never ran.",
			}[state.run];
			if (state.by.type === "person") {
				return {
					summary:
						request.ruleId === undefined
							? isCompanionAction
								? "You confirmed this"
								: "You allowed this once"
							: "You allowed this and saved a rule",
					detail: run,
				};
			}
			return { summary: `Allowed · ${decidedBy(state.by)}`, detail: run };
		}
	}
}

/**
 * One request: what the agent wants to do, why it asks, and the choices. `undoAllow` holds an Allow
 * for five seconds so it can be undone, as the Inbox does. A Deny is sent at once.
 */
export function RequestCard({
	request,
	shortcut = false,
	undoAllow = false,
	showOwner = false,
	onConflict,
	onStop,
}: {
	request: PermissionRequest;
	/** ⌘↵ allows once. Never offered for a risky action. */
	shortcut?: boolean;
	undoAllow?: boolean;
	showOwner?: boolean;
	/** Someone else answered first. The card is about to leave, so its page says so. */
	onConflict?: () => void;
	/** Stop task calls this instead of answering stop. A factory's Stop also takes the task out of the factory. */
	onStop?: () => void;
}) {
	const queryClient = useQueryClient();
	const [mode, setMode] = useState<"choose" | "note" | "rule">("choose");
	const [note, setNote] = useState("");
	const [held, setHeld] = useState<Answer | undefined>();
	const noteId = useId();
	const agentName = subjectName(request.subject, request.agentName);
	const companionAction = companionActionOf(request.action);
	const actionMeta =
		companionAction === undefined
			? undefined
			: companionActionWords[companionAction];
	const words = kindWords(request.action.kind);
	const open = request.state.kind === "waiting";
	const levels = useQuery({
		...permissionQueries.subject(request.subject),
		enabled: open,
	});

	const send = useMutation({
		mutationFn: (json: Answer) =>
			unwrap(
				client.api.permissions.requests[":requestId"].answer.$post({
					param: { requestId: request.id },
					json,
				}),
			),
		onSettled: (_data, error) => {
			void queryClient.invalidateQueries({ queryKey: permissionKeys.all });
			void queryClient.invalidateQueries({
				queryKey:
					request.owner.kind === "chat"
						? chatKeys.detail(request.owner.chatId)
						: runKeys.detail(request.owner.runId),
			});
			if (error instanceof ApiRequestError && error.status === 409) {
				onConflict?.();
			}
		},
	});
	const elsewhere =
		send.error instanceof ApiRequestError && send.error.status === 409;

	const answer = (json: Answer) => {
		if (undoAllow && json.decision === "allow") setHeld(json);
		else send.mutate(json);
	};
	const sendRef = useRef(send.mutate);
	sendRef.current = send.mutate;
	useEffect(() => {
		if (held === undefined) return;
		const timer = setTimeout(() => {
			setHeld(undefined);
			sendRef.current(held);
		}, undoMs);
		return () => clearTimeout(timer);
	}, [held]);

	const canShortcut =
		shortcut && open && !request.risky && mode === "choose" && !send.isPending;
	useEffect(() => {
		if (!canShortcut) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				sendRef.current({ decision: "allow" });
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [canShortcut]);

	const level: Level | undefined = levels.data?.levels.find(
		(row) => row.kind === request.action.kind,
	)?.level;
	const toolLevel =
		request.action.tool === undefined
			? undefined
			: levels.data?.levels.find((row) => row.kind === request.action.kind)
					?.tools[request.action.tool];
	const now = toolLevel ?? level;
	const outcome = outcomeOf(request, companionAction !== undefined);
	const waited = Date.now() - Date.parse(request.createdAt);

	return (
		<section
			aria-label={
				actionMeta
					? `Confirm: ${actionMeta.label}`
					: `Request: ${words.label}, ${request.action.target}`
			}
			data-state={request.state.kind}
			className="flex flex-col gap-3 rounded-xl border bg-card p-3"
		>
			<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
				<span>
					<span className="font-medium">{agentName}</span> wants to{" "}
					{actionMeta ? actionMeta.verb : words.verb}
				</span>
				<Badge variant="outline" className="font-normal">
					{actionMeta ? actionMeta.label : words.label}
				</Badge>
				{request.risky && <Badge variant="destructive">Hard to undo</Badge>}
				{showOwner && (
					<Link
						to={
							request.owner.kind === "chat"
								? `/chat/${request.owner.chatId}`
								: `/runs/${request.owner.runId}`
						}
						className="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
					>
						{request.owner.kind === "chat" ? "Chat" : "Run"}:{" "}
						{request.ownerLabel}
					</Link>
				)}
			</p>
			{open && waited > longWaitMs && (
				<p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
					Waiting {ago(request.createdAt)}. Nothing ran, and nothing will until
					you decide: waiting never turns into Allow. The {request.owner.kind}{" "}
					is holding its place. Stop the task if you no longer want it.
				</p>
			)}
			<Tool defaultOpen className="mb-0">
				<ToolHeader
					type="dynamic-tool"
					toolName={request.tool}
					title={request.tool}
					state={
						request.state.kind === "denied"
							? "output-denied"
							: request.state.kind === "allowed"
								? "output-available"
								: "approval-requested"
					}
					badge={
						request.state.kind === "withdrawn" ? (
							<Badge variant="secondary" className="rounded-full text-xs">
								Withdrawn
							</Badge>
						) : open ? (
							<Badge variant="secondary" className="rounded-full text-xs">
								Waiting for you
							</Badge>
						) : undefined
					}
				/>
				<ToolContent>
					<ActionView request={request} />
				</ToolContent>
				{open && (
					<div className="flex flex-col gap-1.5 border-t px-3 py-2.5 text-xs text-muted-foreground">
						<p>
							{now === "allow" ? (
								<>
									Your settings changed since {agentName} asked: this would now
									run without asking. It still waits for your answer here.
								</>
							) : (
								<>
									Asking because{" "}
									<span className="font-medium text-foreground">
										{actionMeta
											? actionMeta.label
											: toolLevel === undefined
												? words.label
												: `the tool ${request.action.tool}`}
									</span>{" "}
									is set to {levelWords.ask} for {agentName}, and no saved rule
									covers this.
								</>
							)}{" "}
							<Link
								to={permissionsHref(request.subject)}
								className="underline underline-offset-2 hover:text-foreground"
							>
								{agentName}'s permissions
							</Link>
						</p>
						<p>
							{isMcp(request.action.kind) &&
							request.action.kind !== "mcp:honeypot"
								? `This tool runs on its MCP server, with that server's own access. ${agentName}'s folder limits and the sandbox do not cover it, and allowing it does not change them.`
								: `Folder limits still apply. ${agentName} reaches only the folders of this ${request.owner.kind}, and no choice here widens them.`}
						</p>
					</div>
				)}
				<div className="border-t px-3 py-2.5">
					{!open ? (
						<p role="status" className="text-sm">
							<span className="font-medium">{outcome.summary}</span>
							{outcome.detail && (
								<span className="text-muted-foreground">
									{" "}
									· {outcome.detail}
								</span>
							)}
						</p>
					) : held !== undefined ? (
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p role="status" className="text-sm">
								<span className="font-medium">
									{held.decision === "allow" && held.rule !== undefined
										? "Allowing, and saving the rule"
										: "Allowing once"}
								</span>
								<span className="text-muted-foreground">
									{" "}
									· sent in a few seconds
								</span>
							</p>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => setHeld(undefined)}
							>
								Undo
							</Button>
						</div>
					) : mode === "rule" ? (
						<RulePicker
							request={request}
							agentName={agentName}
							pending={send.isPending}
							onCancel={() => setMode("choose")}
							onSave={(rule: { pattern: string; scope: RuleScope }) =>
								answer({ decision: "allow", rule })
							}
						/>
					) : mode === "note" ? (
						<form
							className="flex flex-col gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (note.trim())
									answer({ decision: "deny", note: note.trim() });
							}}
						>
							<Label htmlFor={noteId}>
								Tell {agentName} what to do instead
							</Label>
							<p className="text-xs text-muted-foreground">
								The action does not run. {agentName} reads your note as the
								result of the call and carries on from it.
							</p>
							<Textarea
								id={noteId}
								autoFocus
								value={note}
								onChange={(event) => setNote(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") setMode("choose");
								}}
								rows={2}
								placeholder="Use the fixture instead of the live service…"
							/>
							<div className="flex flex-wrap justify-end gap-2">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => setMode("choose")}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									size="sm"
									disabled={!note.trim() || send.isPending}
								>
									Deny and send note
								</Button>
							</div>
						</form>
					) : (
						<div className="flex flex-col gap-2.5">
							{request.risky && (
								<p className="text-xs text-muted-foreground">
									This is hard to undo, so it asks every time. “Always allow” is
									not offered, and there is no shortcut.
								</p>
							)}
							<div className="flex flex-wrap items-center gap-2">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="mr-auto"
									disabled={send.isPending}
									onClick={() =>
										onStop ? onStop() : send.mutate({ decision: "stop" })
									}
								>
									Stop task
								</Button>
								{shortcut && !request.risky && (
									<KbdGroup className="hidden sm:inline-flex" aria-hidden>
										<Kbd>⌘</Kbd>
										<Kbd>↵</Kbd>
									</KbdGroup>
								)}
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={send.isPending}
									onClick={() => answer({ decision: "deny" })}
								>
									{actionMeta ? "Decline" : "Deny"}
								</Button>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={send.isPending}
									onClick={() => setMode("note")}
								>
									{actionMeta ? "Decline with a note…" : "Deny with a note…"}
								</Button>
								{!request.risky && request.ruleChoices.length > 0 && (
									<Button
										type="button"
										variant="outline"
										size="sm"
										disabled={send.isPending}
										onClick={() => setMode("rule")}
									>
										Always allow…
									</Button>
								)}
								<Button
									type="button"
									size="sm"
									disabled={send.isPending}
									onClick={() => answer({ decision: "allow" })}
								>
									{actionMeta ? "Confirm" : "Allow once"}
								</Button>
							</div>
						</div>
					)}
					{!elsewhere && <FormError error={send.error} />}
				</div>
			</Tool>
		</section>
	);
}
