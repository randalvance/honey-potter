import {
	lstat,
	mkdir,
	readdir,
	realpath,
	rm,
	rmdir,
	stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { GitError, git } from "../../git.ts";
import { ApiError, type ApiIssue } from "../../http.ts";
import {
	type LocalOrigin,
	type LocalRepoRef,
	type NewFolderInput,
	parseOrigin,
} from "./model.ts";

export interface CreatedLocalRepo {
	readonly repo: LocalRepoRef;
	readonly parent: string;
	/** Removes only the folder this request created, and only if it holds nothing besides what this request put there. */
	cleanup(): Promise<void>;
}

export interface LocalRepos {
	/**
	 * Reads the Git repo that holds `path`, expanding a leading `~` to the server's home folder.
	 * A subfolder resolves to its repo's top level. Throws `folder_unavailable` with what to do when
	 * the path is missing, is not a folder, is not in a Git repo, has no commits, or has a detached HEAD.
	 * It only reads: it never writes to the folder or its repo.
	 */
	resolve(path: string): Promise<LocalRepoRef>;
	/**
	 * Creates one new folder directly under an existing parent directory, initializes a Git repository on
	 * branch `main`, and creates an empty initial commit using the user's configured Git identity.
	 * Never overwrites or reuses an existing target. Cleans up the created folder if initialization fails.
	 */
	create(input: NewFolderInput): Promise<CreatedLocalRepo>;
	/** How many changes `git status --porcelain` lists in the repo's folder, untracked files included. Only reads. */
	uncommitted(repo: LocalRepoRef): Promise<number>;
	/**
	 * What the `origin` remote of the repo at `path` names. It reads Git's config and nothing else: it runs
	 * no hook, contacts no remote, and never writes to the folder. Rejects with what to do when the folder
	 * or its repo cannot be read.
	 */
	origin(path: string): Promise<LocalOrigin>;
}

export function createLocalRepos(deps: {
	/** The GitHub host's clone root, as in `GitHubConfig`. */
	readonly serverUrl: URL;
}): LocalRepos {
	const origin = async (path: string): Promise<LocalOrigin> => {
		await stat(path).catch(() => {
			throw new Error(
				`Honey Potter can't read the folder ${path}. Put it back or detach it from its project, then sync.`,
			);
		});
		const remotes = await read(path, ["remote"]).catch((error: Error) => {
			throw new Error(
				`Honey Potter can't read the Git repository at ${path} (${error.message}). Fix what git reports, then sync.`,
			);
		});
		if (!remotes.split("\n").includes("origin")) return { kind: "none" };
		return parseOrigin(
			await read(path, ["remote", "get-url", "origin"]),
			deps.serverUrl,
		);
	};

	const resolveLocal = async (input: string): Promise<LocalRepoRef> => {
		const path = expandHome(input);
		const found = await stat(path).catch((error: unknown) => {
			throw unavailable(
				isCode(error, "ENOENT") || isCode(error, "ENOTDIR")
					? `There's no folder at ${path}. Check the path, then add it.`
					: `Honey Potter can't read ${path}. Give the server's user access to it, then add it.`,
			);
		});
		if (!found.isDirectory()) {
			throw unavailable(
				`${path} is a file, not a folder. Give the folder that holds the repo.`,
			);
		}
		const top = await read(path, ["rev-parse", "--show-toplevel"]).then(
			(shown) => realpath(shown),
			(error: Error) => {
				throw unavailable(
					/not a git repository/i.test(error.message)
						? `${path} isn't a Git repository. Run git init and commit, then add it.`
						: `Honey Potter can't read the Git repository at ${path} (${error.message}). Fix what git reports, then add it.`,
				);
			},
		);
		await read(top, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => {
			throw unavailable(`${top} has no commits yet. Commit once, then add it.`);
		});
		const branch = await read(top, [
			"symbolic-ref",
			"--quiet",
			"--short",
			"HEAD",
		]).catch(() => {
			throw unavailable(
				`${top} has a detached HEAD. Check out the branch that runs should start from, then add it.`,
			);
		});
		return {
			kind: "local",
			path: top,
			name: basename(top) || top,
			defaultBranch: branch,
			// A remote that cannot be read does not refuse the folder. The next issue sync reads it again and says why.
			...(await origin(top).then(
				(named) => ({ origin: named }),
				() => ({}),
			)),
		};
	};

	return {
		origin,
		resolve: resolveLocal,

		async create(input) {
			const parentPath = expandHome(input.parent);
			const parentStat = await stat(parentPath).catch((error: unknown) => {
				const message =
					isCode(error, "ENOENT") || isCode(error, "ENOTDIR")
						? `There's no folder at ${parentPath}. Choose an existing parent folder.`
						: `Honey Potter can't read ${parentPath}. Check its permissions and try again.`;
				throw unavailable(message, [{ path: "newFolder.parent", message }]);
			});
			if (!parentStat.isDirectory()) {
				const message = `${parentPath} is a file, not a folder. Choose an existing parent folder.`;
				throw unavailable(message, [{ path: "newFolder.parent", message }]);
			}
			const realParent = await realpath(parentPath);
			const targetPath = join(realParent, input.name);
			if (
				dirname(targetPath) !== realParent ||
				basename(targetPath) !== input.name
			) {
				throw new ApiError({
					code: "invalid_request",
					message: "invalid folder name",
					issues: [
						{
							path: "newFolder.name",
							message: "Folder name must name a single folder.",
						},
					],
				});
			}

			try {
				await mkdir(targetPath);
			} catch (error) {
				if (isCode(error, "EEXIST")) {
					const message = `${targetPath} already exists. Choose a different folder name.`;
					throw new ApiError({
						code: "conflict",
						message,
						issues: [{ path: "newFolder.name", message }],
					});
				}
				if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) {
					const message = `There's no folder at ${realParent}. Choose an existing parent folder.`;
					throw unavailable(message, [{ path: "newFolder.parent", message }]);
				}
				const message = `Honey Potter can't create a folder in ${realParent}. Check its permissions and try again.`;
				throw unavailable(message, [{ path: "newFolder.parent", message }]);
			}

			let createdGitDir = false;
			const cleanup = () => removeIfOnlyCreated(targetPath, createdGitDir);

			try {
				createdGitDir = true;
				await git(targetPath, ["init", "--quiet", "--initial-branch=main"]);
				await git(
					targetPath,
					["commit", "--quiet", "--allow-empty", "--message", "Initial commit"],
					{
						config: {
							"user.useConfigOnly": "true",
							"commit.gpgsign": "false",
						},
					},
				);
				const repo = await resolveLocal(targetPath);
				return { repo, parent: realParent, cleanup };
			} catch (error) {
				await cleanup();
				if (error instanceof GitError && isMissingGitIdentity(error)) {
					throw unavailable(
						'Git needs your name and email before creating a repository. Set them with `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`, then try again.',
					);
				}
				if (error instanceof ApiError) throw error;
				throw unavailable(
					`Honey Potter couldn't initialize a Git repository at ${targetPath} (${error instanceof Error ? error.message : String(error)}).`,
				);
			}
		},

		async uncommitted(repo) {
			const status = await read(repo.path, ["status", "--porcelain"]);
			return status === "" ? 0 : status.split("\n").length;
		},
	};
}

function expandHome(input: string): string {
	return resolve(
		input === "~" || input.startsWith("~/")
			? join(homedir(), input.slice(1))
			: input,
	);
}

/**
 * Removes `targetPath` only when it is still a real directory holding nothing except the `.git`
 * directory that `git init` placed there (or nothing at all). Any unexpected file aborts cleanup.
 */
async function removeIfOnlyCreated(
	targetPath: string,
	createdGitDir: boolean,
): Promise<void> {
	try {
		const info = await lstat(targetPath);
		if (!info.isDirectory() || info.isSymbolicLink()) return;
		const entries = await readdir(targetPath, { withFileTypes: true });
		if (entries.length === 0) {
			await rmdir(targetPath);
			return;
		}
		if (
			createdGitDir &&
			entries.length === 1 &&
			entries[0]?.name === ".git" &&
			entries[0].isDirectory() &&
			!entries[0].isSymbolicLink()
		) {
			await rm(join(targetPath, ".git"), { recursive: true, force: true });
			await rmdir(targetPath);
		}
	} catch {
		// Cleanup is best-effort so the original creation error always reaches the caller.
	}
}

function isMissingGitIdentity(error: GitError): boolean {
	return /author identity unknown|committer identity unknown|please tell me who you are|no email was given|no name was given|empty ident name/i.test(
		`${error.message}\n${error.stderr}`,
	);
}

/** `GIT_OPTIONAL_LOCKS=0` stops even a read such as `git status` from refreshing the repo's index. */
function read(cwd: string, args: readonly string[]): Promise<string> {
	return git(cwd, args, { env: { GIT_OPTIONAL_LOCKS: "0" } });
}

function unavailable(message: string, issues?: readonly ApiIssue[]): ApiError {
	return new ApiError({
		code: "folder_unavailable",
		message,
		...(issues === undefined ? {} : { issues }),
	});
}

function isCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
