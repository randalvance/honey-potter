import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import type { ChatId } from "../apps/server/src/api.ts";
import { stubChatGateFile } from "../apps/server/src/modules/runs/stub.ts";
import { themes } from "../libs/ui/src/themes/registry.ts";
import { expect, test } from "./fixtures.ts";

async function setTheme(
	page: Page,
	theme: (typeof themes)[number],
): Promise<void> {
	await page.evaluate(
		({ id, appearance }) => {
			const html = document.documentElement;
			html.setAttribute("data-theme", id);
			html.setAttribute("data-appearance", appearance);
			html.classList.toggle("dark", appearance === "dark");
		},
		{ id: theme.id, appearance: theme.appearance },
	);
}

async function expectNoViolations(
	page: Page,
	testInfo: TestInfo,
	where: string,
) {
	const { violations } = await new AxeBuilder({ page }).analyze();
	if (violations.length > 0) {
		await testInfo.attach(`axe-${where.replace(/[^a-z0-9]+/gi, "-")}`, {
			body: JSON.stringify(violations, null, 2),
			contentType: "application/json",
		});
	}
	const report = violations.flatMap((v) =>
		v.nodes.map(
			(n) =>
				`${v.id}: ${n.target.join(" ")}\n    ${n.failureSummary?.split("\n").slice(1).join(" ").trim()}`,
		),
	);
	expect(report, `axe violations on ${where}`).toEqual([]);
}

const samplePng = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
	0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
	0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
	0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
	0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
	0x60, 0x82,
]);

test("a bot thread always accepts messages, saves bot memory, spawns a worker chat under its project with bot avatar badge, and receives the worker report back", async ({
	page,
	honeypot,
}, testInfo) => {
	// Seed project Checkout so the bot can use it as its home project.
	const projectRes = await page.request.post("/api/projects", {
		data: { name: "Checkout", repos: ["acme/api"] },
	});
	expect(projectRes.status()).toBe(201);
	const { project } = await projectRes.json();

	// Create a bot with soul, home project, and uploaded avatar.
	await page.goto("/bots/new");
	await expect(page.getByRole("status", { name: "Event stream" })).toHaveText(
		"Live",
	);
	await page.getByLabel("Name", { exact: true }).fill("Scout");
	await page.getByLabel("Home project").selectOption(project.id);
	await page.getByLabel("Soul").fill("Direct and pragmatic.");
	await page.getByLabel("Prompt").fill("Use worker chats for project tasks.");
	await page.getByRole("button", { name: "Save bot" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}$/);

	const avatarSection = page.getByRole("region", { name: "Avatar" });
	await avatarSection.getByLabel("Avatar image").setInputFiles({
		name: "scout.png",
		mimeType: "image/png",
		buffer: samplePng,
	});
	await expect(avatarSection.locator("img")).toBeVisible();

	// Start a thread with Scout.
	await page.getByRole("link", { name: "Start thread" }).click();
	await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}\/threads\/new$/);

	const composer = page.getByLabel("Message Scout");
	await composer.fill("First check-in");
	await page.getByRole("button", { name: "Submit" }).click();
	await expect(page).toHaveURL(
		/\/bots\/[0-9a-f-]{36}\/threads\/[0-9a-f-]{36}$/,
	);

	const threadId = page.url().split("/").at(-1) as ChatId;
	const threadGate = stubChatGateFile(honeypot.gateDir, threadId);
	await expect.poll(() => existsSync(threadGate)).toBe(true);
	await expect(page.locator("main header")).toContainText("Running");

	// While turn 1 is still running, send a second message that saves a bot memory note and starts a worker chat.
	await expect(composer).toBeEnabled();
	await composer.fill(
		'tool save_memory_note {"name":"deploy","body":"Always run smoke tests."}\ntool start_worker_chat {"message":"Audit checkout error handling"}',
	);
	await page.getByRole("button", { name: "Submit" }).click();

	// The worker chat appears in the global sidebar under Checkout with Scout's avatar badge.
	const projectWorkers = page.getByRole("region", {
		name: "Project worker chats",
	});
	await expect(projectWorkers).toBeVisible();
	await expect(projectWorkers).toContainText("Checkout");
	const workerLink = projectWorkers.getByRole("link", {
		name: /Audit checkout error handling/,
	});
	await expect(workerLink).toBeVisible();
	const botBadge = workerLink.locator('[data-bot-badge="Scout"]');
	await expect(botBadge).toBeVisible();
	await expect(botBadge.locator("img")).toBeVisible();

	// Turn 1's interrupted reply is marked Stopped.
	await expect(page.getByText("Stopped", { exact: true })).toBeVisible();

	// Release thread turn 2 so it settles idle.
	await expect.poll(() => existsSync(threadGate)).toBe(true);
	await rm(threadGate);
	await expect(page.locator("main header")).toContainText("Idle");

	// Check accessibility on the thread page across all five themes.
	for (const theme of themes) {
		await setTheme(page, theme);
		await page.waitForTimeout(200);
		await expectNoViolations(page, testInfo, `bot-thread-${theme.id}`);
	}

	// Open the worker chat from the sidebar under Checkout.
	await workerLink.click();
	await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/);
	const workerId = page.url().split("/").at(-1) as ChatId;
	const workerHeader = page.locator("main header");
	await expect(workerHeader).toContainText("Worker chat");
	await expect(workerHeader.locator('[data-bot-badge="Scout"]')).toBeVisible();
	const backToThread = workerHeader.getByRole("link", {
		name: "First check-in",
	});
	await expect(backToThread).toBeVisible();

	// Check accessibility on the worker chat page in the default theme.
	await expectNoViolations(page, testInfo, "worker-chat-default");

	// Release the worker's turn so it finishes and reports back to the thread.
	const workerGate = stubChatGateFile(honeypot.gateDir, workerId);
	await expect.poll(() => existsSync(workerGate)).toBe(true);
	await rm(workerGate);
	await expect(workerHeader).toContainText("Idle");

	// Follow the link back to the parent thread and verify the worker report arrived.
	await backToThread.click();
	await expect(page).toHaveURL(
		new RegExp(`/bots/[0-9a-f-]{36}/threads/${threadId}$`),
	);
	await expect.poll(() => existsSync(threadGate)).toBe(true);
	await rm(threadGate);

	const workerReport = page.getByRole("note", { name: "Worker chat report" });
	await expect(workerReport).toBeVisible();
	await expect(workerReport).toContainText(
		"Echo: Audit checkout error handling",
	);
	await expect(page.locator("main header")).toContainText("Idle");

	// Open Scout's profile and verify the bot-authored memory note is shown with its badge.
	await page
		.locator("main header")
		.getByRole("link", { name: "Scout" })
		.click();
	const notesList = page.getByRole("list", { name: "Memory notes" });
	await expect(notesList).toContainText("deploy");
	await expect(notesList).toContainText("written by bot");
});
