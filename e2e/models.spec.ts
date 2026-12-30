import { rmSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { stubGateFile } from "../apps/server/src/modules/runs/stub.ts";
import { themes } from "../libs/ui/src/themes/registry.ts";
import { allowEdits, expect, test } from "./fixtures.ts";

const emptyProfile = { systemPrompt: "", skills: [], mcpServers: {} };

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

test("agent model picker and app-wide default model save, reload, and degrade gracefully when /api/models is unavailable", async ({
	page,
}) => {
	await page.goto("/agents");
	await expect(page.getByRole("status", { name: "Event stream" })).toHaveText(
		"Live",
	);
	await page.getByRole("link", { name: "Settings" }).click();
	await expect(page).toHaveURL(/\/settings$/);
	await expect(
		page.getByRole("heading", { level: 1, name: "Settings" }),
	).toBeVisible();
	await expect(page.getByLabel("Default model")).toHaveValue("");
	await page.getByLabel("Default model").selectOption("haiku");
	await page.getByRole("button", { name: "Save settings" }).click();
	await expect(page.getByText("Saved.")).toBeVisible();

	await page.reload();
	await expect(page.getByLabel("Default model")).toHaveValue("haiku");

	await page.getByRole("link", { name: "Agents" }).click();
	await page.getByRole("link", { name: "New agent" }).click();
	await page.getByLabel("Name", { exact: true }).fill("Planner");
	await expect(page.getByLabel("Model")).toHaveValue("");
	await expect(page.getByLabel("Model").locator('option[value=""]')).toHaveText(
		"Default (Haiku 5.5)",
	);
	await page.getByLabel("Model").selectOption("sonnet");
	await page.getByRole("button", { name: "Save agent" }).click();
	await expect(page).toHaveURL(/\/agents\/[0-9a-f-]{36}$/);

	await page.reload();
	await expect(page.getByLabel("Model")).toHaveValue("sonnet");
	await expect(
		page.getByRole("list", { name: "Agents" }).getByRole("listitem"),
	).toHaveText([/Planner\s*Sonnet 5\.5/]);

	await page.route("**/api/models*", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				models: [],
				available: false,
				error: "offline",
			}),
		}),
	);
	await page.reload();
	await expect(page.getByLabel("Model")).toHaveValue("sonnet");
	await expect(
		page.getByText(/Could not load available models from Claude/),
	).toBeVisible();
	await page.getByLabel("System prompt").fill("Plan carefully.");
	const saved = page.waitForResponse(
		(response) =>
			response.request().method() === "PUT" &&
			/\/api\/agents\/[0-9a-f-]{36}$/.test(response.url()),
	);
	await page.getByRole("button", { name: "Save agent" }).click();
	expect((await saved).status()).toBe(200);
	const savedBody = await (await saved).json();
	expect(savedBody.agent.model).toBe("sonnet");
	expect(savedBody.agent.profile.systemPrompt).toBe("Plan carefully.");
});

test("run transcript, finish report, and chat show the model used and any model fallback", async ({
	page,
	honeypot,
}) => {
	// Seed project, two agents (haiku + sonnet), and one retired-model agent.
	const projectRes = await page.request.post("/api/projects", {
		data: { name: "API", repos: ["acme/api"] },
	});
	expect(projectRes.status()).toBe(201);
	const { project } = await projectRes.json();

	const createAgent = async (name: string, model: string) => {
		const res = await page.request.post("/api/agents", {
			data: { name, model, profile: emptyProfile },
		});
		expect(res.status()).toBe(201);
		const { agent } = await res.json();
		await allowEdits(page.request, agent.id);
		return agent;
	};
	const retired = await createAgent("Retired", "claude-retired-99");
	const impl = await createAgent("Implementer", "haiku");
	const rev = await createAgent("Reviewer", "sonnet");

	// 1. Hand-started run on retired model falls back and displays both fallback and used model.
	const runRes = await page.request.post("/api/runs", {
		data: {
			projectId: project.id,
			agentId: retired.id,
			repo: "acme/api",
			brief: "Check fallback display",
		},
	});
	expect(runRes.status()).toBe(201);
	const { run: fallbackRun } = await runRes.json();
	await expect
		.poll(async () => {
			rmSync(stubGateFile(honeypot.gateDir, fallbackRun.id), { force: true });
			const r = await (
				await page.request.get(`/api/runs/${fallbackRun.id}`)
			).json();
			return r.run.state.kind;
		})
		.toBe("succeeded");

	await page.goto(`/runs/${fallbackRun.id}`);
	await expect(page.getByText("Model fallback")).toBeVisible();
	await expect(page.getByText("claude-retired-99")).toBeVisible();
	await expect(page.getByText("Model: claude-opus-5-5")).toBeVisible();

	// 2. Factory workflow run shows each step's model in the finish report and transcript.
	honeypot.github.issues("acme/api").push({
		number: 1,
		title: "Show step models",
		body: "Implement and review on two models.",
		labels: ["status: ready"],
	});
	const boardRes = await page.request.post("/api/boards", {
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
	const { board } = await boardRes.json();
	await page.request.post(`/api/boards/${board.id}/sync`);
	const { tasks } = await (
		await page.request.get(`/api/boards/${board.id}`)
	).json();
	const task = tasks[0];
	const facRes = await page.request.post("/api/factories", {
		data: { boardId: board.id },
	});
	const { factory } = await facRes.json();
	await page.request.put(`/api/factories/${factory.id}`, {
		data: { stepAgents: { review: rev.id }, on: true },
	});
	await page.request.put(`/api/tasks/${task.id}/agent`, {
		data: { agentId: impl.id },
	});

	let factoryRunId = "";
	await expect
		.poll(async () => {
			const { runs } = await (await page.request.get("/api/runs")).json();
			const candidate = runs.find(
				(r: { task?: { id: string } }) => r.task?.id === task.id,
			);
			if (!candidate) return "";
			factoryRunId = candidate.id;
			rmSync(stubGateFile(honeypot.gateDir, candidate.id), { force: true });
			return candidate.state.kind;
		})
		.toBe("succeeded");

	// Open the run transcript and check both step models.
	await page.goto(`/runs/${factoryRunId}`);
	await expect(
		page.getByRole("region", { name: /Step 1: Implement/ }),
	).toContainText("claude-haiku-5-5");
	await expect(
		page.getByRole("region", { name: /Step 2: Review/ }),
	).toContainText("claude-sonnet-5-5");

	// Open the finish report in the factory and check both step models next to cost/tokens.
	await page.goto(`/factory/${factory.id}/tasks/${task.id}`);
	const pane = page.getByRole("region", { name: "Task" });
	await pane.getByRole("button", { name: "Open report" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("claude-haiku-5-5");
	await expect(dialog).toContainText("claude-sonnet-5-5");

	// 3. Chat turn shows the recorded model on the assistant reply.
	const chatRes = await page.request.post("/api/chats", {
		data: {
			agent: { kind: "agent", agentId: impl.id },
			message: "Say hi",
		},
	});
	const { chat } = await chatRes.json();
	await expect
		.poll(async () => {
			rmSync(`${honeypot.gateDir}/chat-${chat.id}.held`, { force: true });
			const detail = await (
				await page.request.get(`/api/chats/${chat.id}`)
			).json();
			return detail.chat.status;
		})
		.toBe("idle");
	await page.goto(`/chat/${chat.id}`);
	await expect(page.getByText("claude-haiku-5-5")).toBeVisible();
});

test("model picker on Agent page and Settings page passes axe in all five themes", async ({
	page,
}, testInfo) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	const created = await page.request.post("/api/agents", {
		data: { name: "Scout", model: "sonnet", profile: emptyProfile },
	});
	expect(created.status()).toBe(201);
	const { agent } = await created.json();

	for (const theme of themes) {
		await page.goto(`/agents/${agent.id}`);
		await expect(page.getByLabel("Model")).toHaveValue("sonnet");
		await setTheme(page, theme);
		await page.waitForTimeout(200);
		await expectNoViolations(page, testInfo, `agent-picker-${theme.id}`);

		await page.goto("/settings");
		await expect(page.getByLabel("Default model")).toBeVisible();
		await setTheme(page, theme);
		await page.waitForTimeout(200);
		await expectNoViolations(page, testInfo, `settings-picker-${theme.id}`);
	}
});
