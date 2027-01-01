import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hc } from "hono/client";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AppType } from "../src/app.ts";
import { createGitHub } from "../src/modules/projects/github.ts";
import { createLocalRepos } from "../src/modules/projects/local.ts";
import { createProjects } from "../src/modules/projects/store.ts";
import { git } from "./git.ts";
import { startGitHubStub } from "./github-stub.ts";
import {
	allowEdits,
	errorOf,
	headSeq,
	startFresh,
	tempDbPath,
} from "./support.ts";

function tempFolder(...names: string[]): string {
	return join(dirname(tempDbPath()), ...names);
}

function stubGitIdentity(identity?: { name: string; email: string }): string {
	const configPath = tempFolder("gitconfig");
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(
		configPath,
		identity
			? `[user]\n\tname = ${identity.name}\n\temail = ${identity.email}\n`
			: "",
	);
	vi.stubEnv("GIT_CONFIG_GLOBAL", configPath);
	vi.stubEnv("XDG_CONFIG_HOME", tempFolder("xdg-empty"));
	for (const key of [
		"GIT_AUTHOR_NAME",
		"GIT_AUTHOR_EMAIL",
		"GIT_COMMITTER_NAME",
		"GIT_COMMITTER_EMAIL",
		"EMAIL",
	]) {
		vi.stubEnv(key, undefined);
	}
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	return configPath;
}

async function serve(dbPath = tempDbPath()) {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const server = await startFresh(dbPath, { github: github.config });
	return { github, server, dbPath, api: hc<AppType>(server.url.href).api };
}

test("creating a project in a new folder initializes a Git repo on main with the user's identity and remembers the parent", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const dbPath = tempDbPath();
	const first = await serve(dbPath);
	const parent = tempFolder("projects");
	mkdirSync(parent, { recursive: true });
	const realParent = realpathSync(parent);

	const created = await first.api.projects.$post({
		json: {
			name: "Billing Service",
			newFolder: { parent, name: "billing-service" },
		},
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) throw new Error("expected 201");
	const { project } = await created.json();
	const target = join(realParent, "billing-service");
	expect(project.name).toBe("Billing Service");
	expect(project.repos).toEqual([
		{
			kind: "local",
			path: target,
			name: "billing-service",
			defaultBranch: "main",
			origin: { kind: "none" },
		},
	]);
	expect(first.github.requests, "creating a folder never calls GitHub").toEqual(
		[],
	);

	expect(readdirSync(target)).toEqual([".git"]);
	expect(await git(target, "symbolic-ref", "--short", "HEAD")).toBe("main");
	expect(await git(target, "rev-list", "--count", "HEAD")).toBe("1");
	expect(await git(target, "log", "-1", "--format=%an <%ae>")).toBe(
		"Ada Lovelace <ada@example.invalid>",
	);
	expect(await git(target, "remote")).toBe("");

	const settingsBefore = await first.api.settings.$get();
	expect(settingsBefore.status).toBe(200);
	expect(await settingsBefore.json()).toEqual({
		settings: { lastProjectParent: realParent },
	});

	// Saving defaultModel preserves lastProjectParent and both survive restart.
	const saved = await first.api.settings.$put({
		json: { defaultModel: "sonnet" },
	});
	expect(saved.status).toBe(200);
	expect(await saved.json()).toEqual({
		settings: { defaultModel: "sonnet", lastProjectParent: realParent },
	});

	await first.server.stop();
	const second = await serve(dbPath);
	const settingsAfter = await second.api.settings.$get();
	expect(await settingsAfter.json()).toEqual({
		settings: { defaultModel: "sonnet", lastProjectParent: realParent },
	});
});

test("creating a new folder supports a leading ~ in the parent path", async () => {
	const home = tempFolder("home");
	mkdirSync(join(home, "code"), { recursive: true });
	vi.stubEnv("HOME", home);
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const { api } = await serve();

	const created = await api.projects.$post({
		json: {
			name: "Starter",
			newFolder: { parent: "~/code", name: "starter" },
		},
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) throw new Error("expected 201");
	const { project } = await created.json();
	expect(project.repos).toEqual([
		{
			kind: "local",
			path: realpathSync(join(home, "code", "starter")),
			name: "starter",
			defaultBranch: "main",
			origin: { kind: "none" },
		},
	]);
});

test("a run and worktree succeed against a freshly created project folder", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const { api, server } = await serve();
	const parent = tempFolder("workspace-root");
	mkdirSync(parent, { recursive: true });

	const projectRes = await api.projects.$post({
		json: {
			name: "Fresh App",
			newFolder: { parent, name: "fresh-app" },
		},
	});
	expect(projectRes.status).toBe(201);
	if (projectRes.status !== 201) throw new Error("expected 201");
	const { project } = await projectRes.json();
	const repo = project.repos[0];
	if (repo.kind !== "local") throw new Error("expected local repo");
	const seedHead = await git(repo.path, "rev-parse", "HEAD");

	const botRes = await api.bots.$post({
		json: {
			name: "Scout",
			profile: { systemPrompt: "", skills: [], mcpServers: {} },
		},
	});
	expect(botRes.status).toBe(201);
	if (botRes.status !== 201) throw new Error("expected 201");
	const { bot } = await botRes.json();
	await allowEdits(server.url, bot.id);

	const runRes = await api.runs.$post({
		json: {
			projectId: project.id,
			botId: bot.id,
			repo: repo.path,
			brief: "bootstrap readme",
		},
	});
	expect(runRes.status).toBe(201);
	if (runRes.status !== 201) throw new Error("expected 201");
	const started = (await runRes.json()).run;

	const settled = await vi.waitFor(
		async () => {
			const res = await api.runs[":runId"].$get({
				param: { runId: started.id },
			});
			if (res.status !== 200) throw new Error(`answered ${res.status}`);
			const current = (await res.json()).run;
			if (current.state.kind === "running") throw new Error("still running");
			return current;
		},
		{ timeout: 10_000, interval: 20 },
	);

	expect(settled.state.kind).toBe("succeeded");
	expect(await git(settled.worktree, "rev-parse", "HEAD^")).toBe(seedHead);
	expect(await git(settled.worktree, "show", "HEAD:README.md")).toBe(
		"bootstrap readme",
	);
	expect(await git(repo.path, "rev-parse", "HEAD")).toBe(seedHead);
	expect(await git(repo.path, "status", "--porcelain")).toBe("");
}, 20_000);

test.each<[string, Record<string, unknown>, string]>([
	[
		"empty folder name",
		{ name: "App", newFolder: { parent: "/tmp", name: "" } },
		"newFolder.name",
	],
	[
		"whitespace folder name",
		{ name: "App", newFolder: { parent: "/tmp", name: "   " } },
		"newFolder.name",
	],
	[
		"folder name with forward slash",
		{ name: "App", newFolder: { parent: "/tmp", name: "nested/dir" } },
		"newFolder.name",
	],
	[
		"folder name with backslash",
		{ name: "App", newFolder: { parent: "/tmp", name: "nested\\dir" } },
		"newFolder.name",
	],
	[
		"folder name dot",
		{ name: "App", newFolder: { parent: "/tmp", name: "." } },
		"newFolder.name",
	],
	[
		"folder name dot-dot",
		{ name: "App", newFolder: { parent: "/tmp", name: ".." } },
		"newFolder.name",
	],
	[
		"empty parent path",
		{ name: "App", newFolder: { parent: "", name: "app" } },
		"newFolder.parent",
	],
	[
		"relative parent path",
		{ name: "App", newFolder: { parent: "relative/parent", name: "app" } },
		"newFolder.parent",
	],
	[
		"empty project name",
		{ name: "  ", newFolder: { parent: "/tmp", name: "app" } },
		"name",
	],
	[
		"both repos and newFolder",
		{
			name: "App",
			repos: ["acme/api"],
			newFolder: { parent: "/tmp", name: "app" },
		},
		"",
	],
])(
	"rejects %s as 400 invalid_request on the right field",
	async (_, body, expectedPath) => {
		const { server, api } = await serve();
		const before = await headSeq(server.url);

		const res = await fetch(new URL("/api/projects", server.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(res.status).toBe(400);
		expect(await errorOf(res)).toMatchObject({
			code: "invalid_request",
			issues: expect.arrayContaining([
				expect.objectContaining({ path: expectedPath }),
			]),
		});
		expect(await (await api.projects.$get()).json()).toEqual({ projects: [] });
		expect(await headSeq(server.url)).toBe(before);
	},
);

test("rejects a missing parent directory on newFolder.parent and creates nothing", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const { server, api } = await serve();
	const missingParent = tempFolder("does-not-exist", "nested");
	const before = await headSeq(server.url);

	const res = await api.projects.$post({
		json: {
			name: "App",
			newFolder: { parent: missingParent, name: "app" },
		},
	});
	expect(res.status).toBe(422);
	expect(await errorOf(res)).toMatchObject({
		code: "folder_unavailable",
		issues: [expect.objectContaining({ path: "newFolder.parent" })],
	});
	expect(existsSync(missingParent)).toBe(false);
	expect(await headSeq(server.url)).toBe(before);
});

test("rejects a non-directory parent on newFolder.parent and leaves the file untouched", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const { api } = await serve();
	const fileParent = tempFolder("not-a-dir");
	mkdirSync(dirname(fileParent), { recursive: true });
	writeFileSync(fileParent, "keep me");

	const res = await api.projects.$post({
		json: {
			name: "App",
			newFolder: { parent: fileParent, name: "app" },
		},
	});
	expect(res.status).toBe(422);
	expect(await errorOf(res)).toMatchObject({
		code: "folder_unavailable",
		issues: [expect.objectContaining({ path: "newFolder.parent" })],
	});
	expect(readFileSync(fileParent, "utf8")).toBe("keep me");
});

test("rejects an existing target directory or file on newFolder.name without overwriting or removing it", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const { api } = await serve();
	const parent = tempFolder("parent");
	const existingDir = join(parent, "already-dir");
	mkdirSync(existingDir, { recursive: true });
	writeFileSync(join(existingDir, "important.txt"), "do not touch");
	const existingFile = join(parent, "already-file");
	writeFileSync(existingFile, "existing content");

	const dirRes = await api.projects.$post({
		json: {
			name: "Dir App",
			newFolder: { parent, name: "already-dir" },
		},
	});
	expect(dirRes.status).toBe(409);
	expect(await errorOf(dirRes)).toMatchObject({
		code: "conflict",
		issues: [expect.objectContaining({ path: "newFolder.name" })],
	});
	expect(readFileSync(join(existingDir, "important.txt"), "utf8")).toBe(
		"do not touch",
	);
	expect(existsSync(join(existingDir, ".git"))).toBe(false);

	const fileRes = await api.projects.$post({
		json: {
			name: "File App",
			newFolder: { parent, name: "already-file" },
		},
	});
	expect(fileRes.status).toBe(409);
	expect(await errorOf(fileRes)).toMatchObject({
		code: "conflict",
		issues: [expect.objectContaining({ path: "newFolder.name" })],
	});
	expect(readFileSync(existingFile, "utf8")).toBe("existing content");
	expect(await (await api.projects.$get()).json()).toEqual({ projects: [] });
});

test("rejects when no Git identity is configured, cleans up the created folder, and does not change git config", async () => {
	const configPath = stubGitIdentity();
	const { server, api } = await serve();
	const parent = tempFolder("no-identity-parent");
	mkdirSync(parent, { recursive: true });
	const target = join(parent, "orphan");
	const before = await headSeq(server.url);

	const res = await api.projects.$post({
		json: {
			name: "Orphan",
			newFolder: { parent, name: "orphan" },
		},
	});
	expect(res.status).toBe(422);
	const error = await errorOf(res);
	expect(error.code).toBe("folder_unavailable");
	expect(error.message).toContain("user.name");
	expect(error.message).toContain("user.email");
	expect(existsSync(target), "the created folder was cleaned up").toBe(false);
	expect(existsSync(parent), "the parent folder stays intact").toBe(true);
	expect(readFileSync(configPath, "utf8"), "git config was not modified").toBe(
		"",
	);
	expect(await headSeq(server.url)).toBe(before);
	const settings = await (await api.settings.$get()).json();
	expect(settings).toEqual({ settings: {} });
});

test("cleanup removes a created folder when DB commit fails, and leaves it intact if unexpected files appeared", async () => {
	stubGitIdentity({ name: "Ada Lovelace", email: "ada@example.invalid" });
	const parent = tempFolder("cleanup-parent");
	mkdirSync(parent, { recursive: true });
	const local = createLocalRepos({
		serverUrl: new URL("http://127.0.0.1:9/"),
	});

	// 1. If a later DB write fails, the newly created folder holding only .git is removed.
	const failingDb = {
		read: {} as never,
		commit() {
			throw new Error("disk full");
		},
		follow: () => {
			throw new Error("unused");
		},
		onCommit: () => () => {},
		close: () => {},
	};
	const store = createProjects({
		db: failingDb,
		github: createGitHub({
			apiUrl: new URL("http://127.0.0.1:9/"),
			serverUrl: new URL("http://127.0.0.1:9/"),
			token: "unused",
		}),
		local,
	});
	await expect(
		store.create({
			kind: "new_folder",
			name: "Rolled Back",
			newFolder: { parent, name: "rolled-back" },
		}),
	).rejects.toThrow("disk full");
	expect(existsSync(join(parent, "rolled-back"))).toBe(false);
	expect(existsSync(parent)).toBe(true);

	// 2. If something outside the request wrote a file into the created folder, cleanup leaves everything alone.
	const created = await local.create({ parent, name: "kept-if-dirty" });
	writeFileSync(join(created.repo.path, "user-file.txt"), "precious");
	await created.cleanup();
	expect(existsSync(created.repo.path)).toBe(true);
	expect(readFileSync(join(created.repo.path, "user-file.txt"), "utf8")).toBe(
		"precious",
	);
	expect(existsSync(join(created.repo.path, ".git"))).toBe(true);
});
