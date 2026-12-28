import type {
	AgentId,
	FactoryDetail,
	PlaybookId,
	PlaybookRule,
	ProjectSummary,
	StepId,
	TrustProfile,
} from "@honeypot/server/api";
import {
	Button,
	cn,
	Input,
	Label,
	NativeSelect,
	NativeSelectOption,
	Sheet,
	SheetContent,
	SheetDescription,
	SheetFooter,
	SheetHeader,
	SheetTitle,
	Switch,
	toast,
} from "@primepaw/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import {
	AskingNotes,
	duration,
	formatUsd,
	useKeepGoingToday,
} from "@/factory/parts";
import {
	mergeWorkflowSteps,
	outcomeWord,
	stepName,
} from "@/factory/step-track";
import { client, unwrap } from "@/lib/api";
import {
	agentQueries,
	factoryQueries,
	playbookQueries,
	workflowQueries,
} from "@/lib/queries";
import { trustProfileWords } from "@/permissions/words";
import { FormError } from "@/projects/form-error";

const trustProfiles: readonly {
	readonly value: TrustProfile;
	readonly label: string;
	readonly summary: string;
}[] = [
	{
		value: "agent",
		label: trustProfileWords.agent,
		summary:
			"Each agent uses its own permission levels and saved rules (default).",
	},
	{
		value: "careful",
		label: trustProfileWords.careful,
		summary:
			"Edits and commands ask before running. Reading files and git commits stay allowed.",
	},
	{
		value: "standard",
		label: trustProfileWords.standard,
		summary:
			"Edits in the run's own copy of the code run without asking. Commands still ask.",
	},
	{
		value: "trusted",
		label: trustProfileWords.trusted,
		summary:
			"Edits in the run's own copy of the code and sandboxed commands run without asking.",
	},
];

const factoryMax = 5;
const allMax = 10;
const fixRoundsMax = 10;
const curatorMin = 5;
const curatorMax = 1440;
const curatorDefault = 30;

export function FactorySettingsSheet({
	factory,
	projects,
	open,
	onOpenChange,
}: {
	factory: FactoryDetail;
	projects: readonly ProjectSummary[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const id = useId();
	const list = useQuery(factoryQueries.list());
	const agents = useQuery(agentQueries.agents.list());
	const playbooks = useQuery(playbookQueries.list());
	const workflows = useQuery(workflowQueries.list());
	const keepGoing = useKeepGoingToday();
	const allLimit = list.data?.limit;
	const budget = list.data?.budget;
	const allWorkflowList =
		workflows.data && workflows.data.length > 0
			? workflows.data
			: [factory.workflow];
	const allSteps = mergeWorkflowSteps(allWorkflowList);
	const saved = {
		on: factory.on,
		runLimit: factory.runLimit,
		allLimit: allLimit?.runLimit ?? 2,
		dailyBudget: budget?.limitUsd === undefined ? "" : String(budget.limitUsd),
		fixRounds: factory.fixRounds,
		trustProfile: factory.trustProfile,
		defaultPlaybookId: factory.defaultPlaybookId,
		playbookRules: factory.playbookRules.map(
			(rule): PlaybookRule => ({ ...rule }),
		),
		stepAgents: Object.fromEntries(
			allSteps
				.filter((step) => step.staff === "factory")
				.map((step): [StepId, AgentId | null] => [
					step.id,
					factory.stepAgents[step.id]?.id ?? null,
				]),
		),
		curatorAgent: factory.curator?.agent.id ?? null,
		// Kept as typed, so a person can clear the field on the way to another number.
		curatorEvery: String(factory.curator?.everyMinutes ?? curatorDefault),
	};
	const [draft, setDraft] = useState(saved);
	// Start from what is saved each time the sheet opens.
	useEffect(() => {
		if (open) setDraft(saved);
	}, [
		open,
		allLimit?.runLimit,
		budget?.limitUsd,
		factory.trustProfile,
		factory.defaultPlaybookId,
		factory.playbookRules,
	]);

	const selectedPlaybook = playbooks.data?.find(
		(playbook) => playbook.id === draft.defaultPlaybookId,
	);
	const activeWorkflow =
		allWorkflowList.find(
			(workflow) => workflow.id === selectedPlaybook?.workflow,
		) ?? factory.workflow;

	const curatorEvery = clamp(
		Number(draft.curatorEvery),
		curatorMax,
		curatorMin,
	);
	const curatorChange =
		draft.curatorAgent === null
			? saved.curatorAgent === null
				? undefined
				: null
			: draft.curatorAgent !== saved.curatorAgent ||
					curatorEvery !== Number(saved.curatorEvery)
				? { agentId: draft.curatorAgent, everyMinutes: curatorEvery }
				: undefined;

	const save = useMutation({
		mutationFn: async () => {
			const changedStepAgents = Object.fromEntries(
				allSteps
					.filter((step) => step.staff === "factory")
					.flatMap((step): [StepId, AgentId | null][] => {
						const before = factory.stepAgents[step.id]?.id ?? null;
						const after =
							step.id in draft.stepAgents
								? (draft.stepAgents[step.id] ?? null)
								: before;
						return before === after ? [] : [[step.id, after]];
					}),
			);
			const nextRules = draft.playbookRules.map((rule) => ({
				label: rule.label.trim(),
				playbookId: rule.playbookId,
			}));
			const rulesChanged =
				JSON.stringify(nextRules) !== JSON.stringify(factory.playbookRules);
			await unwrap(
				client.api.factories[":factoryId"].$put({
					param: { factoryId: factory.id },
					json: {
						on: draft.on,
						runLimit: draft.runLimit,
						fixRounds: draft.fixRounds,
						trustProfile: draft.trustProfile,
						...(draft.defaultPlaybookId === factory.defaultPlaybookId
							? {}
							: { defaultPlaybookId: draft.defaultPlaybookId }),
						...(rulesChanged ? { playbookRules: nextRules } : {}),
						stepAgents: changedStepAgents,
						...(curatorChange === undefined ? {} : { curator: curatorChange }),
					},
				}),
			);
			if (draft.allLimit !== saved.allLimit) {
				await unwrap(
					client.api.factories.limit.$put({
						json: { runLimit: draft.allLimit },
					}),
				);
			}
			const trimmedBudget = draft.dailyBudget.trim();
			const nextBudget = trimmedBudget === "" ? null : Number(trimmedBudget);
			const prevBudget = budget?.limitUsd ?? null;
			if (nextBudget !== prevBudget) {
				await unwrap(
					client.api.factories.budget.$put({
						json: { limitUsd: nextBudget },
					}),
				);
			}
		},
		onSuccess: () => {
			toast.success("Factory settings saved");
			onOpenChange(false);
		},
	});

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent className="w-full gap-0 data-[side=right]:sm:max-w-md">
				<SheetHeader className="border-b">
					<SheetTitle>Factory settings</SheetTitle>
					<SheetDescription>
						{factory.board.name} · one factory per board
					</SheetDescription>
				</SheetHeader>

				<div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
					<div className="flex items-start gap-3">
						<Switch
							id={`${id}-on`}
							checked={draft.on}
							onCheckedChange={(on) => setDraft((d) => ({ ...d, on }))}
						/>
						<div>
							<Label htmlFor={`${id}-on`}>On</Label>
							<p className="text-xs text-muted-foreground">
								While it is on, the factory starts a run for each task on the
								board that you assigned to an agent, whose issue is open, and
								that sits in the ready column. Off lets runs at work finish and
								starts nothing new.
							</p>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1.5">
							<Label htmlFor={`${id}-limit`}>Runs at once, this factory</Label>
							<Input
								id={`${id}-limit`}
								type="number"
								min={1}
								max={factoryMax}
								value={draft.runLimit}
								onChange={(event) =>
									setDraft((d) => ({
										...d,
										runLimit: clamp(Number(event.target.value), factoryMax),
									}))
								}
							/>
						</div>
						<div className="space-y-1.5">
							<Label htmlFor={`${id}-all`}>Runs at once, all factories</Label>
							<Input
								id={`${id}-all`}
								type="number"
								min={1}
								max={allMax}
								value={draft.allLimit}
								onChange={(event) =>
									setDraft((d) => ({
										...d,
										allLimit: clamp(Number(event.target.value), allMax),
									}))
								}
							/>
						</div>
						<p className="col-span-2 text-xs text-muted-foreground">
							A run counts while it works or waits on you.
							{allLimit &&
								` ${allLimit.live} of ${allLimit.runLimit} are counted now.`}{" "}
							Each run is a Claude session on your key or login.
						</p>
					</div>

					<section
						aria-labelledby={`${id}-budget-heading`}
						className="space-y-2"
					>
						<div>
							<h3 id={`${id}-budget-heading`} className="text-sm font-medium">
								Daily budget
							</h3>
							<p className="text-xs text-muted-foreground">
								One daily spend limit across all factories and curator passes.
								Leave blank for no limit. Resets at local midnight.
							</p>
						</div>
						<div className="flex flex-wrap items-end gap-3">
							<div className="space-y-1.5">
								<Label htmlFor={`${id}-budget`}>Daily budget (USD)</Label>
								<Input
									id={`${id}-budget`}
									type="number"
									min={0.01}
									step="any"
									placeholder="Off"
									className="w-36"
									value={draft.dailyBudget}
									onChange={(event) =>
										setDraft((d) => ({
											...d,
											dailyBudget: event.target.value,
										}))
									}
								/>
							</div>
							{budget && (
								<p className="pb-2 text-xs text-muted-foreground tabular-nums">
									{formatUsd(budget.spentUsd)} spent today
								</p>
							)}
						</div>
						{budget?.paused && (
							<div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-xs">
								<span className="min-w-0 flex-1">
									Daily budget reached ({formatUsd(budget.spentUsd)}
									{budget.limitUsd !== undefined
										? ` of ${formatUsd(budget.limitUsd)}`
										: ""}
									). Raise the budget above or keep going until midnight.
								</span>
								<Button
									size="sm"
									variant="outline"
									className="h-7 text-xs"
									disabled={keepGoing.isPending}
									onClick={() => keepGoing.mutate()}
								>
									Keep going today
								</Button>
							</div>
						)}
					</section>

					<fieldset className="space-y-2">
						<legend className="text-sm font-medium">Trust profile</legend>
						<p className="text-xs text-muted-foreground">
							Which permission levels apply to agents while they work for this
							factory. Only changes what is asked about: folder limits, the
							sandbox, network deny, git push blocks, explicit Deny levels, and
							saved rules still apply. Chats and runs started by hand are not
							affected.
						</p>
						<div className="grid gap-2">
							{trustProfiles.map((profile) => {
								const checked = draft.trustProfile === profile.value;
								return (
									<label
										key={profile.value}
										className={cn(
											"flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
											checked
												? "border-primary bg-primary/10"
												: "border-border hover:bg-muted/40",
										)}
									>
										<input
											type="radio"
											name={`${id}-trust`}
											value={profile.value}
											checked={checked}
											onChange={() =>
												setDraft((d) => ({
													...d,
													trustProfile: profile.value,
												}))
											}
											className="mt-1 size-3.5 shrink-0 accent-primary"
										/>
										<span className="flex min-w-0 flex-col gap-0.5">
											<span className="text-sm font-medium">
												{profile.label}
											</span>
											<span className="text-xs text-muted-foreground">
												{profile.summary}
											</span>
										</span>
									</label>
								);
							})}
						</div>
					</fieldset>

					<div className="space-y-1.5">
						<p className="text-xs font-medium text-muted-foreground">
							Permissions
						</p>
						{factory.asking.length === 0 ? (
							<p className="text-xs text-muted-foreground">
								No agent of a queued or live task will stop to ask before an
								edit or a command.
							</p>
						) : (
							<AskingNotes
								asking={factory.asking}
								projects={projects}
								className="rounded-md border"
							/>
						)}
						<p className="text-xs text-muted-foreground">
							Each agent keeps its own levels. A rule saved here is a project
							rule, the same as Always allow on a request, and is saved at once,
							without Save.
						</p>
					</div>

					<p className="text-xs text-muted-foreground">
						While the factory is on, its board syncs from GitHub every 10
						minutes by itself. Pause all factories is on the Factory page.
					</p>

					<section aria-labelledby={`${id}-curator`} className="space-y-2">
						<div>
							<h3 id={`${id}-curator`} className="text-sm font-medium">
								Curator
							</h3>
							<p className="text-xs text-muted-foreground">
								The agent that wakes, sizes tasks, and decides what the factory
								takes next.
							</p>
						</div>
						<div className="grid grid-cols-2 gap-3">
							<div className="space-y-1.5">
								<Label htmlFor={`${id}-curator-agent`}>Curator agent</Label>
								<NativeSelect
									id={`${id}-curator-agent`}
									className="w-full"
									value={draft.curatorAgent ?? ""}
									onChange={(event) => {
										const curatorAgent = (event.target.value ||
											null) as AgentId | null;
										setDraft((d) => ({ ...d, curatorAgent }));
									}}
								>
									<NativeSelectOption value="">Off</NativeSelectOption>
									{agents.data?.map((agent) => (
										<NativeSelectOption key={agent.id} value={agent.id}>
											{agent.name}
										</NativeSelectOption>
									))}
								</NativeSelect>
							</div>
							<div className="space-y-1.5">
								<Label htmlFor={`${id}-curator-every`}>
									Wakes every (minutes)
								</Label>
								<Input
									id={`${id}-curator-every`}
									type="number"
									min={curatorMin}
									max={curatorMax}
									disabled={draft.curatorAgent === null}
									value={draft.curatorEvery}
									onChange={(event) =>
										setDraft((d) => ({
											...d,
											curatorEvery: event.target.value,
										}))
									}
									onBlur={() =>
										setDraft((d) => ({
											...d,
											curatorEvery: String(curatorEvery),
										}))
									}
								/>
							</div>
						</div>
						<p className="text-xs text-muted-foreground">
							It sizes each eligible task S, M, L, or XL with a reason, orders
							the queue, and holds out a task that should not start yet. It
							never starts a run, assigns a task, or touches GitHub. It also
							wakes after each board sync, and skips a wake when the tasks have
							not changed. You win: a task you place or release stays where you
							put it until you let the curator decide.
						</p>
						{factory.curator?.lastPass && (
							<LastPass pass={factory.curator.lastPass} />
						)}
					</section>

					<section aria-labelledby={`${id}-steps`} className="space-y-2">
						<div>
							<h3 id={`${id}-steps`} className="text-sm font-medium">
								Steps
							</h3>
							<p className="text-xs text-muted-foreground">
								Pick the default playbook and which agent staffs each factory
								step. The agent you assign a task to implements it.
							</p>
						</div>
						{playbooks.data && playbooks.data.length > 0 && (
							<div className="space-y-1.5">
								<Label htmlFor={`${id}-default-playbook`}>
									Default playbook
								</Label>
								<NativeSelect
									id={`${id}-default-playbook`}
									className="w-full"
									value={draft.defaultPlaybookId}
									onChange={(event) =>
										setDraft((d) => ({
											...d,
											defaultPlaybookId: event.target.value as PlaybookId,
										}))
									}
								>
									{playbooks.data.map((playbook) => (
										<NativeSelectOption key={playbook.id} value={playbook.id}>
											{playbook.name}
										</NativeSelectOption>
									))}
								</NativeSelect>
								{selectedPlaybook && (
									<p className="text-xs text-muted-foreground">
										{activeWorkflow.name} · {selectedPlaybook.fits}
									</p>
								)}
							</div>
						)}
						{playbooks.data && playbooks.data.length > 0 && (
							<div className="space-y-2">
								<div className="flex items-center justify-between gap-2">
									<p className="text-xs font-medium">Label rules</p>
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="h-7 text-xs"
										onClick={() =>
											setDraft((d) => ({
												...d,
												playbookRules: [
													...d.playbookRules,
													{
														label: "",
														playbookId: d.defaultPlaybookId,
													},
												],
											}))
										}
									>
										Add rule
									</Button>
								</div>
								<p className="text-xs text-muted-foreground">
									When the curator is off or has not picked yet, the first
									matching GitHub label chooses the playbook; everything else
									uses the default playbook.
								</p>
								{draft.playbookRules.length > 0 && (
									<ul className="space-y-2">
										{draft.playbookRules.map((rule, index) => (
											<li key={index} className="flex items-center gap-2">
												<Input
													aria-label="Rule label"
													placeholder="GitHub label"
													className="min-w-0 flex-1"
													value={rule.label}
													onChange={(event) => {
														const label = event.target.value;
														setDraft((d) => ({
															...d,
															playbookRules: d.playbookRules.map((r, i) =>
																i === index ? { ...r, label } : r,
															),
														}));
													}}
												/>
												<NativeSelect
													aria-label="Rule playbook"
													className="w-36 shrink-0"
													value={rule.playbookId}
													onChange={(event) => {
														const playbookId = event.target.value as PlaybookId;
														setDraft((d) => ({
															...d,
															playbookRules: d.playbookRules.map((r, i) =>
																i === index ? { ...r, playbookId } : r,
															),
														}));
													}}
												>
													{playbooks.data.map((playbook) => (
														<NativeSelectOption
															key={playbook.id}
															value={playbook.id}
														>
															{playbook.name}
														</NativeSelectOption>
													))}
												</NativeSelect>
												<Button
													type="button"
													variant="ghost"
													size="sm"
													className="h-8 shrink-0 px-2 text-xs"
													aria-label="Remove rule"
													onClick={() =>
														setDraft((d) => ({
															...d,
															playbookRules: d.playbookRules.filter(
																(_, i) => i !== index,
															),
														}))
													}
												>
													Remove
												</Button>
											</li>
										))}
									</ul>
								)}
							</div>
						)}
						<table className="w-full text-sm">
							<thead className="text-left text-xs text-muted-foreground">
								<tr className="border-b">
									<th scope="col" className="py-1.5 pr-2 font-medium">
										Step
									</th>
									<th scope="col" className="py-1.5 pr-2 font-medium">
										Agent
									</th>
									<th scope="col" className="py-1.5 font-medium">
										Then
									</th>
								</tr>
							</thead>
							<tbody>
								{allSteps.map((step) => {
									const sourceWorkflow = activeWorkflow.steps.some(
										(s) => s.id === step.id,
									)
										? activeWorkflow
										: (allWorkflowList.find((w) =>
												w.steps.some((s) => s.id === step.id),
											) ?? activeWorkflow);
									const stepAgentValue =
										step.id in draft.stepAgents
											? (draft.stepAgents[step.id] ?? "")
											: (factory.stepAgents[step.id]?.id ?? "");
									return (
										<tr
											key={step.id}
											className="border-b align-top last:border-0"
										>
											<th scope="row" className="py-2 pr-2 font-medium">
												{step.name}
											</th>
											<td className="py-2 pr-2">
												{step.staff === "assignee" ? (
													<span className="text-xs text-muted-foreground">
														The task's assigned agent
													</span>
												) : (
													<NativeSelect
														size="sm"
														aria-label={`Agent for ${step.name}`}
														value={stepAgentValue}
														onChange={(event) => {
															const agentId = (event.target.value ||
																null) as AgentId | null;
															setDraft((d) => ({
																...d,
																stepAgents: {
																	...d.stepAgents,
																	[step.id]: agentId,
																},
															}));
														}}
													>
														<NativeSelectOption value="">
															The task's assigned agent
														</NativeSelectOption>
														{agents.data?.map((agent) => (
															<NativeSelectOption
																key={agent.id}
																value={agent.id}
															>
																{agent.name}
															</NativeSelectOption>
														))}
													</NativeSelect>
												)}
											</td>
											<td className="py-2 text-xs text-muted-foreground">
												<ul className="space-y-0.5">
													{sourceWorkflow.transitions
														.filter((transition) => transition.from === step.id)
														.map((transition) => (
															<li key={transition.outcome}>
																{outcomeWord(transition.outcome)} →{" "}
																{transition.to === "done"
																	? "finished"
																	: transition.to === "failed"
																		? "blocked"
																		: stepName(sourceWorkflow, transition.to)}
															</li>
														))}
												</ul>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
						<div className="space-y-1.5">
							<Label htmlFor={`${id}-fix-rounds`}>
								Fix rounds before Blocked
							</Label>
							<Input
								id={`${id}-fix-rounds`}
								type="number"
								min={0}
								max={fixRoundsMax}
								className="w-24"
								value={draft.fixRounds}
								onChange={(event) =>
									setDraft((d) => ({
										...d,
										fixRounds: clamp(
											Number(event.target.value),
											fixRoundsMax,
											0,
										),
									}))
								}
							/>
							<p className="text-xs text-muted-foreground">
								How many times a review may send a task back. One more and the
								task is blocked with the reason, so a review loop always ends.
								Retry carries on from the last handoff with fresh rounds.
							</p>
						</div>
					</section>

					<FormError error={save.error} />
				</div>

				<SheetFooter className="flex-row justify-end border-t">
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button disabled={save.isPending} onClick={() => save.mutate()}>
						Save
					</Button>
				</SheetFooter>
			</SheetContent>
		</Sheet>
	);
}

function LastPass({
	pass,
}: {
	pass: NonNullable<NonNullable<FactoryDetail["curator"]>["lastPass"]>;
}) {
	switch (pass.state) {
		case "running":
			return (
				<p className="text-xs">
					A pass is running. It started {duration(pass.startedAt)} ago.
				</p>
			);
		case "finished":
			return (
				<p className="text-xs">
					The last pass finished {duration(pass.endedAt ?? pass.startedAt)} ago.
				</p>
			);
		case "failed":
			return (
				<p className="text-xs text-destructive-foreground">
					The last pass failed {duration(pass.endedAt ?? pass.startedAt)} ago
					{pass.failure ? `: ${pass.failure.replace(/\.$/, "")}` : ""}. Nothing
					changed.
				</p>
			);
	}
}

const clamp = (n: number, max: number, min = 1) =>
	Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : min;
