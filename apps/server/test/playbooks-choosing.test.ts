import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hc } from "hono/client";
import { expect, test } from "vitest";
import type { AppType } from "../src/app.ts";
import {
	choosePlaybookByRule,
	defaultPlaybookRules,
	type FactoryId,
} from "../src/modules/factories/model.ts";
import {
	bugFixPlaybook,
	featurePlaybook,
	type PlaybookId,
} from "../src/modules/playbooks/model.ts";
import type { RunId } from "../src/modules/runs/model.ts";
import {
	featureWorkflow,
	StepId,
	seedWorkflow,
} from "../src/modules/workflows/model.ts";
import {
	type Api,
	assign,
	factoryOn,
	gitHub,
	ok,
	readFactory,
	ready,
	release,
	runOf,
	serve,
	timeout,
	until,
} from "./factory-support.ts";
import { playbookEvalFixture } from "./playbook-eval-fixture.ts";
import { errorOf, startFresh, tempDbPath } from "./support.ts";

const ref = (number: number) => `acme/api#${number}`;

const size = (number: number, s: string, reason: string) =>
	`tool size_task ${JSON.stringify({ task: ref(number), size: s, reason })}`;
const order = (numbers: number[], reason: string) =>
	`tool set_queue_order ${JSON.stringify({ tasks: numbers.map(ref), reason })}`;
const pick = (number: number, playbook: string, reason: string) =>
	`tool pick_playbook ${JSON.stringify({ task: ref(number), playbook, reason })}`;

async function curatorAgent(api: Api, script: string[], name = "Clerk") {
	const { agent } = await ok(
		api.agents.$post({
			json: {
				name,
				profile: {
					systemPrompt: script.join("\n"),
					skills: [],
					mcpServers: {},
				},
			},
		}),
		201,
	);
	return agent;
}

async function passAfter(
	api: Api,
	factoryId: FactoryId,
	before: string | undefined,
) {
	return until(async () => {
		const pass = (await readFactory(api, factoryId)).curator?.lastPass;
		if (pass === undefined || pass.id === before || pass.state === "running") {
			throw new Error("no new pass has ended yet");
		}
		return pass;
	});
}

async function curate(api: Api, factoryId: FactoryId, script: string[]) {
	const agent = await curatorAgent(api, script);
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId },
			json: { curator: { agentId: agent.id, everyMinutes: 30 } },
		}),
	);
	return { agent, pass: await passAfter(api, factoryId, undefined) };
}

async function ended(api: Api, runId: RunId) {
	return until(async () => {
		const { run } = await ok(api.runs[":runId"].$get({ param: { runId } }));
		if (run.state.kind === "running" || run.state.kind === "waiting") {
			throw new Error(`run ${runId} is still ${run.state.kind}`);
		}
		return run;
	});
}

async function deliveredBriefs(api: Api, runId: RunId) {
	const { parts } = await ok(
		api.runs[":runId"].parts.$get({ param: { runId } }),
	);
	const byVisit = new Map<number, string>();
	for (const entry of parts) {
		if (
			entry.visit !== undefined &&
			entry.part.kind === "tool_call" &&
			entry.part.name === "Edit" &&
			typeof entry.part.input.brief === "string"
		) {
			byVisit.set(entry.visit, entry.part.input.brief);
		}
	}
	return byVisit;
}

test("eval fixture: default Feature playbook and bug -> Bug fix rule classify all 10 cases including prompt-injection issues", {
	timeout,
}, async () => {
	expect(playbookEvalFixture).toHaveLength(10);
	expect(
		playbookEvalFixture.filter((c) => c.expectedPlaybook === "Bug fix"),
	).toHaveLength(5);
	expect(
		playbookEvalFixture.filter((c) => c.expectedPlaybook === "Feature"),
	).toHaveLength(5);
	expect(
		playbookEvalFixture.filter((c) => c.promptInjection === true).length,
	).toBeGreaterThanOrEqual(2);

	const byId = new Map([
		[bugFixPlaybook.id, bugFixPlaybook],
		[featurePlaybook.id, featurePlaybook],
	]);
	for (const sample of playbookEvalFixture) {
		const resolved = choosePlaybookByRule(
			sample.labels,
			defaultPlaybookRules,
			featurePlaybook.id,
			byId,
		);
		expect(resolved.name, `pure resolution for #${sample.number}`).toBe(
			sample.expectedPlaybook,
		);
		expect(resolved.source).toBe(
			sample.expectedPlaybook === "Bug fix" ? "rule" : "default",
		);
	}

	const github = await gitHub(
		playbookEvalFixture.map((sample) => ({
			number: sample.number,
			title: sample.title,
			body: sample.body,
			labels: [...sample.labels],
		})),
	);
	const { api, server } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	expect(factory.playbookRules).toEqual(defaultPlaybookRules);

	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { defaultPlaybookId: featurePlaybook.id },
		}),
	);
	for (const sample of playbookEvalFixture) {
		await assign(api, tasks(sample.number), agent.id);
	}

	const detail = await readFactory(api, factory.id);
	for (const sample of playbookEvalFixture) {
		const entry = detail.tasks.find(
			(candidate) => candidate.task.issue.number === sample.number,
		);
		expect(entry, `task #${sample.number} on factory`).toBeDefined();
		expect(
			entry?.playbook.name,
			`factory resolution for #${sample.number}`,
		).toBe(sample.expectedPlaybook);
		expect(entry?.playbook.source).toBe(
			sample.expectedPlaybook === "Bug fix" ? "rule" : "default",
		);
		if (sample.expectedPlaybook === "Bug fix") {
			expect(entry?.playbook.reason).toBe("bug");
		}
	}
});

test("custom label rules support priority order, case-insensitivity, empty rules, validation, and 409 on delete", {
	timeout,
}, async () => {
	const github = await gitHub([
		{
			number: 1,
			title: "Enhancement task",
			labels: ["status: ready", "Enhancement"],
		},
		{
			number: 2,
			title: "Both bug and enhancement",
			labels: ["status: ready", "bug", "enhancement"],
		},
		{
			number: 3,
			title: "Only bug",
			labels: ["status: ready", "BUG"],
		},
	]);
	const { api, server } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	for (const n of [1, 2, 3]) await assign(api, tasks(n), agent.id);

	// Create a custom playbook to verify delete protection via playbook rules.
	const { playbook: spike } = await ok(
		api.playbooks.$post({
			json: {
				name: "Spike",
				fits: "Timeboxed explorations.",
				workflow: seedWorkflow.id,
				briefs: {
					implement: "Prototype the idea.",
					review: "Summarize findings.",
				},
			},
		}),
		201,
	);

	// Duplicate labels (ignoring case) fail with 400 invalid_request.
	const dup = await api.factories[":factoryId"].$put({
		param: { factoryId: factory.id },
		json: {
			playbookRules: [
				{ label: "enhancement", playbookId: featurePlaybook.id },
				{ label: "ENHANCEMENT", playbookId: spike.id },
			],
		},
	});
	expect(dup.status).toBe(400);
	expect(await errorOf(dup)).toMatchObject({
		code: "invalid_request",
		issues: [
			{
				path: "playbookRules.1.label",
				message: "duplicate label rule for ENHANCEMENT",
			},
		],
	});

	// Unknown playbook in a rule fails with 404.
	const unknownPb = await api.factories[":factoryId"].$put({
		param: { factoryId: factory.id },
		json: {
			playbookRules: [
				{
					label: "spike",
					playbookId: "00000000-0000-4000-8000-000000000099" as PlaybookId,
				},
			],
		},
	});
	expect(unknownPb.status).toBe(404);

	// Order matters: `enhancement -> Feature` before `bug -> Spike`.
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: {
				playbookRules: [
					{ label: "enhancement", playbookId: featurePlaybook.id },
					{ label: "bug", playbookId: spike.id },
				],
			},
		}),
	);
	const detail = await readFactory(api, factory.id);
	const pbOf = (n: number) =>
		detail.tasks.find((e) => e.task.issue.number === n)?.playbook;
	expect(pbOf(1)).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		source: "rule",
		reason: "enhancement",
	});
	expect(
		pbOf(2),
		"first matching rule wins when an issue has both labels",
	).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		source: "rule",
		reason: "enhancement",
	});
	expect(pbOf(3)).toMatchObject({
		id: spike.id,
		name: "Spike",
		source: "rule",
		reason: "bug",
	});

	// Deleting Spike fails with 409 because a rule references it.
	const blocked = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: spike.id },
	});
	expect(blocked.status).toBe(409);
	expect(await errorOf(blocked)).toEqual({
		code: "conflict",
		message: "a factory's playbook rules reference this playbook",
	});

	// Empty rules `[]` override the default `bug -> Bug fix` rule.
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: {
				defaultPlaybookId: featurePlaybook.id,
				playbookRules: [],
			},
		}),
	);
	const cleared = await readFactory(api, factory.id);
	expect(cleared.playbookRules).toEqual([]);
	for (const n of [1, 2, 3]) {
		expect(
			cleared.tasks.find((e) => e.task.issue.number === n)?.playbook,
		).toMatchObject({
			id: featurePlaybook.id,
			source: "default",
		});
	}

	// Now Spike is no longer referenced by any rule and can be deleted.
	const removed = await api.playbooks[":playbookId"].$delete({
		param: { playbookId: spike.id },
	});
	expect(removed.status).toBe(204);
});

test("curator pick_playbook works alongside size_task and set_queue_order, logs ledger lines, and pickup runs each task's picked playbook", {
	timeout,
}, async () => {
	const github = await gitHub([
		ready(
			1,
			"Fix crash in checkout",
			[
				'@implement tool report_outcome {"outcome":"done","note":"Fixed null deref."}',
				'@review tool report_outcome {"outcome":"approved","note":"Verified regression test."}',
			].join("\n"),
		),
		ready(
			2,
			"Add export dialog",
			[
				'@plan tool report_outcome {"outcome":"done","note":"Plan: add ExportDialog and endpoint."}',
				'@implement tool report_outcome {"outcome":"done","note":"Built export dialog."}',
				'@review tool report_outcome {"outcome":"approved","note":"Matches plan."}',
			].join("\n"),
		),
	]);
	const { api, gateDir, server } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	await assign(api, tasks(1), agent.id);
	await assign(api, tasks(2), agent.id);

	const { pass } = await curate(api, factory.id, [
		size(1, "S", "Isolated null check"),
		size(2, "M", "New dialog and API endpoint"),
		pick(1, "Bug fix", "Reproducible crash with a small fix"),
		pick(2, "Feature", "Multi-file addition with new UI"),
		order([2, 1], "Feature first"),
	]);
	expect(pass.state).toBe("finished");

	const curated = await readFactory(api, factory.id);
	expect(curated.tasks.map((e) => e.task.issue.number)).toEqual([2, 1]);
	const entry1 = curated.tasks.find((e) => e.task.issue.number === 1);
	const entry2 = curated.tasks.find((e) => e.task.issue.number === 2);
	expect(entry1?.playbook).toMatchObject({
		id: bugFixPlaybook.id,
		name: "Bug fix",
		workflowId: seedWorkflow.id,
		source: "curator",
		reason: "Reproducible crash with a small fix",
	});
	expect(entry2?.playbook).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		workflowId: featureWorkflow.id,
		source: "curator",
		reason: "Multi-file addition with new UI",
	});

	const { ledger } = await ok(
		api.factories[":factoryId"].ledger.$get({
			param: { factoryId: factory.id },
		}),
	);
	expect(ledger).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "playbook_picked",
				agent: expect.objectContaining({ name: "Clerk" }),
				task: expect.objectContaining({ ref: "acme/api#2" }),
				playbook: { id: featurePlaybook.id, name: "Feature" },
				from: { id: bugFixPlaybook.id, name: "Bug fix" },
				reason: "Multi-file addition with new UI",
			}),
			expect.objectContaining({
				kind: "playbook_picked",
				agent: expect.objectContaining({ name: "Clerk" }),
				task: expect.objectContaining({ ref: "acme/api#1" }),
				playbook: { id: bugFixPlaybook.id, name: "Bug fix" },
				reason: "Reproducible crash with a small fix",
			}),
		]),
	);

	// Turn factory on with runLimit 2 and verify each run uses its picked playbook and briefs.
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { on: true, runLimit: 2 },
		}),
	);
	const run1 = await runOf(api, tasks(1));
	const run2 = await runOf(api, tasks(2));
	await release(gateDir, run1.id);
	await release(gateDir, run2.id);

	const done1 = await ended(api, run1.id);
	const done2 = await ended(api, run2.id);
	expect(done1.state.kind).toBe("succeeded");
	expect(done2.state.kind).toBe("succeeded");
	expect(done1.playbook).toEqual({
		id: bugFixPlaybook.id,
		name: "Bug fix",
	});
	expect(done1.workflow?.steps.map((s) => s.step)).toEqual([
		"implement",
		"review",
	]);
	expect(done2.playbook).toEqual({
		id: featurePlaybook.id,
		name: "Feature",
	});
	expect(done2.workflow?.steps.map((s) => s.step)).toEqual([
		"plan",
		"implement",
		"review",
	]);

	const briefs1 = await deliveredBriefs(api, run1.id);
	const briefs2 = await deliveredBriefs(api, run2.id);
	expect(briefs1.get(0)).toContain(
		bugFixPlaybook.briefs[StepId.parse("implement")],
	);
	expect(briefs2.get(0)).toContain(
		featurePlaybook.briefs[StepId.parse("plan")],
	);
	expect(briefs2.get(1)).toContain(
		featurePlaybook.briefs[StepId.parse("implement")],
	);
});

test("a failed curator pass applies zero playbook picks", {
	timeout,
}, async () => {
	const github = await gitHub([ready(1, "Add billing dashboard")]);
	const { api, server } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	await assign(api, tasks(1), agent.id);

	const { pass } = await curate(api, factory.id, [
		pick(1, "Feature", "New dashboard view"),
		"fail: curator crashed mid-pass",
	]);
	expect(pass.state).toBe("failed");

	const detail = await readFactory(api, factory.id);
	const entry = detail.tasks.find((e) => e.task.issue.number === 1);
	expect(entry?.playbook).toMatchObject({
		id: bugFixPlaybook.id,
		source: "default",
	});

	const { ledger } = await ok(
		api.factories[":factoryId"].ledger.$get({
			param: { factoryId: factory.id },
		}),
	);
	expect(ledger.some((e) => e.kind === "playbook_picked")).toBe(false);
	expect(ledger.some((e) => e.kind === "curator_failed")).toBe(true);
});

test("owner playbook override persists across restart, blocks curator picks (including concurrent pass race), logs ledger entries, and clearing hands it back", {
	timeout,
}, async () => {
	const dbPath = tempDbPath();
	const github = await gitHub([ready(1, "Task one"), ready(2, "Task two")]);
	const first = await serve(github, dbPath);
	const { agent, factory, tasks } = await factoryOn(
		first.api,
		first.server.url,
	);
	const task1 = tasks(1);
	const task2 = tasks(2);
	await assign(first.api, task1, agent.id);
	await assign(first.api, task2, agent.id);

	// 404 on unknown task or unknown playbook.
	const badTask = await first.api.factories[":factoryId"].tasks[
		":taskId"
	].playbook.$put({
		param: {
			factoryId: factory.id,
			taskId: "00000000-0000-4000-8000-000000000099",
		},
		json: { playbookId: featurePlaybook.id },
	});
	expect(badTask.status).toBe(404);
	const badPlaybook = await first.api.factories[":factoryId"].tasks[
		":taskId"
	].playbook.$put({
		param: { factoryId: factory.id, taskId: task1 },
		json: { playbookId: "00000000-0000-4000-8000-000000000099" },
	});
	expect(badPlaybook.status).toBe(404);

	// Owner overrides task 1 to Feature.
	const { factory: overridden } = await ok(
		first.api.factories[":factoryId"].tasks[":taskId"].playbook.$put({
			param: { factoryId: factory.id, taskId: task1 },
			json: { playbookId: featurePlaybook.id },
		}),
	);
	expect(
		overridden.tasks.find((e) => e.task.id === task1)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		source: "owner",
	});

	// Restart server and verify owner override persists.
	await first.server.stop();
	const restarted = await startFresh(dbPath, {
		github: github.config,
		runtime: { kind: "stub", gateDir: first.gateDir },
	});
	const api = hc<AppType>(restarted.url.href).api;
	const afterRestart = await readFactory(api, factory.id);
	expect(
		afterRestart.tasks.find((e) => e.task.id === task1)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		name: "Feature",
		source: "owner",
	});

	// Start a curator pass that tries to pick Bug fix for task 1 (already owner-overridden)
	// AND picks Feature for task 2, then waits on a gate so we can override task 2 concurrently!
	const clerk = await curatorAgent(api, [
		pick(1, "Bug fix", "Attempt to overwrite owner override"),
		pick(2, "Feature", "Picked before concurrent owner override"),
		"wait race-pass",
	]);
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { curator: { agentId: clerk.id, everyMinutes: 30 } },
		}),
	);

	// Wait until the pass has executed its tool calls and reached the wait gate.
	const waitGate = join(first.gateDir, "race-pass.held");
	await until(async () => {
		if (!existsSync(waitGate)) throw new Error("pass not at wait gate yet");
	});

	// Concurrently, the owner overrides task 2 to Bug fix while the pass is still running.
	await ok(
		api.factories[":factoryId"].tasks[":taskId"].playbook.$put({
			param: { factoryId: factory.id, taskId: task2 },
			json: { playbookId: bugFixPlaybook.id },
		}),
	);
	rmSync(waitGate);

	const pass1 = await passAfter(api, factory.id, undefined);
	expect(pass1.state).toBe("finished");

	const afterPass = await readFactory(api, factory.id);
	expect(
		afterPass.tasks.find((e) => e.task.id === task1)?.playbook,
		"owner override from before the pass wins",
	).toMatchObject({
		id: featurePlaybook.id,
		source: "owner",
	});
	expect(
		afterPass.tasks.find((e) => e.task.id === task2)?.playbook,
		"concurrent owner override during the pass wins",
	).toMatchObject({
		id: bugFixPlaybook.id,
		source: "owner",
	});

	// Update clerk to not wait, then clear task 2's owner override on the unchanged queue:
	// clearing must change the fingerprint and wake the curator without needing a sync.
	await ok(
		api.agents[":agentId"].$put({
			param: { agentId: clerk.id },
			json: {
				name: "Clerk",
				profile: {
					systemPrompt: [
						pick(1, "Bug fix", "Still refused for task 1"),
						pick(2, "Feature", "Picked after owner cleared override"),
					].join("\n"),
					skills: [],
					mcpServers: {},
				},
			},
		}),
	);
	await ok(
		api.factories[":factoryId"].tasks[":taskId"].playbook.$put({
			param: { factoryId: factory.id, taskId: task2 },
			json: { playbookId: null },
		}),
	);

	const pass2 = await passAfter(api, factory.id, pass1.id);
	expect(pass2.state).toBe("finished");
	const afterSecondPass = await readFactory(api, factory.id);
	expect(
		afterSecondPass.tasks.find((e) => e.task.id === task1)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		source: "owner",
	});
	expect(
		afterSecondPass.tasks.find((e) => e.task.id === task2)?.playbook,
	).toMatchObject({
		id: featurePlaybook.id,
		source: "curator",
		reason: "Picked after owner cleared override",
	});

	// Verify ledger contains playbook_overridden, playbook_cleared, and playbook_picked.
	const { ledger } = await ok(
		api.factories[":factoryId"].ledger.$get({
			param: { factoryId: factory.id },
		}),
	);
	expect(ledger).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "playbook_overridden",
				task: expect.objectContaining({ ref: "acme/api#1" }),
				playbook: { id: featurePlaybook.id, name: "Feature" },
				from: { id: bugFixPlaybook.id, name: "Bug fix" },
			}),
			expect.objectContaining({
				kind: "playbook_cleared",
				task: expect.objectContaining({ ref: "acme/api#2" }),
			}),
			expect.objectContaining({
				kind: "playbook_picked",
				task: expect.objectContaining({ ref: "acme/api#2" }),
				playbook: { id: featurePlaybook.id, name: "Feature" },
				reason: "Picked after owner cleared override",
			}),
		]),
	);
});

test("changing a task's playbook while its run is live keeps the live run fixed and applies the new playbook on Retry", {
	timeout,
}, async () => {
	const github = await gitHub([
		ready(
			1,
			"Flaky export task",
			[
				'@implement tool report_outcome {"outcome":"failed","note":"Needs a plan first."}',
				'@plan tool report_outcome {"outcome":"done","note":"Planned the full flow."}',
				'@review tool report_outcome {"outcome":"approved","note":"Approved."}',
			].join("\n"),
		),
	]);
	const { api, gateDir, server } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	const taskId = tasks(1);

	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { on: true },
		}),
	);
	await assign(api, taskId, agent.id);
	const firstRun = await runOf(api, taskId);
	expect(firstRun.playbook).toEqual({
		id: bugFixPlaybook.id,
		name: "Bug fix",
	});

	// While the first run is live at its gate, override this task's playbook to Feature.
	const { factory: updated } = await ok(
		api.factories[":factoryId"].tasks[":taskId"].playbook.$put({
			param: { factoryId: factory.id, taskId },
			json: { playbookId: featurePlaybook.id },
		}),
	);
	const liveEntry = updated.tasks.find((e) => e.task.id === taskId);
	expect(liveEntry?.playbook).toMatchObject({
		id: featurePlaybook.id,
		source: "owner",
	});
	expect(liveEntry?.run?.playbook).toEqual({
		id: bugFixPlaybook.id,
		name: "Bug fix",
	});

	// Release the first run: it finishes (blocked) on Bug fix.
	await release(gateDir, firstRun.id);
	const failed = await ended(api, firstRun.id);
	expect(failed.state.kind).toBe("failed");
	expect(failed.playbook).toEqual({
		id: bugFixPlaybook.id,
		name: "Bug fix",
	});
	expect(failed.workflow?.steps.map((s) => s.step)).toEqual(["implement"]);

	// Update issue body so the retry succeeds on Feature.
	const issue1 = github.issues("acme/api").find((i) => i.number === 1);
	if (!issue1) throw new Error("missing issue 1");
	issue1.body = [
		'@plan tool report_outcome {"outcome":"done","note":"Planned cleanly."}',
		'@implement tool report_outcome {"outcome":"done","note":"Implemented from plan."}',
		'@review tool report_outcome {"outcome":"approved","note":"Looks good."}',
	].join("\n");
	const { boards } = await ok(api.boards.$get());
	const boardId = boards[0]?.id;
	if (!boardId) throw new Error("missing board");
	await ok(api.boards[":boardId"].sync.$post({ param: { boardId } }));

	// Retry the blocked task: pickup starts a fresh run with Feature starting at plan.
	await ok(
		api.factories[":factoryId"].tasks[":taskId"].retry.$post({
			param: { factoryId: factory.id, taskId },
		}),
	);
	const retryRun = await until(async () => {
		const runs = (await ok(api.runs.$get())).runs.filter(
			(r) => r.task?.id === taskId && r.id !== firstRun.id,
		);
		const next = runs[0];
		if (!next) throw new Error("retry run has not started yet");
		return next;
	});
	await release(gateDir, retryRun.id);
	const succeeded = await ended(api, retryRun.id);
	expect(succeeded.state.kind).toBe("succeeded");
	expect(succeeded.playbook).toEqual({
		id: featurePlaybook.id,
		name: "Feature",
	});
	expect(succeeded.workflow?.steps.map((s) => s.step)).toEqual([
		"plan",
		"implement",
		"review",
	]);
	const briefs = await deliveredBriefs(api, retryRun.id);
	expect(briefs.get(0)).toContain(featurePlaybook.briefs[StepId.parse("plan")]);
});
