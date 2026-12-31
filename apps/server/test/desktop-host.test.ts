import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { startFresh, tempDbPath } from "./support.ts";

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

test("CORS allows only the Tauri desktop origins and rejects web origins", async () => {
	const server = await startFresh(tempDbPath());

	const allowed = await fetch(new URL("/api/health", server.url), {
		headers: { Origin: "tauri://localhost" },
	});
	expect(allowed.status).toBe(200);
	expect(allowed.headers.get("access-control-allow-origin")).toBe(
		"tauri://localhost",
	);

	const preflight = await fetch(new URL("/api/factories/pause", server.url), {
		method: "OPTIONS",
		headers: {
			Origin: "tauri://localhost",
			"Access-Control-Request-Method": "PUT",
			"Access-Control-Request-Headers": "Content-Type",
		},
	});
	expect(preflight.status).toBe(204);
	expect(preflight.headers.get("access-control-allow-origin")).toBe(
		"tauri://localhost",
	);

	const rejected = await fetch(new URL("/api/health", server.url), {
		headers: { Origin: "https://example.com" },
	});
	expect(rejected.status).toBe(200);
	expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
});

test("main.ts stops when stdin closes under HONEY_POTTER_EXIT_ON_STDIN_EOF=1", async () => {
	const port = await freePort();
	const dbPath = tempDbPath();
	const mainPath = fileURLToPath(new URL("../src/main.ts", import.meta.url));
	const child = spawn(process.execPath, [mainPath], {
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...process.env,
			HONEY_POTTER_PORT: String(port),
			HONEY_POTTER_DB_PATH: dbPath,
			HONEY_POTTER_RUNTIME: "stub",
			HONEY_POTTER_EXIT_ON_STDIN_EOF: "1",
		},
	});
	onTestFinished(() => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	});

	const healthUrl = `http://127.0.0.1:${port}/api/health`;
	const deadline = Date.now() + 10_000;
	let healthy = false;
	while (Date.now() < deadline && child.exitCode === null) {
		try {
			const res = await fetch(healthUrl);
			if (res.ok) {
				healthy = true;
				break;
			}
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	expect(healthy, "spawned server answered /api/health").toBe(true);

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
	await expect(fetch(healthUrl)).rejects.toThrow();
});
