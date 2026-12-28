import type {
	AllFactoriesLimit,
	FactoryDetail,
	FactoryTask,
	Workflow,
} from "@honeypot/server/api";
import { AgentAvatar, Badge, cn } from "@primepaw/ui";
import {
	ArmchairIcon,
	ArrowRightFromLineIcon,
	ArrowRightToLineIcon,
	CircleAlertIcon,
	CircleCheckIcon,
	ClipboardListIcon,
	Code2Icon,
	CogIcon,
	HandIcon,
	LoaderCircleIcon,
	PackageIcon,
	SearchCheckIcon,
} from "lucide-react";
import { Link } from "react-router";
import { ticketRef } from "@/boards/parts";
import {
	duration,
	failureWords,
	ordinal,
	slots,
	TaskStateBadge,
} from "@/factory/parts";
import { PullRequestBadge } from "@/factory/pull-request";
import {
	mergeWorkflowSteps,
	stepName,
	taskWorkflow,
} from "@/factory/step-track";

const beltOutMax = 6;

/** Live floor view: which agent works on which task in which step, who waits on you, and what is queued, held, parked, or finished. */
export function FactoryFloor({
	factory,
	allLimit,
	workflows,
}: {
	factory: FactoryDetail;
	allLimit?: AllFactoriesLimit;
	workflows?: readonly Workflow[];
}) {
	const base = `/factory/${factory.id}`;
	const waiting = factory.tasks.filter((entry) => entry.state === "waiting");
	const inFlight = factory.tasks.filter((entry) => entry.state === "in_flight");
	const queued = factory.tasks.filter((entry) => entry.state === "queued");
	const held = factory.tasks.filter(
		(entry): entry is Extract<FactoryTask, { state: "held" }> =>
			entry.state === "held",
	);
	const blocked = factory.tasks.filter((entry) => entry.state === "blocked");
	const finished = factory.tasks.filter(
		(entry): entry is Extract<FactoryTask, { state: "finished" }> =>
			entry.state === "finished",
	);
	const upNextCount = waiting.length + queued.length + held.length;
	const freeSlots = Math.max(0, factory.runLimit - factory.live);
	const slotPills = buildSlotPills(
		factory.runLimit,
		inFlight.length,
		waiting.length,
	);

	const floorSteps = mergeWorkflowSteps(
		workflows && workflows.length > 0 ? workflows : [factory.workflow],
	);

	const liveAtStep = (stepId: string) =>
		factory.tasks.filter((entry) => {
			if (entry.state !== "in_flight" && entry.state !== "waiting")
				return false;
			const current =
				entry.run.workflow?.steps.at(-1)?.step ??
				taskWorkflow(factory, entry, workflows).entry;
			return current === stepId;
		});

	return (
		<div className="flex min-h-0 flex-1 flex-col lg:flex-row">
			<aside
				aria-label="Up next"
				className="flex shrink-0 flex-col border-b bg-sidebar lg:w-76 lg:border-r lg:border-b-0"
			>
				<header className="flex items-center gap-2 border-b px-3 py-2.5">
					<h2 className="text-sm font-medium">Up next</h2>
					<Badge variant="secondary" className="tabular-nums">
						{upNextCount}
					</Badge>
					<span className="ml-auto truncate text-xs text-muted-foreground">
						{factory.board.name}
					</span>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto p-3">
					{upNextCount === 0 ? (
						<p className="text-xs text-muted-foreground">
							Nothing waiting, queued, or held.
						</p>
					) : (
						<ol className="flex flex-col gap-2">
							{waiting.map((entry) => (
								<UpNextCard
									key={entry.task.id}
									entry={entry}
									to={`${base}/tasks/${entry.task.id}`}
									badge={<TaskStateBadge state="waiting" />}
								/>
							))}
							{queued.map((entry, index) => (
								<UpNextCard
									key={entry.task.id}
									entry={entry}
									to={`${base}/tasks/${entry.task.id}`}
									badge={
										<TaskStateBadge state="queued">
											Queued {ordinal(index + 1)}
										</TaskStateBadge>
									}
								/>
							))}
							{held.map((entry) => (
								<UpNextCard
									key={entry.task.id}
									entry={entry}
									to={`${base}/tasks/${entry.task.id}`}
									badge={<TaskStateBadge state="held" />}
									note={entry.state === "held" ? entry.hold.reason : undefined}
								/>
							))}
						</ol>
					)}
				</div>
			</aside>

			<div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex max-w-6xl flex-col gap-4 p-4">
					<div className="flex flex-wrap items-center gap-3">
						<h2 className="text-sm font-medium">Factory floor</h2>
						<p className="min-w-0 flex-1 text-xs text-muted-foreground">
							One room per step: who is at work, who waits on you, and what is
							queued, held, or parked.
						</p>
						<div className="flex items-center gap-2">
							<span
								aria-hidden="true"
								className="inline-flex items-center gap-1"
							>
								{slotPills.map((pill) => (
									<span
										key={pill.key}
										className={cn(
											"h-1.5 w-4 rounded-full",
											pill.kind === "working" && "bg-info",
											pill.kind === "waiting" && "bg-warning",
											pill.kind === "free" && "border border-border",
										)}
									/>
								))}
							</span>
							<span className="text-xs text-muted-foreground tabular-nums">
								{factory.live} of {slots(factory.runLimit)}
								{allLimit
									? ` · ${allLimit.live}/${allLimit.runLimit} all factories`
									: ""}
							</span>
						</div>
					</div>

					<section
						aria-label="Belt in"
						className="flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2.5"
					>
						<ArrowRightToLineIcon
							aria-hidden="true"
							className="size-4 shrink-0 text-muted-foreground"
						/>
						<h3 className="text-xs font-medium">Belt in</h3>
						<span className="text-xs text-muted-foreground">
							queued, first to last
						</span>
						<div className="ml-auto flex flex-wrap items-center gap-1.5">
							{queued.length === 0 && held.length === 0 ? (
								<span className="text-xs text-muted-foreground">Empty</span>
							) : (
								<>
									{queued.map((entry) => (
										<Link
											key={entry.task.id}
											to={`${base}/tasks/${entry.task.id}`}
											title={entry.task.title}
											className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
										>
											<PackageIcon
												aria-hidden="true"
												className="size-3 text-muted-foreground"
											/>
											<span className="font-mono">{ticketRef(entry.task)}</span>
										</Link>
									))}
									{held.map((entry) => (
										<Link
											key={entry.task.id}
											to={`${base}/tasks/${entry.task.id}`}
											title={
												entry.state === "held"
													? `Held: ${entry.hold.reason}`
													: entry.task.title
											}
											className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-warning/60 px-2 py-0.5 text-xs text-warning-foreground hover:bg-warning/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
										>
											<HandIcon aria-hidden="true" className="size-3" />
											<span className="font-mono">{ticketRef(entry.task)}</span>
											<span>Held</span>
										</Link>
									))}
								</>
							)}
						</div>
					</section>

					<div
						className={cn(
							"grid grid-cols-1 gap-4 md:grid-cols-2",
							floorSteps.length >= 3 && "xl:grid-cols-3",
						)}
					>
						{floorSteps.map((step) => {
							const occupants = liveAtStep(step.id);
							const StepIcon = stepIcon(step.id);
							const staffLabel =
								step.staff === "assignee"
									? "Assigned agent"
									: (factory.stepAgents[step.id]?.name ?? "Assigned agent");
							return (
								<section
									key={step.id}
									aria-label={step.name}
									className="flex flex-col rounded-xl border bg-muted/30"
								>
									<header className="flex items-center gap-2 px-3 py-2.5">
										<StepIcon
											aria-hidden="true"
											className="size-4 shrink-0 text-muted-foreground"
										/>
										<h3 className="text-sm font-medium">{step.name}</h3>
										<span className="ml-auto truncate text-xs text-muted-foreground">
											{staffLabel}
										</span>
										<Badge variant="secondary" className="tabular-nums">
											{occupants.length}/{factory.runLimit}
										</Badge>
									</header>
									<div className="flex flex-col gap-2 px-2.5 pb-2.5">
										{occupants.map((entry) => (
											<SeatCard
												key={entry.task.id}
												entry={entry}
												to={`${base}/tasks/${entry.task.id}`}
											/>
										))}
										{Array.from({ length: freeSlots }, (_, index) => (
											<div
												key={`${step.id}-free-${index}`}
												className="flex min-h-12 items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground"
											>
												<ArmchairIcon
													aria-hidden="true"
													className="size-3.5 shrink-0"
												/>
												<span>Free seat</span>
											</div>
										))}
										{occupants.length === 0 && freeSlots === 0 && (
											<p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
												No tasks in this step.
											</p>
										)}
									</div>
								</section>
							);
						})}
					</div>

					<div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
						<section
							aria-label="Parked"
							className={cn(
								"flex flex-col gap-2 rounded-xl border bg-card px-3 py-2.5",
								blocked.length > 0 && "border-l-2 border-l-destructive",
							)}
						>
							<div className="flex items-center gap-2">
								<CircleAlertIcon
									aria-hidden="true"
									className={cn(
										"size-4 shrink-0",
										blocked.length > 0
											? "text-destructive-foreground"
											: "text-muted-foreground",
									)}
								/>
								<h3 className="text-xs font-medium">Parked</h3>
								<span className="text-xs text-muted-foreground tabular-nums">
									{blocked.length} blocked · {held.length} held
								</span>
							</div>
							{blocked.length === 0 && held.length === 0 ? (
								<p className="text-xs text-muted-foreground">
									Nothing blocked or held.
								</p>
							) : (
								<ul className="flex flex-col gap-1.5">
									{blocked.map((entry) => {
										const visit = entry.run?.workflow?.steps.at(-1);
										const reason =
											entry.run?.state.kind === "failed"
												? failureWords[entry.run.state.reason]
												: "Blocked";
										return (
											<li
												key={entry.task.id}
												className="flex items-center gap-2 text-xs"
											>
												<Badge variant="outline" className="shrink-0 font-mono">
													{ticketRef(entry.task)}
												</Badge>
												<span className="min-w-0 flex-1 truncate">
													{entry.task.title} ·{" "}
													<span className="text-muted-foreground">
														{reason}
														{visit
															? ` in ${stepName(taskWorkflow(factory, entry, workflows), visit.step)}`
															: ""}
													</span>
												</span>
												<Link
													to={`${base}/tasks/${entry.task.id}`}
													className="shrink-0 font-medium text-link hover:underline"
												>
													Open
												</Link>
											</li>
										);
									})}
									{held.map((entry) => (
										<li
											key={entry.task.id}
											className="flex items-center gap-2 text-xs"
										>
											<Badge
												variant="outline"
												className="shrink-0 border-dashed border-warning/60 font-mono text-warning-foreground"
											>
												{ticketRef(entry.task)}
											</Badge>
											<span className="min-w-0 flex-1 truncate">
												{entry.task.title} ·{" "}
												<span className="text-muted-foreground">
													Held: {entry.hold.reason}
												</span>
											</span>
											<Link
												to={`${base}/tasks/${entry.task.id}`}
												className="shrink-0 font-medium text-link hover:underline"
											>
												Open
											</Link>
										</li>
									))}
								</ul>
							)}
						</section>

						<section
							aria-label="Belt out"
							className="flex flex-col gap-2 rounded-xl border bg-card px-3 py-2.5"
						>
							<div className="flex items-center gap-2">
								<ArrowRightFromLineIcon
									aria-hidden="true"
									className="size-4 shrink-0 text-muted-foreground"
								/>
								<h3 className="text-xs font-medium">Belt out</h3>
								<span className="text-xs text-muted-foreground">
									finished tasks
								</span>
								<Badge variant="secondary" className="ml-auto tabular-nums">
									{finished.length}
								</Badge>
							</div>
							{finished.length === 0 ? (
								<p className="text-xs text-muted-foreground">
									Nothing finished yet.
								</p>
							) : (
								<div className="flex flex-wrap items-center gap-1.5">
									{finished.slice(0, beltOutMax).map((entry) => (
										<Link
											key={entry.task.id}
											to={`${base}/tasks/${entry.task.id}`}
											title={entry.task.title}
											className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
										>
											<CircleCheckIcon
												aria-hidden="true"
												className="size-3 text-success"
											/>
											<span className="font-mono">{ticketRef(entry.task)}</span>
											{entry.state === "finished" && (
												<PullRequestBadge pullRequest={entry.pullRequest} />
											)}
										</Link>
									))}
									{finished.length > beltOutMax && (
										<span className="text-xs text-muted-foreground tabular-nums">
											+{finished.length - beltOutMax}
										</span>
									)}
								</div>
							)}
						</section>
					</div>
				</div>
			</div>
		</div>
	);
}

function UpNextCard({
	entry,
	to,
	badge,
	note,
}: {
	entry: FactoryTask;
	to: string;
	badge: React.ReactNode;
	note?: string;
}) {
	return (
		<li>
			<Link
				to={to}
				className="flex flex-col gap-1 rounded-lg border bg-card px-3 py-2 text-left transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
			>
				<span className="flex items-center gap-2">
					<span className="font-mono text-xs text-muted-foreground">
						{ticketRef(entry.task)}
					</span>
					<span className="ml-auto">{badge}</span>
				</span>
				<span className="text-sm leading-snug">{entry.task.title}</span>
				{note && (
					<span className="truncate text-xs text-muted-foreground">{note}</span>
				)}
			</Link>
		</li>
	);
}

function SeatCard({ entry, to }: { entry: FactoryTask; to: string }) {
	if (entry.state !== "in_flight" && entry.state !== "waiting") return null;
	const visits = entry.run.workflow?.steps ?? [];
	const visit = visits.at(-1);
	const agent = visit?.agent ?? entry.run.agent;
	const round = visit
		? visits.filter((candidate) => candidate.step === visit.step).length
		: 1;
	const waiting = entry.state === "waiting";
	return (
		<Link
			to={to}
			className={cn(
				"flex min-h-12 items-center gap-2.5 rounded-lg border border-l-2 bg-card px-3 py-2 transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
				waiting ? "border-l-warning" : "border-l-info",
			)}
		>
			<span className="relative shrink-0">
				<AgentAvatar name={agent.name} size="sm" />
				<span
					aria-hidden="true"
					className={cn(
						"absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
						waiting ? "bg-warning" : "bg-info motion-safe:animate-pulse",
					)}
				/>
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
					<span className="font-mono">{ticketRef(entry.task)}</span>
					<span>· {agent.name}</span>
					{round > 1 && <span>· round {round}</span>}
				</span>
				<span className="truncate text-sm">{entry.task.title}</span>
			</span>
			{waiting ? (
				<TaskStateBadge state="waiting" />
			) : (
				<span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
					<LoaderCircleIcon
						aria-hidden="true"
						className="size-3.5 text-info motion-safe:animate-spin"
					/>
					{duration(visit?.startedAt ?? entry.run.startedAt)}
				</span>
			)}
		</Link>
	);
}

function buildSlotPills(
	limit: number,
	working: number,
	waiting: number,
): { readonly key: string; readonly kind: "working" | "waiting" | "free" }[] {
	const pills: { key: string; kind: "working" | "waiting" | "free" }[] = [];
	for (let i = 0; i < limit; i++) {
		const kind =
			i < working ? "working" : i < working + waiting ? "waiting" : "free";
		pills.push({ key: `slot-${i}`, kind });
	}
	return pills;
}

function stepIcon(stepId: string) {
	if (stepId === "plan") return ClipboardListIcon;
	if (stepId === "implement") return Code2Icon;
	if (stepId === "review") return SearchCheckIcon;
	return CogIcon;
}
