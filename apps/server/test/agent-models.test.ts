import { rmSync } from "node:fs";
import { hc } from "hono/client";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AppType } from "../src/app.ts";
import { stubGateFile, stubSdkDefaultModel } from "../src/modules/runs/stub.ts";
import { factoryOn, gitHub, ok, ready, serve } from "./factory-support.ts";
import { startGitHubStub } from "./github-stub.ts";
import {
	allowEdits,
	errorOf,
	headSeq,
	readEvents,
	startFresh,
	tempDbPath,
} from "./support.ts";

const emptyProfile = { systemPrompt: "", skills: [], mcpServers: {} };

async function startServer(
	options: Parameters<typeof startFresh>[1] = {},
	dbPath = tempDbPath(),
) {
	const server = await startFresh(dbPath, options);
	return { server, dbPath, api: hc<AppType>(server.url.href).api };
}

test("settings default model persists across restart, emits settings.changed on change, and rejects invalid values", async () => {
	const dbPath = tempDbPath();
	const first = await startServer({}, dbPath);
	expect(await ok(first.api.settings.$get())).toEqual({ settings: {} });

	const before = await headSeq(first.server.url);
	const saved = await ok(
		first.api.settings.$put({ json: { defaultModel: "sonnet" } }),
	);
	expect(saved).toEqual({ settings: { defaultModel: "sonnet" } });
	const [event] = await readEvents(first.server.url, {
		after: before,
		count: 1,
	});
	expect(event).toMatchObject({ type: "settings.changed" });

	// Saving the same value logs no event.
	const afterFirst = await headSeq(first.server.url);
	expect(
		await ok(first.api.settings.$put({ json: { defaultModel: "sonnet" } })),
	).toEqual({ settings: { defaultModel: "sonnet" } });
	expect(await headSeq(first.server.url)).toBe(afterFirst);

	// Rejects "default", empty string, and whitespace.
	for (const bad of ["default", "Default", "", "   ", "claude sonnet"]) {
		const res = await fetch(new URL("/api/settings", first.server.url), {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ defaultModel: bad }),
		});
		expect(res.status, `bad model ${JSON.stringify(bad)}`).toBe(400);
		expect((await errorOf(res)).code).toBe("invalid_request");
	}

	await first.server.stop();

	const second = await startServer({}, dbPath);
	expect(await ok(second.api.settings.$get())).toEqual({
		settings: { defaultModel: "sonnet" },
	});
	expect(
		await ok(second.api.settings.$put({ json: { defaultModel: null } })),
	).toEqual({ settings: {} });
});

test("GET /api/models lists available models and degrades cleanly when the runtime cannot fetch them without blocking agent saves", async () => {
	const available = await startServer();
	const catalog = await ok(available.api.models.$get({ query: {} }));
	expect(catalog.available).toBe(true);
	expect(catalog.models.map((m) => m.value)).toEqual([
		"opus",
		"sonnet",
		"haiku",
		"claude-haiku-4-5-20251001",
	]);
	expect(catalog.sdkDefault?.resolvedModel).toBe(stubSdkDefaultModel);

	const unavailable = await startServer({
		runtime: { kind: "stub", modelsUnavailable: true },
	});
	const failedCatalog = await ok(unavailable.api.models.$get({ query: {} }));
	expect(failedCatalog.available).toBe(false);
	expect(failedCatalog.models).toEqual([]);
	expect(failedCatalog.error).toBeTruthy();

	const created = await ok(
		unavailable.api.agents.$post({
			json: {
				name: "Scout",
				model: "sonnet",
				profile: emptyProfile,
			},
		}),
		201,
	);
	expect(created.agent.model).toBe("sonnet");

	const updated = await ok(
		unavailable.api.agents[":agentId"].$put({
			param: { agentId: created.agent.id },
			json: {
				name: "Scout",
				model: "sonnet",
				profile: { ...emptyProfile, systemPrompt: "Updated while offline." },
			},
		}),
	);
	expect(updated.agent.model).toBe("sonnet");
	expect(updated.agent.profile.systemPrompt).toBe("Updated while offline.");
});

test("hand-started runs use the agent's model, else app-wide default, else SDK default, and record the model used", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const { server, api } = await startServer({ github: github.config });

	const { project } = await ok(
		api.projects.$post({ json: { name: "API", repos: ["acme/api"] } }),
		201,
	);
	const { agent: haikuAgent } = await ok(
		api.agents.$post({
			json: { name: "Fast", model: "haiku", profile: emptyProfile },
		}),
		201,
	);
	const { agent: defaultAgent } = await ok(
		api.agents.$post({
			json: { name: "DefaultAgent", profile: emptyProfile },
		}),
		201,
	);
	await allowEdits(server.url, haikuAgent.id);
	await allowEdits(server.url, defaultAgent.id);

	const runAndWait = async (agentId: string, brief: string) => {
		const { run } = await ok(
			api.runs.$post({
				json: {
					projectId: project.id,
					agentId: agentId as typeof haikuAgent.id,
					repo: "acme/api" as never,
					brief,
				},
			}),
			201,
		);
		await vi.waitFor(
			async () => {
				const current = (
					await ok(api.runs[":runId"].$get({ param: { runId: run.id } }))
				).run;
				expect(current.state.kind).toBe("succeeded");
			},
			{ timeout: 10_000 },
		);
		return (await ok(api.runs[":runId"].$get({ param: { runId: run.id } })))
			.run;
	};

	const r1 = await runAndWait(haikuAgent.id, "run on haiku");
	expect(r1.model).toBe("claude-haiku-5-5");

	const r2 = await runAndWait(defaultAgent.id, "run on sdk default");
	expect(r2.model).toBe(stubSdkDefaultModel);

	await ok(api.settings.$put({ json: { defaultModel: "sonnet" } }));
	const r3 = await runAndWait(defaultAgent.id, "run on app default");
	expect(r3.model).toBe("claude-sonnet-5-5");

	const r4 = await runAndWait(haikuAgent.id, "still haiku");
	expect(r4.model).toBe("claude-haiku-5-5");
});

test("factory workflow steps use each step agent's model and record it on step visits and finish reports", async () => {
	const github = await gitHub([ready(1, "Add model tracking")]);
	const { server, gateDir, api } = await serve(github);
	const {
		agent: implementer,
		factory,
		tasks,
	} = await factoryOn(api, server.url);
	const taskId = tasks(1);

	// Implementer uses haiku; Reviewer uses sonnet.
	await ok(
		api.agents[":agentId"].$put({
			param: { agentId: implementer.id },
			json: { name: implementer.name, model: "haiku", profile: emptyProfile },
		}),
	);
	const { agent: reviewer } = await ok(
		api.agents.$post({
			json: { name: "Reviewer", model: "sonnet", profile: emptyProfile },
		}),
		201,
	);
	await allowEdits(server.url, reviewer.id);

	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { stepAgents: { review: reviewer.id }, on: true },
		}),
	);
	await ok(
		api.tasks[":taskId"].agent.$put({
			param: { taskId },
			json: { agentId: implementer.id },
		}),
	);

	let runId = "";
	await vi.waitFor(
		async () => {
			const { runs } = await ok(api.runs.$get());
			expect(runs).toHaveLength(1);
			runId = runs[0]?.id ?? "";
			rmSync(stubGateFile(gateDir, runId as never), { force: true });
			const current = (await ok(api.runs[":runId"].$get({ param: { runId } })))
				.run;
			expect(current.state.kind).toBe("succeeded");
		},
		{ timeout: 10_000 },
	);

	const { run } = await ok(api.runs[":runId"].$get({ param: { runId } }));
	expect(run.workflow?.steps).toHaveLength(2);
	expect(run.workflow?.steps[0]).toMatchObject({
		step: "implement",
		agent: { id: implementer.id },
		model: "claude-haiku-5-5",
	});
	expect(run.workflow?.steps[1]).toMatchObject({
		step: "review",
		agent: { id: reviewer.id },
		model: "claude-sonnet-5-5",
	});

	const { reports } = await ok(
		api.factories[":factoryId"].tasks[":taskId"].reports.$get({
			param: { factoryId: factory.id, taskId },
		}),
	);
	expect(reports).toHaveLength(1);
	expect(
		reports[0]?.steps.map((s) => ({ step: s.step.id, model: s.model })),
	).toEqual([
		{ step: "implement", model: "claude-haiku-5-5" },
		{ step: "review", model: "claude-sonnet-5-5" },
	]);
});

test("chats and companion chats use their agent's model (else app default) and record it on each assistant turn", async () => {
	const { api } = await startServer();
	const { agent: haikuAgent } = await ok(
		api.agents.$post({
			json: { name: "Chatter", model: "haiku", profile: emptyProfile },
		}),
		201,
	);
	const { agent: companionAgent } = await ok(
		api.agents.$post({
			json: { name: "Guide", model: "sonnet", profile: emptyProfile },
		}),
		201,
	);

	// 1. Named agent chat uses haiku.
	const agentChat = await ok(
		api.chats.$post({
			json: {
				agent: { kind: "agent", agentId: haikuAgent.id },
				message: "Hello agent",
			},
		}),
		201,
	);
	await vi.waitFor(async () => {
		const detail = await ok(
			api.chats[":chatId"].$get({ param: { chatId: agentChat.chat.id } }),
		);
		expect(detail.chat.status).toBe("idle");
		expect(detail.messages[1]?.model).toBe("claude-haiku-5-5");
	});

	// 2. Companion with no picked agent uses app-wide default ("claude-haiku-4-5-20251001").
	await ok(
		api.settings.$put({ json: { defaultModel: "claude-haiku-4-5-20251001" } }),
	);
	const fallbackCompanionChat = await ok(
		api.chats.$post({
			json: { agent: { kind: "companion" }, message: "Hello fallback" },
		}),
		201,
	);
	await vi.waitFor(async () => {
		const detail = await ok(
			api.chats[":chatId"].$get({
				param: { chatId: fallbackCompanionChat.chat.id },
			}),
		);
		expect(detail.chat.status).toBe("idle");
		expect(detail.messages[1]?.model).toBe("claude-haiku-4-5-20251001");
	});

	// 3. Companion with picked agent uses that agent's model ("sonnet").
	await ok(api.companion.$put({ json: { agentId: companionAgent.id } }));
	const pickedCompanionChat = await ok(
		api.chats.$post({
			json: { agent: { kind: "companion" }, message: "Hello companion" },
		}),
		201,
	);
	await vi.waitFor(async () => {
		const detail = await ok(
			api.chats[":chatId"].$get({
				param: { chatId: pickedCompanionChat.chat.id },
			}),
		);
		expect(detail.chat.status).toBe("idle");
		expect(detail.messages[1]?.model).toBe("claude-sonnet-5-5");
	});
});

test("curator passes use the curator agent's model and record it on the pass", async () => {
	const github = await gitHub([ready(1, "Curate this task")]);
	const { server, api } = await serve(github);
	const { agent, factory, tasks } = await factoryOn(api, server.url);
	const taskId = tasks(1);

	const { agent: curator } = await ok(
		api.agents.$post({
			json: {
				name: "Curator",
				model: "haiku",
				profile: {
					...emptyProfile,
					systemPrompt: `tool size_task ${JSON.stringify({ task: "acme/api#1", size: "S", reason: "Small task." })}`,
				},
			},
		}),
		201,
	);

	await ok(
		api.tasks[":taskId"].agent.$put({
			param: { taskId },
			json: { agentId: agent.id },
		}),
	);
	await ok(
		api.factories[":factoryId"].$put({
			param: { factoryId: factory.id },
			json: { curator: { agentId: curator.id, everyMinutes: 30 } },
		}),
	);

	await vi.waitFor(async () => {
		const { factory: detail } = await ok(
			api.factories[":factoryId"].$get({ param: { factoryId: factory.id } }),
		);
		expect(detail.curator?.lastPass?.state).toBe("finished");
		expect(detail.curator?.lastPass?.model).toBe("claude-haiku-5-5");
	});
});

test("an unavailable saved model falls back without failing the run, logs run.model.fallback, and exposes it in run activity", async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());
	const { server, api } = await startServer({ github: github.config });

	const { project } = await ok(
		api.projects.$post({ json: { name: "API", repos: ["acme/api"] } }),
		201,
	);
	const { agent } = await ok(
		api.agents.$post({
			json: {
				name: "Retired",
				model: "claude-retired-99",
				profile: emptyProfile,
			},
		}),
		201,
	);
	await allowEdits(server.url, agent.id);

	// App default is unset -> falls back to SDK default.
	const before = await headSeq(server.url);
	const { run: firstRun } = await ok(
		api.runs.$post({
			json: {
				projectId: project.id,
				agentId: agent.id,
				repo: "acme/api" as never,
				brief: "fallback to sdk default",
			},
		}),
		201,
	);
	await vi.waitFor(async () => {
		const current = (
			await ok(api.runs[":runId"].$get({ param: { runId: firstRun.id } }))
		).run;
		expect(current.state.kind).toBe("succeeded");
		expect(current.model).toBe(stubSdkDefaultModel);
	});

	const { entries } = await ok(
		api.runs[":runId"].activity.$get({ param: { runId: firstRun.id } }),
	);
	expect(entries).toEqual([
		expect.objectContaining({
			kind: "model_fallback",
			requestedModel: "claude-retired-99",
			fallbackModel: stubSdkDefaultModel,
		}),
	]);

	// Event log also holds run.model.fallback.
	const events = await readEvents(server.url, { after: before, count: 2 });
	expect(events.some((e) => e.type === "run.model.fallback")).toBe(true);

	// With an available app-wide default ("sonnet"), unavailable agent model falls back to "sonnet".
	await ok(api.settings.$put({ json: { defaultModel: "sonnet" } }));
	const { run: secondRun } = await ok(
		api.runs.$post({
			json: {
				projectId: project.id,
				agentId: agent.id,
				repo: "acme/api" as never,
				brief: "fallback to app default",
			},
		}),
		201,
	);
	await vi.waitFor(async () => {
		const current = (
			await ok(api.runs[":runId"].$get({ param: { runId: secondRun.id } }))
		).run;
		expect(current.state.kind).toBe("succeeded");
		expect(current.model).toBe("claude-sonnet-5-5");
	});
	const { entries: secondEntries } = await ok(
		api.runs[":runId"].activity.$get({ param: { runId: secondRun.id } }),
	);
	expect(secondEntries).toEqual([
		expect.objectContaining({
			kind: "model_fallback",
			requestedModel: "claude-retired-99",
			fallbackModel: "claude-sonnet-5-5",
		}),
	]);
});

test("companion list_agents includes each agent's model and default_model, and no companion action changes an agent's model", async () => {
	const { api } = await startServer();
	await ok(api.settings.$put({ json: { defaultModel: "sonnet" } }));
	const { agent: scout } = await ok(
		api.agents.$post({
			json: { name: "Scout", model: "haiku", profile: emptyProfile },
		}),
		201,
	);
	const { agent: guide } = await ok(
		api.agents.$post({
			json: { name: "Guide", profile: emptyProfile },
		}),
		201,
	);
	await ok(api.companion.$put({ json: { agentId: guide.id } }));

	// Invoke list_agents through a companion chat turn using the stub's `tool` verb.
	const created = await ok(
		api.chats.$post({
			json: {
				agent: { kind: "companion" },
				message: "tool list_agents {}",
			},
		}),
		201,
	);
	await vi.waitFor(async () => {
		const detail = await ok(
			api.chats[":chatId"].$get({ param: { chatId: created.chat.id } }),
		);
		expect(detail.chat.status).toBe("idle");
	});
	const detail = await ok(
		api.chats[":chatId"].$get({ param: { chatId: created.chat.id } }),
	);
	const parts = detail.messages[1]?.parts ?? [];
	const toolCall = parts.find(
		(part) =>
			part.kind === "tool_call" && part.name === "mcp__honeypot__list_agents",
	);
	expect(toolCall?.kind).toBe("tool_call");
	if (toolCall?.kind !== "tool_call") return;
	const resultPart = parts.find(
		(part) => part.kind === "tool_result" && part.callId === toolCall.callId,
	);
	expect(resultPart?.kind).toBe("tool_result");
	if (resultPart?.kind !== "tool_result") return;
	const payload = JSON.parse(resultPart.output) as {
		default_model: string | null;
		companion_agent: { id: string; name: string; model: string | null } | null;
		agents: { id: string; name: string; model: string | null }[];
	};
	expect(payload.default_model).toBe("sonnet");
	expect(payload.companion_agent).toEqual({
		id: guide.id,
		name: "Guide",
		model: null,
	});
	expect(payload.agents).toEqual([
		{ id: guide.id, name: "Guide", model: null },
		{ id: scout.id, name: "Scout", model: "haiku" },
	]);

	// Verify no companion action tool changes an agent's model.
	const { levels } = await ok(
		api.permissions.subjects[":subject"].$get({
			param: { subject: "companion" },
		}),
	);
	const honeypotTools =
		levels.find((row) => row.kind === "mcp:honeypot")?.toolStarts ?? {};
	expect(Object.keys(honeypotTools).some((tool) => /model/i.test(tool))).toBe(
		false,
	);
});
