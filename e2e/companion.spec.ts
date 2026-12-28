import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import type { ChatId } from "../apps/server/src/api.ts";
import { stubChatGateFile } from "../apps/server/src/modules/runs/stub.ts";
import { themes } from "../libs/ui/src/themes/registry.ts";
import { expect, test } from "./fixtures.ts";

async function checkAllThemesAxe(page: Page, context: string) {
	for (const theme of themes) {
		await page.evaluate(
			async ({ id, appearance }) => {
				const root = document.documentElement;
				root.dataset.theme = id;
				root.dataset.appearance = appearance;
				root.classList.toggle("dark", appearance === "dark");
				for (let pass = 0; pass < 5; pass++) {
					await new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
					);
					const anims = document
						.getAnimations()
						.filter(
							(animation) =>
								animation.effect?.getComputedTiming().iterations !==
								Number.POSITIVE_INFINITY,
						);
					if (anims.length === 0) break;
					await Promise.allSettled(
						anims.map((animation) => animation.finished),
					);
				}
			},
			{ id: theme.id, appearance: theme.appearance },
		);
		const results = await new AxeBuilder({ page }).analyze();
		const report = results.violations.flatMap((v) =>
			v.nodes.map(
				(n) =>
					`${v.id} (${v.impact ?? "unknown"}) [${theme.id}]: ${n.target.join(" ")}\n    ${n.failureSummary?.split("\n").slice(1).join(" ").trim()}`,
			),
		);
		expect(report, `axe violations on ${context} in theme ${theme.id}`).toEqual(
			[],
		);
	}
}

test("picking an agent as the companion persists, and the panel opens by button and keyboard shortcut with stored history surviving a restart", async ({
	page,
	request,
	honeypot,
}) => {
	const created = await request.post("/api/agents", {
		data: {
			name: "Jarvis",
			profile: {
				systemPrompt: "Coordinate the factory.",
				skills: [],
				mcpServers: {},
			},
		},
	});
	expect(created.status()).toBe(201);
	const { agent } = await created.json();
	expect(
		(
			await request.post(`/api/agents/${agent.id}/memory`, {
				data: { name: "style", body: "Be direct." },
			})
		).status(),
	).toBe(201);

	// Pick Jarvis as the companion in settings.
	await page.goto("/agents/companion");
	await expect(page.getByRole("status", { name: "Event stream" })).toHaveText(
		"Live",
	);
	await page.getByLabel("Agent", { exact: true }).selectOption(agent.id);
	await page.getByRole("button", { name: "Use agent" }).click();
	await expect(
		page.getByRole("heading", { name: "Jarvis's profile and memory" }),
	).toBeVisible();
	await expect(page.getByText("style")).toBeVisible();

	await page.reload();
	await expect(page.getByLabel("Agent", { exact: true })).toHaveValue(agent.id);

	// Navigate to another page and open the companion panel via the header button.
	await page.goto("/projects");
	await page.getByRole("button", { name: "Companion" }).click();
	const panel = page.getByRole("dialog", { name: "Companion" });
	await expect(panel).toBeVisible();
	await expect(panel).toContainText("Jarvis");

	// Send a command in the panel.
	await panel
		.getByLabel("Command the companion")
		.fill("What is running right now?");
	await panel.getByRole("button", { name: "Submit" }).click();

	await expect
		.poll(async () => {
			const res = await request.get("/api/chats");
			const { chats } = await res.json();
			return chats.find(
				(c: { agent: { kind: string } }) => c.agent.kind === "companion",
			)?.id as ChatId | undefined;
		})
		.toBeDefined();
	const { chats } = await (await request.get("/api/chats")).json();
	const chatId = chats[0].id as ChatId;
	const gate = stubChatGateFile(honeypot.gateDir, chatId);
	await expect.poll(() => existsSync(gate)).toBe(true);
	await rm(gate);

	await expect(
		panel.getByText("Echo: What is running right now?"),
	).toBeVisible();

	// Close and re-open with keyboard shortcut Ctrl+K / Meta+K.
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await page.keyboard.press("Control+k");
	await expect(panel).toBeVisible();
	await expect(
		panel.getByText("Echo: What is running right now?"),
	).toBeVisible();

	// Restart the server and verify history survives on the dedicated /companion page.
	await honeypot.restart();
	await page.goto(`/companion/${chatId}`);
	await expect(
		page.getByRole("heading", { level: 1, name: "Companion" }),
	).toBeVisible();
	await expect(
		page.getByText("Echo: What is running right now?"),
	).toBeVisible();
	await expect(
		page.getByRole("list", { name: "Companion history" }),
	).toContainText("What is running right now?");
});

test("companion confirm cards explain what will happen, do nothing when declined, execute when confirmed, and record history with axe passing in all themes", async ({
	page,
	request,
	honeypot,
}) => {
	const projectRes = await request.post("/api/projects", {
		data: { name: "Checkout", repos: ["acme/api"] },
	});
	expect(projectRes.status()).toBe(201);
	const { project } = await projectRes.json();
	const boardRes = await request.post("/api/boards", {
		data: {
			name: "Launch",
			projectIds: [project.id],
			statusLabels: {
				backlog: [],
				ready: ["status: ready"],
				in_progress: [],
				in_review: [],
				done: [],
			},
		},
	});
	expect(boardRes.status()).toBe(201);
	const { board } = await boardRes.json();
	const factoryRes = await request.post("/api/factories", {
		data: { boardId: board.id },
	});
	expect(factoryRes.status()).toBe(201);
	const { factory } = await factoryRes.json();

	// Permission settings show the 8 companion action tools defaulting to Ask and allow changing one.
	await page.goto("/agents/companion");
	const perms = page.getByTestId("agent-permissions");
	await expect(perms).toContainText("Create a task");
	await expect(perms).toContainText("Assign a task to an agent");
	await expect(perms).toContainText("Set a task's playbook");
	await expect(perms).toContainText("Start a task");
	await expect(perms).toContainText("Cancel a run");
	await expect(perms).toContainText("Retry a blocked task");
	await expect(perms).toContainText("Turn a factory on or off");
	await expect(perms).toContainText("Pause all");
	const pauseGroup = perms.getByRole("group", { name: "Pause all" });
	await expect(pauseGroup.getByRole("radio", { name: "Ask" })).toBeChecked();
	await pauseGroup.getByText("Deny").click();
	await expect(pauseGroup.getByRole("radio", { name: "Deny" })).toBeChecked();
	await page.reload();
	await expect(
		page
			.getByTestId("agent-permissions")
			.getByRole("group", { name: "Pause all" })
			.getByRole("radio", { name: "Deny" }),
	).toBeChecked();
	// Reset back to Ask.
	await page
		.getByTestId("agent-permissions")
		.getByRole("button", { name: "Reset to starting levels" })
		.click();
	await expect(
		page
			.getByTestId("agent-permissions")
			.getByRole("group", { name: "Pause all" })
			.getByRole("radio", { name: "Ask" }),
	).toBeChecked();

	// Open the Companion panel and trigger a companion action tool.
	await page.goto("/projects");
	await page.getByRole("button", { name: "Companion" }).click();
	const panel = page.getByRole("dialog", { name: "Companion" });
	await expect(panel).toBeVisible();

	await panel
		.getByLabel("Command the companion")
		.fill('tool set_factory_enabled {"factory":"Launch","on":true}');
	await panel.getByRole("button", { name: "Submit" }).click();

	const confirmCard = panel.getByRole("region", {
		name: "Confirm: Turn a factory on or off",
	});
	await expect(confirmCard).toBeVisible();
	await expect(confirmCard).toContainText("What will happen");
	await expect(confirmCard).toContainText("Launch");
	await expect(confirmCard).toContainText("On");

	// Axe passes across all five Primepaw themes with a waiting Confirm card open in the panel.
	await checkAllThemesAxe(page, "Companion panel with confirm card");

	// Decline -> factory stays off.
	await confirmCard
		.getByRole("button", { name: "Decline", exact: true })
		.click();
	const { chats } = await (await request.get("/api/chats")).json();
	const chatId = chats[0].id as ChatId;
	const gate = stubChatGateFile(honeypot.gateDir, chatId);
	await expect.poll(() => existsSync(gate)).toBe(true);
	await rm(gate);

	const facAfterDecline = await (
		await request.get(`/api/factories/${factory.id}`)
	).json();
	expect(facAfterDecline.factory.on).toBe(false);

	// Now ask again and Confirm -> factory turns on.
	await panel
		.getByLabel("Command the companion")
		.fill('tool set_factory_enabled {"factory":"Launch","on":true}');
	await panel.getByRole("button", { name: "Submit" }).click();
	await expect(confirmCard).toBeVisible();
	await confirmCard.getByRole("button", { name: "Confirm" }).click();
	await expect.poll(() => existsSync(gate)).toBe(true);
	await rm(gate);

	await expect
		.poll(async () => {
			const res = await request.get(`/api/factories/${factory.id}`);
			return (await res.json()).factory.on;
		})
		.toBe(true);

	// Open History in the panel -> shows declined, confirmed, and executed actions, and passes axe.
	await panel.getByRole("button", { name: /^History/ }).click();
	const actionList = panel.getByRole("list", {
		name: "Companion action history",
	});
	await expect(actionList).toBeVisible();
	await expect(actionList).toContainText("Declined");
	await expect(actionList).toContainText("Confirmed");
	await expect(actionList).toContainText("Executed");
	await expect(actionList).toContainText("Turn factory Launch on");
	await checkAllThemesAxe(page, "Companion panel history");
});

test("creating a task and starting it in the companion panel creates the task, picks a playbook, starts a run, and shows both in the UI", async ({
	page,
	request,
	honeypot,
}) => {
	const projectRes = await request.post("/api/projects", {
		data: { name: "DocsApp", repos: ["acme/api"] },
	});
	expect(projectRes.status()).toBe(201);
	const { project } = await projectRes.json();

	const agentRes = await request.post("/api/agents", {
		data: {
			name: "Scout",
			profile: { systemPrompt: "", skills: [], mcpServers: {} },
		},
	});
	expect(agentRes.status()).toBe(201);
	const { agent: scout } = await agentRes.json();
	await request.put(`/api/permissions/subjects/${scout.id}/levels`, {
		data: { key: "edit", level: "allow" },
	});

	const boardRes = await request.post("/api/boards", {
		data: {
			name: "Launch",
			projectIds: [project.id],
			statusLabels: {
				backlog: [],
				ready: ["status: ready"],
				in_progress: [],
				in_review: [],
				done: [],
			},
		},
	});
	expect(boardRes.status()).toBe(201);
	const { board } = await boardRes.json();

	const factoryRes = await request.post("/api/factories", {
		data: { boardId: board.id },
	});
	expect(factoryRes.status()).toBe(201);
	const { factory } = await factoryRes.json();
	await request.put(`/api/factories/${factory.id}`, { data: { on: true } });

	// Open the Companion panel and run create_task + start_task.
	await page.goto("/projects");
	await page.getByRole("button", { name: "Companion" }).click();
	const panel = page.getByRole("dialog", { name: "Companion" });
	await expect(panel).toBeVisible();

	await panel
		.getByLabel("Command the companion")
		.fill(
			'tool create_task {"project":"DocsApp","repo":"acme/api","title":"Fix typo in README","body":"Fix typo in README.md"}',
		);
	await panel.getByRole("button", { name: "Submit" }).click();

	const createCard = panel.getByRole("region", {
		name: "Confirm: Create a task",
	});
	await expect(createCard).toBeVisible();
	await expect(createCard).toContainText("acme/api");
	await expect(createCard).toContainText("Fix typo in README");
	await expect(createCard).toContainText("Fix typo in README.md");
	await createCard.getByRole("button", { name: "Confirm" }).click();

	const { chats } = await (await request.get("/api/chats")).json();
	const chatId = chats[0].id as ChatId;
	const chatGate = stubChatGateFile(honeypot.gateDir, chatId);
	await expect.poll(() => existsSync(chatGate)).toBe(true);
	await rm(chatGate);

	// Now start the created task via start_task.
	await panel
		.getByLabel("Command the companion")
		.fill(
			'tool start_task {"task":"acme/api#1","agent":"Scout","playbook":"Bug fix","reason":"Small typo fix"}',
		);
	await panel.getByRole("button", { name: "Submit" }).click();

	const startCard = panel.getByRole("region", {
		name: "Confirm: Start a task",
	});
	await expect(startCard).toBeVisible();
	await expect(startCard).toContainText("acme/api#1");
	await expect(startCard).toContainText("Bug fix");
	await startCard.getByRole("button", { name: "Confirm" }).click();

	await expect.poll(() => existsSync(chatGate)).toBe(true);
	await rm(chatGate);

	// The new task appears on the Board UI and the new run appears on the Runs UI.
	await page.keyboard.press("Escape");
	await page.goto(`/boards/${board.id}`);
	await expect(page.getByText("Fix typo in README")).toBeVisible();

	await page.goto("/runs");
	await expect(page.getByText(/acme\/api#1/)).toBeVisible();
});

test("Companion page and panel pass axe across all five Primepaw themes", async ({
	page,
}) => {
	await page.goto("/companion");
	await expect(
		page.getByRole("heading", { level: 1, name: "Companion" }),
	).toBeVisible();
	await checkAllThemesAxe(page, "/companion");

	await page.goto("/projects");
	await page.getByRole("button", { name: "Companion" }).click();
	await expect(page.getByRole("dialog", { name: "Companion" })).toBeVisible();
	await checkAllThemesAxe(page, "Companion panel");
});
