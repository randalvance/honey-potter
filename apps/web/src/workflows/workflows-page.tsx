import type { Workflow } from "@honeypot/server/api";
import { Badge, Button, PageHeader, Skeleton } from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { PencilIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { BoardFrame } from "@/boards/boards-page";
import { outcomeWord, stepName } from "@/factory/step-track";
import { workflowQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";
import { WorkflowEditorDialog } from "@/workflows/workflow-editor";
import { WorkflowGraph } from "@/workflows/workflow-graph";

/** Every stored workflow: its live step graph, ordered steps, staffing, and transitions, plus create/edit forms. */
export function WorkflowsPage() {
	const workflows = useQuery(workflowQueries.list());
	const [editor, setEditor] = useState<
		{ mode: "new" } | { mode: "edit"; workflow: Workflow } | undefined
	>(undefined);

	return (
		<BoardFrame>
			<PageHeader
				sidebarTrigger={false}
				className="h-auto min-h-12 flex-wrap gap-y-2 py-2"
			>
				<h1 className="text-sm font-medium">Workflows</h1>
				{workflows.data && (
					<span className="text-xs text-muted-foreground tabular-nums">
						{workflows.data.length}
					</span>
				)}
				<Button
					size="sm"
					className="ml-auto"
					onClick={() => setEditor({ mode: "new" })}
				>
					<PlusIcon /> New workflow
				</Button>
			</PageHeader>

			<div className="min-h-0 flex-1 overflow-y-auto p-6">
				<div className="flex max-w-4xl flex-col gap-6">
					<p className="text-sm text-muted-foreground">
						How a factory moves each task between agents. Playbooks pair a
						workflow with per-step briefs. Pick which agents staff factory steps
						and the fix rounds in a factory's settings.
					</p>
					<FormError error={workflows.error} />
					{!workflows.data ? (
						<Skeleton className="h-48" />
					) : (
						workflows.data.map((workflow) => (
							<WorkflowCard
								key={workflow.id}
								workflow={workflow}
								onEdit={() => setEditor({ mode: "edit", workflow })}
							/>
						))
					)}
				</div>
			</div>

			{editor && (
				<WorkflowEditorDialog
					workflow={editor.mode === "edit" ? editor.workflow : undefined}
					onClose={() => setEditor(undefined)}
				/>
			)}
		</BoardFrame>
	);
}

function WorkflowCard({
	workflow,
	onEdit,
}: {
	workflow: Workflow;
	onEdit: () => void;
}) {
	return (
		<section
			aria-labelledby={`workflow-${workflow.id}`}
			className="flex flex-col gap-4 rounded-xl border bg-card p-4"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 id={`workflow-${workflow.id}`} className="text-base font-medium">
					{workflow.name}
				</h2>
				<Button variant="outline" size="sm" onClick={onEdit}>
					<PencilIcon /> Edit
				</Button>
			</div>

			<WorkflowGraph
				workflow={workflow}
				label={`Step graph for ${workflow.name}`}
			/>

			<ol className="flex flex-col gap-3">
				{workflow.steps.map((step, index) => (
					<li key={step.id} className="flex flex-col gap-1.5 border-l-2 pl-3">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-xs text-muted-foreground tabular-nums">
								{index + 1}
							</span>
							<h3 className="text-sm font-medium">{step.name}</h3>
							{step.id === workflow.entry && (
								<Badge variant="outline">Starts here</Badge>
							)}
							<span className="text-xs text-muted-foreground">
								{step.staff === "assignee"
									? "Staffed by the task's assigned agent"
									: "Staffed by the agent the factory picks, or the assigned agent"}
							</span>
						</div>
						<p className="text-sm whitespace-pre-wrap text-muted-foreground">
							{step.instructions}
						</p>
						<ul
							aria-label={`${step.name} outcomes`}
							className="flex flex-wrap gap-1.5"
						>
							{workflow.transitions
								.filter((transition) => transition.from === step.id)
								.map((transition) => (
									<li key={transition.outcome}>
										<Badge variant="secondary">
											{outcomeWord(transition.outcome)} →{" "}
											{transition.to === "done"
												? "finished"
												: transition.to === "failed"
													? "blocked"
													: stepName(workflow, transition.to)}
										</Badge>
									</li>
								))}
						</ul>
					</li>
				))}
			</ol>
		</section>
	);
}
