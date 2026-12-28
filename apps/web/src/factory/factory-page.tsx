import type {
	FactoryDetail,
	FactoryId,
	FactoryTask,
	FactoryTaskState,
	PlaybookId,
	TaskId,
	Workflow,
} from "@honeypot/server/api";
import {
	AgentAvatar,
	Badge,
	BranchRef,
	Button,
	Conversation,
	ConversationContent,
	ConversationScrollButton,
	cn,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	NativeSelect,
	NativeSelectOption,
	PageHeader,
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	Skeleton,
	Spinner,
	Switch,
	toast,
	useIsMobile,
} from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import {
	ArrowDownIcon,
	ArrowLeftIcon,
	ArrowRightIcon,
	ArrowUpIcon,
	CircleAlertIcon,
	CircleCheckIcon,
	ExternalLinkIcon,
	FactoryIcon,
	HandIcon,
	RotateCcwIcon,
	SettingsIcon,
	ShieldQuestionIcon,
	SquareIcon,
	UserMinusIcon,
	UserPlusIcon,
} from "lucide-react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { BoardFrame } from "@/boards/boards-page";
import { ticketRef, useNow } from "@/boards/parts";
import { useAssign } from "@/boards/task-sheet";
import { FactoryFloor } from "@/factory/factory-floor";
import { FactoryOverview } from "@/factory/factory-overview";
import { FinishReportButton } from "@/factory/finish-report";
import {
	AskingNotes,
	duration,
	FactoryStateBadge,
	failureWords,
	formatUsd,
	ordinal,
	SizeBadge,
	slots,
	TaskStateBadge,
	useHandBack,
	useKeepGoingToday,
	useMove,
	useRelease,
	useRetry,
	useSetFactory,
	useSetTaskPlaybook,
	useTakeOut,
} from "@/factory/parts";
import { PullRequestBadge, PullRequestStatus } from "@/factory/pull-request";
import { FactorySettingsSheet } from "@/factory/settings-sheet";
import {
	StepTrack,
	stepName,
	taskTrack,
	taskWorkflow,
} from "@/factory/step-track";
import { ApiRequestError } from "@/lib/api";
import {
	agentQueries,
	factoryQueries,
	playbookQueries,
	projectQueries,
	workflowQueries,
} from "@/lib/queries";
import { trustProfileWords } from "@/permissions/words";
import { FormError } from "@/projects/form-error";
import { RunTranscript } from "@/runs/run-transcript";

const sections: {
	state: FactoryTaskState;
	title: string;
	hint?: string;
}[] = [
	{ state: "waiting", title: "Waiting on you" },
	{ state: "in_flight", title: "In flight" },
	{
		state: "blocked",
		title: "Blocked",
		hint: "Pickup leaves these alone until you retry them.",
	},
	{
		state: "queued",
		title: "Queue",
		hint: "Pickup takes the top task when a slot frees.",
	},
	{
		state: "held",
		title: "Held",
		hint: "The curator held these out of the queue. Pickup leaves them alone until you release them.",
	},
	{ state: "finished", title: "Finished" },
];

export function FactoryPage({
	settings = false,
	overview = false,
	floor = false,
}: {
	settings?: boolean;
	overview?: boolean;
	floor?: boolean;
}) {
	const params = useParams();
	const factoryId = params.factoryId as FactoryId | undefined;
	const taskId = params.taskId as TaskId | undefined;
	const factory = useQuery({
		...factoryQueries.detail(factoryId as FactoryId),
		enabled: factoryId !== undefined,
	});
	if (!factoryId) return <Navigate to="/factory" replace />;
	if (
		factory.error instanceof ApiRequestError &&
		factory.error.status === 404
	) {
		return (
			<BoardFrame>
				<PageHeader sidebarTrigger={false}>
					<h1 className="text-sm font-medium">Factory not found</h1>
				</PageHeader>
				<p className="p-6 text-sm text-muted-foreground">
					This factory is gone, along with its board.{" "}
					<Link to="/factory" className="text-link underline">
						Back to every factory
					</Link>
				</p>
			</BoardFrame>
		);
	}
	if (!factory.data) {
		return (
			<BoardFrame>
				<PageHeader sidebarTrigger={false}>
					<h1 className="text-sm font-medium">Factory</h1>
				</PageHeader>
				<div className="p-4">
					<FormError error={factory.error} />
					<Skeleton className="h-64" />
				</div>
			</BoardFrame>
		);
	}
	return (
		<FactoryView
			factory={factory.data}
			taskId={taskId}
			settingsOpen={settings}
			overview={overview}
			floor={floor}
		/>
	);
}

function FactoryView({
	factory,
	taskId,
	settingsOpen,
	overview,
	floor,
}: {
	factory: FactoryDetail;
	taskId?: TaskId;
	settingsOpen: boolean;
	overview: boolean;
	floor: boolean;
}) {
	useNow();
	const navigate = useNavigate();
	const narrow = useIsMobile();
	const list = useQuery(factoryQueries.list());
	const projects = useQuery(projectQueries.list());
	const workflows = useQuery(workflowQueries.list());
	const setFactory = useSetFactory(factory.id);
	const keepGoing = useKeepGoingToday();
	const name = factory.board.name;
	const base = `/factory/${factory.id}`;
	const selected = factory.tasks.find((entry) => entry.task.id === taskId);
	const queue = factory.tasks.filter((entry) => entry.state === "queued");
	const allLimit = list.data?.limit;
	const budget = list.data?.budget;
	const open = (id?: TaskId) =>
		navigate(id === undefined ? base : `${base}/tasks/${id}`);

	return (
		<BoardFrame>
			<PageHeader
				sidebarTrigger={false}
				className="h-auto min-h-12 flex-wrap gap-y-2 py-2"
			>
				<Link
					to="/factory"
					className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
				>
					<ArrowLeftIcon className="size-3.5" /> Factory
				</Link>
				<FactoryIcon
					aria-hidden="true"
					className="size-4 text-muted-foreground"
				/>
				<h1 className="text-sm font-medium">{name}</h1>
				<FactoryStateBadge state={factory.state} />
				<span className="text-xs text-muted-foreground tabular-nums">
					{factory.live} of {slots(factory.runLimit)} at work
				</span>
				{factory.trustProfile !== "agent" && (
					<span className="text-xs text-muted-foreground">
						· {trustProfileWords[factory.trustProfile]}
					</span>
				)}
				<div className="ml-auto flex flex-wrap items-center gap-2">
					{/* biome-ignore lint/a11y/noLabelWithoutControl: The label wraps Switch, which renders the switch control. */}
					<label className="flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-medium">
						{factory.on ? "On" : "Off"}
						<Switch
							checked={factory.on}
							disabled={setFactory.isPending}
							onCheckedChange={(on) =>
								setFactory.mutate(
									{ on },
									{
										onSuccess: () =>
											toast(
												on
													? `The ${name} factory is on`
													: `The ${name} factory is off`,
												{
													description: on
														? "Pickup starts the queue's tasks as slots free."
														: "Runs at work finish. Nothing new starts.",
												},
											),
									},
								)
							}
							aria-label={`${name} factory on`}
						/>
					</label>
					<Button variant="outline" size="sm" asChild>
						<Link to={`${base}/settings`}>
							<SettingsIcon /> Settings
						</Link>
					</Button>
				</div>
			</PageHeader>

			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-1.5 text-xs text-muted-foreground">
				<nav aria-label="Factory views" className="-my-1.5 flex gap-1">
					{[
						{ to: `${base}/overview`, label: "Overview", active: overview },
						{ to: base, label: "Tasks", active: !overview && !floor },
						{ to: `${base}/floor`, label: "Floor", active: floor },
					].map((tab) => (
						<Link
							key={tab.label}
							to={tab.to}
							aria-current={tab.active ? "page" : undefined}
							className={cn(
								"border-b-2 px-2 py-1.5 text-xs font-medium hover:text-foreground",
								tab.active
									? "border-primary text-foreground"
									: "border-transparent",
							)}
						>
							{tab.label}
						</Link>
					))}
				</nav>
				<Link to={`/boards/${factory.board.id}`} className="hover:underline">
					{name} board
				</Link>
				{factory.state === "paused" && (
					<span className="text-foreground" role="status">
						Every factory is paused. Runs at work finish; nothing new starts.{" "}
						<Link to="/factory" className="text-link underline">
							Resume on Factory
						</Link>
					</span>
				)}
				{factory.state === "budget_reached" && budget && (
					<span
						className="flex flex-wrap items-center gap-2 text-foreground"
						role="status"
					>
						Daily budget reached ({formatUsd(budget.spentUsd)}
						{budget.limitUsd !== undefined
							? ` of ${formatUsd(budget.limitUsd)}`
							: ""}{" "}
						spent today). Runs at work finish; nothing new starts.
						<Link to={`${base}/settings`} className="text-link underline">
							Raise budget
						</Link>
						<Button
							variant="outline"
							size="sm"
							className="h-6 px-2 text-xs"
							disabled={keepGoing.isPending}
							onClick={() => keepGoing.mutate()}
						>
							Keep going today
						</Button>
					</span>
				)}
				{factory.state === "at_limit" && (
					<span className="text-foreground" role="status">
						{factory.live >= factory.runLimit
							? `At its limit of ${factory.runLimit}. The queue waits for a slot.`
							: `All factories together are at their limit${allLimit ? ` of ${allLimit.runLimit}` : ""}.`}
					</span>
				)}
				{factory.state === "off" && queue.length > 0 && (
					<span className="text-foreground">
						The factory is off, so nothing starts until you turn it on.
					</span>
				)}
			</div>

			<AskingNotes asking={factory.asking} projects={projects.data ?? []} />

			{overview ? (
				<FactoryOverview
					factory={factory}
					allLimit={allLimit}
					workflows={workflows.data}
				/>
			) : floor ? (
				<FactoryFloor
					factory={factory}
					allLimit={allLimit}
					workflows={workflows.data}
				/>
			) : (
				<div className="flex min-h-0 flex-1">
					<nav
						aria-label="Tasks"
						className={cn(
							"min-h-0 overflow-y-auto",
							narrow ? "flex-1" : "w-[400px] shrink-0 border-r",
						)}
					>
						{sections.map((section) => {
							const entries = factory.tasks.filter(
								(entry) => entry.state === section.state,
							);
							if (entries.length === 0 && section.state !== "queued")
								return null;
							return (
								<section
									key={section.state}
									aria-labelledby={`sec-${section.state}`}
									className="border-b px-3 py-3"
								>
									<div className="mb-2 flex items-baseline gap-2 px-1">
										<h2
											id={`sec-${section.state}`}
											className="text-sm font-medium"
										>
											{section.title}
										</h2>
										<span className="text-xs text-muted-foreground tabular-nums">
											{entries.length}
										</span>
									</div>
									{section.hint && entries.length > 0 && (
										<p className="mb-2 px-1 text-xs text-muted-foreground">
											{section.hint}
										</p>
									)}
									{entries.length === 0 ? (
										<p className="px-1 text-xs text-muted-foreground">
											Nothing queued. Assign an agent to a ready task and it
											lands here.
										</p>
									) : (
										<ol className="flex flex-col gap-1.5">
											{entries.map((entry, index) => (
												<TaskRow
													key={entry.task.id}
													factory={factory}
													workflows={workflows.data}
													entry={entry}
													position={
														section.state === "queued" ? index : undefined
													}
													queueLength={queue.length}
													selected={entry.task.id === taskId}
													onOpen={() => open(entry.task.id)}
												/>
											))}
										</ol>
									)}
								</section>
							);
						})}
						<ReadyWithoutAgent factory={factory} />
					</nav>

					{narrow ? (
						<Sheet
							open={selected !== undefined}
							onOpenChange={(next) => !next && open()}
						>
							<SheetContent
								className="w-full gap-0 p-0 data-[side=right]:sm:max-w-xl"
								aria-describedby={undefined}
							>
								<SheetHeader className="sr-only">
									<SheetTitle>
										{selected
											? `${ticketRef(selected.task)} ${selected.task.title}`
											: "Task"}
									</SheetTitle>
								</SheetHeader>
								{selected && (
									<TaskPane
										factory={factory}
										workflows={workflows.data}
										entry={selected}
										onGone={() => open()}
									/>
								)}
							</SheetContent>
						</Sheet>
					) : (
						<section
							aria-label="Task"
							className="flex min-h-0 min-w-0 flex-1 flex-col"
						>
							{selected ? (
								<TaskPane
									factory={factory}
									workflows={workflows.data}
									entry={selected}
									onGone={() => open()}
								/>
							) : (
								<div className="m-auto max-w-sm p-6 text-center text-sm text-muted-foreground">
									Pick a task to see its run here.
								</div>
							)}
						</section>
					)}
				</div>
			)}

			<FactorySettingsSheet
				factory={factory}
				projects={projects.data ?? []}
				open={settingsOpen}
				onOpenChange={(next) => !next && navigate(base, { replace: true })}
			/>
		</BoardFrame>
	);
}

function TaskRow({
	factory,
	workflows,
	entry,
	position,
	queueLength,
	selected,
	onOpen,
}: {
	factory: FactoryDetail;
	workflows?: readonly Workflow[];
	entry: FactoryTask;
	position?: number;
	queueLength: number;
	selected: boolean;
	onOpen: () => void;
}) {
	const move = useMove(factory.id);
	const { task, run } = entry;
	const workflow = taskWorkflow(factory, entry, workflows);
	const track = taskTrack(workflow, entry, factory.fixRounds);
	const agent = track?.agent ?? run?.agent ?? task.agent;
	const badge =
		entry.state === "in_flight" && run ? (
			<TaskStateBadge state="in_flight">
				{duration(run.startedAt)}
			</TaskStateBadge>
		) : entry.state === "queued" && position !== undefined ? (
			<TaskStateBadge state="queued">
				{ordinal(position + 1)} in line
			</TaskStateBadge>
		) : (
			<TaskStateBadge state={entry.state} />
		);
	return (
		<li
			className={cn(
				"flex flex-col rounded-lg border bg-card",
				selected && "border-primary ring-1 ring-primary",
			)}
		>
			<div className="flex">
				<button
					type="button"
					onClick={onOpen}
					aria-current={selected ? "true" : undefined}
					className="flex w-full min-w-0 flex-1 flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
				>
					<span className="flex flex-wrap items-center gap-2">
						<span className="font-mono text-xs text-muted-foreground">
							{ticketRef(task)}
						</span>
						<Badge variant="outline" className="text-muted-foreground">
							{run?.playbook?.name ?? entry.playbook.name}
						</Badge>
						<span className="ml-auto">{badge}</span>
					</span>
					<span className="text-sm">{task.title}</span>
					{track && (
						<span className="flex min-w-0 items-center gap-2 text-xs">
							<StepTrack track={track} className="shrink-0" />
							<span className="truncate">{track.label}</span>
						</span>
					)}
					<span className="flex items-center gap-2 text-xs text-muted-foreground">
						{agent && <AgentAvatar name={agent.name} size="sm" />}
						{agent?.name}
						{entry.state === "finished" && (
							<PullRequestBadge
								pullRequest={entry.pullRequest}
								className="ml-auto"
							/>
						)}
						{entry.state === "blocked" && run?.state.kind === "failed" && (
							<span className="ml-auto truncate">
								{failureWords[run.state.reason]}
							</span>
						)}
					</span>
				</button>
				{position !== undefined && queueLength > 1 && (
					<div className="flex flex-col justify-center gap-0.5 pr-1.5">
						<Button
							variant="ghost"
							size="icon"
							className="size-7"
							disabled={position === 0 || move.isPending}
							onClick={() => move.mutate({ entry, to: position - 1 })}
							aria-label={`Move ${ticketRef(task)} up`}
						>
							<ArrowUpIcon />
						</Button>
						<Button
							variant="ghost"
							size="icon"
							className="size-7"
							disabled={position === queueLength - 1 || move.isPending}
							onClick={() => move.mutate({ entry, to: position + 1 })}
							aria-label={`Move ${ticketRef(task)} down`}
						>
							<ArrowDownIcon />
						</Button>
					</div>
				)}
			</div>
			<CuratorNotes factory={factory} entry={entry} />
		</li>
	);
}

/** What the curator decided about a task, and the owner's one-click overrides. */
function CuratorNotes({
	factory,
	entry,
}: {
	factory: FactoryDetail;
	entry: FactoryTask;
}) {
	const release = useRelease(factory.id);
	const handBack = useHandBack(factory.id);
	const ref = ticketRef(entry.task);
	const kept =
		factory.curator !== undefined && entry.state === "queued"
			? entry.ownerReleased
				? "You released this."
				: entry.ownerPlaced
					? "You placed this."
					: undefined
			: undefined;
	if (entry.size === undefined && entry.state !== "held" && !kept) return null;
	return (
		<div className="flex flex-col gap-1.5 px-3 pb-2.5">
			{entry.size && <SizeBadge size={entry.size} />}
			{entry.state === "held" && (
				<div className="flex items-start gap-2 text-xs">
					<HandIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
					<span className="min-w-0 flex-1">
						<span className="font-medium">Held:</span> {entry.hold.reason}
					</span>
					<Button
						variant="outline"
						size="sm"
						className="h-7 text-xs"
						disabled={release.isPending}
						onClick={() => release.mutate(entry)}
						aria-label={`Release ${ref}`}
					>
						Release
					</Button>
				</div>
			)}
			{kept && (
				<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					<span className="flex-1">
						{kept} The curator leaves it where it is.
					</span>
					<Button
						variant="ghost"
						size="sm"
						className="h-7 text-xs"
						disabled={handBack.isPending}
						onClick={() => handBack.mutate(entry)}
						aria-label={`Let the curator decide on ${ref}`}
					>
						Let the curator decide
					</Button>
				</div>
			)}
		</div>
	);
}

function ReadyWithoutAgent({ factory }: { factory: FactoryDetail }) {
	const agents = useQuery(agentQueries.agents.list());
	const assign = useAssign();
	const tasks = factory.readyWithoutAgent;
	if (tasks.length === 0) return null;
	return (
		<section aria-labelledby="sec-unassigned" className="px-3 py-3">
			<div className="mb-1 flex items-baseline gap-2 px-1">
				<h2 id="sec-unassigned" className="text-sm font-medium">
					Ready, no agent
				</h2>
				<span className="text-xs text-muted-foreground tabular-nums">
					{tasks.length}
				</span>
			</div>
			<p className="mb-2 px-1 text-xs text-muted-foreground">
				Pickup only starts tasks a person assigned. Assigning here does what the
				board's Assign does.
			</p>
			<ul className="flex flex-col gap-1.5">
				{tasks.map((task) => (
					<li
						key={task.id}
						className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-2"
					>
						<span className="font-mono text-xs text-muted-foreground">
							{ticketRef(task)}
						</span>
						<span className="min-w-0 flex-1 truncate text-sm">
							{task.title}
						</span>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="outline"
									size="sm"
									className="h-7 text-xs"
									aria-label={`Assign ${ticketRef(task)}`}
									disabled={assign.isPending}
								>
									<UserPlusIcon /> Assign
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								{agents.data?.length === 0 && (
									<DropdownMenuItem disabled>No agents yet</DropdownMenuItem>
								)}
								{agents.data?.map((agent) => (
									<DropdownMenuItem
										key={agent.id}
										onSelect={() =>
											assign.mutate({ taskId: task.id, agentId: agent.id })
										}
									>
										<AgentAvatar name={agent.name} size="sm" />
										{agent.name}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					</li>
				))}
			</ul>
		</section>
	);
}

/** One task: the brief its run got, its run's transcript, and what it needs from the owner. */
function TaskPane({
	factory,
	workflows,
	entry,
	onGone,
}: {
	factory: FactoryDetail;
	workflows?: readonly Workflow[];
	entry: FactoryTask;
	onGone: () => void;
}) {
	const { task, run } = entry;
	const workflow = taskWorkflow(factory, entry, workflows);
	const track = taskTrack(workflow, entry, factory.fixRounds);
	const agent = track?.agent ?? run?.agent ?? task.agent;
	const takeOut = useTakeOut(factory.id, onGone);
	const playbooks = useQuery(playbookQueries.list());
	const setTaskPlaybook = useSetTaskPlaybook(factory.id);
	const playbookOptions = playbooks.data ?? [];
	const hasCurrentOption = playbookOptions.some(
		(playbook) => playbook.id === entry.playbook.id,
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-3">
				{agent && <AgentAvatar name={agent.name} size="sm" />}
				<h2 className="min-w-0 text-sm font-medium">
					<span className="mr-1.5 font-mono text-xs text-muted-foreground">
						{ticketRef(task)}
					</span>
					{task.title}
				</h2>
				<TaskStateBadge state={entry.state} />
				<span className="ml-auto text-xs text-muted-foreground">
					{run
						? `${agent?.name ?? run.agent.name} · started ${duration(run.startedAt)} ago`
						: `${agent?.name ?? "No agent"} · no run yet`}
				</span>
				{track && (
					<span className="flex w-full items-center gap-2 text-xs">
						<StepTrack track={track} />
						<span>{track.label}</span>
					</span>
				)}
				{entry.size && <SizeBadge size={entry.size} className="w-full" />}
			</header>
			<Conversation className="min-h-0 flex-1">
				<ConversationContent className="mx-auto w-full max-w-2xl gap-4 px-4 py-4">
					<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
						<a
							href={task.issue.url}
							target="_blank"
							rel="noreferrer"
							className="inline-flex items-center gap-1 font-mono hover:underline"
						>
							{task.issue.repo.owner}/{task.issue.repo.name}#{task.issue.number}
							<ExternalLinkIcon className="size-3" />
						</a>
						{run && <BranchRef name={run.branch} className="text-xs" />}
					</div>
					<section
						aria-label="Playbook"
						className="flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-xs"
					>
						<div className="flex flex-wrap items-center gap-2">
							<span className="font-medium text-foreground">Playbook</span>
							{playbookOptions.length > 0 ? (
								<NativeSelect
									size="sm"
									aria-label="Playbook"
									value={entry.playbook.id}
									disabled={setTaskPlaybook.isPending}
									onChange={(event) =>
										setTaskPlaybook.mutate({
											entry,
											playbookId: event.target.value as PlaybookId,
										})
									}
								>
									{!hasCurrentOption && (
										<NativeSelectOption value={entry.playbook.id}>
											{entry.playbook.name}
										</NativeSelectOption>
									)}
									{playbookOptions.map((playbook) => (
										<NativeSelectOption key={playbook.id} value={playbook.id}>
											{playbook.name}
										</NativeSelectOption>
									))}
								</NativeSelect>
							) : (
								<span>{entry.playbook.name}</span>
							)}
							{entry.playbook.source === "owner" && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="h-7 text-xs"
									disabled={setTaskPlaybook.isPending}
									onClick={() =>
										setTaskPlaybook.mutate({ entry, playbookId: null })
									}
								>
									Reset playbook
								</Button>
							)}
						</div>
						<p className="text-muted-foreground">
							{playbookSourceText(entry.playbook, factory.curator?.agent.name)}
						</p>
						{run?.playbook && run.playbook.id !== entry.playbook.id && (
							<p className="text-foreground">
								This run uses {run.playbook.name}. Changing the playbook affects
								only the next attempt.
							</p>
						)}
					</section>
					{run && (
						<section
							aria-label="Brief"
							className="rounded-lg bg-muted/50 px-3 py-2.5"
						>
							<p className="mb-1 text-xs font-medium text-muted-foreground">
								{run.workflow
									? "The task's brief, built from the issue. Each step's agent gets it with its step's instructions and the handoff before it."
									: "Brief, built from the issue"}
							</p>
							<p className="text-sm whitespace-pre-wrap">{run.brief}</p>
						</section>
					)}
					{run && entry.state !== "queued" && entry.state !== "held" && (
						<section aria-label="Transcript" className="flex flex-col gap-4">
							<RunTranscript
								run={run}
								workflow={workflow}
								onStop={() => takeOut.mutate(entry)}
							/>
						</section>
					)}
					<TaskEnd
						factory={factory}
						workflow={workflow}
						entry={entry}
						takeOut={takeOut}
					/>
				</ConversationContent>
				<ConversationScrollButton />
			</Conversation>
		</div>
	);
}

function TaskEnd({
	factory,
	workflow,
	entry,
	takeOut,
}: {
	factory: FactoryDetail;
	workflow: Workflow;
	entry: FactoryTask;
	takeOut: ReturnType<typeof useTakeOut>;
}) {
	const retry = useRetry(factory.id);
	const release = useRelease(factory.id);
	const visit = entry.run?.workflow?.steps.at(-1);
	const working = visit?.agent ?? entry.run?.agent;
	const at = visit ? ` on ${stepName(workflow, visit.step)}` : "";
	const runLink = entry.run && (
		<Button variant="outline" size="sm" asChild>
			<Link to={`/runs/${entry.run.id}`}>
				Open the run <ArrowRightIcon />
			</Link>
		</Button>
	);
	const report = (
		<FinishReportButton factoryId={factory.id} taskId={entry.task.id} />
	);
	const stop = (
		<Button
			variant="ghost"
			size="sm"
			disabled={takeOut.isPending}
			onClick={() => takeOut.mutate(entry)}
		>
			<SquareIcon /> Stop
		</Button>
	);

	switch (entry.state) {
		case "queued": {
			const position = factory.tasks.findIndex(
				(candidate) => candidate.task.id === entry.task.id,
			);
			return (
				<section className="rounded-lg border px-3 py-3 text-sm">
					<p>
						{position === 0
							? "Next in line."
							: `${ordinal(position + 1)} in line.`}{" "}
						{!factory.on
							? "The factory is off, so nothing starts until you turn it on."
							: factory.state === "paused"
								? "Every factory is paused, so nothing starts until you resume."
								: factory.state === "budget_reached"
									? "Daily budget reached, so nothing starts until local midnight, you raise the budget, or you keep going today."
									: "Pickup starts it when a slot frees."}
					</p>
					{entry.run && (
						<div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
							You retried it after its run was blocked.
							<FinishReportButton
								factoryId={factory.id}
								taskId={entry.task.id}
								label="Blocked run's report"
								variant="ghost"
							/>
						</div>
					)}
					<Button
						variant="outline"
						size="sm"
						className="mt-2"
						disabled={takeOut.isPending}
						onClick={() => takeOut.mutate(entry)}
					>
						<UserMinusIcon /> Take it out of the factory
					</Button>
					<p className="mt-1 text-xs text-muted-foreground">
						This unassigns it. Assign it again to queue it.
					</p>
				</section>
			);
		}
		case "held":
			return (
				<section className="rounded-lg border border-l-2 border-l-warning bg-card px-3 py-3">
					<div className="flex items-start gap-2">
						<HandIcon className="mt-0.5 size-4 shrink-0 text-warning" />
						<div className="min-w-0 flex-1">
							<h3 className="text-sm font-medium">Held by the curator</h3>
							<p className="text-sm text-muted-foreground">
								{entry.hold.reason}
							</p>
						</div>
						<Button
							size="sm"
							disabled={release.isPending}
							onClick={() => release.mutate(entry)}
						>
							Release
						</Button>
					</div>
					<p className="mt-2 text-xs text-muted-foreground">
						Pickup leaves it alone while it is held. Release puts it back in the
						queue, and the curator does not hold it again until you let it
						decide again.
					</p>
				</section>
			);
		case "in_flight":
			return (
				<div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
					<Spinner className="size-4" /> {working?.name} is working{at}
					<span className="ml-auto flex gap-2">
						{stop}
						{runLink}
					</span>
				</div>
			);
		case "waiting":
			return (
				<section className="rounded-lg border border-l-2 border-l-warning bg-card px-3 py-3">
					<div className="flex items-start gap-2">
						<ShieldQuestionIcon className="mt-0.5 size-4 shrink-0 text-warning" />
						<div className="min-w-0 flex-1">
							<h3 className="text-sm font-medium">
								{working?.name} is waiting on you{at}
							</h3>
							<p className="text-xs text-muted-foreground">
								It asked you something, and holds this factory's slot until you
								answer above. Stop task cancels the run and takes the task out
								of the factory.
							</p>
						</div>
					</div>
					<div className="mt-2 flex flex-wrap gap-2">{runLink}</div>
				</section>
			);
		case "blocked": {
			const state = entry.run.state;
			if (state.kind !== "failed") return null;
			return (
				<section className="rounded-lg border border-l-2 border-l-destructive bg-card px-3 py-3">
					<div className="flex items-start gap-2">
						<CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
						<div className="min-w-0 flex-1">
							<h3 className="text-sm font-medium">
								Blocked · {failureWords[state.reason]}
							</h3>
							<p className="text-sm text-muted-foreground">{state.message}</p>
						</div>
						<Button
							size="sm"
							disabled={retry.isPending}
							onClick={() => retry.mutate(entry)}
						>
							<RotateCcwIcon /> Retry
						</Button>
					</div>
					<p className="mt-2 text-xs text-muted-foreground">
						{visit
							? `Retry puts the task first in the queue. When a slot frees, pickup starts a new run at ${stepName(workflow, visit.step)}, from the commit that step started from, with fresh fix rounds. Nothing retries by itself.`
							: "Retry puts the task first in the queue. Pickup starts a new run on a new branch when a slot frees. Nothing retries by itself."}
					</p>
					<div className="mt-2 flex flex-wrap gap-2">
						{report}
						{runLink}
						<Button
							variant="ghost"
							size="sm"
							disabled={takeOut.isPending}
							onClick={() => takeOut.mutate(entry)}
						>
							<UserMinusIcon /> Take it out of the factory
						</Button>
					</div>
				</section>
			);
		}
		case "finished": {
			const state = entry.run.state;
			if (state.kind !== "succeeded") return null;
			return (
				<section className="rounded-lg border border-l-2 border-l-success bg-card px-3 py-3">
					<div className="flex items-start gap-2">
						<CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success" />
						<div className="min-w-0 flex-1 space-y-1.5">
							<h3 className="text-sm font-medium">
								{visit?.report?.outcome === "approved"
									? `Finished · ${visit.agent.name} approved it`
									: "Finished"}
							</h3>
							<div className="flex flex-wrap items-center gap-2">
								<BranchRef name={entry.run.branch} />
								<PullRequestBadge pullRequest={entry.pullRequest} />
							</div>
							<p className="text-xs text-muted-foreground">
								Head <code className="font-mono">{state.head.slice(0, 7)}</code>
								. Honeypot made the final commit, then pushes the branch and
								opens a pull request. The agent never pushes.
							</p>
							<PullRequestStatus
								runId={entry.run.id}
								pullRequest={entry.pullRequest}
							/>
						</div>
					</div>
					<div className="mt-2 flex flex-wrap gap-2">
						{report}
						{runLink}
					</div>
				</section>
			);
		}
	}
}

function playbookSourceText(
	playbook: FactoryTask["playbook"],
	curatorName?: string,
): string {
	switch (playbook.source) {
		case "default":
			return "Default playbook";
		case "rule":
			return `Label rule: ${playbook.reason ?? ""}`;
		case "curator":
			return `Picked by ${curatorName ?? "curator"}${playbook.reason ? `: ${playbook.reason}` : ""}`;
		case "owner":
			return "Owner override";
	}
}
