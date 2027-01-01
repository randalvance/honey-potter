import {
	BranchRef,
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Icon,
	Input,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@primepaw/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Field } from "@/components/field";
import { ApiRequestError, client, unwrap } from "@/lib/api";
import { isDesktop, pickDesktopFolder } from "@/lib/desktop";
import { settingsQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";
import {
	browseRepoFolder,
	type RepoSourceBrowseOptions,
	RepoSourceField,
	useRepoSource,
} from "@/projects/repo-source-field";
import { repoKey } from "@/projects/repos";

export type NewProjectMode = "existing" | "new_folder";

export interface ProjectFormErrors {
	readonly name?: string;
	readonly parent?: string;
	readonly folderName?: string;
	readonly form?: string;
}

export function suggestFolderName(projectName: string): string {
	const slug = projectName
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	if (slug === "." || slug === "..") return "";
	return slug;
}

export function joinFolderPath(
	parent: string,
	folderName: string,
): string | null {
	const base = parent.trim();
	const child = folderName.trim();
	if (base === "" || child === "") return null;
	if (base === "/") return `/${child}`;
	return `${base.replace(/\/+$/, "")}/${child}`;
}

export function extractProjectFormErrors(
	error: Error | null,
): ProjectFormErrors {
	if (!error) return {};
	if (
		error instanceof ApiRequestError &&
		"issues" in error.error &&
		error.error.issues !== undefined &&
		error.error.issues.length > 0
	) {
		let name: string | undefined;
		let parent: string | undefined;
		let folderName: string | undefined;
		const unmapped: string[] = [];
		for (const issue of error.error.issues) {
			if (issue.path === "name") {
				name ??= issue.message;
			} else if (issue.path === "newFolder.parent") {
				parent ??= issue.message;
			} else if (issue.path === "newFolder.name") {
				folderName ??= issue.message;
			} else {
				unmapped.push(issue.message);
			}
		}
		if (
			name !== undefined ||
			parent !== undefined ||
			folderName !== undefined ||
			unmapped.length > 0
		) {
			return {
				...(name === undefined ? {} : { name }),
				...(parent === undefined ? {} : { parent }),
				...(folderName === undefined ? {} : { folderName }),
				...(unmapped.length === 0 ? {} : { form: unmapped.join(". ") }),
			};
		}
	}
	return { form: error.message };
}

type CreateProjectPayload =
	| { readonly name: string; readonly repos: [string] }
	| {
			readonly name: string;
			readonly newFolder: { readonly parent: string; readonly name: string };
	  };

export function NewProjectDialog({
	onClose,
	browseOptions,
}: {
	onClose: () => void;
	browseOptions?: RepoSourceBrowseOptions;
}) {
	const navigate = useNavigate();
	const [mode, setMode] = useState<NewProjectMode>("existing");
	const source = useRepoSource(browseOptions);
	const settings = useQuery(settingsQueries.settings());
	const [typedExistingName, setTypedExistingName] = useState<string>();
	const [newProjectName, setNewProjectName] = useState("");
	const [typedParent, setTypedParent] = useState<string>();
	const [typedFolderName, setTypedFolderName] = useState<string>();
	const [browsingParent, setBrowsingParent] = useState(false);

	const repo = source.found?.repo;
	const existingName = typedExistingName ?? (repo ? titleCase(repo.name) : "");
	const parent = typedParent ?? settings.data?.lastProjectParent ?? "";
	const folderName = typedFolderName ?? suggestFolderName(newProjectName);
	const canBrowse = browseOptions?.canBrowse ?? isDesktop();
	const pickFolder = browseOptions?.pickFolder ?? pickDesktopFolder;

	const create = useMutation({
		mutationFn: (json: CreateProjectPayload) =>
			unwrap(client.api.projects.$post({ json })),
		onSuccess: ({ project }) => navigate(project.id),
	});

	const clearError = () => {
		if (create.error) create.reset();
	};

	const browseParent = async () => {
		if (!canBrowse || browsingParent) return;
		setBrowsingParent(true);
		try {
			await browseRepoFolder(pickFolder, (picked) => {
				setTypedParent(picked);
				clearError();
			});
		} finally {
			setBrowsingParent(false);
		}
	};

	const existingReady =
		repo !== undefined && existingName.trim() !== "" && !create.isPending;
	const newFolderReady =
		newProjectName.trim() !== "" &&
		parent.trim() !== "" &&
		folderName.trim() !== "" &&
		!create.isPending;
	const ready = mode === "existing" ? existingReady : newFolderReady;
	const newFolderErrors =
		mode === "new_folder" ? extractProjectFormErrors(create.error) : {};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="sm:max-w-lg">
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (!ready) return;
						if (mode === "existing" && repo !== undefined) {
							create.mutate({ name: existingName, repos: [repoKey(repo)] });
						} else if (mode === "new_folder") {
							create.mutate({
								name: newProjectName,
								newFolder: { parent, name: folderName },
							});
						}
					}}
					className="flex flex-col gap-4"
				>
					<DialogHeader>
						<DialogTitle>New project</DialogTitle>
						<DialogDescription>
							Connect an existing GitHub repo or folder, or create a new folder
							on the server's disk.
						</DialogDescription>
					</DialogHeader>
					<Tabs
						value={mode}
						onValueChange={(next) => {
							setMode(next as NewProjectMode);
							clearError();
						}}
					>
						<TabsList className="w-full" aria-label="Project source">
							<TabsTrigger value="existing">
								Existing repo or folder
							</TabsTrigger>
							<TabsTrigger value="new_folder">Create new folder</TabsTrigger>
						</TabsList>
						<TabsContent value="existing" className="flex flex-col gap-4 pt-2">
							<RepoSourceField id="new-project-repo" source={source} />
							{repo && (
								<Field id="new-project-name" label="Project name">
									<Input
										id="new-project-name"
										value={existingName}
										onChange={(e) => {
											setTypedExistingName(e.target.value);
											clearError();
										}}
									/>
								</Field>
							)}
							<FormError error={create.error} />
						</TabsContent>
						<TabsContent
							value="new_folder"
							className="flex flex-col gap-4 pt-2"
						>
							<NewFolderFields
								projectName={newProjectName}
								parent={parent}
								folderName={folderName}
								canBrowse={canBrowse}
								browsingParent={browsingParent}
								errors={newFolderErrors}
								onProjectNameChange={(next) => {
									setNewProjectName(next);
									clearError();
								}}
								onParentChange={(next) => {
									setTypedParent(next);
									clearError();
								}}
								onFolderNameChange={(next) => {
									setTypedFolderName(next);
									clearError();
								}}
								onBrowseParent={() => {
									void browseParent();
								}}
							/>
						</TabsContent>
					</Tabs>
					<DialogFooter>
						<Button type="submit" disabled={!ready}>
							Create project
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function NewFolderFields({
	projectName,
	parent,
	folderName,
	canBrowse,
	browsingParent,
	errors,
	onProjectNameChange,
	onParentChange,
	onFolderNameChange,
	onBrowseParent,
}: {
	projectName: string;
	parent: string;
	folderName: string;
	canBrowse: boolean;
	browsingParent: boolean;
	errors: ProjectFormErrors;
	onProjectNameChange: (value: string) => void;
	onParentChange: (value: string) => void;
	onFolderNameChange: (value: string) => void;
	onBrowseParent: () => void;
}) {
	const fullPath = joinFolderPath(parent, folderName);
	const parentInput = (
		<Input
			id="new-project-parent"
			value={parent}
			onChange={(e) => onParentChange(e.target.value)}
			placeholder="/path/to/projects or ~/projects"
			className="font-mono"
			spellCheck={false}
			autoComplete="off"
			aria-invalid={errors.parent !== undefined || undefined}
		/>
	);
	return (
		<div className="flex flex-col gap-4">
			<Field id="new-project-name" label="Project name">
				<Input
					id="new-project-name"
					value={projectName}
					onChange={(e) => onProjectNameChange(e.target.value)}
					placeholder="Billing Service"
					aria-invalid={errors.name !== undefined || undefined}
				/>
				<FieldError message={errors.name} />
			</Field>
			<Field id="new-project-parent" label="Parent folder">
				{canBrowse ? (
					<div className="flex gap-2">
						{parentInput}
						<Button
							type="button"
							variant="outline"
							disabled={browsingParent}
							onClick={onBrowseParent}
						>
							Browse
						</Button>
					</div>
				) : (
					parentInput
				)}
				<FieldError message={errors.parent} />
			</Field>
			<Field id="new-project-folder" label="Folder name">
				<Input
					id="new-project-folder"
					value={folderName}
					onChange={(e) => onFolderNameChange(e.target.value)}
					placeholder="billing-service"
					className="font-mono"
					spellCheck={false}
					autoComplete="off"
					aria-invalid={errors.folderName !== undefined || undefined}
				/>
				<FieldError message={errors.folderName} />
			</Field>
			{fullPath !== null && (
				<section
					aria-label="New folder preview"
					className="flex flex-col gap-1.5 rounded-lg border p-3 text-sm"
				>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<span className="flex min-w-0 items-center gap-2">
							<Icon name="folder" className="shrink-0 text-muted-foreground" />
							<span className="truncate font-mono">{fullPath}</span>
						</span>
						<BranchRef name="main" />
					</div>
					<p className="text-muted-foreground">
						Creates this folder and initializes a Git repository on main.
					</p>
				</section>
			)}
			{errors.form !== undefined && (
				<FormError error={new Error(errors.form)} />
			)}
		</div>
	);
}

function FieldError({ message }: { message: string | undefined }) {
	if (message === undefined) return null;
	return (
		<p role="alert" className="text-sm text-destructive-foreground">
			{message}
		</p>
	);
}

function titleCase(name: string): string {
	return name
		.split(/[-_.\s]+/)
		.filter((word) => word !== "")
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}
