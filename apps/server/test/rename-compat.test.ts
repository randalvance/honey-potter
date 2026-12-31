import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import type { Bot } from "../src/modules/bots/model.ts";
import type { Chat } from "../src/modules/chat/model.ts";
import type { Permissions } from "../src/modules/permissions/model.ts";
import type { Project } from "../src/modules/projects/model.ts";
import type { Run } from "../src/modules/runs/model.ts";
import { startGitHubStub } from "./github-stub.ts";
import { allowEdits, startFresh, tempDbPath } from "./support.ts";

const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (!address || typeof address === "string") {
		throw new Error("could not allocate an ephemeral port");
	}
	return address.port;
}

function cleanHoneyEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (key.startsWith("HONEYPOT_") || key.startsWith("HONEY_POTTER_")) {
			continue;
		}
		next[key] = value;
	}
	return next;
}

async function spawnMain(env: NodeJS.ProcessEnv, port: number) {
	const child = spawn(process.execPath, [mainPath], {
		stdio: ["pipe", "pipe", "pipe"],
		env,
	});
	onTestFinished(() => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	});
	const baseUrl = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 10_000;
	let healthy = false;
	while (Date.now() < deadline && child.exitCode === null) {
		try {
			const res = await fetch(`${baseUrl}/api/health`);
			if (res.ok) {
				healthy = true;
				break;
			}
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	expect(healthy, `spawned server answered /api/health on ${port}`).toBe(true);
	const stop = async () => {
		if (child.exitCode !== null) return;
		const exited = once(child, "exit");
		child.stdin.end();
		const [code] = (await Promise.race([
			exited,
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new Error("server did not exit on stdin EOF")),
					5000,
				),
			),
		])) as [number | null, NodeJS.Signals | null];
		expect(code).toBe(0);
	};
	return { child, baseUrl, stop };
}

test("legacy HONEYPOT_* env vars work as fallbacks and HONEY_POTTER_* wins when both are set", {
	timeout: 20_000,
}, async () => {
	const legacyPort = await freePort();
	const legacyDb = tempDbPath();
	const legacyServer = await spawnMain(
		{
			...cleanHoneyEnv(process.env),
			HONEYPOT_PORT: String(legacyPort),
			HONEYPOT_DB_PATH: legacyDb,
			HONEYPOT_RUNTIME: "stub",
			HONEYPOT_EXIT_ON_STDIN_EOF: "1",
		},
		legacyPort,
	);
	const legacyHealth = await fetch(`${legacyServer.baseUrl}/api/health`);
	expect(legacyHealth.status).toBe(200);
	await legacyServer.stop();

	const ignoredLegacyPort = await freePort();
	const primaryPort = await freePort();
	const primaryDb = tempDbPath();
	const primaryServer = await spawnMain(
		{
			...cleanHoneyEnv(process.env),
			HONEYPOT_PORT: String(ignoredLegacyPort),
			HONEY_POTTER_PORT: String(primaryPort),
			HONEY_POTTER_DB_PATH: primaryDb,
			HONEY_POTTER_RUNTIME: "stub",
			HONEY_POTTER_EXIT_ON_STDIN_EOF: "1",
		},
		primaryPort,
	);
	await expect(
		fetch(`http://127.0.0.1:${ignoredLegacyPort}/api/health`),
	).rejects.toThrow();
	await primaryServer.stop();
});

test("copied seeded honeypot.db loads existing projects, bots, runs, chats, and mcp:honeypot permissions unchanged", {
	timeout: 20_000,
}, async () => {
	const github = await startGitHubStub({
		"acme/api": { defaultBranch: "main" },
	});
	onTestFinished(() => github.close());

	const seedDbPath = tempDbPath();
	const seedServer = await startFresh(seedDbPath, { github: github.config });

	const projectRes = await fetch(new URL("/api/projects", seedServer.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "Core", repos: ["acme/api"] }),
	});
	expect(projectRes.status).toBe(201);
	const { project } = (await projectRes.json()) as { project: Project };

	const botRes = await fetch(new URL("/api/bots", seedServer.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "Scout",
			soul: "Careful builder.",
			homeProjectId: project.id,
			profile: { systemPrompt: "", skills: [], mcpServers: {} },
		}),
	});
	expect(botRes.status).toBe(201);
	const { bot } = (await botRes.json()) as { bot: Bot };
	await allowEdits(seedServer.url, bot.id);

	const levelRes = await fetch(
		new URL("/api/permissions/subjects/companion/levels", seedServer.url),
		{
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				key: "mcp:honeypot/set_pause_all",
				level: "allow",
			}),
		},
	);
	expect(levelRes.status).toBe(200);

	const runRes = await fetch(new URL("/api/runs", seedServer.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			projectId: project.id,
			botId: bot.id,
			repo: "acme/api",
			brief: "Seeded run before rename",
		}),
	});
	expect(runRes.status).toBe(201);
	const { run: seededRun } = (await runRes.json()) as { run: Run };
	expect(seededRun.branch).toBe(`honeypot/run-${seededRun.id}`);

	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const check = await fetch(
			new URL(`/api/runs/${seededRun.id}`, seedServer.url),
		);
		const body = (await check.json()) as { run: Run };
		if (body.run.state.kind === "succeeded") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}

	const chatRes = await fetch(new URL("/api/chats", seedServer.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			bot: { kind: "bot", botId: bot.id },
			projectId: project.id,
			message: "hello before rename",
		}),
	});
	expect(chatRes.status).toBe(201);
	const { chat: seededChat } = (await chatRes.json()) as { chat: Chat };
	const chatDeadline = Date.now() + 10_000;
	while (Date.now() < chatDeadline) {
		const check = await fetch(
			new URL(`/api/chats/${seededChat.id}`, seedServer.url),
		);
		const body = (await check.json()) as { chat: Chat };
		if (body.chat.status === "idle") break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}

	await seedServer.stop();

	const copyDir = mkdtempSync(join(tmpdir(), "honey-potter-db-copy-"));
	onTestFinished(() => rmSync(copyDir, { recursive: true, force: true }));
	cpSync(dirname(seedDbPath), copyDir, { recursive: true });
	const copiedDbPath = join(copyDir, "honeypot.db");

	const port = await freePort();
	const restarted = await spawnMain(
		{
			...cleanHoneyEnv(process.env),
			HONEY_POTTER_PORT: String(port),
			HONEY_POTTER_DB_PATH: copiedDbPath,
			HONEY_POTTER_RUNTIME: "stub",
			HONEY_POTTER_EXIT_ON_STDIN_EOF: "1",
			GITHUB_API_URL: github.config.apiUrl.href,
			GITHUB_SERVER_URL: github.config.serverUrl.href,
			GITHUB_TOKEN: github.config.token,
		},
		port,
	);

	const projectsBody = (await (
		await fetch(`${restarted.baseUrl}/api/projects`)
	).json()) as { projects: Project[] };
	expect(projectsBody.projects.map((p) => p.id)).toEqual([project.id]);

	const botsBody = (await (
		await fetch(`${restarted.baseUrl}/api/bots`)
	).json()) as { bots: Bot[] };
	expect(botsBody.bots.map((b) => b.name)).toEqual(["Scout"]);

	const runBody = (await (
		await fetch(`${restarted.baseUrl}/api/runs/${seededRun.id}`)
	).json()) as { run: Run };
	expect(runBody.run.branch).toBe(`honeypot/run-${seededRun.id}`);
	expect(runBody.run.state.kind).toBe("succeeded");

	const chatsBody = (await (
		await fetch(`${restarted.baseUrl}/api/chats`)
	).json()) as { chats: Chat[] };
	expect(chatsBody.chats.map((c) => c.id)).toEqual([seededChat.id]);

	const permsBody = (await (
		await fetch(`${restarted.baseUrl}/api/permissions/subjects/companion`)
	).json()) as Permissions;
	const builtIn = permsBody.levels.find((row) => row.kind === "mcp:honeypot");
	expect(builtIn?.tools.set_pause_all).toBe("allow");

	await restarted.stop();
});
