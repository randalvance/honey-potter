import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hc } from "hono/client";
import { expect, test, vi } from "vitest";
import type { BotId, ChatId, ProjectId } from "../src/api.ts";
import type { AppType } from "../src/app.ts";
import type { RuntimeConfig } from "../src/modules/runs/runtime.ts";
import { stubChatGateFile } from "../src/modules/runs/stub.ts";
import { initRepo } from "./git.ts";
import { allowEdits, startFresh, tempDbPath } from "./support.ts";

const samplePng = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
	0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
	0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
	0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
	0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
	0x60, 0x82,
]);

async function serve({
	dbPath = tempDbPath(),
	gated = false,
}: {
	dbPath?: string;
	gated?: boolean;
} = {}) {
	const gateDir = join(dirname(dbPath), "gate");
	mkdirSync(gateDir, { recursive: true });
	const runtime: RuntimeConfig = gated
		? { kind: "stub", gateDir }
		: { kind: "stub" };
	const server = await startFresh(dbPath, { runtime });
	return {
		dbPath,
		gateDir,
		server,
		api: hc<AppType>(server.url.href).api,
	};
}

async function createBot(
	api: ReturnType<typeof hc<AppType>>["api"],
	input: {
		name: string;
		soul?: string;
		systemPrompt?: string;
		homeProjectId?: ProjectId;
	},
) {
	const res = await api.bots.$post({
		json: {
			name: input.name,
			soul: input.soul ?? "",
			...(input.homeProjectId === undefined
				? {}
				: { homeProjectId: input.homeProjectId }),
			profile: {
				systemPrompt: input.systemPrompt ?? "",
				skills: [],
				mcpServers: {},
			},
		},
	});
	expect(res.status).toBe(201);
	if (res.status !== 201) throw new Error("expected 201");
	return (await res.json()).bot;
}

test("creating a bot thread rejects companion, saves bot-authored memory notes, and hydrates bot avatar", async () => {
	const { server, api } = await serve();

	// Companion cannot own a thread.
	const bad = await api.chats.$post({
		json: { kind: "thread", bot: { kind: "companion" }, message: "Hello" },
	});
	expect(bad.status).toBe(400);

	const bot = await createBot(api, {
		name: "Ada",
		soul: "Direct and curious.",
		systemPrompt: "Track architectural decisions.",
	});

	// Upload avatar so threads carry the bot's live avatarUrl.
	const avatarRes = await fetch(
		new URL(`/api/bots/${bot.id}/avatar`, server.url),
		{
			method: "POST",
			headers: { "content-type": "image/png" },
			body: samplePng,
		},
	);
	expect(avatarRes.status).toBe(200);
	const { bot: botWithAvatar } = (await avatarRes.json()) as {
		bot: { avatarUrl: string };
	};

	const created = await api.chats.$post({
		json: {
			kind: "thread",
			bot: { kind: "bot", botId: bot.id as BotId },
			message:
				'tool save_memory_note {"name":"style","body":"Prefer short functions."}',
		},
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) return;
	const threadId = (await created.json()).chat.id;

	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: threadId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		const body = await res.json();
		expect(body.chat.status).toBe("idle");
		expect(body.chat.kind).toBe("thread");
		expect(body.chat.bot).toEqual({
			kind: "bot",
			botId: bot.id,
			name: "Ada",
			avatarUrl: botWithAvatar.avatarUrl,
		});
	});

	// Verify the saved memory note is marked as written by the bot.
	const botDetailRes = await api.bots[":botId"].$get({
		param: { botId: bot.id },
	});
	expect(botDetailRes.status).toBe(200);
	if (botDetailRes.status !== 200) return;
	const botDetail = (await botDetailRes.json()).bot;
	expect(botDetail.memory).toMatchObject([
		{
			name: "style",
			body: "Prefer short functions.",
			source: "bot",
		},
	]);

	// Updating the same note by case-insensitive name updates in place.
	const updateRes = await api.chats[":chatId"].messages.$post({
		param: { chatId: threadId },
		json: {
			message:
				'tool save_memory_note {"name":"STYLE","body":"Prefer short, typed functions."}',
		},
	});
	expect(updateRes.status).toBe(201);
	await vi.waitFor(async () => {
		const res = await api.bots[":botId"].$get({ param: { botId: bot.id } });
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		expect((await res.json()).bot.memory).toMatchObject([
			{
				name: "STYLE",
				body: "Prefer short, typed functions.",
				source: "bot",
			},
		]);
	});
});

test("threads always accept new messages while running or waiting, whereas normal chats still reject with 409", async () => {
	const { server, api, gateDir } = await serve({ gated: true });
	const bot = await createBot(api, { name: "Nora" });

	// 1. Normal chat rejects follow-up with 409 while running.
	const normalCreated = await api.chats.$post({
		json: {
			kind: "chat",
			bot: { kind: "bot", botId: bot.id as BotId },
			message: "First normal turn",
		},
	});
	expect(normalCreated.status).toBe(201);
	if (normalCreated.status !== 201) return;
	const normalId = (await normalCreated.json()).chat.id as ChatId;
	const normalGate = stubChatGateFile(gateDir, normalId);
	await vi.waitFor(() => expect(existsSync(normalGate)).toBe(true));

	const normalConflict = await api.chats[":chatId"].messages.$post({
		param: { chatId: normalId },
		json: { message: "Should conflict" },
	});
	expect(normalConflict.status).toBe(409);
	await rm(normalGate);

	// 2. Thread accepts a new message immediately while a turn is running (interrupts and resumes).
	await allowEdits(server.url, bot.id as BotId);
	await api.permissions.subjects[":subject"].levels.$put({
		param: { subject: bot.id },
		json: { key: "command", level: "allow" },
	});

	const threadCreated = await api.chats.$post({
		json: {
			kind: "thread",
			bot: { kind: "bot", botId: bot.id as BotId },
			message: "First thread turn\nbash hold slow",
		},
	});
	expect(threadCreated.status).toBe(201);
	if (threadCreated.status !== 201) return;
	const threadId = (await threadCreated.json()).chat.id as ChatId;

	const slowGate = join(gateDir, `chat-${threadId}-slow.held`);
	await vi.waitFor(() => expect(existsSync(slowGate)).toBe(true));

	// Send a second message WITHOUT releasing slowGate.
	const secondRes = await api.chats[":chatId"].messages.$post({
		param: { chatId: threadId },
		json: { message: "Actually do this instead" },
	});
	expect(secondRes.status).toBe(201);

	// Turn 2 proceeds right away to the thread's turn-end gate (never blocked by slowGate).
	const threadGate = stubChatGateFile(gateDir, threadId);
	await vi.waitFor(() => expect(existsSync(threadGate)).toBe(true));
	await rm(threadGate);

	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: threadId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		const body = await res.json();
		expect(body.chat.status).toBe("idle");
		expect(body.messages).toMatchObject([
			{ role: "user", status: "done" },
			{ role: "assistant", status: "stopped" },
			{ role: "user", status: "done" },
			{ role: "assistant", status: "done" },
		]);
		const finalText = body.messages[3]?.parts
			.filter((p) => p.kind === "text")
			.map((p) => p.text)
			.join("\n");
		expect(finalText).toContain("Actually do this instead");
	});

	// 3. Thread also accepts a new message while status is "waiting" on a permission request.
	await api.permissions.subjects[":subject"].levels.$put({
		param: { subject: bot.id },
		json: { key: "command", level: "ask" },
	});
	const askRes = await api.chats[":chatId"].messages.$post({
		param: { chatId: threadId },
		json: { message: "bash echo hi" },
	});
	expect(askRes.status).toBe(201);
	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: threadId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		expect((await res.json()).chat.status).toBe("waiting");
	});

	const supersedeWaiting = await api.chats[":chatId"].messages.$post({
		param: { chatId: threadId },
		json: { message: "Skip running bash and just answer" },
	});
	expect(supersedeWaiting.status).toBe(201);
	await vi.waitFor(() => expect(existsSync(threadGate)).toBe(true));
	await rm(threadGate);

	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: threadId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		const body = await res.json();
		expect(body.chat.status).toBe("idle");
		const lastText = body.messages
			.at(-1)
			?.parts.filter((p) => p.kind === "text")
			.map((p) => p.text)
			.join("\n");
		expect(lastText).toContain("Skip running bash and just answer");
	});
});

test("a bot thread starts a worker chat in its home project with normal folder limits and receives the worker's report back", async () => {
	const { dbPath, api } = await serve();
	const localRepo = join(dirname(dbPath), "checkout-repo");
	await initRepo(localRepo, "main");
	const realLocalRepo = realpathSync(localRepo);

	const homeRes = await api.projects.$post({
		json: { name: "Checkout", repos: [localRepo] },
	});
	expect(homeRes.status).toBe(201);
	if (homeRes.status !== 201) return;
	const homeProject = (await homeRes.json()).project;

	const otherRepo = join(dirname(dbPath), "billing-repo");
	await initRepo(otherRepo, "main");
	const otherRes = await api.projects.$post({
		json: { name: "Billing", repos: [otherRepo] },
	});
	expect(otherRes.status).toBe(201);
	if (otherRes.status !== 201) return;
	const otherProject = (await otherRes.json()).project;

	const bot = await createBot(api, {
		name: "Scout",
		homeProjectId: homeProject.id as ProjectId,
	});

	// Start a thread where the bot delegates work without specifying a project (uses homeProjectId).
	const created = await api.chats.$post({
		json: {
			kind: "thread",
			bot: { kind: "bot", botId: bot.id as BotId },
			message:
				'tool start_worker_chat {"message":"Audit checkout error handling"}',
		},
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) return;
	const threadId = (await created.json()).chat.id as ChatId;

	// Wait until the worker chat finishes AND reports back to the thread AND the thread settles.
	let workerId: ChatId | undefined;
	await vi.waitFor(
		async () => {
			const res = await api.chats[":chatId"].$get({
				param: { chatId: threadId },
			});
			expect(res.status).toBe(200);
			if (res.status !== 200) return;
			const body = await res.json();
			expect(body.workers).toHaveLength(1);
			const worker = body.workers[0];
			expect(worker).toBeDefined();
			if (!worker) return;
			workerId = worker.id as ChatId;
			expect(worker.kind).toBe("worker");
			expect(worker.projectId).toBe(homeProject.id);
			expect(worker.parentThreadId).toBe(threadId);
			expect(worker.parentThreadTitle).toBe(body.chat.title);
			expect(worker.repo).toMatchObject({
				kind: "local",
				path: realLocalRepo,
			});
			expect(worker.status).toBe("idle");

			// The thread received the worker's result and the bot responded to it.
			expect(body.chat.status).toBe("idle");
			expect(body.messages.length).toBeGreaterThanOrEqual(4);
			const reportMsg = body.messages[2];
			expect(reportMsg?.role).toBe("user");
			const reportText = reportMsg?.parts
				.filter((p) => p.kind === "text")
				.map((p) => p.text)
				.join("\n");
			expect(reportText).toContain(
				'Worker chat "Audit checkout error handling"',
			);
			expect(reportText).toContain("in Checkout");
			expect(reportText).toContain("Echo: Audit checkout error handling");
		},
		{ timeout: 10_000 },
	);

	// Verify the worker chat got normal chat folder limits (read localRepo, write own cwd, outside any enclosing git repo).
	expect(workerId).toBeDefined();
	if (!workerId) return;
	const workerDetailRes = await api.chats[":chatId"].$get({
		param: { chatId: workerId },
	});
	expect(workerDetailRes.status).toBe(200);
	if (workerDetailRes.status !== 200) return;
	const workerDetail = await workerDetailRes.json();
	const readCall = workerDetail.messages[1]?.parts.find(
		(part) => part.kind === "tool_call",
	);
	expect(readCall).toMatchObject({
		kind: "tool_call",
		name: "Read",
		input: {
			access: { read: [realLocalRepo] },
			repoPath: realLocalRepo,
		},
	});
	const readInput = (readCall?.kind === "tool_call" ? readCall.input : {}) as {
		cwd?: string;
		access?: { write: string[]; read: string[] };
	};
	expect(readInput.access).toEqual({
		write: [readInput.cwd],
		read: [realLocalRepo],
		commands: { read: [], write: [] },
	});
	const readResult = workerDetail.messages[1]?.parts.find(
		(part) => part.kind === "tool_result",
	);
	expect(readResult).toMatchObject({
		kind: "tool_result",
		output: expect.stringContaining("outside any Git repo"),
	});

	// Bot can also start a worker chat in a non-home project by name.
	const secondWorkerTurn = await api.chats[":chatId"].messages.$post({
		param: { chatId: threadId },
		json: {
			message:
				'tool start_worker_chat {"project":"Billing","message":"Check invoice totals"}',
		},
	});
	expect(secondWorkerTurn.status).toBe(201);

	await vi.waitFor(
		async () => {
			const res = await api.chats[":chatId"].$get({
				param: { chatId: threadId },
			});
			expect(res.status).toBe(200);
			if (res.status !== 200) return;
			const body = await res.json();
			expect(body.workers).toHaveLength(2);
			expect(
				body.workers.some(
					(w) => w.projectId === otherProject.id && w.status === "idle",
				),
			).toBe(true);
			expect(body.chat.status).toBe("idle");
		},
		{ timeout: 10_000 },
	);

	// Deleting the parent thread clears parentThreadId on workers without deleting the workers.
	const delRes = await api.chats[":chatId"].$delete({
		param: { chatId: threadId },
	});
	expect(delRes.status).toBe(204);

	const survivingWorker = await api.chats[":chatId"].$get({
		param: { chatId: workerId },
	});
	expect(survivingWorker.status).toBe(200);
	if (survivingWorker.status !== 200) return;
	expect((await survivingWorker.json()).chat.parentThreadId).toBeUndefined();
});

test("a worker that finishes while its parent thread is busy queues its report until the thread finishes its current turn", async () => {
	const { dbPath, api, gateDir } = await serve({ gated: true });
	const localRepo = join(dirname(dbPath), "busy-repo");
	await initRepo(localRepo, "main");

	const projectRes = await api.projects.$post({
		json: { name: "Checkout", repos: [localRepo] },
	});
	expect(projectRes.status).toBe(201);
	if (projectRes.status !== 201) return;
	const project = (await projectRes.json()).project;

	const bot = await createBot(api, {
		name: "Scout",
		homeProjectId: project.id as ProjectId,
	});

	const created = await api.chats.$post({
		json: {
			kind: "thread",
			bot: { kind: "bot", botId: bot.id as BotId },
			message: 'tool start_worker_chat {"message":"Run quick check"}',
		},
	});
	expect(created.status).toBe(201);
	if (created.status !== 201) return;
	const threadId = (await created.json()).chat.id as ChatId;

	// Wait until BOTH the thread and its spawned worker are held at their turn-end gates.
	const threadGate = stubChatGateFile(gateDir, threadId);
	await vi.waitFor(() => expect(existsSync(threadGate)).toBe(true));

	const threadDetailRes = await api.chats[":chatId"].$get({
		param: { chatId: threadId },
	});
	expect(threadDetailRes.status).toBe(200);
	if (threadDetailRes.status !== 200) return;
	const workerId = (await threadDetailRes.json()).workers[0]?.id as ChatId;
	expect(workerId).toBeDefined();

	const workerGate = stubChatGateFile(gateDir, workerId);
	await vi.waitFor(() => expect(existsSync(workerGate)).toBe(true));

	// Release the worker BEFORE releasing the thread: worker finishes while thread is still running.
	await rm(workerGate);
	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: workerId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		expect((await res.json()).chat.status).toBe("idle");
	});

	// The thread's first turn is STILL uninterrupted (still 2 messages, running).
	const midRes = await api.chats[":chatId"].$get({
		param: { chatId: threadId },
	});
	expect(midRes.status).toBe(200);
	if (midRes.status !== 200) return;
	const mid = await midRes.json();
	expect(mid.chat.status).toBe("running");
	expect(mid.messages).toHaveLength(2);

	// Now release the thread's first turn -> the queued worker report immediately starts turn 2!
	await rm(threadGate);
	await vi.waitFor(() => expect(existsSync(threadGate)).toBe(true));
	await rm(threadGate);

	await vi.waitFor(async () => {
		const res = await api.chats[":chatId"].$get({
			param: { chatId: threadId },
		});
		expect(res.status).toBe(200);
		if (res.status !== 200) return;
		const body = await res.json();
		expect(body.chat.status).toBe("idle");
		expect(body.messages).toHaveLength(4);
		expect(body.messages[1]?.status).toBe("done");
		const reportText = body.messages[2]?.parts
			.filter((p) => p.kind === "text")
			.map((p) => p.text)
			.join("\n");
		expect(reportText).toContain("Echo: Run quick check");
	});
});
