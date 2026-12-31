import type {
	Playbook,
	PlaybookId,
	PlaybookInput,
	Workflow,
	WorkflowId,
} from "@honey-potter/server/api";
import {
	Badge,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	NativeSelect,
	NativeSelectOption,
	PageHeader,
	Skeleton,
	Textarea,
	toast,
} from "@primepaw/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";
import { BoardFrame } from "@/boards/boards-page";
import { client, unwrap } from "@/lib/api";
import { playbookQueries, workflowQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";
import { WorkflowGraph } from "@/workflows/workflow-graph";

export function PlaybooksPage() {
	const playbooks = useQuery(playbookQueries.list());
	const workflows = useQuery(workflowQueries.list());
	const [editor, setEditor] = useState<
		{ mode: "new" } | { mode: "edit"; playbook: Playbook } | undefined
	>(undefined);
	const [deleteErrors, setDeleteErrors] = useState<
		Partial<Record<PlaybookId, Error>>
	>({});

	const remove = useMutation({
		mutationFn: async (playbook: Playbook) => {
			await unwrap(
				client.api.playbooks[":playbookId"].$delete({
					param: { playbookId: playbook.id },
				}),
			);
			return playbook;
		},
		onSuccess: (playbook) => {
			setDeleteErrors((prev) => {
				const next = { ...prev };
				delete next[playbook.id];
				return next;
			});
			toast.success(`Deleted playbook "${playbook.name}"`);
		},
		onError: (error, playbook) => {
			setDeleteErrors((prev) => ({ ...prev, [playbook.id]: error }));
		},
	});

	const workflowList = workflows.data ?? [];
	const workflowById = new Map(workflowList.map((w) => [w.id, w]));

	return (
		<BoardFrame>
			<PageHeader
				sidebarTrigger={false}
				className="h-auto min-h-12 flex-wrap gap-y-2 py-2"
			>
				<h1 className="text-sm font-medium">Playbooks</h1>
				{playbooks.data && (
					<span className="text-xs text-muted-foreground tabular-nums">
						{playbooks.data.length}
					</span>
				)}
				<Button
					size="sm"
					className="ml-auto"
					disabled={workflowList.length === 0}
					onClick={() => setEditor({ mode: "new" })}
				>
					<PlusIcon /> New playbook
				</Button>
			</PageHeader>

			<div className="min-h-0 flex-1 overflow-y-auto p-6">
				<div className="flex max-w-4xl flex-col gap-6">
					<p className="text-sm text-muted-foreground">
						Each playbook pairs a workflow with per-step briefs written by you
						in Honey Potter. Factories pick a playbook per task via your
						override, the curator, label rules, or the factory's default
						playbook.
					</p>
					<FormError error={playbooks.error ?? workflows.error} />
					{!playbooks.data || !workflows.data ? (
						<Skeleton className="h-48" />
					) : playbooks.data.length === 0 ? (
						<p className="text-sm text-muted-foreground">No playbooks yet.</p>
					) : (
						playbooks.data.map((playbook) => (
							<PlaybookCard
								key={playbook.id}
								playbook={playbook}
								workflow={workflowById.get(playbook.workflow)}
								deleteError={deleteErrors[playbook.id] ?? null}
								deleting={
									remove.isPending && remove.variables?.id === playbook.id
								}
								onEdit={() => setEditor({ mode: "edit", playbook })}
								onDelete={() => remove.mutate(playbook)}
							/>
						))
					)}
				</div>
			</div>

			{editor && workflowList.length > 0 && (
				<PlaybookEditorDialog
					playbook={editor.mode === "edit" ? editor.playbook : undefined}
					workflows={workflowList}
					onClose={() => setEditor(undefined)}
				/>
			)}
		</BoardFrame>
	);
}

function PlaybookCard({
	playbook,
	workflow,
	deleteError,
	deleting,
	onEdit,
	onDelete,
}: {
	playbook: Playbook;
	workflow?: Workflow;
	deleteError: Error | null;
	deleting: boolean;
	onEdit: () => void;
	onDelete: () => void;
}) {
	return (
		<section
			aria-labelledby={`playbook-${playbook.id}`}
			className="flex flex-col gap-4 rounded-xl border bg-card p-4"
		>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="flex flex-col gap-1">
					<div className="flex flex-wrap items-center gap-2">
						<h2
							id={`playbook-${playbook.id}`}
							className="text-base font-medium"
						>
							{playbook.name}
						</h2>
						{workflow && (
							<Badge variant="secondary">
								{workflow.name} ·{" "}
								{workflow.steps.map((s) => s.name).join(" → ")}
							</Badge>
						)}
					</div>
					<p className="text-sm text-muted-foreground">{playbook.fits}</p>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" onClick={onEdit}>
						<PencilIcon /> Edit
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={deleting}
						onClick={onDelete}
					>
						<Trash2Icon /> Delete
					</Button>
				</div>
			</div>

			<FormError error={deleteError} />

			{workflow && (
				<WorkflowGraph
					workflow={workflow}
					compact
					label={`Step graph for ${playbook.name}`}
				/>
			)}

			<div className="flex flex-col gap-2">
				<h3 className="text-xs font-medium text-muted-foreground">
					Step briefs
				</h3>
				<ol
					aria-label={`${playbook.name} step briefs`}
					className="flex flex-col gap-2.5"
				>
					{(workflow?.steps ?? []).map((step) => (
						<li
							key={step.id}
							className="flex flex-col gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2"
						>
							<div className="flex flex-wrap items-center gap-2">
								<span className="text-sm font-medium">{step.name}</span>
								<span className="text-xs text-muted-foreground">
									{step.staff === "assignee"
										? "Task assignee"
										: "Factory setting"}
								</span>
							</div>
							<p className="text-sm whitespace-pre-wrap text-muted-foreground">
								{playbook.briefs[step.id] ?? ""}
							</p>
						</li>
					))}
				</ol>
			</div>
		</section>
	);
}

function PlaybookEditorDialog({
	playbook,
	workflows,
	onClose,
}: {
	playbook?: Playbook;
	workflows: readonly Workflow[];
	onClose: () => void;
}) {
	const baseId = useId();
	const editing = playbook !== undefined;
	const [name, setName] = useState(playbook?.name ?? "");
	const [fits, setFits] = useState(playbook?.fits ?? "");
	const [workflowId, setWorkflowId] = useState<WorkflowId>(
		playbook?.workflow ?? (workflows[0]?.id as WorkflowId),
	);
	const [briefs, setBriefs] = useState<Record<string, string>>(() => ({
		...(playbook?.briefs ?? {}),
	}));
	const [validationError, setValidationError] = useState<string | null>(null);

	const selectedWorkflow =
		workflows.find((w) => w.id === workflowId) ?? workflows[0];

	const save = useMutation({
		mutationFn: async () => {
			if (!selectedWorkflow) throw new Error("Select a workflow");
			const scopedBriefs = Object.fromEntries(
				selectedWorkflow.steps.map((step) => [
					step.id,
					(briefs[step.id] ?? "").trim(),
				]),
			);
			const payload = {
				name: name.trim(),
				fits: fits.trim(),
				workflow: selectedWorkflow.id,
				briefs: scopedBriefs,
			} as unknown as PlaybookInput;
			if (playbook) {
				return unwrap(
					client.api.playbooks[":playbookId"].$put({
						param: { playbookId: playbook.id },
						json: payload,
					}),
				);
			}
			return unwrap(client.api.playbooks.$post({ json: payload }));
		},
		onSuccess: ({ playbook: saved }) => {
			toast.success(
				editing
					? `Saved playbook "${saved.name}"`
					: `Created playbook "${saved.name}"`,
			);
			onClose();
		},
	});

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		const missing: string[] = [];
		if (name.trim() === "") missing.push("Playbook name is required.");
		if (fits.trim() === "")
			missing.push("Describe the tasks this playbook fits.");
		for (const step of selectedWorkflow?.steps ?? []) {
			if ((briefs[step.id] ?? "").trim() === "") {
				missing.push(`Missing a brief for ${step.name}.`);
			}
		}
		if (missing.length > 0) {
			setValidationError(missing.join(" "));
			return;
		}
		setValidationError(null);
		save.mutate();
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="flex max-h-[90svh] flex-col gap-0 p-0 sm:max-w-2xl">
				<DialogHeader className="border-b px-5 py-4">
					<DialogTitle>
						{editing ? `Edit playbook: ${playbook.name}` : "New playbook"}
					</DialogTitle>
					<DialogDescription>
						Pair a workflow with owner-written briefs for each step.
					</DialogDescription>
				</DialogHeader>

				<form
					id={`${baseId}-form`}
					onSubmit={handleSubmit}
					className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4"
				>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor={`${baseId}-name`}>Playbook name</Label>
						<Input
							id={`${baseId}-name`}
							placeholder="e.g. Documentation"
							value={name}
							onChange={(event) => {
								setName(event.target.value);
								setValidationError(null);
							}}
						/>
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor={`${baseId}-fits`}>Tasks it fits</Label>
						<Textarea
							id={`${baseId}-fits`}
							rows={2}
							placeholder="Describe what kinds of tasks should use this playbook."
							value={fits}
							onChange={(event) => {
								setFits(event.target.value);
								setValidationError(null);
							}}
						/>
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor={`${baseId}-workflow`}>Workflow</Label>
						<NativeSelect
							id={`${baseId}-workflow`}
							className="w-full"
							value={workflowId}
							onChange={(event) => {
								setWorkflowId(event.target.value as WorkflowId);
								setValidationError(null);
							}}
						>
							{workflows.map((workflow) => (
								<NativeSelectOption key={workflow.id} value={workflow.id}>
									{workflow.name}
								</NativeSelectOption>
							))}
						</NativeSelect>
					</div>

					{selectedWorkflow && (
						<WorkflowGraph
							workflow={selectedWorkflow}
							compact
							label="Selected workflow step graph"
						/>
					)}

					<section
						aria-labelledby={`${baseId}-briefs-heading`}
						className="flex flex-col gap-3"
					>
						<div>
							<h3
								id={`${baseId}-briefs-heading`}
								className="text-sm font-medium"
							>
								Step briefs
							</h3>
							<p className="text-xs text-muted-foreground">
								Briefs are written by you in Honey Potter and handed to each
								step's bot on top of the task brief. GitHub issue text stays
								marked as written outside Honey Potter.
							</p>
						</div>

						{(selectedWorkflow?.steps ?? []).map((step) => (
							<div key={step.id} className="flex flex-col gap-1.5">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<Label htmlFor={`${baseId}-brief-${step.id}`}>
										Brief for {step.name}
									</Label>
									<span className="text-xs text-muted-foreground">
										{step.staff === "assignee"
											? "Task assignee"
											: "Factory setting"}
									</span>
								</div>
								<Textarea
									id={`${baseId}-brief-${step.id}`}
									rows={3}
									placeholder={`Write the owner brief for ${step.name}.`}
									value={briefs[step.id] ?? ""}
									onChange={(event) => {
										const text = event.target.value;
										setBriefs((prev) => ({ ...prev, [step.id]: text }));
										setValidationError(null);
									}}
								/>
							</div>
						))}
					</section>

					{validationError && (
						<p role="alert" className="text-sm text-destructive-foreground">
							{validationError}
						</p>
					)}
					<FormError error={save.error} />
				</form>

				<DialogFooter className="border-t px-5 py-3">
					<Button type="button" variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button
						type="submit"
						form={`${baseId}-form`}
						disabled={save.isPending}
					>
						{editing ? "Save playbook" : "Create playbook"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
