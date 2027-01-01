import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Run } from "../apps/server/src/api.ts";
import { stubGateFile } from "../apps/server/src/modules/runs/stub.ts";
import { git, initRepo } from "../apps/server/test/git.ts";
import { allowEdits, expect, test } from "./fixtures.ts";

const folders: string[] = [];
test.afterEach(() => {
	for (const dir of folders.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A temp folder outside any Git repo, removed after the test. */
function tempFolder(): string {
	const dir = mkdtempSync(join(tmpdir(), "honey-potter-e2e-folder-"));
	folders.push(dir);
	return dir;
}

function newProjectDialog(page: Page) {
	return page.getByRole("dialog", { name: "New project" });
}

test("a project with two repos and context survives a server restart", async ({
	page,
	app,
}) => {
	const streamStatus = page.getByRole("status", { name: "Event stream" });
	await page.goto("/projects");
	await expect(page).toHaveTitle("Honey Potter");
	await expect(
		page.getByRole("complementary", { name: "Navigation" }),
	).toContainText("Honey Potter");
	await expect(streamStatus).toHaveText("Live");

	await page.getByRole("button", { name: "New project" }).click();
	const dialog = newProjectDialog(page);
	await expect(
		dialog.getByRole("button", { name: "Browse" }),
		"plain browser mode hides the native folder picker button",
	).toBeHidden();
	const create = dialog.getByRole("button", { name: "Create project" });
	await dialog.getByLabel("GitHub repo or folder path").fill("acme");
	await expect(
		dialog.getByRole("alert"),
		"a source that names nothing shows the field's message, not a generic one",
	).toHaveText("use owner/name, a GitHub URL, or an absolute folder path");
	await expect(create).toBeDisabled();
	await dialog
		.getByLabel("GitHub repo or folder path")
		.fill("https://github.com/acme/api");
	await expect(dialog.getByText("Checking…")).toBeVisible();
	const preview = dialog.getByRole("region", { name: "Repo preview" });
	await expect(preview).toContainText("acme/api");
	await expect(preview).toContainText("main");
	await expect(
		dialog.getByLabel("Project name"),
		"the name starts as the repo's name in title case",
	).toHaveValue("Api");
	await dialog.getByLabel("Project name").fill("Checkout");
	await dialog.getByLabel("Project name").press("Enter");
	await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
	await expect(
		dialog,
		"the URL changes before the page does, and the closing dialog has a field with the same label",
	).toBeHidden();

	const attachField = page.getByLabel("GitHub repo or folder path");
	const attach = page.getByRole("button", { name: "Attach repo" });
	await attachField.fill("acme/api/extra");
	await expect(
		page.getByRole("alert"),
		"a malformed repo to attach shows the field's message",
	).toHaveText("use owner/name, a GitHub URL, or an absolute folder path");
	await attachField.fill("acme/missing");
	await expect(
		page.getByRole("alert"),
		"an unreadable repo is named in the UI",
	).toContainText("acme/missing");
	await expect(attach).toBeDisabled();
	await attachField.fill("acme/web");
	await expect(
		page.getByRole("region", { name: "Repo preview" }),
	).toContainText("trunk");
	await attach.click();
	await expect(attachField, "the field clears after attaching").toHaveValue("");

	await page.getByLabel("Context title").fill("Conventions");
	await page.getByLabel("Context body").fill("Use npm.");
	await page.getByRole("button", { name: "Add context" }).click();
	await page
		.getByRole("button", { name: "Edit Conventions", exact: true })
		.click();
	await page.getByLabel("Edit Conventions body").fill("Use pnpm.");
	await page.getByRole("button", { name: "Save" }).click();

	const repos = page.getByRole("list", { name: "Repos" }).getByRole("listitem");
	const context = page
		.getByRole("list", { name: "Context" })
		.getByRole("listitem");
	const expectProject = async () => {
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"Checkout",
		);
		await expect(repos).toHaveText([/acme\/api.*main/, /acme\/web.*trunk/]);
		await expect(context).toHaveText([/Conventions.*Use pnpm\./]);
	};
	await expectProject();

	const before = app.pid;
	await app.restart();
	expect(app.pid, "a new server process").not.toBe(before);
	expect(
		() => process.kill(before, 0),
		"the first server process is gone",
	).toThrow();
	await page.reload();
	await expect(streamStatus).toHaveText("Live");

	await expectProject();
	await page
		.getByRole("navigation", { name: "Sections" })
		.getByRole("link", { name: "Projects" })
		.click();
	await expect(
		page.getByRole("list", { name: "Projects" }).getByRole("listitem"),
	).toHaveText([/Checkout.*acme\/api, acme\/web/]);
});

test("a project made from a folder on the server's disk shows its path and uncommitted changes, and the folder can be removed", async ({
	page,
}) => {
	const folder = join(tempFolder(), "ledger-service");
	await initRepo(folder, "trunk");
	await writeFile(join(folder, "README.md"), "# ledger-service\nhalf-done\n");
	const path = realpathSync(folder);
	await page.goto("/projects");

	await page.getByRole("button", { name: "New project" }).click();
	const dialog = newProjectDialog(page);
	await dialog.getByLabel("GitHub repo or folder path").fill(folder);
	const preview = dialog.getByRole("region", { name: "Repo preview" });
	await expect(preview).toContainText(path);
	await expect(preview).toContainText("trunk");
	await expect(preview).toContainText(
		"1 uncommitted change. Runs start from the last commit on trunk, so bots won't see them.",
	);
	await expect(dialog.getByLabel("Project name")).toHaveValue("Ledger Service");
	await dialog.getByRole("button", { name: "Create project" }).click();
	await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
	const projectPath = new URL(page.url()).pathname;

	const repos = page.getByRole("list", { name: "Repos" }).getByRole("listitem");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Ledger Service",
	);
	await expect(repos).toHaveCount(1);
	await expect(repos.first()).toContainText(path);
	await expect(repos.first()).toContainText("trunk");

	await page
		.getByRole("navigation", { name: "Sections" })
		.getByRole("link", { name: "Projects" })
		.click();
	await expect(
		page.getByRole("list", { name: "Projects" }).getByRole("listitem"),
	).toHaveText([new RegExp(`Ledger Service.*${path}`)]);
	await page.getByRole("button", { name: "New project" }).click();
	mkdirSync(join(folder, "src"));
	await newProjectDialog(page)
		.getByLabel("GitHub repo or folder path")
		.fill(join(folder, "src"));
	await expect(
		newProjectDialog(page).getByRole("region", { name: "Repo preview" }),
		"a subfolder names the repo a project already has",
	).toContainText("Ledger Service already uses this repo.");
	await newProjectDialog(page)
		.getByRole("link", { name: "Ledger Service" })
		.click();
	await expect(page).toHaveURL(projectPath);
	await expect(newProjectDialog(page)).toBeHidden();

	await page.getByLabel("GitHub repo or folder path").fill("acme/api");
	await expect(
		page.getByRole("region", { name: "Repo preview" }),
	).toContainText("acme/api");
	await page.getByRole("button", { name: "Attach repo" }).click();
	await expect(repos).toHaveCount(2);
	await page.getByRole("button", { name: `Remove ${path}` }).click();
	await expect(
		repos,
		"the folder's path reached the server as one key",
	).toHaveText([/acme\/api.*main/]);
});

test("a folder outside any Git repo says what to do and creates nothing", async ({
	page,
}) => {
	const folder = tempFolder();
	await page.goto("/projects");
	await page.getByRole("button", { name: "New project" }).click();
	const dialog = newProjectDialog(page);
	await dialog.getByLabel("GitHub repo or folder path").fill(folder);

	await expect(dialog.getByRole("alert")).toHaveText(
		`${folder} isn't a Git repository. Run git init and commit, then add it.`,
	);
	await expect(
		dialog.getByRole("button", { name: "Create project" }),
	).toBeDisabled();
	await dialog.getByLabel("GitHub repo or folder path").press("Enter");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(page.getByText("No projects yet.")).toBeVisible();
});

test("project settings show folder limits, allowed registries, package toggles, and setup command", async ({
	page,
	app,
}) => {
	const folder = join(tempFolder(), "pkg-ui-repo");
	await initRepo(folder, "main");
	await writeFile(
		join(folder, ".npmrc"),
		"registry=https://registry.npmjs.org/\n@acme:registry=https://npm.pkg.github.com/\n",
	);
	await writeFile(join(folder, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

	await page.goto("/projects");
	await page.getByRole("button", { name: "New project" }).click();
	const dialog = newProjectDialog(page);
	await dialog.getByLabel("GitHub repo or folder path").fill(folder);
	await dialog.getByRole("button", { name: "Create project" }).click();
	await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);

	const registries = page
		.getByRole("list", { name: "Allowed registries" })
		.getByRole("listitem");
	await expect(registries).toHaveText([
		"registry.npmjs.org",
		"npm.pkg.github.com",
	]);

	const installSwitch = page.getByRole("switch", {
		name: "Runs can install packages",
	});
	await expect(installSwitch).toBeChecked();
	const scriptsSwitch = page.getByRole("switch", {
		name: "Allow npm install scripts",
	});
	await expect(scriptsSwitch).not.toBeChecked();

	const setupInput = page.getByLabel("Setup command");
	await expect(setupInput).toHaveValue("pnpm install --frozen-lockfile");

	await installSwitch.click();
	await expect(installSwitch).not.toBeChecked();
	await scriptsSwitch.click();
	await expect(scriptsSwitch).toBeChecked();

	await setupInput.fill("pnpm install --prefer-offline");
	await page.getByRole("button", { name: "Update command" }).click();
	await expect(page.getByText("Using custom setup command.")).toBeVisible();

	await app.restart();
	await page.reload();
	await expect(installSwitch).not.toBeChecked();
	await expect(scriptsSwitch).toBeChecked();
	await expect(setupInput).toHaveValue("pnpm install --prefer-offline");

	await page.getByRole("button", { name: "Clear" }).click();
	await expect(
		page.getByText("Disabled (empty). Runs start without a setup command."),
	).toBeVisible();
	await page.getByRole("button", { name: "Use detected default" }).click();
	await expect(
		page.getByText("Using detected default: pnpm install --frozen-lockfile"),
	).toBeVisible();
});

test("creating a project in a new folder initializes a Git repo, remembers the parent, validates fields, and supports runs", async ({
	page,
	request,
	app,
}) => {
	const parent = tempFolder();
	const realParent = realpathSync(parent);

	await page.goto("/projects");
	await page.getByRole("button", { name: "New project" }).click();
	const dialog = newProjectDialog(page);
	await dialog.getByRole("tab", { name: "Create new folder" }).click();
	await expect(
		dialog.getByRole("button", { name: "Browse" }),
		"plain browser mode hides the Browse button on the parent field",
	).toBeHidden();

	const nameInput = dialog.getByLabel("Project name");
	const parentInput = dialog.getByLabel("Parent folder");
	const folderInput = dialog.getByLabel("Folder name");
	const submit = dialog.getByRole("button", { name: "Create project" });

	await nameInput.fill("Billing Service");
	await expect(
		folderInput,
		"folder name is suggested from the project name",
	).toHaveValue("billing-service");
	await parentInput.fill(parent);
	await expect(
		dialog.getByRole("region", { name: "New folder preview" }),
	).toContainText(`${parent}/billing-service`);
	expect(
		existsSync(join(parent, "billing-service")),
		"typing never creates the folder on disk",
	).toBe(false);

	// Invalid folder name surfaces an error on the Folder name field.
	await folderInput.fill("../escape");
	await submit.click();
	await expect(folderInput).toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByRole("alert")).toContainText("path separators");

	// Missing parent directory surfaces an error on the Parent folder field.
	await folderInput.fill("billing-api");
	await parentInput.fill(join(parent, "does-not-exist"));
	await submit.click();
	await expect(parentInput).toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByRole("alert")).toContainText("There's no folder at");

	// Valid parent + edited folder name creates the folder, git repo, and project.
	await parentInput.fill(parent);
	await expect(
		dialog.getByRole("region", { name: "New folder preview" }),
	).toContainText(`${parent}/billing-api`);
	await submit.click();

	await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
	const projectId = new URL(page.url()).pathname.split("/").at(-1);
	if (!projectId) throw new Error("expected projectId in URL");
	const createdPath = join(realParent, "billing-api");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Billing Service",
	);
	const repos = page.getByRole("list", { name: "Repos" }).getByRole("listitem");
	await expect(repos).toHaveCount(1);
	await expect(repos.first()).toContainText(createdPath);
	await expect(repos.first()).toContainText("main");
	expect(await git(createdPath, "symbolic-ref", "--short", "HEAD")).toBe(
		"main",
	);

	// Verify a run and worktree succeed on the freshly created project.
	const botRes = await request.post("/api/bots", {
		data: {
			name: "Scout",
			profile: { systemPrompt: "", skills: [], mcpServers: {} },
		},
	});
	expect(botRes.status()).toBe(201);
	const { bot } = (await botRes.json()) as { bot: { id: string } };
	await allowEdits(request, bot.id);
	const runRes = await request.post("/api/runs", {
		data: {
			projectId,
			botId: bot.id,
			repo: createdPath,
			brief: "first edit in new folder",
		},
	});
	expect(runRes.status()).toBe(201);
	const { run: started } = (await runRes.json()) as { run: Run };
	await expect
		.poll(() => existsSync(stubGateFile(app.gateDir, started.id)))
		.toBe(true);
	await rm(stubGateFile(app.gateDir, started.id));
	await expect
		.poll(async () => {
			const res = await request.get(`/api/runs/${started.id}`);
			const body = (await res.json()) as { run: Run };
			return body.run.state.kind;
		})
		.toBe("succeeded");
	expect(await git(started.worktree, "show", "HEAD:README.md")).toBe(
		"first edit in new folder",
	);

	// Reopening the dialog remembers the last parent used and rejects reusing the existing folder.
	await page
		.getByRole("navigation", { name: "Sections" })
		.getByRole("link", { name: "Projects" })
		.click();
	await page.getByRole("button", { name: "New project" }).click();
	const secondDialog = newProjectDialog(page);
	await secondDialog.getByRole("tab", { name: "Create new folder" }).click();
	await expect(secondDialog.getByLabel("Parent folder")).toHaveValue(
		realParent,
	);
	await secondDialog.getByLabel("Project name").fill("Duplicate");
	await secondDialog.getByLabel("Folder name").fill("billing-api");
	await secondDialog.getByRole("button", { name: "Create project" }).click();
	await expect(secondDialog.getByLabel("Folder name")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	await expect(secondDialog.getByRole("alert")).toContainText("already exists");
});
