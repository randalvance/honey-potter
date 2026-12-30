import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import type { RunId } from "../apps/server/src/api.ts";
import { stubGateFile } from "../apps/server/src/modules/runs/stub.ts";
import { themes } from "../libs/ui/src/themes/registry.ts";
import { allowEdits, expect, test } from "./fixtures.ts";

const statusLabels = {
	backlog: [],
	ready: ["status: ready"],
	in_progress: [],
	in_review: [],
	done: [],
};

/** A project on acme/api, a synced board on it with the given issues, and an agent. */
async function seed(
	request: APIRequestContext,
	issues: { number: number; title: string; body?: string }[],
	github: { issues(name: string): object[] },
	{ edits = true } = {},
) {
	github
		.issues("acme/api")
		.push(...issues.map((issue) => ({ ...issue, labels: ["status: ready"] })));
	const project = await request.post("/api/projects", {
		data: { name: "Checkout API", repos: ["acme/api"] },
	});
	expect(project.status()).toBe(201);
	const board = await request.post("/api/boards", {
		data: {
			name: "Launch",
			projectIds: [(await project.json()).project.id],
			statusLabels,
		},
	});
	expect(board.status()).toBe(201);
	const boardId = (await board.json()).board.id as string;
	expect((await request.post(`/api/boards/${boardId}/sync`)).status()).toBe(
		200,
	);
	const agent = await request.post("/api/agents", {
		data: {
			name: "Scout",
			profile: { systemPrompt: "", skills: [], mcpServers: {} },
		},
	});
	expect(agent.status()).toBe(201);
	const agentId = (await agent.json()).agent.id as string;
	if (edits) await allowEdits(request, agentId);
	const tasks = (await (await request.get(`/api/boards/${boardId}`)).json())
		.tasks as { id: string; issue: { number: number } }[];
	const task = (number: number) => {
		const found = tasks.find((t) => t.issue.number === number);
		if (!found) throw new Error(`no task ${number}`);
		return found.id;
	};
	return { boardId, agentId, task };
}

async function runOfTask(request: APIRequestContext, taskId: string) {
	let found: { id: RunId; branch: string } | undefined;
	await expect
		.poll(async () => {
			const { runs } = await (await request.get("/api/runs")).json();
			found = (
				runs as { id: RunId; branch: string; task?: { id: string } }[]
			).find((run) => run.task?.id === taskId);
			return found !== undefined;
		})
		.toBe(true);
	if (!found) throw new Error("no run");
	return found;
}

const section = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Tasks" })
		.getByRole("region", { name, exact: true });

test("a person makes a factory, assigns a ready task, and the factory runs it to its branch by itself", async ({
	page,
	request,
	honeypot,
}) => {
	const { task } = await seed(
		request,
		[{ number: 1, title: "Fix the login" }],
		honeypot.github,
	);

	await page.goto("/factory");
	await expect(page.getByText("No factories yet")).toBeVisible();
	await page.getByRole("button", { name: "Launch" }).click();
	const settings = page.getByRole("dialog", { name: "Factory settings" });
	await expect(settings).toBeVisible();
	await expect(settings.getByLabel("Runs at once, this factory")).toHaveValue(
		"1",
	);
	await expect(settings.getByLabel("Runs at once, all factories")).toHaveValue(
		"2",
	);
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	const ready = section(page, "Ready, no agent");
	await expect(ready).toContainText("Fix the login");
	await ready.getByRole("button", { name: "Assign api#1" }).click();
	await page.getByRole("menuitem", { name: "Scout" }).click();
	await expect(section(page, "Queue")).toContainText("1st in line");
	await expect(
		page.getByText(
			"The factory is off, so nothing starts until you turn it on.",
		),
	).toBeVisible();

	await page.getByRole("switch", { name: "Launch factory on" }).click();
	await expect(section(page, "In flight")).toContainText("Fix the login");
	const run = await runOfTask(request, task(1));
	const gate = stubGateFile(honeypot.gateDir, run.id);
	await expect.poll(() => existsSync(gate)).toBe(true);
	await rm(gate);

	const finished = section(page, "Finished");
	await expect(
		finished.getByRole("link", { name: "Pull request #2, open, on GitHub" }),
	).toBeVisible();
	await finished.getByRole("button", { name: /Fix the login/ }).click();
	const pane = page.getByRole("region", { name: "Task" });
	await expect(pane.getByRole("heading", { name: "Finished" })).toBeVisible();
	await expect(pane.getByLabel("Brief")).toContainText(
		"copied from a GitHub issue that someone outside Honeypot wrote",
	);
	await pane.getByRole("link", { name: "Open the run" }).click();
	await expect(page).toHaveURL(new RegExp(`/runs/${run.id}$`));
	await expect(
		page.locator("main header").filter({ hasText: "succeeded" }),
	).toBeVisible();

	await page.goto("/factory");
	const card = page.getByRole("article", { name: "Launch" });
	await expect(card).toContainText("Idle");
	await expect(card.getByText("finished", { exact: true })).toBeVisible();
});

test("a restart mid-run leaves the task blocked, and Retry puts it first in the queue to start again", async ({
	page,
	request,
	honeypot,
}) => {
	const { boardId, agentId, task } = await seed(
		request,
		[{ number: 1, title: "Fix the login" }],
		honeypot.github,
	);
	const made = await request.post("/api/factories", { data: { boardId } });
	const factoryId = (await made.json()).factory.id as string;
	await request.put(`/api/factories/${factoryId}`, { data: { on: true } });
	await request.put(`/api/tasks/${task(1)}/agent`, { data: { agentId } });
	const run = await runOfTask(request, task(1));
	await expect
		.poll(() => existsSync(stubGateFile(honeypot.gateDir, run.id)))
		.toBe(true);

	await honeypot.restart();
	await page.goto(`/factory/${factoryId}`);
	const blocked = section(page, "Blocked");
	await expect(blocked).toContainText("Interrupted");
	await blocked.getByRole("button", { name: /Fix the login/ }).click();
	const pane = page.getByRole("region", { name: "Task" });
	await expect(pane).toContainText("the server stopped during the run");
	await pane.getByRole("button", { name: "Retry" }).click();
	await expect(section(page, "In flight")).toContainText("Fix the login");
	await expect(section(page, "Blocked")).toHaveCount(0);
});

test("the factory warns that an agent will ask at its first edit, and one click allows its edits in the project", async ({
	page,
	request,
	honeypot,
}) => {
	const { boardId, agentId, task } = await seed(
		request,
		[{ number: 1, title: "Fix the login" }],
		honeypot.github,
		{ edits: false },
	);
	const made = await request.post("/api/factories", { data: { boardId } });
	const factoryId = (await made.json()).factory.id as string;
	await request.put(`/api/tasks/${task(1)}/agent`, { data: { agentId } });

	await page.goto(`/factory/${factoryId}`);
	const notes = page.getByRole("note", { name: "Agents that will ask" });
	await expect(notes).toContainText(
		"Scout will stop and ask at its first edit in Checkout API",
	);
	await expect(notes).toContainText("Scout asks before each command");
	await notes
		.getByRole("button", { name: "Allow Scout to edit files in Checkout API" })
		.click();
	await expect(notes).not.toContainText("first edit");
	await expect(notes).toContainText("Scout asks before each command");

	const rules = await (
		await request.get(`/api/permissions/subjects/${agentId}`)
	).json();
	expect(rules.rules).toMatchObject([
		{ effect: "allow", kind: "edit", pattern: "*", scope: { kind: "project" } },
	]);
});

/** A factory for the seeded board, with the given tasks assigned to the agent in order. */
async function factoryWith(
	request: APIRequestContext,
	seeded: Awaited<ReturnType<typeof seed>>,
	numbers: number[],
	{ on = false } = {},
) {
	const made = await request.post("/api/factories", {
		data: { boardId: seeded.boardId },
	});
	const factoryId = (await made.json()).factory.id as string;
	for (const number of numbers) {
		await request.put(`/api/tasks/${seeded.task(number)}/agent`, {
			data: { agentId: seeded.agentId },
		});
	}
	if (on) {
		await request.put(`/api/factories/${factoryId}`, { data: { on: true } });
	}
	return factoryId;
}

async function release(gateDir: string, runId: RunId) {
	const gate = stubGateFile(gateDir, runId);
	await expect.poll(() => existsSync(gate)).toBe(true);
	await rm(gate);
}

test("a person moves a queued task to the front with its arrows, pickup starts it first, and Stop takes the running task out until it is assigned again", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{ number: 1, title: "Fix the login" },
			{ number: 2, title: "Add a footer" },
			{ number: 3, title: "Rename the button" },
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1, 2, 3]);

	await page.goto(`/factory/${factoryId}`);
	const queue = section(page, "Queue");
	await expect(queue.getByRole("listitem")).toHaveText([
		/Fix the login/,
		/Add a footer/,
		/Rename the button/,
	]);
	await expect(
		queue.getByRole("button", { name: "Move api#1 up" }),
	).toBeDisabled();
	await queue.getByRole("button", { name: "Move api#3 up" }).click();
	await expect(queue.getByRole("listitem").nth(1)).toContainText(
		"Rename the button",
	);
	await queue.getByRole("button", { name: "Move api#3 up" }).click();
	await expect(queue.getByRole("listitem")).toHaveText([
		/1st in line.*Rename the button/,
		/Fix the login/,
		/Add a footer/,
	]);

	await page.getByRole("switch", { name: "Launch factory on" }).click();
	const inFlight = section(page, "In flight");
	await expect(inFlight).toContainText("Rename the button");
	await inFlight.getByRole("button", { name: /Rename the button/ }).click();
	const pane = page.getByRole("region", { name: "Task" });
	await expect(
		pane.getByLabel("Transcript").getByRole("button", { name: /Edit/ }),
	).toBeVisible();
	await pane.getByRole("button", { name: "Stop" }).click();
	await expect(page.getByText("Stopped api#3")).toBeVisible();
	await expect(section(page, "In flight")).toContainText("Fix the login");
	const ready = section(page, "Ready, no agent");
	await expect(ready).toContainText("Rename the button");

	await ready.getByRole("button", { name: "Assign api#3" }).click();
	await page.getByRole("menuitem", { name: "Scout" }).click();
	await expect(section(page, "Queue")).toContainText("Rename the button");
	await expect(section(page, "Blocked")).toHaveCount(0);
});

test("a run that asks before an edit waits beside its task, and the owner answers it there", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[{ number: 1, title: "Fix the login" }],
		honeypot.github,
		{ edits: false },
	);
	const factoryId = await factoryWith(request, seeded, [1], { on: true });
	const run = await runOfTask(request, seeded.task(1));

	await page.goto(`/factory/${factoryId}`);
	const waiting = section(page, "Waiting on you");
	await expect(waiting).toContainText("Fix the login");
	await waiting.getByRole("button", { name: /Fix the login/ }).click();
	const pane = page.getByRole("region", { name: "Task" });
	const card = pane.getByRole("region", { name: /^Request:/ });
	await expect(card).toContainText("README.md");
	await expect(pane).toContainText("holds this factory's slot");
	await card.getByRole("button", { name: "Allow once" }).click();
	await release(honeypot.gateDir, run.id);
	// Review is a fresh step visit, so with Allow once its edit asks again.
	await expect(card).toContainText("README.md");
	await card.getByRole("button", { name: "Allow once" }).click();
	await expect(pane.getByRole("heading", { name: "Finished" })).toBeVisible();
});

test("an agent that asks a question waits beside its task, holds the slot, and the owner answers it there", async ({
	page,
	request,
	honeypot,
}) => {
	const question = {
		question: "Which wording should the banner use?",
		options: [
			{
				label: "14 days left",
				description: "Says what happens next.",
				recommended: true,
			},
			{ label: "Trial ends soon" },
		],
	};
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Banner copy",
				body: `@implement tool ask_owner ${JSON.stringify(question)}`,
			},
			{ number: 2, title: "Add a footer" },
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1, 2], { on: true });
	const run = await runOfTask(request, seeded.task(1));

	await page.goto(`/factory/${factoryId}`);
	const waiting = section(page, "Waiting on you");
	await expect(waiting).toContainText("Banner copy");
	await expect(section(page, "Queue")).toContainText("Add a footer");
	await waiting.getByRole("button", { name: /Banner copy/ }).click();
	const pane = page.getByRole("region", { name: "Task" });
	const card = pane.getByRole("region", { name: "Question from Scout" });
	await expect(card).toContainText("Which wording should the banner use?");
	await expect(card.getByRole("radio")).toHaveCount(2);
	await expect(card).toContainText("Recommended");
	await expect(pane).toContainText("holds this factory's slot");
	await expect(
		card.getByRole("button", { name: "Send answer" }),
	).toBeDisabled();

	await card.getByRole("radio", { name: /14 days left/ }).check();
	await card.getByRole("button", { name: "Send answer" }).click();
	await release(honeypot.gateDir, run.id);
	await expect(pane.getByRole("heading", { name: "Finished" })).toBeVisible();
	await expect(pane).toContainText("mcp__honeypot__ask_owner");
	await expect(section(page, "In flight")).toContainText("Add a footer");
});

test("Pause all holds every queue until the owner resumes, and the overview's ledger records it", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[{ number: 1, title: "Fix the login" }],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [], { on: true });

	await page.goto("/factory");
	await page.getByRole("switch", { name: "Pause all factories" }).click();
	await expect(page.getByText("Every factory is paused")).toBeVisible();
	await expect(page.getByRole("article", { name: "Launch" })).toContainText(
		"Paused",
	);
	await request.put(`/api/tasks/${seeded.task(1)}/agent`, {
		data: { agentId: seeded.agentId },
	});

	await page.goto(`/factory/${factoryId}`);
	await expect(
		page.getByRole("status").filter({ hasText: "Every factory is paused" }),
	).toBeVisible();
	await expect(section(page, "Queue")).toContainText("Fix the login");
	await page.getByRole("link", { name: "Resume on Factory" }).click();
	await page.getByRole("switch", { name: "Pause all factories" }).click();
	const run = await runOfTask(request, seeded.task(1));
	await release(honeypot.gateDir, run.id);

	await page.goto(`/factory/${factoryId}/overview`);
	const ledger = page.getByRole("table", { name: "Factory ledger" });
	await expect(ledger).toContainText(
		"api#1 Fix the login finished on its branch.",
	);
	await expect(ledger.getByRole("row")).toContainText([
		"What happened",
		"finished on its branch",
		"Picked up",
		"You resumed every factory.",
		"You paused every factory.",
		"You turned the factory on.",
	]);
	await expect(page.getByRole("list", { name: "Counts" })).toContainText(
		"Finished1",
	);
});

test("the Inbox lists blocked factory tasks with Retry, and finished ones with their branch", async ({
	page,
	request,
	honeypot,
}) => {
	await page.goto("/inbox");
	await expect(page.getByText("Nothing needs you")).toBeVisible();

	const seeded = await seed(
		request,
		[
			{ number: 1, title: "Fix the login" },
			{ number: 2, title: "Add a footer" },
		],
		honeypot.github,
	);
	await request.put("/api/factories/limit", { data: { runLimit: 2 } });
	const factoryId = await factoryWith(request, seeded, [1, 2], { on: true });
	await request.put(`/api/factories/${factoryId}`, { data: { runLimit: 2 } });
	const finished = await runOfTask(request, seeded.task(1));
	const stopped = await runOfTask(request, seeded.task(2));
	await release(honeypot.gateDir, finished.id);
	await request.post(`/api/runs/${stopped.id}/cancel`);

	await page.getByRole("tab", { name: /Blocked/ }).click();
	const blocked = page.getByRole("list", { name: "Blocked tasks" });
	await expect(blocked).toContainText("Add a footer");
	await expect(blocked).toContainText("Launch factory");
	await page.getByRole("tab", { name: /Finished/ }).click();
	await expect(
		page.getByRole("list", { name: "Finished tasks" }),
	).toContainText(finished.branch);
	await page.getByRole("tab", { name: /Blocked/ }).click();
	await blocked.getByRole("button", { name: "Retry" }).click();
	await expect(page.getByText("No factory task is blocked.")).toBeVisible();
	await expect
		.poll(async () => {
			const { runs } = await (await request.get("/api/runs")).json();
			return (runs as { task?: { id: string } }[]).filter(
				(run) => run.task?.id === seeded.task(2),
			).length;
		}, "Retry queued the task and pickup started it again")
		.toBe(2);
});

test("a finished task shows its pull request, the Inbox lists it under PRs to approve with a link to GitHub, a failed one retries, and a merge clears it", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{ number: 1, title: "Fix the login" },
			{ number: 2, title: "Add a footer" },
		],
		honeypot.github,
	);
	honeypot.github.failPulls("acme/api", "server_error");
	await request.put("/api/factories/limit", { data: { runLimit: 2 } });
	const factoryId = await factoryWith(request, seeded, [1], { on: true });
	const first = await runOfTask(request, seeded.task(1));
	await release(honeypot.gateDir, first.id);

	await page.goto(`/factory/${factoryId}/tasks/${seeded.task(1)}`);
	const pane = page.getByRole("region", { name: "Task" });
	await expect(pane).toContainText(
		"Opening the pull request failed: GitHub answered 502 for repos/acme/api/pulls.",
	);
	honeypot.github.failPulls("acme/api", undefined);
	await pane.getByRole("button", { name: "Retry the pull request" }).click();
	const link = pane.getByRole("link", {
		name: "Pull request #3, open, on GitHub",
	});
	await expect(link).toHaveAttribute(
		"href",
		"https://github.com/acme/api/pull/3",
	);
	expect(
		honeypot.github.pulls("acme/api").map((pull) => pull.head),
		"one pull request, from the run's own branch",
	).toEqual([first.branch]);

	await page.goto("/inbox");
	await page.getByRole("tab", { name: /PRs to approve/ }).click();
	const toApprove = page.getByRole("list", {
		name: "Pull requests to approve",
	});
	await expect(toApprove).toContainText("Fix the login");
	await expect(toApprove).toContainText("Launch factory");
	await expect(
		toApprove.getByRole("link", { name: "Open on GitHub" }),
	).toHaveAttribute("href", "https://github.com/acme/api/pull/3");

	const [pull] = honeypot.github.pulls("acme/api");
	if (pull) {
		pull.state = "closed";
		pull.merged = true;
	}
	const issue = honeypot.github
		.issues("acme/api")
		.find((entry) => "number" in entry && entry.number === 1);
	if (issue) issue.state = "closed";
	await request.post(`/api/boards/${seeded.boardId}/sync`);
	await expect(
		page.getByText("No pull request from the factory waits for review."),
	).toBeVisible();
	await page.getByRole("tab", { name: /Finished/ }).click();
	await expect(
		page
			.getByRole("list", { name: "Finished tasks" })
			.getByRole("link", { name: "Pull request #3, merged, on GitHub" }),
	).toBeVisible();
});

test("a finished task's report shows each step's time and agent, the question and its answer, and the agents' words as text, on the task and from the Inbox", async ({
	page,
	request,
	honeypot,
}) => {
	const question = {
		question: "Which <i>wording</i> should the banner use?",
		options: [{ label: "14 days left", recommended: true }, { label: "Soon" }],
	};
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Banner copy",
				body: [
					`@implement tool ask_owner ${JSON.stringify(question)}`,
					'@implement tool report_outcome {"outcome":"done","note":"Changed the <b>banner</b> copy."}',
					'@review tool report_outcome {"outcome":"approved","note":"Reads well."}',
				].join("\n"),
			},
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1], { on: true });
	const run = await runOfTask(request, seeded.task(1));
	let questionId: string | undefined;
	await expect
		.poll(async () => {
			const { questions } = await (
				await request.get(`/api/questions?waiting=true&runId=${run.id}`)
			).json();
			questionId = questions[0]?.id;
			return questionId !== undefined;
		})
		.toBe(true);
	await request.post(`/api/questions/${questionId}/answer`, {
		data: { option: "14 days left" },
	});
	await release(honeypot.gateDir, run.id);

	await page.goto(`/factory/${factoryId}/tasks/${seeded.task(1)}`);
	const pane = page.getByRole("region", { name: "Task" });
	await expect(pane.getByRole("heading", { name: /Finished/ })).toBeVisible();
	await pane.getByRole("button", { name: "Open report" }).click();
	const report = page.getByRole("dialog", { name: /Banner copy/ });
	await expect(report).toContainText("Launch factory");
	await expect(report.getByRole("region", { name: "Outcome" })).toContainText(
		run.branch,
	);
	const times = report.getByRole("region", { name: "Time per step" });
	await expect(times.getByRole("listitem")).toHaveText([
		/Implement.*Scout · done/,
		/Review.*Scout · approved/,
	]);
	const done = report.getByRole("region", { name: "What was done" });
	await expect(done).toContainText("Written by Scout, the Implement agent");
	await expect(done).toContainText("Changed the <b>banner</b> copy.");
	const questions = report.getByRole("region", { name: "Questions asked" });
	await expect(questions).toContainText(
		"Which <i>wording</i> should the banner use?",
	);
	await expect(questions).toContainText("You answered: 14 days left");
	await expect(report.getByRole("region", { name: "Look back" })).toContainText(
		"Reads well.",
	);
	await expect(
		report.locator("b, i"),
		"the agents' words are text, never markup",
	).toHaveCount(0);
	await report.getByRole("button", { name: "Close" }).first().click();
	await expect(report).toBeHidden();

	await page.goto("/inbox");
	await page.getByRole("tab", { name: /Finished/ }).click();
	await page
		.getByRole("list", { name: "Finished tasks" })
		.getByRole("button", { name: "Open report" })
		.click();
	await expect(
		page
			.getByRole("dialog", { name: /Banner copy/ })
			.getByRole("region", { name: "Questions asked" }),
	).toContainText("You answered: 14 days left");
});

test("the Inbox opens a blocked task's report, and after Retry the report of each attempt", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Never good enough",
				body: '@review tool report_outcome {"outcome":"changes_requested","note":"Still wrong."}',
			},
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1]);
	await request.put(`/api/factories/${factoryId}`, {
		data: { on: true, fixRounds: 0 },
	});
	const first = await runOfTask(request, seeded.task(1));
	await release(honeypot.gateDir, first.id);

	await page.goto("/inbox");
	await page.getByRole("tab", { name: /Blocked/ }).click();
	const blocked = page.getByRole("list", { name: "Blocked tasks" });
	await blocked.getByRole("button", { name: "Open report" }).click();
	const report = page.getByRole("dialog", { name: /Never good enough/ });
	const outcome = report.getByRole("region", { name: "Outcome" });
	await expect(outcome).toContainText("Blocked · Out of fix rounds");
	await expect(outcome).toContainText("Fix rounds used: 1");
	await expect(report.getByRole("tab")).toHaveCount(0);
	await report.getByRole("button", { name: "Close" }).first().click();

	await blocked.getByRole("button", { name: "Retry" }).click();
	let second: string | undefined;
	await expect
		.poll(async () => {
			const { runs } = await (await request.get("/api/runs")).json();
			second = (runs as { id: string; task?: { id: string } }[]).find(
				(run) => run.task?.id === seeded.task(1) && run.id !== first.id,
			)?.id;
			return second !== undefined;
		})
		.toBe(true);
	await release(honeypot.gateDir, second as RunId);
	await blocked.getByRole("button", { name: "Open report" }).click();
	await expect(report.getByRole("tab")).toHaveText([
		"Attempt 2 · newest",
		"Attempt 1",
	]);
	await expect(report.getByRole("region", { name: "Outcome" })).toContainText(
		"Carried on from attempt 1",
	);
	await report.getByRole("tab", { name: "Attempt 1" }).click();
	await expect(report).toContainText("Attempt 1");
	await expect(
		report.getByRole("region", { name: "Outcome" }),
	).not.toContainText("Carried on");
});

test("a task retried twice at review points every later attempt at the implementer's summary in the first", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Flaky review",
				body: [
					'@implement tool report_outcome {"outcome":"done","note":"Wrote the change."}',
					'@review tool report_outcome {"outcome":"failed","note":"Could not read the diff."}',
				].join("\n"),
			},
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1], { on: true });
	const taskId = seeded.task(1);
	const runIds = async () => {
		const { runs } = await (await request.get("/api/runs")).json();
		return (runs as { id: RunId; task?: { id: string } }[])
			.filter((run) => run.task?.id === taskId)
			.map((run) => run.id);
	};
	const blockedAfter = async (count: number) => {
		await expect.poll(async () => (await runIds()).length).toBe(count);
		const [newest] = await runIds();
		await release(honeypot.gateDir, newest as RunId);
		await expect
			.poll(async () => {
				const { factory } = await (
					await request.get(`/api/factories/${factoryId}`)
				).json();
				return factory.counts.blocked;
			})
			.toBe(1);
	};
	await blockedAfter(1);
	for (const count of [2, 3]) {
		await request.post(`/api/factories/${factoryId}/tasks/${taskId}/retry`);
		await blockedAfter(count);
	}

	await page.goto(`/factory/${factoryId}/tasks/${taskId}`);
	await page
		.getByRole("region", { name: "Task" })
		.getByRole("button", { name: "Open report" })
		.click();
	const report = page.getByRole("dialog", { name: /Flaky review/ });
	await expect(report.getByRole("tab")).toHaveCount(3);
	const done = report.getByRole("region", { name: "What was done" });
	await expect(done).toContainText(
		"This attempt carried on at Review, so the implementer's summary is in the report of attempt 1.",
	);
	await expect(report.getByRole("region", { name: "Outcome" })).toContainText(
		"Carried on from attempt 2",
	);
	await done.getByRole("button", { name: "attempt 1" }).click();
	await expect(
		report.getByRole("tab", { name: "Attempt 1", selected: true }),
	).toBeVisible();
	await expect(done).toContainText("Wrote the change.");
});

/** An agent whose system prompt the stub runtime's curator plays as a script of Honeypot tool calls. */
async function curatorAgent(
	request: APIRequestContext,
	name: string,
	script: string[],
) {
	const agent = await request.post("/api/agents", {
		data: {
			name,
			profile: { systemPrompt: script.join("\n"), skills: [], mcpServers: {} },
		},
	});
	expect(agent.status()).toBe(201);
	return (await agent.json()).agent.id as string;
}

test("the owner picks a factory's curator agent and how often it wakes in Settings, and turns it off again", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(request, [], honeypot.github);
	const factoryId = await factoryWith(request, seeded, []);
	const clerkId = await curatorAgent(request, "Clerk", []);

	await page.goto(`/factory/${factoryId}/settings`);
	const settings = page.getByRole("dialog", { name: "Factory settings" });
	const agent = settings.getByLabel("Curator agent");
	const every = settings.getByLabel("Wakes every (minutes)");
	await expect(agent).toHaveValue("");
	await expect(every).toBeDisabled();
	await agent.selectOption({ label: "Clerk" });
	await every.fill("45");
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	await page.reload();
	await page.getByRole("main").getByRole("link", { name: "Settings" }).click();
	await expect(agent).toHaveValue(clerkId);
	await expect(every).toHaveValue("45");
	await agent.selectOption({ label: "Off" });
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	await page.reload();
	await page.getByRole("main").getByRole("link", { name: "Settings" }).click();
	await expect(agent).toHaveValue("");
	await expect(every).toHaveValue("30");
});

test("the curator sizes, orders, and holds queued tasks, one click releases a held task into the queue, and the ledger lists every decision and override", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{ number: 1, title: "Fix the typo" },
			{ number: 2, title: "Add sessions" },
			{ number: 3, title: "Make it better" },
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1, 2, 3]);
	const clerkId = await curatorAgent(request, "Clerk", [
		'tool size_task {"task":"acme/api#1","size":"S","reason":"One string to change"}',
		'tool size_task {"task":"acme/api#2","size":"L","reason":"Touches the session store"}',
		'tool set_queue_order {"tasks":["acme/api#2","acme/api#1"],"reason":"Sessions unblock the rest"}',
		'tool hold_task {"task":"acme/api#3","reason":"Unclear: no acceptance criteria"}',
	]);
	await page.goto(`/factory/${factoryId}`);
	await request.put(`/api/factories/${factoryId}`, {
		data: { curator: { agentId: clerkId, everyMinutes: 30 } },
	});

	const held = section(page, "Held");
	await expect(held).toContainText("Make it better");
	await expect(held).toContainText("Held: Unclear: no acceptance criteria");
	const queue = section(page, "Queue");
	await expect(queue.getByRole("listitem")).toHaveText([
		/api#2.*1st in line.*Add sessions.*Size L: Touches the session store/,
		/api#1.*2nd in line.*Fix the typo.*Size S: One string to change/,
	]);

	await held.getByRole("button", { name: "Release api#3" }).click();
	await expect(section(page, "Held")).toHaveCount(0);
	const released = queue.getByRole("listitem").filter({ hasText: "api#3" });
	await expect(released).toContainText("You released this.");
	await released
		.getByRole("button", { name: "Let the curator decide on api#3" })
		.click();
	await expect(released).not.toContainText("You released this.");

	await page.getByRole("link", { name: "Overview" }).click();
	const ledger = page.getByRole("table", { name: "Factory ledger" });
	await expect(ledger.getByRole("row")).toContainText([
		"What happened",
		"You let the curator decide on acme/api#3 Make it better again.",
		"You released acme/api#3 Make it better into the queue.",
	]);
	for (const line of [
		"Curator Clerk put acme/api#2 Add sessions 1st in the queue (was 2nd): Sessions unblock the rest",
		"Curator Clerk sized acme/api#1 Fix the typo S: One string to change",
		"Curator Clerk sized acme/api#2 Add sessions L: Touches the session store",
		"Curator Clerk held acme/api#3 Make it better out of the queue: Unclear: no acceptance criteria",
	]) {
		await expect(ledger).toContainText(line);
	}
	await expect(page.getByRole("list", { name: "Counts" })).toContainText(
		"Held0",
	);
});

test("a failed curator pass changes nothing, and the ledger and Settings say why", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[{ number: 1, title: "Fix the typo" }],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1]);
	const grumpId = await curatorAgent(request, "Grump", [
		'tool hold_task {"task":"acme/api#1","reason":"Not today"}',
		"fail: the model is overloaded",
	]);
	await request.put(`/api/factories/${factoryId}`, {
		data: { curator: { agentId: grumpId, everyMinutes: 30 } },
	});

	await page.goto(`/factory/${factoryId}/overview`);
	await expect(
		page.getByRole("table", { name: "Factory ledger" }),
	).toContainText(
		"Curator Grump's pass failed: the model is overloaded. Nothing changed.",
	);
	await page.getByRole("link", { name: "Tasks" }).click();
	await expect(section(page, "Queue")).toContainText("Fix the typo");
	await expect(section(page, "Held")).toHaveCount(0);
	await page.getByRole("main").getByRole("link", { name: "Settings" }).click();
	await expect(
		page.getByRole("dialog", { name: "Factory settings" }),
	).toContainText(
		/The last pass failed .* ago: the model is overloaded\. Nothing changed\./,
	);
});

test("reaching the daily budget pauses pickup, shows Daily budget reached on Factory and Inbox with spend, shows cost in the finish report, and Keep going today resumes work", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Expensive task",
				body: "@implement cost 0.60 1200 300\n@review cost 0.50 800 200",
			},
			{
				number: 2,
				title: "Waits behind budget",
				body: "@implement cost 0.05\n@review cost 0.05",
			},
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [1, 2]);

	await page.goto(`/factory/${factoryId}/settings`);
	const settings = page.getByRole("dialog", { name: "Factory settings" });
	await settings.getByLabel("Daily budget (USD)").fill("1");
	await settings.getByRole("switch", { name: "On" }).click();
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	const firstRun = await runOfTask(request, seeded.task(1));
	await release(honeypot.gateDir, firstRun.id);

	await expect(section(page, "Finished")).toContainText("Expensive task");
	await expect(section(page, "Queue")).toContainText("Waits behind budget");

	await section(page, "Finished")
		.getByRole("button", { name: /Expensive task/ })
		.click();
	await page
		.getByRole("region", { name: "Task" })
		.getByRole("button", { name: "Open report" })
		.click();
	const report = page.getByRole("dialog", { name: /Expensive task/ });
	await expect(report.getByRole("region", { name: "Outcome" })).toContainText(
		"Estimated cost: $1.10 · 2,500 tokens (2,000 in, 500 out)",
	);
	await expect(
		report.getByRole("region", { name: "Time per step" }),
	).toContainText("$0.60");
	await expect(
		report.getByRole("region", { name: "Time per step" }),
	).toContainText("$0.50");
	await report.getByRole("button", { name: "Close" }).first().click();

	await page.goto("/factory");
	await expect(page.getByText("Daily budget reached").first()).toBeVisible();
	await expect(page.getByText("$1.10 of $1.00 spent today")).toBeVisible();

	await page.goto("/inbox");
	await expect(page.getByText("Daily budget reached")).toBeVisible();
	await expect(page.getByText("$1.10 of $1.00 spent today")).toBeVisible();
	await page.getByRole("button", { name: "Keep going today" }).click();
	await expect(
		page.getByText("Keeping going until local midnight."),
	).toBeVisible();

	const secondRun = await runOfTask(request, seeded.task(2));
	await release(honeypot.gateDir, secondRun.id);
	await page.goto(`/factory/${factoryId}`);
	await expect(section(page, "Finished")).toContainText("Waits behind budget");
});

test("the owner picks a trust profile in Settings: Standard runs edits without asking while still asking before a command", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[{ number: 1, title: "Edit and test", body: "@implement bash echo hi" }],
		honeypot.github,
		{ edits: false },
	);
	const factoryId = await factoryWith(request, seeded, [1]);

	await page.goto(`/factory/${factoryId}/settings`);
	const settings = page.getByRole("dialog", { name: "Factory settings" });
	const group = settings.getByRole("group", { name: "Trust profile" });
	await expect(
		group.getByRole("radio", { name: /Agent's own levels/ }),
	).toBeChecked();
	await expect(group).toContainText(
		"Edits in the run's own copy of the code run without asking. Commands still ask.",
	);
	await group.getByRole("radio", { name: /Standard/ }).check();
	await settings.getByRole("switch", { name: "On" }).click();
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	await expect(page.getByText("Standard")).toBeVisible();
	// Edit ran without asking, so the task stops on the bash command.
	await expect(section(page, "Waiting on you")).toContainText("Edit and test");
	await section(page, "Waiting on you")
		.getByRole("button", { name: /Edit and test/ })
		.click();
	const pane = page.getByRole("region", { name: "Task" });
	await expect(pane).toContainText("echo hi");
	await pane.getByRole("button", { name: "Allow once" }).click();

	const run = await runOfTask(request, seeded.task(1));
	await release(honeypot.gateDir, run.id);
	await expect(section(page, "Finished")).toContainText("Edit and test");
});

test("the live floor shows working agents per step, waiting asks, queue, holds, parked tasks, and belt out as events arrive, passes axe in all themes, and respects reduced motion", async ({
	page,
	request,
	honeypot,
}) => {
	const seeded = await seed(
		request,
		[
			{
				number: 1,
				title: "Build search",
				body: "@implement bash echo verify\n@review bash hold rev",
			},
			{ number: 2, title: "Next in line" },
			{ number: 3, title: "Held by curator" },
			{
				number: 4,
				title: "Blocked task",
				body: '@implement tool report_outcome {"outcome":"failed","note":"Broke on purpose"}',
			},
		],
		honeypot.github,
	);
	const factoryId = await factoryWith(request, seeded, [4, 1, 2, 3]);
	// Hold #3 with a curator pass first.
	const clerkId = await curatorAgent(request, "Clerk", [
		'tool hold_task {"task":"acme/api#3","reason":"Needs spec"}',
	]);
	await request.put(`/api/factories/${factoryId}`, {
		data: { curator: { agentId: clerkId, everyMinutes: 30 } },
	});
	await expect
		.poll(async () => {
			const { factory } = await (
				await request.get(`/api/factories/${factoryId}`)
			).json();
			return factory.counts.held;
		})
		.toBe(1);

	// Run #4 to blocked first (runLimit 1), then #1 starts and waits on `bash echo verify`.
	await request.put(`/api/factories/${factoryId}`, { data: { on: true } });
	const run4 = await runOfTask(request, seeded.task(4));
	await release(honeypot.gateDir, run4.id);
	const run1 = await runOfTask(request, seeded.task(1));

	await page.goto(`/factory/${factoryId}/floor`);
	const implementRoom = page.getByRole("region", { name: "Implement" });
	const reviewRoom = page.getByRole("region", { name: "Review" });
	const beltIn = page.getByRole("region", { name: "Belt in" });
	const parked = page.getByRole("region", { name: "Parked" });
	const beltOut = page.getByRole("region", { name: "Belt out" });
	const upNext = page.getByRole("complementary", { name: "Up next" });

	// #1 waits on you in Implement, #2 is queued, #3 is held, #4 is parked as blocked.
	await expect(implementRoom).toContainText("Build search");
	await expect(implementRoom).toContainText("Scout");
	await expect(implementRoom).toContainText("Waiting on you");
	await expect(upNext).toContainText("Build search");
	await expect(upNext).toContainText("Next in line");
	await expect(upNext).toContainText("Held by curator");
	await expect(beltIn).toContainText("api#2");
	await expect(beltIn).toContainText("api#3");
	await expect(parked).toContainText("Blocked task");
	await expect(parked).toContainText("Held: Needs spec");

	// Axe accessibility check across all five Primepaw themes while live tasks populate every region.
	for (const theme of themes) {
		await page.evaluate(
			async ({ id, appearance }) => {
				const root = document.documentElement;
				root.dataset.theme = id;
				root.dataset.appearance = appearance;
				root.classList.toggle("dark", appearance === "dark");
				// Wait for theme-switch color transitions to finish before measuring contrast.
				await new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				);
				await Promise.allSettled(
					document
						.getAnimations()
						.filter((animation) => animation instanceof CSSTransition)
						.map((animation) => animation.finished),
				);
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
		expect(report, `axe violations on floor in theme ${theme.id}`).toEqual([]);
	}

	// Answer #1's command request and release implement gate -> #1 moves live to Review room.
	const reqs = (
		await (
			await request.get(
				`/api/permissions/requests?waiting=true&runId=${run1.id}`,
			)
		).json()
	).requests as { id: string }[];
	expect(reqs).toHaveLength(1);
	await request.post(`/api/permissions/requests/${reqs[0]?.id}/answer`, {
		data: { decision: "allow" },
	});
	await release(honeypot.gateDir, run1.id);

	// Allow review's `bash hold rev` so #1 sits in Review room while we verify live handoff & reduced motion.
	await expect
		.poll(async () => {
			const list = (
				await (
					await request.get(
						`/api/permissions/requests?waiting=true&runId=${run1.id}`,
					)
				).json()
			).requests as { id: string }[];
			if (list.length === 0) return false;
			await request.post(`/api/permissions/requests/${list[0]?.id}/answer`, {
				data: { decision: "allow" },
			});
			return true;
		})
		.toBe(true);

	await expect(reviewRoom).toContainText("Build search");
	await expect(reviewRoom).toContainText("Scout");

	// Reduced motion disables all CSS animations on the live floor.
	await page.emulateMedia({ reducedMotion: "reduce" });
	const runningAnimations = await page.evaluate(() =>
		[...document.querySelectorAll("main *")]
			.map((el) => getComputedStyle(el).animationName)
			.filter((name) => name !== "none"),
	);
	expect(runningAnimations).toEqual([]);

	// Release review gate -> #1 finishes and lands on Belt out.
	const reviewGate = `${honeypot.gateDir}/${run1.id}-rev.held`;
	await expect.poll(() => existsSync(reviewGate)).toBe(true);
	await rm(reviewGate);
	await expect(beltOut).toContainText("api#1");
});
