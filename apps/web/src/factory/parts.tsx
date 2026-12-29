import type {
	AgentSummary,
	AskingAgent,
	DailyBudget,
	FactoryId,
	FactoryState,
	FactoryTask,
	FactoryTaskState,
	PlaybookId,
	ProjectSummary,
	RunFailure,
	Usage,
} from "@honeypot/server/api";
import { Badge, Button, cn, toast } from "@primepaw/ui";
import { useMutation } from "@tanstack/react-query";
import { CircleAlertIcon, PauseIcon, ShieldAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { ticketRef } from "@/boards/parts";
import { client, unwrap } from "@/lib/api";

export const factoryStateWords: Record<FactoryState, string> = {
	off: "Off",
	paused: "Paused",
	budget_reached: "Daily budget reached",
	idle: "Idle",
	running: "Running",
	at_limit: "At its limit",
};

const factoryTone: Record<FactoryState, string> = {
	off: "border-dashed border-border text-muted-foreground",
	paused: "border-warning/60 text-warning-foreground",
	budget_reached: "border-warning/60 text-warning-foreground",
	idle: "border-border text-foreground",
	running: "bg-info/15 text-foreground",
	at_limit: "border-warning/60 text-warning-foreground",
};

export function FactoryStateBadge({ state }: { state: FactoryState }) {
	return (
		<Badge
			variant="outline"
			className={factoryTone[state]}
			data-factory-state={state}
		>
			{state === "running" && (
				<span className="size-1.5 rounded-full bg-info motion-safe:animate-pulse" />
			)}
			{(state === "at_limit" || state === "budget_reached") && (
				<CircleAlertIcon />
			)}
			{state === "paused" && <PauseIcon />}
			{factoryStateWords[state]}
		</Badge>
	);
}

export const taskStateWords: Record<FactoryTaskState, string> = {
	queued: "Queued",
	held: "Held",
	in_flight: "In flight",
	waiting: "Waiting on you",
	blocked: "Blocked",
	finished: "Finished",
};

const taskTone: Record<FactoryTaskState, string> = {
	queued: "border-border text-muted-foreground",
	held: "border-dashed border-warning/60 text-warning-foreground",
	in_flight: "bg-info/15 text-foreground",
	waiting: "border-warning/60 text-warning-foreground",
	blocked: "bg-destructive/15 text-foreground",
	finished: "bg-success/15 text-foreground",
};

export function TaskStateBadge({
	state,
	children,
}: {
	state: FactoryTaskState;
	children?: ReactNode;
}) {
	return (
		<Badge variant="outline" className={cn(taskTone[state])}>
			{state === "in_flight" && (
				<span className="size-1.5 rounded-full bg-info motion-safe:animate-pulse" />
			)}
			{children ?? taskStateWords[state]}
		</Badge>
	);
}

/** The curator's size for a task, with its reason as text beside it. */
export function SizeBadge({
	size,
	className,
}: {
	size: NonNullable<FactoryTask["size"]>;
	className?: string;
}) {
	return (
		<span
			className={cn(
				"flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground",
				className,
			)}
		>
			<Badge variant="outline" className="shrink-0 font-mono">
				<span className="sr-only">Size </span>
				{size.size}
				<span className="sr-only">:</span>
			</Badge>{" "}
			<span className="min-w-0">{size.reason}</span>
		</span>
	);
}

export const failureWords: Record<RunFailure, string> = {
	workspace_failed: "The workspace failed",
	setup_failed: "Setup failed",
	agent_failed: "The agent failed",
	interrupted: "Interrupted",
	cancelled: "Stopped",
	fix_rounds: "Out of fix rounds",
};

/** Puts a blocked task first in the queue. */
export function useRetry(factoryId: FactoryId) {
	return useMutation({
		mutationFn: (entry: FactoryTask) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"].retry.$post({
					param: { factoryId, taskId: entry.task.id },
				}),
			),
		onSuccess: (_, entry) =>
			toast(`${ticketRef(entry.task)} is first in the queue`, {
				description:
					"Pickup starts a new run on a new branch when a slot frees.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

/** Stops the task's live run, if any, and takes it out of the factory until someone assigns it again. */
export function useTakeOut(factoryId: FactoryId, onDone?: () => void) {
	return useMutation({
		mutationFn: (entry: FactoryTask) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"]["take-out"].$post({
					param: { factoryId, taskId: entry.task.id },
				}),
			),
		onSuccess: (_, entry) => {
			toast(
				entry.state === "in_flight" || entry.state === "waiting"
					? `Stopped ${ticketRef(entry.task)}`
					: `Took ${ticketRef(entry.task)} out of the factory`,
				{
					description:
						"It is unassigned now. Assign it to an agent again to queue it.",
				},
			);
			onDone?.();
		},
		onError: (error) => toast.error(error.message),
	});
}

/** Puts a held task in the queue. The curator leaves it there until the owner hands it back. */
export function useRelease(factoryId: FactoryId) {
	return useMutation({
		mutationFn: (entry: FactoryTask) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"].release.$post({
					param: { factoryId, taskId: entry.task.id },
				}),
			),
		onSuccess: (_, entry) =>
			toast(`Released ${ticketRef(entry.task)} into the queue`, {
				description:
					"The curator leaves it in the queue until you let it decide again.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

/** Lets the curator move and hold a task the owner placed or released. */
export function useHandBack(factoryId: FactoryId) {
	return useMutation({
		mutationFn: (entry: FactoryTask) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"]["hand-back"].$post({
					param: { factoryId, taskId: entry.task.id },
				}),
			),
		onSuccess: (_, entry) =>
			toast(`The curator decides on ${ticketRef(entry.task)} again`, {
				description: "It keeps its place until the curator's next pass.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

export function useMove(factoryId: FactoryId) {
	return useMutation({
		mutationFn: ({ entry, to }: { entry: FactoryTask; to: number }) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"].move.$post({
					param: { factoryId, taskId: entry.task.id },
					json: { to },
				}),
			),
		onError: (error) => toast.error(error.message),
	});
}

export function useSetTaskPlaybook(factoryId: FactoryId) {
	return useMutation({
		mutationFn: ({
			entry,
			playbookId,
		}: {
			entry: FactoryTask;
			playbookId: PlaybookId | null;
		}) =>
			unwrap(
				client.api.factories[":factoryId"].tasks[":taskId"].playbook.$put({
					param: { factoryId, taskId: entry.task.id },
					json: { playbookId },
				}),
			),
		onError: (error) => toast.error(error.message),
	});
}

export function useSetPaused() {
	return useMutation({
		mutationFn: (paused: boolean) =>
			unwrap(client.api.factories.pause.$put({ json: { paused } })),
		onSuccess: ({ paused }) =>
			toast(paused ? "Every factory is paused" : "Every factory resumed", {
				description: paused
					? "Runs at work finish. Nothing new starts, and every queue keeps its order."
					: "Pickup starts queued tasks again as slots free.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

export function useSetBudget() {
	return useMutation({
		mutationFn: (limitUsd: number | null) =>
			unwrap(client.api.factories.budget.$put({ json: { limitUsd } })),
		onError: (error) => toast.error(error.message),
	});
}

export function useKeepGoingToday() {
	return useMutation({
		mutationFn: () => unwrap(client.api.factories.budget["keep-going"].$post()),
		onSuccess: () =>
			toast("Keeping going today", {
				description:
					"The daily budget pause is lifted until local midnight. Pickup and curators resume now.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

export function formatUsd(usd: number): string {
	if (usd <= 0) return "$0.00";
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(2)}`;
}

export function formatTokens(usage: Usage): string {
	const cached = usage.cacheReadTokens + usage.cacheCreationTokens;
	const total = usage.inputTokens + usage.outputTokens + cached;
	const parts = [
		`${usage.inputTokens.toLocaleString()} in`,
		`${usage.outputTokens.toLocaleString()} out`,
		...(cached > 0 ? [`${cached.toLocaleString()} cached`] : []),
	];
	return `${total.toLocaleString()} tokens (${parts.join(", ")})`;
}

export function DailyBudgetBanner({
	budget,
	settingsHref,
}: {
	budget: DailyBudget;
	settingsHref?: string;
}) {
	const keepGoing = useKeepGoingToday();
	if (!budget.paused && !budget.keepGoingToday) return null;
	const spent = formatUsd(budget.spentUsd);
	const limit =
		budget.limitUsd === undefined ? undefined : formatUsd(budget.limitUsd);
	if (!budget.paused && budget.keepGoingToday) {
		return (
			<div
				role="status"
				className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm"
			>
				<CircleAlertIcon className="size-4 shrink-0 text-warning" />
				<p className="min-w-0 flex-1">
					<span className="font-medium">Daily budget reached</span>{" "}
					<span className="text-muted-foreground tabular-nums">
						({spent}
						{limit ? ` of ${limit}` : ""} spent today). Keeping going until
						local midnight.
					</span>
				</p>
			</div>
		);
	}
	return (
		<div
			role="status"
			className="flex flex-wrap items-center gap-3 rounded-xl border border-l-2 border-l-warning bg-card px-4 py-3"
		>
			<CircleAlertIcon className="size-4 shrink-0 text-warning" />
			<div className="min-w-0 flex-1">
				<p className="text-sm font-medium">Daily budget reached</p>
				<p className="text-xs text-muted-foreground tabular-nums">
					{spent}
					{limit ? ` of ${limit}` : ""} spent today across all factories and
					curators. Running steps finish; nothing new starts until local
					midnight, you raise the budget, or you keep going today.
				</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				{settingsHref && (
					<Button variant="outline" size="sm" asChild>
						<Link to={settingsHref}>Raise budget</Link>
					</Button>
				)}
				<Button
					size="sm"
					disabled={keepGoing.isPending}
					onClick={() => keepGoing.mutate()}
				>
					Keep going today
				</Button>
			</div>
		</div>
	);
}

export function useSetFactory(factoryId: FactoryId) {
	return useMutation({
		mutationFn: (json: {
			on?: boolean;
			runLimit?: number;
			fixRounds?: number;
		}) =>
			unwrap(
				client.api.factories[":factoryId"].$put({
					param: { factoryId },
					json,
				}),
			),
		onError: (error) => toast.error(error.message),
	});
}

/** "4 min", "1 h 10 min": how long something has been going. */
export function duration(since: string, now = Date.now()): string {
	const ms = Math.max(0, now - new Date(since).getTime());
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return `${Math.max(1, Math.floor(ms / 1000))} s`;
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** "1st", "2nd", "11th". */
export const ordinal = (n: number) => {
	const tens = n % 100;
	const suffix =
		tens >= 11 && tens <= 13
			? "th"
			: n % 10 === 1
				? "st"
				: n % 10 === 2
					? "nd"
					: n % 10 === 3
						? "rd"
						: "th";
	return `${n}${suffix}`;
};

export function slots(n: number): string {
	return n === 1 ? "1 slot" : `${n} slots`;
}

/** D5: the agents whose runs will stop and ask, with one click to allow an agent's edits in a project. */
export function AskingNotes({
	asking,
	projects,
	className,
}: {
	asking: readonly AskingAgent[];
	projects: readonly ProjectSummary[];
	className?: string;
}) {
	const allowEdits = useAllowEdits();
	if (asking.length === 0) return null;
	const projectName = (id: string) =>
		projects.find((project) => project.id === id)?.name ?? "this project";
	const commands = asking.filter((entry) => entry.command);
	return (
		<div
			role="note"
			aria-label="Agents that will ask"
			className={cn(
				"flex flex-col gap-1.5 border-b bg-warning/10 px-4 py-2 text-xs",
				className,
			)}
		>
			{asking.flatMap(({ agent, edit }) =>
				edit.map((projectId) => (
					<div
						key={`${agent.id}-${projectId}`}
						className="flex flex-wrap items-center gap-2"
					>
						<ShieldAlertIcon className="size-4 shrink-0 text-warning" />
						<span className="min-w-0 flex-1 basis-56">
							{agent.name} will stop and ask at its first edit in{" "}
							{projectName(projectId)}. The task holds its slot until you
							answer.
						</span>
						<Button
							size="sm"
							variant="outline"
							className="h-7 text-xs"
							disabled={allowEdits.isPending}
							onClick={() =>
								allowEdits.mutate({
									agent,
									projectId,
									projectName: projectName(projectId),
								})
							}
						>
							Allow {agent.name} to edit files in {projectName(projectId)}
						</Button>
					</div>
				)),
			)}
			{commands.length > 0 && (
				<p className="flex items-center gap-2">
					<ShieldAlertIcon className="size-4 shrink-0" />
					{listWords(commands.map((entry) => entry.agent.name))}{" "}
					{commands.length === 1 ? "asks" : "ask"} before each command, as{" "}
					{commands.length === 1 ? "its" : "their"} permissions say.
				</p>
			)}
		</div>
	);
}

function useAllowEdits() {
	return useMutation({
		mutationFn: ({
			agent,
			projectId,
		}: {
			agent: AgentSummary;
			projectId: string;
			projectName: string;
		}) =>
			unwrap(
				client.api.permissions.subjects[":subject"].rules.$post({
					param: { subject: agent.id },
					json: {
						effect: "allow",
						kind: "edit",
						pattern: "*",
						scope: {
							kind: "project",
							projectId: projectId as ProjectSummary["id"],
						},
					},
				}),
			),
		onSuccess: (_rule, { agent, projectName }) =>
			toast.success(`${agent.name} may edit files in ${projectName}`, {
				description:
					"A project rule, the same as Always allow on a request. Remove it on the agent's page, under Permissions.",
			}),
		onError: (error) => toast.error(error.message),
	});
}

const listWords = (names: readonly string[]) =>
	names.length < 2
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
