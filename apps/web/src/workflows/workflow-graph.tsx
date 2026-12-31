import type { Staff, Workflow } from "@honey-potter/server/api";
import { Badge, cn } from "@primepaw/ui";
import {
	ArrowRightIcon,
	CheckCircle2Icon,
	CornerDownLeftIcon,
	XCircleIcon,
} from "lucide-react";
import { Fragment } from "react";
import { outcomeWord } from "@/factory/step-track";

export interface WorkflowGraphData {
	readonly name: string;
	readonly entry: string;
	readonly steps: readonly {
		readonly id: string;
		readonly name: string;
		readonly staff: Staff;
	}[];
	readonly transitions: readonly {
		readonly from: string;
		readonly outcome: string;
		readonly to: string;
	}[];
}

export function WorkflowGraph({
	workflow,
	label,
	compact = false,
	className,
}: {
	workflow:
		| Pick<Workflow, "name" | "entry" | "steps" | "transitions">
		| WorkflowGraphData;
	/** Unique landmark label when multiple graphs appear on one page. */
	label?: string;
	compact?: boolean;
	className?: string;
}) {
	const stepMap = new Map(
		workflow.steps.map((step, index) => [step.id, { step, index }]),
	);
	const hasDone = workflow.transitions.some((t) => t.to === "done");
	const hasFailed = workflow.transitions.some((t) => t.to === "failed");

	const nameFor = (id: string) => {
		if (id === "done") return "Done";
		if (id === "failed") return "Failed";
		const entry = stepMap.get(id);
		return entry?.step.name.trim() || id || "(unnamed)";
	};

	const directNext = (index: number) => {
		const current = workflow.steps[index];
		const next = workflow.steps[index + 1];
		if (!current || !next) return [];
		return workflow.transitions.filter(
			(t) => t.from === current.id && t.to === next.id,
		);
	};

	const directToDone = () => {
		const last = workflow.steps.at(-1);
		if (!last) return [];
		return workflow.transitions.filter(
			(t) => t.from === last.id && t.to === "done",
		);
	};

	const loopBacks = workflow.transitions.filter((t) => {
		const from = stepMap.get(t.from);
		const to = stepMap.get(t.to);
		return from !== undefined && to !== undefined && to.index <= from.index;
	});

	const regionLabel =
		label ??
		(workflow.name.trim()
			? `Step graph: ${workflow.name.trim()}`
			: "Step graph");

	const lastToDone = directToDone();

	return (
		<section
			aria-label={regionLabel}
			className={cn(
				"flex flex-col gap-3 rounded-lg border border-border bg-muted/40",
				compact ? "p-2.5" : "p-3.5",
				className,
			)}
		>
			{workflow.steps.length === 0 ? (
				<p className="text-xs text-muted-foreground">No steps yet.</p>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					{workflow.steps.map((step, index) => {
						const isEntry = step.id !== "" && step.id === workflow.entry;
						const nextEdges = directNext(index);
						return (
							<Fragment key={`${step.id || "step"}-${index}`}>
								<div
									className={cn(
										"flex flex-col gap-1 rounded-lg border bg-card text-card-foreground",
										compact ? "px-2.5 py-1.5" : "px-3 py-2",
										isEntry
											? "border-primary bg-card ring-1 ring-primary/30"
											: "border-border",
									)}
								>
									<div className="flex flex-wrap items-center gap-1.5">
										<span className="text-sm font-medium text-foreground">
											{step.name.trim() || step.id || `Step ${index + 1}`}
										</span>
										{isEntry && (
											<span className="rounded bg-primary px-1.5 py-0.5 text-[11px] font-medium text-primary-foreground">
												Starts here
											</span>
										)}
									</div>
									<div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
										{step.id && <code className="font-mono">{step.id}</code>}
										<span aria-hidden="true">·</span>
										<span>
											{step.staff === "assignee"
												? "Task assignee"
												: "Factory setting"}
										</span>
									</div>
								</div>

								{index < workflow.steps.length - 1 && (
									<div className="flex items-center gap-1 text-xs text-muted-foreground">
										{nextEdges.length > 0 && (
											<span className="flex flex-wrap gap-1">
												{nextEdges.map((edge, edgeIndex) => (
													<span
														key={`${edge.from}-${edge.outcome}-${edgeIndex}`}
														className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground"
													>
														{outcomeWord(edge.outcome || "outcome")}
													</span>
												))}
											</span>
										)}
										<ArrowRightIcon
											aria-hidden="true"
											className="size-3.5 shrink-0 text-muted-foreground"
										/>
									</div>
								)}
							</Fragment>
						);
					})}

					{(hasDone || hasFailed) && (
						<div className="flex flex-wrap items-center gap-2">
							{hasDone && (
								<div className="flex items-center gap-1.5">
									{lastToDone.length > 0 && (
										<span className="flex flex-wrap gap-1">
											{lastToDone.map((edge, edgeIndex) => (
												<span
													key={`${edge.from}-${edge.outcome}-${edgeIndex}`}
													className="rounded border border-success/60 bg-background px-1.5 py-0.5 font-mono text-[11px] text-success-foreground"
												>
													{outcomeWord(edge.outcome || "outcome")}
												</span>
											))}
										</span>
									)}
									<ArrowRightIcon
										aria-hidden="true"
										className="size-3.5 shrink-0 text-muted-foreground"
									/>
									<span className="inline-flex items-center gap-1 rounded-full border border-success/60 bg-background px-2.5 py-1 text-xs font-medium text-success-foreground">
										<CheckCircle2Icon aria-hidden="true" className="size-3.5" />
										Done
									</span>
								</div>
							)}
							{hasFailed && (
								<span className="inline-flex items-center gap-1 rounded-full border border-destructive/60 bg-background px-2.5 py-1 text-xs font-medium text-destructive-foreground">
									<XCircleIcon aria-hidden="true" className="size-3.5" />
									Failed
								</span>
							)}
						</div>
					)}
				</div>
			)}

			{loopBacks.length > 0 && (
				<div className="flex flex-wrap items-center gap-2 text-xs">
					<span className="inline-flex items-center gap-1 font-medium text-foreground">
						<CornerDownLeftIcon
							aria-hidden="true"
							className="size-3.5 text-warning-foreground"
						/>
						Loops back:
					</span>
					{loopBacks.map((edge, index) => (
						<span
							key={`${edge.from}-${edge.outcome}-${edge.to}-${index}`}
							className="inline-flex items-center gap-1 rounded-md border border-warning/60 bg-card px-2 py-0.5 text-foreground"
						>
							<span>
								{nameFor(edge.from)} → {nameFor(edge.to)}
							</span>{" "}
							<span className="font-mono text-[11px]">
								({outcomeWord(edge.outcome || "outcome")})
							</span>
						</span>
					))}
				</div>
			)}

			{!compact && workflow.transitions.length > 0 && (
				<ul
					aria-label="Transitions"
					className="flex flex-wrap gap-1.5 border-t border-border pt-2 text-xs"
				>
					{workflow.transitions.map((edge, index) => {
						const isDone = edge.to === "done";
						const isFailed = edge.to === "failed";
						const fromInfo = stepMap.get(edge.from);
						const toInfo = stepMap.get(edge.to);
						const isLoop =
							fromInfo !== undefined &&
							toInfo !== undefined &&
							toInfo.index <= fromInfo.index;
						const isInvalid =
							fromInfo === undefined ||
							(!isDone && !isFailed && toInfo === undefined);
						return (
							<li key={`${edge.from}-${edge.outcome}-${edge.to}-${index}`}>
								<Badge
									variant="outline"
									className={cn(
										"gap-1 font-normal",
										isDone &&
											"border-success/60 bg-background text-success-foreground",
										(isFailed || isInvalid) &&
											"border-destructive/60 bg-background text-destructive-foreground",
										isLoop && "border-warning/60 bg-card text-foreground",
										!isDone &&
											!isFailed &&
											!isLoop &&
											!isInvalid &&
											"border-border bg-card text-foreground",
									)}
								>
									<span>{nameFor(edge.from)}</span>{" "}
									<span aria-hidden="true">→</span>{" "}
									<span>{nameFor(edge.to)}</span>{" "}
									<span className="font-mono text-[11px]">
										({outcomeWord(edge.outcome || "outcome")})
									</span>
								</Badge>
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
