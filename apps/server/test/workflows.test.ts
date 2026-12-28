import { hc } from "hono/client";
import { expect, test } from "vitest";
import type { AppType } from "../src/app.ts";
import {
	featureWorkflow,
	seedWorkflow,
	seedWorkflows,
	Workflow,
	type WorkflowId,
	type WorkflowInput,
} from "../src/modules/workflows/model.ts";
import {
	assign,
	factoryOn,
	gitHub,
	ok,
	ready,
	release,
	runOf,
	serve,
	setFactory,
	timeout,
	until,
} from "./factory-support.ts";
import {
	errorOf,
	headSeq,
	readEvents,
	startFresh,
	tempDbPath,
} from "./support.ts";

const step = (id: string) => ({
	id,
	name: id,
	staff: "factory" as const,
	instructions: `Do the ${id} work.`,
});

const validInput = {
	name: "Plan, then build",
	entry: "plan",
	steps: [step("plan"), step("build")],
	transitions: [
		{ from: "plan", outcome: "done", to: "build" },
		{ from: "build", outcome: "done", to: "done" },
		{ from: "build", outcome: "failed", to: "failed" },
	],
};

const valid = {
	id: "0b6f2a52-6a1e-4c55-9a2f-3d1c8e7b4a90",
	...validInput,
};

const invalidCases = [
	{
		rule: "the entry step exists",
		input: { ...validInput, entry: "ship" },
		message: "the entry step ship is not a step",
	},
	{
		rule: "a transition starts at a step",
		input: {
			...validInput,
			transitions: [
				...validInput.transitions,
				{ from: "ship", outcome: "done", to: "done" },
			],
		},
		message: "the transition names ship, which is not a step",
	},
	{
		rule: "a transition ends at a step or an end",
		input: {
			...validInput,
			transitions: [
				...validInput.transitions,
				{ from: "plan", outcome: "ship", to: "ship" },
			],
		},
		message: "the transition names ship, which is not a step",
	},
	{
		rule: "every step has an outgoing transition",
		input: {
			...validInput,
			steps: [...validInput.steps, step("test")],
			transitions: [
				...validInput.transitions,
				{ from: "plan", outcome: "test", to: "test" },
			],
		},
		message: "the step test has no outgoing transition",
	},
	{
		rule: "every step is reachable from the entry step",
		input: {
			...validInput,
			steps: [...validInput.steps, step("test")],
			transitions: [
				...validInput.transitions,
				{ from: "test", outcome: "done", to: "done" },
			],
		},
		message: "the step test cannot be reached from the entry step",
	},
	{
		rule: "a step has one transition for each outcome",
		input: {
			...validInput,
			transitions: [
				...validInput.transitions,
				{ from: "build", outcome: "done", to: "plan" },
			],
		},
		message: "build has two transitions for the outcome done",
	},
	{
		rule: "step ids are unique",
		input: { ...validInput, steps: [...validInput.steps, step("plan")] },
		message: "two steps have the id plan",
	},
	{
		rule: "some path from the entry step ends at done",
		input: {
			...validInput,
			transitions: [
				{ from: "plan", outcome: "done", to: "build" },
				{ from: "build", outcome: "failed", to: "failed" },
				{ from: "build", outcome: "retry", to: "plan" },
			],
		},
		message: "no path from the entry step ends at done",
	},
] as const;

/** The message of each issue the workflow breaks, or none for a valid one. */
function broken(workflow: unknown): string[] {
	const parsed = Workflow.safeParse(workflow);
	return parsed.success
		? []
		: parsed.error.issues.map((issue) => issue.message);
}

test("the seed workflows and a small valid workflow pass every workflow rule", () => {
	expect(broken(seedWorkflow)).toEqual([]);
	expect(broken(featureWorkflow)).toEqual([]);
	expect(broken(valid)).toEqual([]);
});

test.each(invalidCases)(
	"a workflow that breaks the rule “$rule” is refused",
	({ input, message }) => {
		expect(broken({ id: valid.id, ...input })).toEqual([message]);
	},
);

test("the server stores the seed workflows and reads each back by its id", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;
	const listed = await api.workflows.$get();
	expect(listed.status).toBe(200);
	if (listed.status !== 200) return;
	expect((await listed.json()).workflows).toEqual(seedWorkflows);
	for (const workflow of seedWorkflows) {
		const read = await api.workflows[":workflowId"].$get({
			param: { workflowId: workflow.id },
		});
		expect(read.status).toBe(200);
		if (read.status !== 200) return;
		expect((await read.json()).workflow).toEqual(workflow);
	}
	const missing = await api.workflows[":workflowId"].$get({
		param: { workflowId: "0b6f2a52-6a1e-4c55-9a2f-3d1c8e7b4a91" },
	});
	expect(missing.status).toBe(404);
});

test("POST and PUT /api/workflows reject every broken workflow rule with 400 and the rule message", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;

	const created = await api.workflows.$post({
		json: validInput as unknown as WorkflowInput,
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) return;
	const { workflow } = await created.json();

	for (const { rule, input, message } of invalidCases) {
		const postRes = await api.workflows.$post({
			json: input as unknown as WorkflowInput,
		});
		expect(postRes.status, `POST rejects: ${rule}`).toBe(400);
		const postErr = await errorOf(postRes);
		expect(postErr.code).toBe("invalid_request");
		if (postErr.code === "invalid_request") {
			expect(postErr.issues.map((i) => i.message)).toEqual([message]);
		}

		const putRes = await api.workflows[":workflowId"].$put({
			param: { workflowId: workflow.id },
			json: input as unknown as WorkflowInput,
		});
		expect(putRes.status, `PUT rejects: ${rule}`).toBe(400);
		const putErr = await errorOf(putRes);
		expect(putErr.code).toBe("invalid_request");
		if (putErr.code === "invalid_request") {
			expect(putErr.issues.map((i) => i.message)).toEqual([message]);
		}
	}
});

test("creating and updating a custom workflow persists it and records workflow.changed events", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;
	const beforeSeq = await headSeq(server.url);

	const created = await api.workflows.$post({
		json: validInput as unknown as WorkflowInput,
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) return;
	const { workflow } = await created.json();
	expect(workflow).toMatchObject(validInput);

	const read = await api.workflows[":workflowId"].$get({
		param: { workflowId: workflow.id },
	});
	expect(read.status).toBe(200);
	if (read.status !== 200) return;
	expect((await read.json()).workflow).toEqual(workflow);

	const noop = await api.workflows[":workflowId"].$put({
		param: { workflowId: workflow.id },
		json: validInput as unknown as WorkflowInput,
	});
	expect(noop.status).toBe(200);

	const updatedInput = {
		...validInput,
		name: "Plan, build, then verify",
		steps: [
			step("plan"),
			{ ...step("build"), staff: "assignee" as const },
			step("verify"),
		],
		transitions: [
			{ from: "plan", outcome: "done", to: "build" },
			{ from: "build", outcome: "done", to: "verify" },
			{ from: "build", outcome: "failed", to: "failed" },
			{ from: "verify", outcome: "approved", to: "done" },
			{ from: "verify", outcome: "changes_requested", to: "build" },
		],
	};
	const updated = await api.workflows[":workflowId"].$put({
		param: { workflowId: workflow.id },
		json: updatedInput as unknown as WorkflowInput,
	});
	expect(updated.status).toBe(200);
	if (updated.status !== 200) return;
	expect((await updated.json()).workflow).toEqual({
		id: workflow.id,
		...updatedInput,
	});

	const missing = await api.workflows[":workflowId"].$put({
		param: {
			workflowId: "0b6f2a52-6a1e-4c55-9a2f-3d1c8e7b4a91" as WorkflowId,
		},
		json: validInput as unknown as WorkflowInput,
	});
	expect(missing.status).toBe(404);

	const afterSeq = await headSeq(server.url);
	const events = await readEvents(server.url, {
		after: beforeSeq,
		count: afterSeq - beforeSeq,
	});
	const workflowEvents = events.filter(
		(event) => event.type === "workflow.changed",
	);
	expect(workflowEvents.map((e) => e.workflowId)).toEqual([
		workflow.id,
		workflow.id,
	]);
});

test("updating a workflow's steps returns 409 conflict when it would break briefs on referencing playbooks", async () => {
	const server = await startFresh(tempDbPath());
	const api = hc<AppType>(server.url.href).api;

	// Seed workflow is referenced by the "Bug fix" playbook. Adding a step would leave it missing a brief.
	const addStepToSeed = await api.workflows[":workflowId"].$put({
		param: { workflowId: seedWorkflow.id },
		json: {
			name: seedWorkflow.name,
			entry: seedWorkflow.entry,
			steps: [...seedWorkflow.steps, step("triage")],
			transitions: [
				...seedWorkflow.transitions,
				{ from: "implement", outcome: "triage", to: "triage" },
				{ from: "triage", outcome: "done", to: "review" },
			],
		} as unknown as WorkflowInput,
	});
	expect(addStepToSeed.status).toBe(409);
	const seedErr = await errorOf(addStepToSeed);
	expect(seedErr.code).toBe("conflict");
	expect(seedErr.message).toContain("Bug fix");

	// Updating instructions/name on a workflow without changing its step IDs succeeds.
	const editInstructions = await api.workflows[":workflowId"].$put({
		param: { workflowId: seedWorkflow.id },
		json: {
			name: seedWorkflow.name,
			entry: seedWorkflow.entry,
			steps: seedWorkflow.steps.map((s) =>
				s.id === "implement"
					? { ...s, instructions: "Updated implement instructions." }
					: s,
			),
			transitions: seedWorkflow.transitions,
		} as unknown as WorkflowInput,
	});
	expect(editInstructions.status).toBe(200);

	// Custom workflow referenced by a custom playbook refuses step removal or rename.
	const createdWorkflow = await api.workflows.$post({
		json: validInput as unknown as WorkflowInput,
	});
	expect(createdWorkflow.status).toBe(201);
	if (createdWorkflow.status !== 201) return;
	const { workflow } = await createdWorkflow.json();

	const createdPlaybook = await api.playbooks.$post({
		json: {
			name: "Custom Flow",
			fits: "Custom tasks",
			workflow: workflow.id,
			briefs: { plan: "Plan carefully.", build: "Build cleanly." },
		},
	});
	expect(createdPlaybook.status).toBe(201);

	const removeStep = await api.workflows[":workflowId"].$put({
		param: { workflowId: workflow.id },
		json: {
			name: workflow.name,
			entry: "build",
			steps: [step("build")],
			transitions: [
				{ from: "build", outcome: "done", to: "done" },
				{ from: "build", outcome: "failed", to: "failed" },
			],
		} as unknown as WorkflowInput,
	});
	expect(removeStep.status).toBe(409);
	const removeErr = await errorOf(removeStep);
	expect(removeErr.code).toBe("conflict");
	expect(removeErr.message).toContain("Custom Flow");
});

test(
	"updating a workflow returns 409 conflict while a run using it is active, and succeeds once the run ends",
	async () => {
		const github = await gitHub([ready(1, "Keep active run stable")]);
		const { api, gateDir, server } = await serve(github);
		const { agent, factory, tasks } = await factoryOn(api, server.url);
		await setFactory(api, factory.id, { on: true });
		await assign(api, tasks(1), agent.id);
		const run = await runOf(api, tasks(1));

		const editedInput = {
			name: seedWorkflow.name,
			entry: seedWorkflow.entry,
			steps: seedWorkflow.steps.map((s) =>
				s.id === "implement"
					? { ...s, instructions: "Changed while active." }
					: s,
			),
			transitions: seedWorkflow.transitions,
		} as unknown as WorkflowInput;

		const blocked = await api.workflows[":workflowId"].$put({
			param: { workflowId: seedWorkflow.id },
			json: editedInput,
		});
		expect(blocked.status).toBe(409);
		expect(await errorOf(blocked)).toEqual({
			code: "conflict",
			message: "cannot edit a workflow while a run using it is active",
		});

		await release(gateDir, run.id);
		await until(async () => {
			const { run: current } = await ok(
				api.runs[":runId"].$get({ param: { runId: run.id } }),
			);
			if (
				current.state.kind === "running" ||
				current.state.kind === "waiting"
			) {
				throw new Error("still active");
			}
		});

		const allowed = await api.workflows[":workflowId"].$put({
			param: { workflowId: seedWorkflow.id },
			json: editedInput,
		});
		expect(allowed.status).toBe(200);
	},
	timeout,
);
