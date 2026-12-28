import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import { themes } from "../libs/ui/src/themes/registry.ts";
import { allowEdits, expect, test } from "./fixtures.ts";

const statusLabels = {
	backlog: [],
	ready: ["status: ready"],
	in_progress: [],
	in_review: [],
	done: [],
};

async function newAgent(request: APIRequestContext, name: string) {
	const response = await request.post("/api/agents", {
		data: { name, profile: { systemPrompt: "", skills: [], mcpServers: {} } },
	});
	expect(response.status()).toBe(201);
	const agentId = (await response.json()).agent.id as string;
	await allowEdits(request, agentId);
	return agentId;
}

async function checkAllThemesAxe(page: Page, context: string) {
	for (const theme of themes) {
		await page.evaluate(
			async ({ id, appearance }) => {
				const root = document.documentElement;
				root.dataset.theme = id;
				root.dataset.appearance = appearance;
				root.classList.toggle("dark", appearance === "dark");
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
		expect(report, `axe violations on ${context} in theme ${theme.id}`).toEqual(
			[],
		);
	}
}

test("the Playbooks page lists seed playbooks, validates missing briefs, and creates, edits, and deletes a custom playbook", async ({
	page,
}) => {
	await page.goto("/playbooks");
	const bugFix = page.getByRole("region", { name: "Bug fix", exact: true });
	const feature = page.getByRole("region", { name: "Feature", exact: true });
	await expect(bugFix).toBeVisible();
	await expect(feature).toBeVisible();
	await expect(
		bugFix.getByRole("region", { name: "Step graph for Bug fix" }),
	).toBeVisible();
	await expect(
		feature.getByRole("region", { name: "Step graph for Feature" }),
	).toBeVisible();

	// Create a new playbook: missing brief is rejected and creates nothing.
	await page.getByRole("button", { name: "New playbook" }).click();
	const dialog = page.getByRole("dialog", { name: "New playbook" });
	await dialog.getByLabel("Playbook name").fill("Docs update");
	await dialog
		.getByLabel("Tasks it fits")
		.fill("Documentation fixes, guides, and README improvements.");
	await dialog
		.getByLabel("Brief for Implement")
		.fill("Keep prose plain and link all files.");
	await dialog.getByRole("button", { name: "Create playbook" }).click();
	await expect(dialog.getByRole("alert")).toContainText(
		"Missing a brief for Review.",
	);
	await expect(
		page.getByRole("region", { name: "Docs update", exact: true }),
	).toHaveCount(0);

	// Fill the remaining brief and save.
	await dialog
		.getByLabel("Brief for Review")
		.fill("Verify links resolve and wording matches docs/domain.md.");
	await dialog.getByRole("button", { name: "Create playbook" }).click();
	await expect(dialog).toBeHidden();

	const docsCard = page.getByRole("region", {
		name: "Docs update",
		exact: true,
	});
	await expect(docsCard).toBeVisible();
	await expect(docsCard).toContainText("Keep prose plain and link all files.");

	// Survives reload.
	await page.reload();
	await expect(
		page.getByRole("region", { name: "Docs update", exact: true }),
	).toBeVisible();

	// Edit its name and a step brief.
	await page
		.getByRole("region", { name: "Docs update", exact: true })
		.getByRole("button", { name: "Edit" })
		.click();
	const editDialog = page.getByRole("dialog", {
		name: "Edit playbook: Docs update",
	});
	await editDialog.getByLabel("Playbook name").fill("Documentation");
	await editDialog
		.getByLabel("Brief for Review")
		.fill("Check every link and verify commands match package.json.");
	await editDialog.getByRole("button", { name: "Save playbook" }).click();
	await expect(editDialog).toBeHidden();

	const updatedCard = page.getByRole("region", {
		name: "Documentation",
		exact: true,
	});
	await expect(updatedCard).toBeVisible();
	await expect(updatedCard).toContainText(
		"Check every link and verify commands match package.json.",
	);

	await page.reload();
	await expect(
		page.getByRole("region", { name: "Documentation", exact: true }),
	).toBeVisible();

	// Delete the custom playbook.
	await page
		.getByRole("region", { name: "Documentation", exact: true })
		.getByRole("button", { name: "Delete" })
		.click();
	await expect(
		page.getByRole("region", { name: "Documentation", exact: true }),
	).toHaveCount(0);
});

test("the Workflows page shows step graphs, validates workflow rules live, and creates and edits a custom 3-step workflow", async ({
	page,
}) => {
	await page.goto("/workflows");
	const seed = page.getByRole("region", {
		name: "Implement, then review",
		exact: true,
	});
	const feature = page.getByRole("region", {
		name: "Plan, implement, then review",
		exact: true,
	});
	await expect(seed).toBeVisible();
	await expect(feature).toBeVisible();
	await expect(
		seed.getByRole("region", { name: "Step graph for Implement, then review" }),
	).toBeVisible();
	await expect(
		feature.getByRole("region", {
			name: "Step graph for Plan, implement, then review",
		}),
	).toBeVisible();

	await page.getByRole("button", { name: "New workflow" }).click();
	const dialog = page.getByRole("dialog", { name: "New workflow" });
	await dialog.getByLabel("Workflow name").fill("Triage, implement, review");

	// Rename step 1 to triage and add implement + review.
	const step1 = dialog.getByRole("listitem", { name: "Step 1" });
	await step1.getByLabel("Step ID").fill("triage");
	await step1.getByLabel("Step name").fill("Triage");
	await step1.getByLabel("Staffed by").selectOption("factory");
	await step1
		.getByLabel("Step instructions")
		.fill("Reproduce the issue and identify the root cause.");

	await dialog.getByRole("button", { name: "Add step" }).click();
	const step2 = dialog.getByRole("listitem", { name: "Step 2" });
	await step2.getByLabel("Step ID").fill("implement");
	await step2.getByLabel("Step name").fill("Implement");
	await step2.getByLabel("Staffed by").selectOption("assignee");
	await step2.getByLabel("Step instructions").fill("Make the change.");

	// Live validation flags triage (which has no outgoing transition and is unreachable from entry).
	const validation = dialog.getByRole("alert", { name: "Workflow validation" });
	await expect(validation).toContainText(
		"the step triage has no outgoing transition",
	);
	await expect(validation).toContainText(
		"the step triage cannot be reached from the entry step",
	);

	// Add step 3 (review).
	await dialog.getByRole("button", { name: "Add step" }).click();
	const step3 = dialog.getByRole("listitem", { name: "Step 3" });
	await step3.getByLabel("Step ID").fill("review");
	await step3.getByLabel("Step name").fill("Review");
	await step3.getByLabel("Staffed by").selectOption("factory");
	await step3.getByLabel("Step instructions").fill("Review the diff.");

	await dialog.getByLabel("Entry step").selectOption("triage");

	// Wire transitions: triage -> implement (done), triage -> failed (failed),
	// implement -> review (done), review -> done (approved), review -> implement (changes_requested).
	const tr1 = dialog.getByRole("listitem", { name: "Transition 1" });
	await tr1.getByLabel("From step").selectOption("triage");
	await tr1.getByLabel("Outcome").fill("done");
	await tr1.getByLabel("To").selectOption("implement");

	const tr2 = dialog.getByRole("listitem", { name: "Transition 2" });
	await tr2.getByLabel("From step").selectOption("triage");
	await tr2.getByLabel("Outcome").fill("failed");
	await tr2.getByLabel("To").selectOption("failed");

	await dialog.getByRole("button", { name: "Add transition" }).click();
	const tr3 = dialog.getByRole("listitem", { name: "Transition 3" });
	await tr3.getByLabel("From step").selectOption("implement");
	await tr3.getByLabel("Outcome").fill("done");
	await tr3.getByLabel("To").selectOption("review");

	await dialog.getByRole("button", { name: "Add transition" }).click();
	const tr4 = dialog.getByRole("listitem", { name: "Transition 4" });
	await tr4.getByLabel("From step").selectOption("review");
	await tr4.getByLabel("Outcome").fill("failed");
	await tr4.getByLabel("To").selectOption("failed");

	// With no transition to done, live validation reports no path to done.
	await expect(validation).toContainText(
		"no path from the entry step ends at done",
	);

	await dialog.getByRole("button", { name: "Add transition" }).click();
	const tr5 = dialog.getByRole("listitem", { name: "Transition 5" });
	await tr5.getByLabel("From step").selectOption("review");
	await tr5.getByLabel("Outcome").fill("approved");
	await tr5.getByLabel("To").selectOption("done");

	await dialog.getByRole("button", { name: "Add transition" }).click();
	const tr6 = dialog.getByRole("listitem", { name: "Transition 6" });
	await tr6.getByLabel("From step").selectOption("review");
	await tr6.getByLabel("Outcome").fill("changes_requested");
	await tr6.getByLabel("To").selectOption("implement");

	// All rules pass and the live preview step graph reflects every step & loop.
	await expect(validation).toHaveCount(0);
	const preview = dialog.getByRole("region", { name: "Preview step graph" });
	await expect(preview).toContainText("Triage");
	await expect(preview).toContainText("Implement");
	await expect(preview).toContainText("Review");
	await expect(preview).toContainText("Review → Implement (changes requested)");

	await dialog.getByRole("button", { name: "Create workflow" }).click();
	await expect(dialog).toBeHidden();

	const customCard = page.getByRole("region", {
		name: "Triage, implement, review",
		exact: true,
	});
	await expect(customCard).toBeVisible();
	await expect(
		customCard.getByRole("list", { name: "Triage outcomes" }),
	).toContainText("done → Implement");

	// Persists after reload.
	await page.reload();
	await expect(
		page.getByRole("region", {
			name: "Triage, implement, review",
			exact: true,
		}),
	).toBeVisible();

	// Edit the workflow and confirm the edit persists.
	await page
		.getByRole("region", { name: "Triage, implement, review", exact: true })
		.getByRole("button", { name: "Edit" })
		.click();
	const editDialog = page.getByRole("dialog", {
		name: "Edit workflow: Triage, implement, review",
	});
	await editDialog
		.getByLabel("Workflow name")
		.fill("Triage, implement, then review");
	await editDialog.getByRole("button", { name: "Save workflow" }).click();
	await expect(editDialog).toBeHidden();

	await page.reload();
	await expect(
		page.getByRole("region", {
			name: "Triage, implement, then review",
			exact: true,
		}),
	).toBeVisible();
});

test("factory settings configure default playbook, label rules, and step agents, and task playbook overrides persist across restart until reset", async ({
	page,
	request,
	honeypot,
}) => {
	honeypot.github.issues("acme/api").push(
		{
			number: 1,
			title: "Crash on empty cart",
			body: "Returns 500.",
			labels: ["status: ready", "bug"],
		},
		{
			number: 2,
			title: "Add export button",
			body: "Export CSV.",
			labels: ["status: ready"],
		},
	);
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
	const scoutId = await newAgent(request, "Scout");
	await newAgent(request, "Planner");
	await newAgent(request, "Critic");

	const factoryRes = await request.post("/api/factories", {
		data: { boardId },
	});
	expect(factoryRes.status()).toBe(201);
	const factoryId = (await factoryRes.json()).factory.id as string;

	const { tasks } = await (await request.get(`/api/boards/${boardId}`)).json();
	for (const task of tasks as { id: string }[]) {
		const res = await request.put(`/api/tasks/${task.id}/agent`, {
			data: { agentId: scoutId },
		});
		expect(res.status()).toBe(200);
	}

	// Configure Factory Settings: Default playbook -> Feature, Planner for Plan, Critic for Review, keep bug -> Bug fix rule.
	await page.goto(`/factory/${factoryId}/settings`);
	const settings = page.getByRole("dialog", { name: "Factory settings" });
	await settings
		.getByLabel("Default playbook")
		.selectOption({ label: "Feature" });
	await settings
		.getByLabel("Agent for Plan")
		.selectOption({ label: "Planner" });
	await settings
		.getByLabel("Agent for Review")
		.selectOption({ label: "Critic" });
	await expect(settings.getByLabel("Rule label").first()).toHaveValue("bug");
	await settings.getByRole("button", { name: "Save" }).click();
	await expect(settings).toBeHidden();

	const queue = page
		.getByRole("navigation", { name: "Tasks" })
		.getByRole("region", { name: "Queue", exact: true });
	const pane = page.getByRole("region", { name: "Task" });
	const playbookSection = pane.getByRole("region", { name: "Playbook" });

	// Unlabeled task gets Feature (Default playbook).
	await queue.getByRole("button", { name: /Add export button/ }).click();
	await expect(playbookSection.getByLabel("Playbook")).toContainText("Feature");
	await expect(playbookSection).toContainText("Default playbook");

	// Bug-labeled task gets Bug fix (Label rule: bug).
	await queue.getByRole("button", { name: /Crash on empty cart/ }).click();
	await expect(playbookSection).toContainText("Label rule: bug");
	await expect(
		playbookSection.getByLabel("Playbook").locator("option:checked"),
	).toHaveText("Bug fix");

	// Override the bug task to Feature -> shows Owner override.
	await playbookSection
		.getByLabel("Playbook")
		.selectOption({ label: "Feature" });
	await expect(playbookSection).toContainText("Owner override");
	await expect(
		playbookSection.getByRole("button", { name: "Reset playbook" }),
	).toBeVisible();

	// Restart the server and reload -> Owner override persists.
	await honeypot.restart();
	await page.reload();
	await expect(playbookSection).toContainText("Owner override");
	await expect(
		playbookSection.getByLabel("Playbook").locator("option:checked"),
	).toHaveText("Feature");

	// Reset playbook returns it to Bug fix (Label rule: bug).
	await playbookSection.getByRole("button", { name: "Reset playbook" }).click();
	await expect(playbookSection).toContainText("Label rule: bug");
	await expect(
		playbookSection.getByLabel("Playbook").locator("option:checked"),
	).toHaveText("Bug fix");
});

test("Playbooks and Workflows pages and their editors pass axe across all five Primepaw themes", async ({
	page,
}) => {
	await page.goto("/playbooks");
	await expect(
		page.getByRole("region", { name: "Bug fix", exact: true }),
	).toBeVisible();
	await checkAllThemesAxe(page, "/playbooks");

	await page.getByRole("button", { name: "New playbook" }).click();
	await expect(
		page.getByRole("dialog", { name: "New playbook" }),
	).toBeVisible();
	await checkAllThemesAxe(page, "/playbooks new playbook dialog");
	await page.getByRole("button", { name: "Cancel" }).click();

	await page.goto("/workflows");
	await expect(
		page.getByRole("region", { name: "Implement, then review", exact: true }),
	).toBeVisible();
	await checkAllThemesAxe(page, "/workflows");

	await page.getByRole("button", { name: "New workflow" }).click();
	await expect(
		page.getByRole("dialog", { name: "New workflow" }),
	).toBeVisible();
	await checkAllThemesAxe(page, "/workflows new workflow dialog");
});
