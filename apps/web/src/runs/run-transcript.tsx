import type {
	PermissionRequest,
	Question,
	Run,
	RunActivityEntry,
	RunStep,
	StoredTranscriptPart,
	Workflow,
} from "@honeypot/server/api";
import { AgentAvatar, Badge, Shimmer } from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { TranscriptParts } from "@/components/transcript-parts";
import { formatTokens, formatUsd } from "@/factory/parts";
import { outcomeWord, stepName } from "@/factory/step-track";
import {
	permissionQueries,
	questionQueries,
	runQueries,
	workflowQueries,
} from "@/lib/queries";
import { useConflictNotice } from "@/permissions/conflict-notice";
import { RequestCard } from "@/permissions/request-card";
import { decisionNotes } from "@/permissions/words";
import { FormError } from "@/projects/form-error";
import { QuestionCard } from "@/questions/question-card";

/** A run's transcript as it streams, one section per step visit for a run that follows a workflow, and the request or question it waits on with its answer buttons. */
export function RunTranscript({
	run,
	workflow: given,
	onStop,
}: {
	run: Run;
	/** The run's workflow, when the caller has it. Otherwise it is read. */
	workflow?: Workflow;
	/** What the request's Stop task does instead of answering stop. */
	onStop?: () => void;
}) {
	const parts = useQuery(runQueries.parts(run.id));
	const activity = useQuery(runQueries.activity(run.id));
	const read = useQuery({
		...workflowQueries.detail(run.workflow?.id ?? ("" as Workflow["id"])),
		enabled: run.workflow !== undefined && given === undefined,
	});
	const workflow = given ?? read.data;
	const requests = useQuery(permissionQueries.ofRun(run.id));
	const questions = useQuery(questionQueries.ofRun(run.id));
	const decisions = useQuery(
		permissionQueries.decisions({ runId: run.id, limit: 200 }),
	);
	const { notice, onConflict } = useConflictNotice();
	const isWaiting = run.state.kind === "waiting";
	const isRunning = run.state.kind === "running" || isWaiting;
	const waiting = (requests.data as PermissionRequest[] | undefined)?.find(
		(request) => request.state.kind === "waiting",
	);
	const question = (questions.data as Question[] | undefined)?.find(
		(entry) => entry.state.kind === "waiting",
	);
	const notes = decisionNotes(decisions.data ?? []);
	const stored = parts.data ?? [];
	const activityEntries = activity.data ?? [];
	const visits = run.workflow?.steps ?? [];
	return (
		<>
			{notice}
			<FormError error={parts.error} />
			{activityEntries.length > 0 && (
				<RunActivitySection entries={activityEntries} />
			)}
			{visits.length === 0 && run.model && (
				<p className="font-mono text-xs text-muted-foreground">
					Model: {run.model}
				</p>
			)}
			{visits.length > 0 ? (
				visits.map((visit, index) => (
					<StepSection
						key={visit.visit}
						visit={visit}
						visits={visits}
						workflow={workflow}
						parts={stored.filter((entry) => (entry.visit ?? 0) === visit.visit)}
						live={isRunning && index === visits.length - 1}
						streaming={isRunning && !isWaiting && index === visits.length - 1}
						unstartedReason={
							run.state.kind === "failed" &&
							index === visits.length - 1 &&
							(run.state.reason === "fix_rounds" ||
								run.state.reason === "setup_failed")
								? run.state.reason
								: undefined
						}
						notes={notes}
					/>
				))
			) : stored.length > 0 ? (
				<TranscriptParts
					parts={stored.map((entry) => entry.part)}
					streaming={isRunning && !isWaiting}
					notes={notes}
				/>
			) : isRunning ? (
				<Shimmer className="text-sm">Running…</Shimmer>
			) : (
				<p className="text-sm text-muted-foreground">
					No transcript parts recorded.
				</p>
			)}
			{waiting && (
				<RequestCard
					key={waiting.id}
					request={waiting}
					shortcut
					onConflict={onConflict}
					{...(onStop === undefined ? {} : { onStop })}
				/>
			)}
			{question && (
				<QuestionCard
					key={question.id}
					question={question}
					onConflict={onConflict}
					{...(onStop === undefined ? {} : { onStop })}
				/>
			)}
		</>
	);
}

function RunActivitySection({
	entries,
}: {
	entries: readonly RunActivityEntry[];
}) {
	return (
		<section
			aria-label="Run activity"
			className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-3"
		>
			<h3 className="text-xs font-medium text-muted-foreground">
				Run activity
			</h3>
			<ul className="flex flex-col gap-2 text-xs">
				{entries.map((entry) => (
					<li key={entry.seq} className="flex flex-col gap-1">
						{entry.kind === "setup" ? (
							<>
								<div className="flex flex-wrap items-center gap-2">
									<Badge
										variant={
											entry.status === "failed" ? "destructive" : "outline"
										}
									>
										Setup {entry.status}
										{entry.exitCode !== undefined && entry.status !== "started"
											? ` (${entry.exitCode})`
											: ""}
									</Badge>
									<code className="font-mono">{entry.command}</code>
								</div>
								{entry.output && (
									<pre className="max-h-60 overflow-auto rounded bg-muted px-2.5 py-2 font-mono text-xs whitespace-pre-wrap">
										{entry.output}
									</pre>
								)}
							</>
						) : entry.kind === "install" ? (
							<div className="flex flex-wrap items-center gap-2">
								<Badge
									variant={
										entry.outcome === "failed" || entry.outcome === "refused"
											? "destructive"
											: "outline"
									}
								>
									{entry.manager} {entry.outcome} ({entry.source})
								</Badge>
								<code className="font-mono">{entry.command}</code>
								{entry.detail && (
									<span className="text-muted-foreground">{entry.detail}</span>
								)}
							</div>
						) : entry.kind === "model_fallback" ? (
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant="secondary">Model fallback</Badge>
								<code className="font-mono">{entry.requestedModel}</code>
								<span className="text-muted-foreground">
									unavailable, used{" "}
									<code className="font-mono">{entry.fallbackModel}</code>
								</span>
							</div>
						) : (
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant="destructive">
									Network refused ({entry.source})
								</Badge>
								<code className="font-mono">
									{entry.method ? `${entry.method} ` : ""}
									{entry.host}
									{entry.port ? `:${entry.port}` : ""}
								</code>
								<span className="text-muted-foreground">{entry.reason}</span>
							</div>
						)}
					</li>
				))}
			</ul>
		</section>
	);
}

function StepSection({
	visit,
	visits,
	workflow,
	parts,
	live,
	streaming,
	unstartedReason,
	notes,
}: {
	visit: RunStep;
	visits: readonly RunStep[];
	workflow?: Workflow;
	parts: readonly StoredTranscriptPart[];
	live: boolean;
	streaming: boolean;
	/** Set when the visit never started because fix rounds were exhausted or setup failed. */
	unstartedReason?: "fix_rounds" | "setup_failed" | undefined;
	notes: ReadonlyMap<string, string>;
}) {
	const name = workflow ? stepName(workflow, visit.step) : visit.step;
	const round = visits.filter(
		(other) => other.step === visit.step && other.visit <= visit.visit,
	).length;
	const label = `${name}${round > 1 ? `, round ${round}` : ""}`;
	return (
		<section
			aria-label={`Step ${visit.visit + 1}: ${label}`}
			className="flex flex-col gap-3 border-l-2 pl-3"
		>
			<h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted-foreground">
				<AgentAvatar name={visit.agent.name} size="sm" />
				<span className="text-foreground">{label}</span>
				<span>· {visit.agent.name}</span>
				{visit.model && <span className="font-mono">· {visit.model}</span>}
				{visit.usage && (
					<span className="tabular-nums">
						· {formatUsd(visit.usage.costUsd)} · {formatTokens(visit.usage)}
					</span>
				)}
			</h3>
			{visit.brief && (
				<details className="text-xs text-muted-foreground">
					<summary className="cursor-pointer hover:text-foreground">
						Playbook brief
					</summary>
					<p className="mt-1 whitespace-pre-wrap">{visit.brief}</p>
				</details>
			)}
			{parts.length > 0 ? (
				<TranscriptParts
					parts={parts.map((entry) => entry.part)}
					streaming={streaming}
					notes={notes}
				/>
			) : live ? (
				<Shimmer className="text-sm">Working…</Shimmer>
			) : unstartedReason === "setup_failed" ? (
				<p className="text-xs text-muted-foreground">
					Not started: the setup command failed before this step began.
				</p>
			) : unstartedReason === "fix_rounds" ? (
				<p className="text-xs text-muted-foreground">
					Not started: the task ran out of fix rounds. Retry starts here, with
					the last note.
				</p>
			) : (
				<p className="text-xs text-muted-foreground">
					No transcript parts recorded for this step.
				</p>
			)}
			{visit.report && (
				<div className="rounded-lg bg-muted/50 px-3 py-2.5">
					<p className="mb-1 text-xs font-medium text-muted-foreground">
						Reported {outcomeWord(visit.report.outcome)}
						{visit.handoff
							? visit.handoff.to === "done"
								? ". The run finished."
								: visit.handoff.to === "failed"
									? ". The run stopped."
									: ` and handed off to ${workflow ? stepName(workflow, visit.handoff.to) : visit.handoff.to}.`
							: "."}
					</p>
					<p className="text-sm whitespace-pre-wrap">{visit.report.note}</p>
				</div>
			)}
		</section>
	);
}
