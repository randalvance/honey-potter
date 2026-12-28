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
					const anims = document.getAnimations();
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
