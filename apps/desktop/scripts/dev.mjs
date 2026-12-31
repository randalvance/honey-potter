import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const rootDir = new URL("../../..", import.meta.url);
const dotenv = parseEnv(readFileSync(new URL(".env", rootDir), "utf8"));
const pick = (primary, legacy) =>
	process.env[primary] ||
	process.env[legacy] ||
	dotenv[primary] ||
	dotenv[legacy];
const webPort = Number(
	pick("HONEY_POTTER_WEB_PORT", "HONEYPOT_WEB_PORT") ?? 5173,
);
const webUrl = `http://127.0.0.1:${webPort}`;

async function isReachable(url) {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(500) });
		return res.ok || res.status < 500;
	} catch {
		return false;
	}
}

async function waitForUrl(url, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isReachable(url)) return true;
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	return false;
}

let viteChild;
if (!(await isReachable(webUrl))) {
	viteChild = spawn("pnpm", ["--filter", "@honey-potter/web", "dev"], {
		cwd: rootDir,
		stdio: "inherit",
		env: { ...process.env, HONEY_POTTER_WEB_PORT: String(webPort) },
	});
	const ready = await waitForUrl(webUrl, 30_000);
	if (!ready) {
		viteChild.kill("SIGTERM");
		console.error(`Vite dev server did not answer ${webUrl} within 30s.`);
		process.exit(1);
	}
}

const configOverride = JSON.stringify({
	build: { devUrl: webUrl },
});

const tauriChild = spawn(
	"pnpm",
	["exec", "tauri", "dev", "--config", configOverride],
	{
		cwd: new URL("..", import.meta.url),
		stdio: "inherit",
		env: process.env,
	},
);

const stopAll = (code = 0) => {
	if (viteChild && viteChild.exitCode === null) {
		viteChild.kill("SIGTERM");
	}
	process.exit(code);
};

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => {
		if (tauriChild.exitCode === null) tauriChild.kill(signal);
		stopAll(0);
	});
}

tauriChild.once("exit", (code) => {
	stopAll(code ?? 0);
});
