import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

async function openAgents(page: Page) {
	await page.goto("/bots");
	await expect(page.getByRole("status", { name: "Event stream" })).toHaveText(
		"Live",
	);
}

test("a bot with a system prompt, a skill, and a stdio server shows what was typed after a reload", async ({
	page,
}) => {
	await openAgents(page);
	await page.getByRole("link", { name: "New bot" }).click();
	await expect(page).toHaveURL(/\/bots\/new$/);
	await expect(page.getByText("Save the bot to add notes.")).toBeVisible();

	const prompt =
		"You implement one task in one git worktree.\nKeep commits small.";
	await page.getByLabel("Name", { exact: true }).fill("Scout");
	await page.getByLabel("Prompt").fill(prompt);
	await page.getByLabel("Skill to add").selectOption("tdd");
	await page.getByRole("button", { name: "Add skill" }).click();
	await page.getByRole("button", { name: "Add server" }).click();
	const server = page.getByRole("group", { name: "MCP server 1" });
	await server.getByLabel("Server name").fill("github");
	await server.getByLabel("Command").fill("npx");
	await server.getByRole("button", { name: "Add argument" }).click();
	await server.getByLabel("Argument 1", { exact: true }).fill("-y");
	await server.getByRole("button", { name: "Add argument" }).click();
	await server
		.getByLabel("Argument 2", { exact: true })
		.fill("@modelcontextprotocol/server-github");
	await server
		.getByRole("button", { name: "Add environment variable" })
		.click();
	await server.getByLabel("Environment variable 1 name").fill("GITHUB_TOKEN");
	await server.getByLabel("Environment variable 1 value").fill("ghp_example");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

	await page.reload();
	await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Scout");
	await expect(page.getByLabel("Prompt")).toHaveValue(prompt);
	await expect(
		page.getByRole("list", { name: "Skills" }).getByRole("listitem"),
	).toHaveText([/^skills\/tdd\s*Remove$/]);
	await expect(server.getByLabel("Server name")).toHaveValue("github");
	await expect(server.getByLabel("Type")).toHaveValue("stdio");
	await expect(server.getByLabel("Command")).toHaveValue("npx");
	await expect(server.getByLabel("Argument 1", { exact: true })).toHaveValue(
		"-y",
	);
	await expect(server.getByLabel("Argument 2", { exact: true })).toHaveValue(
		"@modelcontextprotocol/server-github",
	);
	await expect(server.getByLabel("Environment variable 1 name")).toHaveValue(
		"GITHUB_TOKEN",
	);
	await expect(server.getByLabel("Environment variable 1 value")).toHaveValue(
		"ghp_example",
	);
	await expect(page.getByRole("group", { name: /^MCP server/ })).toHaveCount(1);
	await expect(
		page.getByRole("list", { name: "Bots" }).getByRole("listitem"),
	).toContainText(["Scout"]);

	await page.getByLabel("Note name").fill("conventions");
	await page.getByLabel("Note body").fill("Use pnpm.");
	await page.getByRole("button", { name: "Add note" }).click();
	await page.reload();
	await expect(
		page.getByRole("list", { name: "Memory notes" }).getByRole("listitem"),
	).toHaveText([/memory\/scout\/conventions\.md.*written by you.*Use pnpm\./]);

	await page.getByRole("button", { name: "Delete bot" }).click();
	await expect(page).toHaveURL(/\/bots$/);
	await expect(page.getByText("No bots yet.")).toBeVisible();
});

test("saving a new system prompt keeps every MCP server entry exactly as stored", async ({
	page,
}) => {
	const profile = {
		systemPrompt: "Old prompt.",
		skills: [],
		mcpServers: {
			github: {
				type: "stdio",
				command: "npx",
				args: ["--label", "", " padded "],
				env: { NOTE: "line one\nline two", PADDED: "  spaced  " },
			},
			local: { command: "uvx", args: ["mcp-local"] },
			docs: {
				type: "http",
				url: "https://docs.example/mcp",
				headers: { Authorization: "  Bearer token  " },
			},
		},
	};
	const created = await page.request.post("/api/bots", {
		data: { name: "Scout", profile },
	});
	expect(created.status()).toBe(201);
	const { bot } = await created.json();

	await page.goto(`/bots/${bot.id}`);
	await page.getByLabel("Prompt").fill("New prompt.");
	const saved = page.waitForResponse(
		(response) =>
			response.request().method() === "PUT" &&
			response.url().endsWith(`/api/bots/${bot.id}`),
	);
	await page.getByRole("button", { name: "Save bot" }).click();
	expect((await saved).status()).toBe(200);

	const read = await page.request.get(`/api/bots/${bot.id}`);
	expect((await read.json()).bot.profile).toEqual({
		...profile,
		systemPrompt: "New prompt.",
	});
});

test("an http server with no url shows the server's message on its row and does not save", async ({
	page,
}) => {
	await openAgents(page);
	await page.getByRole("link", { name: "New bot" }).click();
	await page.getByLabel("Name", { exact: true }).fill("Scout");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

	await page.getByRole("button", { name: "Add server" }).click();
	const server = page.getByRole("group", { name: "MCP server 1" });
	await server.getByLabel("Server name").fill("linear");
	await server.getByLabel("Type").selectOption("http");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(server.getByRole("alert")).toHaveText(
		"mcpServers.linear.url is required for an http server.",
	);

	await page.reload();
	await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Scout");
	await expect(page.getByRole("group", { name: /^MCP server/ })).toHaveCount(0);
});

test("a second server named github shows a message on its row and does not save", async ({
	page,
}) => {
	await openAgents(page);
	await page.getByRole("link", { name: "New bot" }).click();
	await page.getByLabel("Name", { exact: true }).fill("Scout");
	await page.getByRole("button", { name: "Add server" }).click();
	const first = page.getByRole("group", { name: "MCP server 1" });
	await first.getByLabel("Server name").fill("github");
	await first.getByLabel("Command").fill("npx");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

	await page.getByRole("button", { name: "Add server" }).click();
	const second = page.getByRole("group", { name: "MCP server 2" });
	await second.getByLabel("Server name").fill("github");
	await second.getByLabel("Command").fill("uvx");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(second.getByRole("alert")).toHaveText(
		"mcpServers.github is already in this profile.",
	);
	await expect(first.getByRole("alert")).toHaveCount(0);

	await page.reload();
	await expect(page.getByRole("group", { name: /^MCP server/ })).toHaveCount(1);
	await expect(first.getByLabel("Server name")).toHaveValue("github");
	await expect(first.getByLabel("Command")).toHaveValue("npx");
});

test("a repeated environment variable shows a message on its row and does not save", async ({
	page,
}) => {
	await openAgents(page);
	await page.getByRole("link", { name: "New bot" }).click();
	await page.getByLabel("Name", { exact: true }).fill("Scout");
	await page.getByRole("button", { name: "Add server" }).click();
	const server = page.getByRole("group", { name: "MCP server 1" });
	await server.getByLabel("Server name").fill("github");
	await server.getByLabel("Command").fill("npx");
	const env = server.getByRole("list", { name: "Environment" });
	for (const value of ["first", "second"]) {
		await server
			.getByRole("button", { name: "Add environment variable" })
			.click();
		const row = env.getByRole("listitem").last();
		await row.getByLabel(/name$/).fill("TOKEN");
		await row.getByLabel(/value$/).fill(value);
	}
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(env.getByRole("listitem").nth(1).getByRole("alert")).toHaveText(
		"mcpServers.github.env.TOKEN is already in this server.",
	);
	await expect(
		env.getByRole("listitem").first().getByRole("alert"),
	).toHaveCount(0);
	await expect(page).toHaveURL(/\/bots\/new$/);
	const agents = await page.request.get("/api/bots");
	expect(await agents.json()).toEqual({ bots: [] });
});

test("the companion profile saves and shows on the companion card after a reload", async ({
	page,
}) => {
	await openAgents(page);
	await page.getByRole("link", { name: "Edit companion profile" }).click();
	await page.getByLabel("Prompt").fill("Pick a playbook for each task.");
	await page.getByLabel("Skill to add").selectOption("tdd");
	await page.getByRole("button", { name: "Add skill" }).click();
	await page.getByRole("button", { name: "Add server" }).click();
	const server = page.getByRole("group", { name: "MCP server 1" });
	await server.getByLabel("Server name").fill("docs");
	await server.getByLabel("Type").selectOption("http");
	await server.getByLabel("URL").fill("https://docs.example/mcp");
	await page.getByRole("button", { name: "Save companion" }).click();

	const card = page.getByRole("region", { name: "The companion" });
	await expect(card.getByRole("list", { name: "Companion skills" })).toHaveText(
		"skills/tdd",
	);
	await expect(
		card.getByRole("list", { name: "Companion MCP servers" }),
	).toHaveText("docs · http");
	await page.reload();
	await expect(page.getByLabel("Prompt")).toHaveValue(
		"Pick a playbook for each task.",
	);
	await expect(server.getByLabel("URL")).toHaveValue(
		"https://docs.example/mcp",
	);
});

const samplePng = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
	"hex",
);

test("a bot saves soul, home project, and uploaded avatar image across reload", async ({
	page,
}) => {
	const createdProject = await page.request.post("/api/projects", {
		data: { name: "Checkout", repos: ["acme/api"] },
	});
	expect(createdProject.status()).toBe(201);
	const { project } = await createdProject.json();

	await openAgents(page);
	await page.getByRole("link", { name: "New bot" }).click();
	await page.getByLabel("Name", { exact: true }).fill("Atlas");
	await page.getByLabel("Home project").selectOption(project.id);
	await page
		.getByLabel("Soul")
		.fill("# Persona\n\nCalm, direct, and focused on clarity.");
	await page.getByLabel("Prompt").fill("Verify every fix with tests.");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

	const avatarSection = page.getByRole("region", { name: "Avatar" });
	await avatarSection.getByLabel("Avatar image").setInputFiles({
		name: "atlas.png",
		mimeType: "image/png",
		buffer: samplePng,
	});
	await expect(avatarSection.locator("img")).toBeVisible();

	await page.reload();
	await expect(page.getByLabel("Home project")).toHaveValue(project.id);
	await expect(page.getByLabel("Soul")).toHaveValue(
		"# Persona\n\nCalm, direct, and focused on clarity.",
	);
	await expect(page.getByLabel("Prompt")).toHaveValue(
		"Verify every fix with tests.",
	);
	await expect(avatarSection.locator("img")).toBeVisible();

	await avatarSection.getByRole("button", { name: "Remove avatar" }).click();
	await expect(avatarSection.locator("img")).toHaveCount(0);
});
