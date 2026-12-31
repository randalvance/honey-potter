import type { Staff, Workflow, WorkflowInput } from "@honey-potter/server/api";
import {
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
	Textarea,
	toast,
} from "@primepaw/ui";
import { useMutation } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";
import { client, unwrap } from "@/lib/api";
import { FormError } from "@/projects/form-error";
import { WorkflowGraph } from "@/workflows/workflow-graph";

interface DraftStep {
	readonly key: string;
	readonly id: string;
	readonly name: string;
	readonly staff: Staff;
	readonly instructions: string;
}

interface DraftTransition {
	readonly key: string;
	readonly from: string;
	readonly outcome: string;
	readonly to: string;
}

interface WorkflowDraft {
	readonly name: string;
	readonly entry: string;
	readonly steps: readonly DraftStep[];
	readonly transitions: readonly DraftTransition[];
}

const identifierPattern = /^[a-z][a-z0-9_]{0,39}$/;

/** Checks every domain workflow rule plus required fields so the editor reports broken rules live. */
export function validateWorkflowDraft(draft: WorkflowDraft): string[] {
	const issues: string[] = [];
	if (draft.name.trim() === "") {
		issues.push("Workflow name is required");
	}
	if (draft.steps.length === 0) {
		issues.push("At least one step is required");
		return issues;
	}
	const ids = new Set<string>();
	for (const [index, step] of draft.steps.entries()) {
		const id = step.id.trim();
		if (!identifierPattern.test(id)) {
			issues.push(
				`step ${index + 1} ID "${id}" must start with a lowercase letter and use only lowercase letters, numbers, and underscores`,
			);
		} else {
			if (ids.has(id)) {
				issues.push(`two steps have the id ${id}`);
			}
			ids.add(id);
		}
		if (step.name.trim() === "") {
			issues.push(`step ${id || index + 1} needs a name`);
		}
		if (step.instructions.trim() === "") {
			issues.push(
				`step ${step.name.trim() || id || index + 1} needs instructions`,
			);
		}
	}
	const entry = draft.entry.trim();
	if (!ids.has(entry)) {
		issues.push(`the entry step ${entry || "(none)"} is not a step`);
	}
	if (draft.transitions.length === 0) {
		issues.push("At least one transition is required");
	}
	const pairs = new Set<string>();
	for (const transition of draft.transitions) {
		const from = transition.from.trim();
		const outcome = transition.outcome.trim();
		const to = transition.to.trim();
		if (!identifierPattern.test(outcome)) {
			issues.push(
				`transition outcome "${outcome}" must start with a lowercase letter and use only lowercase letters, numbers, and underscores`,
			);
		}
		if (!ids.has(from)) {
			issues.push(
				`the transition names ${from || "(none)"}, which is not a step`,
			);
		}
		if (!ids.has(to) && to !== "done" && to !== "failed") {
			issues.push(
				`the transition names ${to || "(none)"}, which is not a step`,
			);
		}
		if (from !== "" && outcome !== "") {
			const pair = `${from}:${outcome}`;
			if (pairs.has(pair)) {
				issues.push(`${from} has two transitions for the outcome ${outcome}`);
			}
			pairs.add(pair);
		}
	}
	for (const step of draft.steps) {
		const id = step.id.trim();
		if (id === "") continue;
		if (!draft.transitions.some((t) => t.from.trim() === id)) {
			issues.push(`the step ${id} has no outgoing transition`);
		}
	}
	if (!ids.has(entry)) return issues;
	const reached = new Set<string>();
	const visit = (id: string) => {
		if (reached.has(id)) return;
		reached.add(id);
		for (const t of draft.transitions) {
			if (t.from.trim() === id) visit(t.to.trim());
		}
	};
	visit(entry);
	for (const step of draft.steps) {
		const id = step.id.trim();
		if (id !== "" && !reached.has(id)) {
			issues.push(`the step ${id} cannot be reached from the entry step`);
		}
	}
	if (!reached.has("done")) {
		issues.push("no path from the entry step ends at done");
	}
	return issues;
}

function makeInitialDraft(workflow?: Workflow): WorkflowDraft {
	if (workflow) {
		return {
			name: workflow.name,
			entry: workflow.entry,
			steps: workflow.steps.map((step, index) => ({
				key: `step-${index}`,
				id: step.id,
				name: step.name,
				staff: step.staff,
				instructions: step.instructions,
			})),
			transitions: workflow.transitions.map((t, index) => ({
				key: `tr-${index}`,
				from: t.from,
				outcome: t.outcome,
				to: t.to,
			})),
		};
	}
	return {
		name: "",
		entry: "implement",
		steps: [
			{
				key: "step-0",
				id: "implement",
				name: "Implement",
				staff: "assignee",
				instructions: "",
			},
		],
		transitions: [
			{ key: "tr-0", from: "implement", outcome: "done", to: "done" },
			{ key: "tr-1", from: "implement", outcome: "failed", to: "failed" },
		],
	};
}

export function WorkflowEditorDialog({
	workflow,
	onClose,
}: {
	workflow?: Workflow;
	onClose: () => void;
}) {
	const baseId = useId();
	const [draft, setDraft] = useState<WorkflowDraft>(() =>
		makeInitialDraft(workflow),
	);
	const [counter, setCounter] = useState(100);
	const nextKey = (prefix: string) => {
		const value = counter;
		setCounter((n) => n + 1);
		return `${prefix}-${value}`;
	};

	const issues = validateWorkflowDraft(draft);
	const editing = workflow !== undefined;

	const save = useMutation({
		mutationFn: async () => {
			const payload = {
				name: draft.name.trim(),
				entry: draft.entry.trim(),
				steps: draft.steps.map((step) => ({
					id: step.id.trim(),
					name: step.name.trim(),
					staff: step.staff,
					instructions: step.instructions.trim(),
				})),
				transitions: draft.transitions.map((t) => ({
					from: t.from.trim(),
					outcome: t.outcome.trim(),
					to: t.to.trim(),
				})),
			} as unknown as WorkflowInput;

			if (workflow) {
				return unwrap(
					client.api.workflows[":workflowId"].$put({
						param: { workflowId: workflow.id },
						json: payload,
					}),
				);
			}
			return unwrap(client.api.workflows.$post({ json: payload }));
		},
		onSuccess: ({ workflow: saved }) => {
			toast.success(
				editing
					? `Saved workflow "${saved.name}"`
					: `Created workflow "${saved.name}"`,
			);
			onClose();
		},
	});

	const addStep = () => {
		let candidate = draft.steps.length + 1;
		while (draft.steps.some((step) => step.id === `step_${candidate}`)) {
			candidate += 1;
		}
		const newId = `step_${candidate}`;
		setDraft((d) => ({
			...d,
			steps: [
				...d.steps,
				{
					key: nextKey("step"),
					id: newId,
					name: `Step ${candidate}`,
					staff: "factory",
					instructions: "",
				},
			],
		}));
	};

	const moveStep = (index: number, delta: -1 | 1) => {
		const target = index + delta;
		if (target < 0 || target >= draft.steps.length) return;
		setDraft((d) => {
			const next = [...d.steps];
			const current = next[index];
			const swap = next[target];
			if (!current || !swap) return d;
			next[index] = swap;
			next[target] = current;
			return { ...d, steps: next };
		});
	};

	const removeStep = (index: number) => {
		if (draft.steps.length <= 1) return;
		setDraft((d) => {
			const removed = d.steps[index];
			const remaining = d.steps.filter((_, i) => i !== index);
			const nextEntry =
				removed && d.entry === removed.id ? (remaining[0]?.id ?? "") : d.entry;
			return {
				...d,
				entry: nextEntry,
				steps: remaining,
			};
		});
	};

	const addTransition = () => {
		const defaultFrom =
			draft.steps.find(
				(step) =>
					step.id.trim() !== "" &&
					!draft.transitions.some((t) => t.from === step.id),
			)?.id ??
			draft.steps[0]?.id ??
			"";
		setDraft((d) => ({
			...d,
			transitions: [
				...d.transitions,
				{
					key: nextKey("tr"),
					from: defaultFrom,
					outcome: "done",
					to: "done",
				},
			],
		}));
	};

	const stepIdOptions = draft.steps
		.map((s) => ({
			id: s.id,
			label: s.name.trim() ? `${s.name.trim()} (${s.id})` : s.id,
		}))
		.filter((s) => s.id.trim() !== "");

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="flex max-h-[90svh] flex-col gap-0 p-0 sm:max-w-3xl">
				<DialogHeader className="border-b px-5 py-4">
					<DialogTitle>
						{editing ? `Edit workflow: ${workflow.name}` : "New workflow"}
					</DialogTitle>
					<DialogDescription>
						Define the steps, who staffs each step, and where each reported
						outcome leads.
					</DialogDescription>
				</DialogHeader>

				<form
					id={`${baseId}-form`}
					onSubmit={(event) => {
						event.preventDefault();
						save.mutate();
					}}
					className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4"
				>
					<div className="grid gap-4 sm:grid-cols-2">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor={`${baseId}-name`}>Workflow name</Label>
							<Input
								id={`${baseId}-name`}
								placeholder="e.g. Triage, implement, then review"
								value={draft.name}
								onChange={(event) =>
									setDraft((d) => ({ ...d, name: event.target.value }))
								}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor={`${baseId}-entry`}>Entry step</Label>
							<NativeSelect
								id={`${baseId}-entry`}
								className="w-full"
								value={draft.entry}
								onChange={(event) =>
									setDraft((d) => ({ ...d, entry: event.target.value }))
								}
							>
								{!stepIdOptions.some((o) => o.id === draft.entry) && (
									<NativeSelectOption value={draft.entry}>
										{draft.entry || "(select a step)"}
									</NativeSelectOption>
								)}
								{stepIdOptions.map((option) => (
									<NativeSelectOption key={option.id} value={option.id}>
										{option.label}
									</NativeSelectOption>
								))}
							</NativeSelect>
						</div>
					</div>

					<section aria-label="Preview" className="flex flex-col gap-1.5">
						<h3 className="text-sm font-medium">Step graph preview</h3>
						<WorkflowGraph workflow={draft} label="Preview step graph" />
					</section>

					{issues.length > 0 && (
						<div
							role="alert"
							aria-label="Workflow validation"
							className="rounded-lg border border-destructive/60 bg-background px-3.5 py-2.5 text-xs text-destructive-foreground"
						>
							<p className="mb-1 font-medium">Fix these workflow rules:</p>
							<ul className="list-disc space-y-0.5 pl-4">
								{issues.map((issue, index) => (
									<li key={`${issue}-${index}`}>{issue}</li>
								))}
							</ul>
						</div>
					)}

					<section
						aria-labelledby={`${baseId}-steps-heading`}
						className="flex flex-col gap-3"
					>
						<div className="flex items-center justify-between gap-2">
							<h3
								id={`${baseId}-steps-heading`}
								className="text-sm font-medium"
							>
								Steps
							</h3>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={addStep}
							>
								<PlusIcon /> Add step
							</Button>
						</div>
						<ol className="flex flex-col gap-3">
							{draft.steps.map((step, index) => (
								<li
									key={step.key}
									aria-label={`Step ${index + 1}`}
									className="flex flex-col gap-3 rounded-lg border bg-card p-3"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-muted-foreground tabular-nums">
											Step {index + 1}
										</span>
										<div className="flex items-center gap-1">
											<Button
												type="button"
												variant="ghost"
												size="icon"
												className="size-7"
												aria-label={`Move step ${index + 1} up`}
												disabled={index === 0}
												onClick={() => moveStep(index, -1)}
											>
												<ArrowUpIcon />
											</Button>
											<Button
												type="button"
												variant="ghost"
												size="icon"
												className="size-7"
												aria-label={`Move step ${index + 1} down`}
												disabled={index === draft.steps.length - 1}
												onClick={() => moveStep(index, 1)}
											>
												<ArrowDownIcon />
											</Button>
											<Button
												type="button"
												variant="ghost"
												size="icon"
												className="size-7"
												aria-label={`Remove step ${index + 1}`}
												disabled={draft.steps.length <= 1}
												onClick={() => removeStep(index)}
											>
												<Trash2Icon />
											</Button>
										</div>
									</div>

									<div className="grid gap-3 sm:grid-cols-3">
										<div className="flex flex-col gap-1.5">
											<Label htmlFor={`${baseId}-step-${step.key}-id`}>
												Step ID
											</Label>
											<Input
												id={`${baseId}-step-${step.key}-id`}
												className="font-mono text-xs"
												placeholder="implement"
												value={step.id}
												onChange={(event) => {
													const id = event.target.value;
													setDraft((d) => ({
														...d,
														steps: d.steps.map((s, i) =>
															i === index ? { ...s, id } : s,
														),
													}));
												}}
											/>
										</div>
										<div className="flex flex-col gap-1.5">
											<Label htmlFor={`${baseId}-step-${step.key}-name`}>
												Step name
											</Label>
											<Input
												id={`${baseId}-step-${step.key}-name`}
												placeholder="Implement"
												value={step.name}
												onChange={(event) => {
													const name = event.target.value;
													setDraft((d) => ({
														...d,
														steps: d.steps.map((s, i) =>
															i === index ? { ...s, name } : s,
														),
													}));
												}}
											/>
										</div>
										<div className="flex flex-col gap-1.5">
											<Label htmlFor={`${baseId}-step-${step.key}-staff`}>
												Staffed by
											</Label>
											<NativeSelect
												id={`${baseId}-step-${step.key}-staff`}
												className="w-full"
												value={step.staff}
												onChange={(event) => {
													const staff = event.target.value as Staff;
													setDraft((d) => ({
														...d,
														steps: d.steps.map((s, i) =>
															i === index ? { ...s, staff } : s,
														),
													}));
												}}
											>
												<NativeSelectOption value="assignee">
													Task assignee
												</NativeSelectOption>
												<NativeSelectOption value="factory">
													Factory setting
												</NativeSelectOption>
											</NativeSelect>
										</div>
									</div>

									<div className="flex flex-col gap-1.5">
										<Label htmlFor={`${baseId}-step-${step.key}-instructions`}>
											Step instructions
										</Label>
										<Textarea
											id={`${baseId}-step-${step.key}-instructions`}
											rows={3}
											placeholder="Tell the step's bot what to do and which outcomes to report."
											value={step.instructions}
											onChange={(event) => {
												const instructions = event.target.value;
												setDraft((d) => ({
													...d,
													steps: d.steps.map((s, i) =>
														i === index ? { ...s, instructions } : s,
													),
												}));
											}}
										/>
									</div>
								</li>
							))}
						</ol>
					</section>

					<section
						aria-labelledby={`${baseId}-transitions-heading`}
						className="flex flex-col gap-3"
					>
						<div className="flex items-center justify-between gap-2">
							<h3
								id={`${baseId}-transitions-heading`}
								className="text-sm font-medium"
							>
								Transitions
							</h3>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={addTransition}
							>
								<PlusIcon /> Add transition
							</Button>
						</div>
						<ul className="flex flex-col gap-2">
							{draft.transitions.map((transition, index) => (
								<li
									key={transition.key}
									aria-label={`Transition ${index + 1}`}
									className="grid items-end gap-2 rounded-lg border bg-card p-3 sm:grid-cols-[1fr_1fr_1fr_auto]"
								>
									<div className="flex flex-col gap-1.5">
										<Label htmlFor={`${baseId}-tr-${transition.key}-from`}>
											From step
										</Label>
										<NativeSelect
											id={`${baseId}-tr-${transition.key}-from`}
											className="w-full"
											value={transition.from}
											onChange={(event) => {
												const from = event.target.value;
												setDraft((d) => ({
													...d,
													transitions: d.transitions.map((t, i) =>
														i === index ? { ...t, from } : t,
													),
												}));
											}}
										>
											{!stepIdOptions.some((o) => o.id === transition.from) && (
												<NativeSelectOption value={transition.from}>
													{transition.from || "(select)"}
												</NativeSelectOption>
											)}
											{stepIdOptions.map((option) => (
												<NativeSelectOption key={option.id} value={option.id}>
													{option.label}
												</NativeSelectOption>
											))}
										</NativeSelect>
									</div>

									<div className="flex flex-col gap-1.5">
										<Label htmlFor={`${baseId}-tr-${transition.key}-outcome`}>
											Outcome
										</Label>
										<Input
											id={`${baseId}-tr-${transition.key}-outcome`}
											className="font-mono text-xs"
											placeholder="done"
											value={transition.outcome}
											onChange={(event) => {
												const outcome = event.target.value;
												setDraft((d) => ({
													...d,
													transitions: d.transitions.map((t, i) =>
														i === index ? { ...t, outcome } : t,
													),
												}));
											}}
										/>
									</div>

									<div className="flex flex-col gap-1.5">
										<Label htmlFor={`${baseId}-tr-${transition.key}-to`}>
											To
										</Label>
										<NativeSelect
											id={`${baseId}-tr-${transition.key}-to`}
											className="w-full"
											value={transition.to}
											onChange={(event) => {
												const to = event.target.value;
												setDraft((d) => ({
													...d,
													transitions: d.transitions.map((t, i) =>
														i === index ? { ...t, to } : t,
													),
												}));
											}}
										>
											{transition.to !== "done" &&
												transition.to !== "failed" &&
												!stepIdOptions.some((o) => o.id === transition.to) && (
													<NativeSelectOption value={transition.to}>
														{transition.to || "(select)"}
													</NativeSelectOption>
												)}
											{stepIdOptions.map((option) => (
												<NativeSelectOption key={option.id} value={option.id}>
													{option.label}
												</NativeSelectOption>
											))}
											<NativeSelectOption value="done">
												Finished (done)
											</NativeSelectOption>
											<NativeSelectOption value="failed">
												Blocked (failed)
											</NativeSelectOption>
										</NativeSelect>
									</div>

									<Button
										type="button"
										variant="ghost"
										size="icon"
										className="size-9 shrink-0"
										aria-label={`Remove transition ${index + 1}`}
										onClick={() =>
											setDraft((d) => ({
												...d,
												transitions: d.transitions.filter(
													(_, i) => i !== index,
												),
											}))
										}
									>
										<Trash2Icon />
									</Button>
								</li>
							))}
						</ul>
					</section>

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
						{editing ? "Save workflow" : "Create workflow"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
