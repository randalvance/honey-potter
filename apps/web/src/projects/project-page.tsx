import type {
	ContextEntry,
	Project,
	ProjectId,
	ProjectPatch,
	RepoRef,
} from "@honey-potter/server/api";
import { Badge, Button, Input, Label, Switch, Textarea } from "@primepaw/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { useParams } from "react-router";
import { Field } from "@/components/field";
import { client, unwrap } from "@/lib/api";
import { projectQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";
import { RepoSourceField, useRepoSource } from "@/projects/repo-source-field";
import { repoKey } from "@/projects/repos";

const projectApi = client.api.projects[":projectId"];

export function ProjectPage() {
	const projectId = useParams().projectId as ProjectId;
	const project = useQuery(projectQueries.detail(projectId));
	if (project.error) return <FormError error={project.error} />;
	if (!project.data) return <p className="text-muted-foreground">Loading…</p>;
	return <ProjectView project={project.data} />;
}

function ProjectView({ project }: { project: Project }) {
	return (
		<div className="flex max-w-2xl flex-col gap-8">
			<h1 className="font-heading text-2xl font-semibold">{project.name}</h1>
			<RenameForm project={project} />
			<Section title="Repos">
				<ul aria-label="Repos" className="flex flex-col gap-1">
					{project.repos.map((repo) => (
						<RepoItem key={repoKey(repo)} projectId={project.id} repo={repo} />
					))}
				</ul>
				<AttachRepoForm projectId={project.id} />
			</Section>
			<Section title="Folder limits and packages">
				<RunLimitsSection project={project} />
			</Section>
			<Section title="Context">
				<ul aria-label="Context" className="flex flex-col gap-2">
					{project.context.map((entry) => (
						<ContextItem key={entry.id} projectId={project.id} entry={entry} />
					))}
				</ul>
				<ContextForm
					projectId={project.id}
					labelPrefix="Context"
					action="Add context"
				/>
			</Section>
		</div>
	);
}

function RunLimitsSection({ project }: { project: Project }) {
	const limits = useQuery(projectQueries.runLimits(project.id));
	const update = useMutation({
		mutationFn: (json: ProjectPatch) =>
			unwrap(
				projectApi.$patch({
					param: { projectId: project.id },
					json,
				}),
			),
	});
	const { runSettings } = project;
	const detected = limits.data?.detectedSetupCommand ?? null;
	const registries = limits.data?.allowedRegistries ?? ["registry.npmjs.org"];

	return (
		<div className="flex flex-col gap-4 rounded-lg border p-4">
			<div className="flex flex-col gap-1 text-sm text-muted-foreground">
				<p>
					Each run reads and writes only its own git worktree and branch. Chats
					read local project folders read-only and keep full network deny.
				</p>
				<p>
					Local port binding stays off for runs and chats, so tests that need a
					local server or external browser download will fail.
				</p>
			</div>

			<div className="flex items-start justify-between gap-4 border-t pt-4">
				<div className="flex flex-col gap-1">
					<Label htmlFor="runs-can-install-packages" className="font-medium">
						Runs can install packages
					</Label>
					<p className="text-xs text-muted-foreground">
						Allows commands in runs to reach only the package registries below
						with a 7-day minimum package age always enforced. Turning this off
						restores full network deny.
					</p>
				</div>
				<Switch
					id="runs-can-install-packages"
					checked={runSettings.runsCanInstallPackages}
					disabled={update.isPending}
					onCheckedChange={(checked) =>
						update.mutate({ runsCanInstallPackages: checked })
					}
				/>
			</div>

			<div className="flex flex-col gap-2">
				<p className="text-xs font-medium text-muted-foreground">
					Allowed registries
				</p>
				<ul aria-label="Allowed registries" className="flex flex-wrap gap-1.5">
					{registries.map((host) => (
						<li key={host}>
							<Badge variant="outline" className="font-mono text-xs">
								{host}
							</Badge>
						</li>
					))}
				</ul>
				<p className="text-xs text-muted-foreground">
					Enforces a {limits.data?.minimumReleaseAgeDays ?? 7}-day minimum
					package age for npm and pnpm regardless of repository config.
				</p>
			</div>

			<div className="flex items-start justify-between gap-4 border-t pt-4">
				<div className="flex flex-col gap-1">
					<Label htmlFor="allow-npm-install-scripts" className="font-medium">
						Allow npm install scripts
					</Label>
					<p className="text-xs text-muted-foreground">
						Off by default. pnpm keeps its own default of running only
						dependency build scripts the project already allows.
					</p>
				</div>
				<Switch
					id="allow-npm-install-scripts"
					checked={runSettings.allowNpmInstallScripts}
					disabled={update.isPending}
					onCheckedChange={(checked) =>
						update.mutate({ allowNpmInstallScripts: checked })
					}
				/>
			</div>

			<SetupCommandForm
				key={`${runSettings.setupCommand ?? "__auto__"}:${detected ?? ""}`}
				configured={runSettings.setupCommand}
				detected={detected}
				pending={update.isPending}
				onSave={(setupCommand) => update.mutate({ setupCommand })}
			/>

			<FormError error={update.error ?? limits.error} />
		</div>
	);
}

function SetupCommandForm(props: {
	configured: string | null;
	detected: string | null;
	pending: boolean;
	onSave: (value: string | null) => void;
}) {
	const { configured, detected, pending, onSave } = props;
	const [draft, setDraft] = useState(configured ?? detected ?? "");
	const modeNote =
		configured === null
			? detected === null
				? "Auto-detecting from lockfile (none detected)."
				: `Using detected default: ${detected}`
			: configured === ""
				? "Disabled (empty). Runs start without a setup command."
				: "Using custom setup command.";

	return (
		<form
			onSubmit={onSubmit(() => onSave(draft.trim()))}
			className="flex flex-col gap-2 border-t pt-4"
		>
			<Field id="setup-command" label="Setup command">
				<div className="flex gap-2">
					<Input
						id="setup-command"
						value={draft}
						placeholder={detected ?? "e.g. pnpm install --frozen-lockfile"}
						onChange={(e) => setDraft(e.target.value)}
					/>
					<Button type="submit" disabled={pending}>
						Update command
					</Button>
				</div>
			</Field>
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
				<span>{modeNote}</span>
				<div className="flex gap-2">
					{configured !== null && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							disabled={pending}
							onClick={() => onSave(null)}
						>
							Use detected default
						</Button>
					)}
					{(configured === null ? detected !== null : configured !== "") && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							disabled={pending}
							onClick={() => {
								setDraft("");
								onSave("");
							}}
						>
							Clear
						</Button>
					)}
				</div>
			</div>
			<p className="text-xs text-muted-foreground">
				Runs in the worktree under the same sandbox and package limits before
				the first step. If it fails, the run is blocked with its output.
			</p>
		</form>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-3">
			<h2 className="font-heading text-lg font-semibold">{title}</h2>
			{children}
		</section>
	);
}

function RenameForm({ project }: { project: Project }) {
	return (
		<SingleFieldForm
			key={project.name}
			label="Project name"
			initial={project.name}
			action="Rename"
			submit={(name) =>
				unwrap(
					projectApi.$patch({
						param: { projectId: project.id },
						json: { name },
					}),
				)
			}
		/>
	);
}

function RepoItem({
	projectId,
	repo,
}: {
	projectId: ProjectId;
	repo: RepoRef;
}) {
	const key = repoKey(repo);
	const detach = useMutation({
		mutationFn: () =>
			unwrap(
				projectApi.repos[":key"].$delete({
					param: { projectId, key: encodeURIComponent(key) },
				}),
			),
	});
	return (
		<li className="flex flex-col gap-1">
			<div className="flex items-center gap-3">
				<span className="font-mono text-sm">{key}</span>
				<span className="text-sm text-muted-foreground">
					{repo.defaultBranch}
				</span>
				<Button
					variant="ghost"
					size="xs"
					aria-label={`Remove ${key}`}
					onClick={() => detach.mutate()}
				>
					Remove
				</Button>
			</div>
			<FormError error={detach.error} />
		</li>
	);
}

function AttachRepoForm({ projectId }: { projectId: ProjectId }) {
	const source = useRepoSource();
	const attach = useMutation({
		mutationFn: (repo: string) =>
			unwrap(projectApi.repos.$post({ param: { projectId }, json: { repo } })),
		onSuccess: () => source.setText(""),
	});
	const repo = source.found?.repo;
	return (
		<form
			onSubmit={onSubmit(() => {
				if (repo && !attach.isPending) attach.mutate(repoKey(repo));
			})}
			className="flex flex-col gap-2"
		>
			<RepoSourceField id="attach-repo" source={source} />
			<div>
				<Button type="submit" disabled={!repo || attach.isPending}>
					Attach repo
				</Button>
			</div>
			<FormError error={attach.error} />
		</form>
	);
}

function ContextItem({
	projectId,
	entry,
}: {
	projectId: ProjectId;
	entry: ContextEntry;
}) {
	const [editing, setEditing] = useState(false);
	if (editing) {
		return (
			<li className="rounded-lg border p-3">
				<ContextForm
					projectId={projectId}
					entry={entry}
					labelPrefix={`Edit ${entry.title}`}
					action="Save"
					onDone={() => setEditing(false)}
				/>
			</li>
		);
	}
	return (
		<li className="flex items-start justify-between gap-3 rounded-lg border p-3">
			<div>
				<p className="font-medium">{entry.title}</p>
				<p className="whitespace-pre-wrap text-sm">{entry.body}</p>
			</div>
			<Button
				variant="ghost"
				size="xs"
				aria-label={`Edit ${entry.title}`}
				onClick={() => setEditing(true)}
			>
				Edit
			</Button>
		</li>
	);
}

function ContextForm(props: {
	projectId: ProjectId;
	entry?: ContextEntry;
	labelPrefix: string;
	action: string;
	onDone?: () => void;
}) {
	const { projectId, entry, labelPrefix, action, onDone } = props;
	const [title, setTitle] = useState(entry?.title ?? "");
	const [body, setBody] = useState(entry?.body ?? "");
	const save = useMutation({
		mutationFn: () =>
			entry
				? unwrap(
						projectApi.context[":contextId"].$put({
							param: { projectId, contextId: entry.id },
							json: { title, body },
						}),
					)
				: unwrap(
						projectApi.context.$post({
							param: { projectId },
							json: { title, body },
						}),
					),
		onSuccess: () => {
			if (onDone) return onDone();
			setTitle("");
			setBody("");
		},
	});
	const prefix = labelPrefix.toLowerCase().replace(/\W+/g, "-");
	return (
		<form
			onSubmit={onSubmit(() => save.mutate())}
			className="flex flex-col gap-2"
		>
			<Field id={`${prefix}-title`} label={`${labelPrefix} title`}>
				<Input
					id={`${prefix}-title`}
					value={title}
					onChange={(e) => setTitle(e.target.value)}
				/>
			</Field>
			<Field id={`${prefix}-body`} label={`${labelPrefix} body`}>
				<Textarea
					id={`${prefix}-body`}
					value={body}
					onChange={(e) => setBody(e.target.value)}
				/>
			</Field>
			<div className="flex gap-2">
				<Button type="submit" disabled={save.isPending}>
					{action}
				</Button>
				{onDone && (
					<Button type="button" variant="ghost" onClick={onDone}>
						Cancel
					</Button>
				)}
			</div>
			<FormError error={save.error} />
		</form>
	);
}

function SingleFieldForm(props: {
	label: string;
	action: string;
	initial?: string;
	submit: (value: string) => Promise<unknown>;
}) {
	const { label, action, initial = "", submit } = props;
	const [value, setValue] = useState(initial);
	const run = useMutation({
		mutationFn: () => submit(value),
		onSuccess: () => {
			if (!initial) setValue("");
		},
	});
	const id = label.toLowerCase().replace(/\W+/g, "-");
	return (
		<form
			onSubmit={onSubmit(() => run.mutate())}
			className="flex flex-col gap-2"
		>
			<Field id={id} label={label}>
				<div className="flex gap-2">
					<Input
						id={id}
						value={value}
						onChange={(e) => setValue(e.target.value)}
					/>
					<Button type="submit" disabled={run.isPending}>
						{action}
					</Button>
				</div>
			</Field>
			<FormError error={run.error} />
		</form>
	);
}

function onSubmit(action: () => void) {
	return (event: FormEvent) => {
		event.preventDefault();
		action();
	};
}
