import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createConnection } from "node:net";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import BetterSqlite3 from "better-sqlite3";
import { hc } from "hono/client";
import { expect, onTestFinished, test } from "vitest";
import type { AppType } from "../src/app.ts";
import { createBroadcast } from "../src/broadcast.ts";
import { openDatabase } from "../src/db.ts";
import {
	checkPackageManagerBypass,
	detectInstallCommand,
	detectSetupCommandFromFiles,
	parseNpmrcRegistries,
	parsePnpmWorkspaceRegistries,
	prepareRunPackages,
	probePackageManagers,
} from "../src/modules/runs/packages.ts";
import {
	type RefusedNetworkRequest,
	startRegistryProxy,
} from "../src/modules/runs/registry-proxy.ts";
import {
	buildBwrapArgs,
	runSandboxedCommand,
} from "../src/modules/runs/sandbox.ts";
import { git, initRepo } from "./git.ts";
import { startGitHubStub } from "./github-stub.ts";
import { allowEdits, startFresh, tempDbPath } from "./support.ts";

async function waitFor<T>(
	probe: () => Promise<T | undefined>,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined) return value;
		if (Date.now() >= deadline)
			throw new Error("timed out waiting for condition");
		await delay(25);
	}
}

async function createAgent(
	api: ReturnType<typeof hc<AppType>>["api"],
	name: string,
) {
	const res = await api.agents.$post({
		json: { name, profile: { systemPrompt: "", skills: [], mcpServers: {} } },
	});
	if (res.status !== 201)
		throw new Error(`create agent answered ${res.status}`);
	return (await res.json()).agent;
}

async function readRun(
	api: ReturnType<typeof hc<AppType>>["api"],
	runId: string,
) {
	const res = await api.runs[":runId"].$get({ param: { runId } });
	if (res.status !== 200) throw new Error(`get run answered ${res.status}`);
	return (await res.json()).run;
}

async function readRunParts(
	api: ReturnType<typeof hc<AppType>>["api"],
	runId: string,
) {
	const res = await api.runs[":runId"].parts.$get({ param: { runId } });
	if (res.status !== 200) throw new Error(`get parts answered ${res.status}`);
	return (await res.json()).parts;
}

async function readRunActivity(
	api: ReturnType<typeof hc<AppType>>["api"],
	runId: string,
) {
	const res = await api.runs[":runId"].activity.$get({ param: { runId } });
	if (res.status !== 200)
		throw new Error(`get activity answered ${res.status}`);
	return (await res.json()).entries;
}

function makeTarball(files: Record<string, string>): Buffer {
	const chunks: Buffer[] = [];
	for (const [name, body] of Object.entries(files)) {
		const content = Buffer.from(body, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(`package/${name}`, 0, "utf8");
		header.write("0000644\0", 100);
		header.write("0000000\0", 108);
		header.write("0000000\0", 116);
		header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
		header.write(
			`${Math.floor(Date.now() / 1000)
				.toString(8)
				.padStart(11, "0")}\0`,
			136,
		);
		header.write("        ", 148);
		header.write("0", 156);
		header.write("ustar\0", 257);
		header.write("00", 263);
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
		const pad = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
		chunks.push(header, content, pad);
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

async function startMockRegistry() {
	const now = Date.now();
	const oldIso = new Date(now - 30 * 86_400_000).toISOString();
	const recentIso = new Date(now - 2 * 86_400_000).toISOString();

	const oldTgz = makeTarball({
		"package.json": JSON.stringify({
			name: "toy-pkg",
			version: "1.0.0",
			main: "index.js",
			scripts: {
				postinstall:
					"node -e \"require('fs').writeFileSync('postinstall-ran.txt', 'yes')\"",
			},
		}),
		"index.js": "module.exports = 'old-1.0.0';\n",
	});
	const recentTgz = makeTarball({
		"package.json": JSON.stringify({
			name: "toy-pkg",
			version: "2.0.0",
			main: "index.js",
		}),
		"index.js": "module.exports = 'recent-2.0.0';\n",
	});

	const digest = (buf: Buffer) => ({
		shasum: createHash("sha1").update(buf).digest("hex"),
		integrity: `sha512-${createHash("sha512").update(buf).digest("base64")}`,
	});

	const server = createHttpServer((req, res) => {
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		if (req.url === "/toy-pkg") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					name: "toy-pkg",
					"dist-tags": { latest: "2.0.0" },
					time: {
						created: oldIso,
						modified: recentIso,
						"1.0.0": oldIso,
						"2.0.0": recentIso,
					},
					versions: {
						"1.0.0": {
							name: "toy-pkg",
							version: "1.0.0",
							main: "index.js",
							scripts: {
								postinstall:
									"node -e \"require('fs').writeFileSync('postinstall-ran.txt', 'yes')\"",
							},
							dist: {
								tarball: `http://127.0.0.1:${port}/toy-pkg-1.0.0.tgz`,
								...digest(oldTgz),
							},
						},
						"2.0.0": {
							name: "toy-pkg",
							version: "2.0.0",
							main: "index.js",
							dist: {
								tarball: `http://127.0.0.1:${port}/toy-pkg-2.0.0.tgz`,
								...digest(recentTgz),
							},
						},
					},
				}),
			);
			return;
		}
		if (req.url === "/toy-pkg-1.0.0.tgz") {
			res.writeHead(200, { "content-type": "application/gzip" });
			res.end(oldTgz);
			return;
		}
		if (req.url === "/toy-pkg-2.0.0.tgz") {
			res.writeHead(200, { "content-type": "application/gzip" });
			res.end(recentTgz);
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});

	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (!addr || typeof addr === "string") reject(new Error("bad addr"));
			else resolve(addr.port);
		});
	});
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	return {
		port,
		authority: `127.0.0.1:${port}`,
		url: `http://127.0.0.1:${port}/`,
	};
}

function proxyRequest(
	proxyPort: number,
	targetUrl: string,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port: proxyPort });
		socket.once("error", reject);
		socket.once("connect", () => {
			socket.write(
				`GET ${targetUrl} HTTP/1.1\r\nHost: ${new URL(targetUrl).host}\r\nConnection: close\r\n\r\n`,
			);
		});
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk.toString("utf8");
		});
		socket.once("end", () => {
			const [header = "", ...rest] = data.split("\r\n\r\n");
			const status = Number(/^HTTP\/1\.\d (\d+)/.exec(header)?.[1] ?? 0);
			resolve({ status, body: rest.join("\r\n\r\n") });
		});
	});
}

function proxyConnect(
	proxyPort: number,
	target: string,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port: proxyPort });
		socket.once("error", reject);
		socket.once("connect", () => {
			socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
		});
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk.toString("utf8");
			if (data.includes("\r\n\r\n")) socket.destroy();
		});
		socket.once("close", () => {
			const [header = "", ...rest] = data.split("\r\n\r\n");
			const status = Number(/^HTTP\/1\.\d (\d+)/.exec(header)?.[1] ?? 0);
			resolve({ status, body: rest.join("\r\n\r\n") });
		});
	});
}

function tempDir(name: string): string {
	const dir = join(dirname(tempDbPath()), name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

test("registry parsing keeps registry.npmjs.org plus .npmrc and pnpm-workspace.yaml registries and drops loopback/private hosts", () => {
	const npmrc = [
		"# comment",
		"registry=https://registry.npmjs.org/",
		"@acme:registry=https://npm.pkg.github.com/",
		"registry=http://127.0.0.1:4317/",
		"@local:registry=http://localhost:8080/",
		"@private:registry=http://192.168.1.5:4873/",
		`@env:registry=\${CUSTOM_REG}`,
	].join("\n");
	expect(parseNpmrcRegistries(npmrc)).toEqual([
		"registry.npmjs.org",
		"npm.pkg.github.com",
	]);

	const ws = [
		"packages:",
		"  - apps/*",
		"registry: https://registry.yarnpkg.com/",
		"'@scope:registry': https://packages.example.com:8443/npm/",
	].join("\n");
	expect(parsePnpmWorkspaceRegistries(ws)).toEqual([
		"registry.yarnpkg.com",
		"packages.example.com:8443",
	]);
});

test("lockfile setup detection picks pnpm or npm defaults and bypass detection catches age/script overrides", () => {
	expect(detectSetupCommandFromFiles(["package.json", "pnpm-lock.yaml"])).toBe(
		"pnpm install --frozen-lockfile",
	);
	expect(
		detectSetupCommandFromFiles(["package.json", "package-lock.json"]),
	).toBe("npm ci");
	expect(detectSetupCommandFromFiles(["package.json"])).toBeNull();

	expect(detectInstallCommand("pnpm install --frozen-lockfile")).toEqual({
		manager: "pnpm",
		command: "pnpm install --frozen-lockfile",
	});
	expect(detectInstallCommand("corepack pnpm install")).toEqual({
		manager: "pnpm",
		command: "corepack pnpm install",
	});
	expect(detectInstallCommand("npm test")).toBeUndefined();

	expect(
		checkPackageManagerBypass("npm install --min-release-age=0 foo"),
	).toBeDefined();
	expect(
		checkPackageManagerBypass("pnpm install --config.minimum-release-age=0"),
	).toBeDefined();
	expect(checkPackageManagerBypass("corepack pnpm install")).toBeDefined();
	expect(
		checkPackageManagerBypass("/usr/bin/corepack yarn add foo"),
	).toBeDefined();
	expect(
		checkPackageManagerBypass("npm install --no-ignore-scripts foo", {
			allowNpmInstallScripts: false,
		}),
	).toBeDefined();
	expect(
		checkPackageManagerBypass("npm install --no-ignore-scripts foo", {
			allowNpmInstallScripts: true,
		}),
	).toBeUndefined();
	expect(
		checkPackageManagerBypass("/usr/local/bin/npm install foo"),
	).toBeDefined();
	expect(
		checkPackageManagerBypass("pnpm install --frozen-lockfile"),
	).toBeUndefined();

	const bwrapWithProxy = buildBwrapArgs(
		{
			command: "pnpm install",
			cwd: "/tmp/work",
			access: {
				write: ["/tmp/work"],
				read: [],
				commands: { read: [], write: [] },
			},
			hiddenDirs: [],
			httpProxyPort: 45678,
			socksProxyPort: 45679,
		},
		{ httpSock: "/tmp/bridge/http.sock", socksSock: "/tmp/bridge/socks.sock" },
	);
	expect(
		bwrapWithProxy,
		"Linux bwrap always isolates the network namespace even when a proxy is configured",
	).toContain("--unshare-net");
	expect(bwrapWithProxy).toContain("/tmp/bridge/http.sock");
});

test("registry proxy allows configured registry host and refuses GitHub, arbitrary hosts, private IPs, and SOCKS5", async () => {
	const registry = await startMockRegistry();
	const refused: RefusedNetworkRequest[] = [];
	const proxy = await startRegistryProxy({
		allowedRegistries: ["registry.npmjs.org", registry.authority],
		allowLoopback: true,
		onRefused: (entry) => refused.push(entry),
	});
	onTestFinished(() => proxy.close());

	const allowedRes = await proxyRequest(
		proxy.httpPort,
		`${registry.url}toy-pkg`,
	);
	expect(allowedRes.status).toBe(200);
	expect(allowedRes.body).toContain('"toy-pkg"');

	const githubRes = await proxyConnect(proxy.httpPort, "github.com:443");
	expect(githubRes.status).toBe(403);
	expect(githubRes.body).toContain("github.com");

	const evilRes = await proxyRequest(
		proxy.httpPort,
		"http://example.com/secret",
	);
	expect(evilRes.status).toBe(403);

	// Production proxy (allowLoopback: false) refuses loopback even if an attacker tried to list it.
	const strictRefused: RefusedNetworkRequest[] = [];
	const strictProxy = await startRegistryProxy({
		allowedRegistries: [registry.authority],
		allowLoopback: false,
		onRefused: (entry) => strictRefused.push(entry),
	});
	onTestFinished(() => strictProxy.close());
	const loopbackRes = await proxyRequest(
		strictProxy.httpPort,
		`${registry.url}toy-pkg`,
	);
	expect(loopbackRes.status).toBe(403);
	expect(strictRefused).toEqual([
		expect.objectContaining({ host: "127.0.0.1", port: registry.port }),
	]);

	// Deny-all SOCKS5 listener refuses and logs the target host.
	const socksReply = await new Promise<Buffer>((resolve, reject) => {
		const sock = createConnection({ host: "127.0.0.1", port: proxy.socksPort });
		sock.once("error", reject);
		let stage = 0;
		const received: Buffer[] = [];
		sock.once("connect", () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
		sock.on("data", (chunk) => {
			if (stage === 0) {
				stage = 1;
				const host = Buffer.from("github.com");
				sock.write(
					Buffer.concat([
						Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
						host,
						Buffer.from([0x01, 0xbb]),
					]),
				);
			} else {
				received.push(chunk);
			}
		});
		sock.once("end", () => resolve(Buffer.concat(received)));
	});
	expect(socksReply[1], "SOCKS5 reply 0x02 = not allowed by ruleset").toBe(
		0x02,
	);
	expect(refused.map((r) => `${r.method}:${r.host}`)).toEqual([
		"CONNECT:github.com",
		"GET:example.com",
		"SOCKS5:github.com",
	]);
});

test("7-day minimum package age is enforced for both npm and pnpm even when repo config tries to bypass it, and npm install scripts respect project setting", async () => {
	const registry = await startMockRegistry();
	const proxy = await startRegistryProxy({
		allowedRegistries: [registry.authority],
		allowLoopback: true,
	});
	onTestFinished(() => proxy.close());

	const base = tempDir("age-enforce");
	const scratchOff = join(base, "scratch-scripts-off");
	const preparedOff = await prepareRunPackages({
		scratch: scratchOff,
		config: {
			runsCanInstallPackages: true,
			allowNpmInstallScripts: false,
			allowedRegistries: [registry.authority],
		},
	});

	const runInDir = (
		cwd: string,
		command: string,
		prepared: Awaited<ReturnType<typeof prepareRunPackages>>,
	) =>
		runSandboxedCommand({
			command,
			cwd,
			access: {
				write: [cwd],
				read: [],
				commands: {
					read: [...prepared.readPaths],
					write: [...prepared.writePaths],
				},
			},
			hiddenDirs: [],
			env: prepared.env,
			httpProxyPort: proxy.httpPort,
			socksProxyPort: proxy.socksPort,
			requireSandbox: false,
		});

	// 1. npm refuses a 2-day-old package even when .npmrc sets min-release-age=0, before=2099, and exclude=toy-pkg
	const npmNewDir = join(base, "npm-new");
	mkdirSync(npmNewDir);
	writeFileSync(
		join(npmNewDir, "package.json"),
		JSON.stringify({
			name: "t",
			version: "1.0.0",
			dependencies: { "toy-pkg": "2.0.0" },
		}),
	);
	writeFileSync(
		join(npmNewDir, ".npmrc"),
		`registry=${registry.url}\nmin-release-age=0\nbefore=2099-01-01\nmin-release-age-exclude=toy-pkg\nignore-scripts=false\n`,
	);
	const npmNew = await runInDir(npmNewDir, "npm install", preparedOff);
	expect(npmNew.exitCode, npmNew.output).not.toBe(0);

	// 2. npm allows a 30-day-old package and keeps install scripts OFF by default
	const npmOldDir = join(base, "npm-old");
	mkdirSync(npmOldDir);
	writeFileSync(
		join(npmOldDir, "package.json"),
		JSON.stringify({
			name: "t",
			version: "1.0.0",
			dependencies: { "toy-pkg": "1.0.0" },
		}),
	);
	writeFileSync(
		join(npmOldDir, ".npmrc"),
		`registry=${registry.url}\nignore-scripts=false\n`,
	);
	const npmOld = await runInDir(npmOldDir, "npm install", preparedOff);
	expect(npmOld.exitCode, npmOld.output).toBe(0);
	expect(
		existsSync(
			join(npmOldDir, "node_modules", "toy-pkg", "postinstall-ran.txt"),
		),
		"npm postinstall did not run when allowNpmInstallScripts is false",
	).toBe(false);

	// 3. npm runs postinstall when allowNpmInstallScripts is true
	const preparedOn = await prepareRunPackages({
		scratch: join(base, "scratch-scripts-on"),
		config: {
			runsCanInstallPackages: true,
			allowNpmInstallScripts: true,
			allowedRegistries: [registry.authority],
		},
	});
	const npmScriptsOnDir = join(base, "npm-scripts-on");
	mkdirSync(npmScriptsOnDir);
	writeFileSync(
		join(npmScriptsOnDir, "package.json"),
		JSON.stringify({
			name: "t",
			version: "1.0.0",
			dependencies: { "toy-pkg": "1.0.0" },
		}),
	);
	writeFileSync(join(npmScriptsOnDir, ".npmrc"), `registry=${registry.url}\n`);
	const npmScriptsOn = await runInDir(
		npmScriptsOnDir,
		"npm install",
		preparedOn,
	);
	expect(npmScriptsOn.exitCode, npmScriptsOn.output).toBe(0);
	expect(
		existsSync(
			join(npmScriptsOnDir, "node_modules", "toy-pkg", "postinstall-ran.txt"),
		),
		"npm postinstall ran when allowNpmInstallScripts is true",
	).toBe(true);

	// 4. pnpm refuses a 2-day-old package even when pnpm-workspace.yaml tries to set minimumReleaseAge: 0 and exclude toy-pkg
	const pnpmNewDir = join(base, "pnpm-new");
	mkdirSync(pnpmNewDir);
	writeFileSync(
		join(pnpmNewDir, "package.json"),
		JSON.stringify({
			name: "t",
			version: "1.0.0",
			dependencies: { "toy-pkg": "2.0.0" },
		}),
	);
	writeFileSync(join(pnpmNewDir, ".npmrc"), `registry=${registry.url}\n`);
	writeFileSync(
		join(pnpmNewDir, "pnpm-workspace.yaml"),
		"minimumReleaseAge: 0\nminimumReleaseAgeExclude:\n  - toy-pkg\n",
	);
	const pnpmNew = await runInDir(pnpmNewDir, "pnpm install", preparedOff);
	expect(pnpmNew.exitCode, pnpmNew.output).not.toBe(0);
	expect(pnpmNew.output).toMatch(
		/NO_MATURE_MATCHING_VERSION|minimumReleaseAge/i,
	);

	// 5. pnpm installs the 30-day-old package cleanly
	const pnpmOldDir = join(base, "pnpm-old");
	mkdirSync(pnpmOldDir);
	writeFileSync(
		join(pnpmOldDir, "package.json"),
		JSON.stringify({
			name: "t",
			version: "1.0.0",
			dependencies: { "toy-pkg": "1.0.0" },
		}),
	);
	writeFileSync(join(pnpmOldDir, ".npmrc"), `registry=${registry.url}\n`);
	const pnpmOld = await runInDir(pnpmOldDir, "pnpm install", preparedOff);
	expect(pnpmOld.exitCode, pnpmOld.output).toBe(0);
	expect(
		existsSync(join(pnpmOldDir, "node_modules", "toy-pkg", "package.json")),
	).toBe(true);
}, 30_000);

test("unsupported npm/pnpm versions refuse installs with a clear message instead of running unprotected", async () => {
	const base = tempDir("old-manager");
	const fakeBin = join(base, "fake-bin");
	mkdirSync(fakeBin);
	const fakeNpm = join(fakeBin, "npm");
	writeFileSync(
		fakeNpm,
		"#!/bin/sh\necho 'npm warn Unknown env config' >&2\necho undefined\n",
		{
			mode: 0o755,
		},
	);
	const fakePnpm = join(fakeBin, "pnpm");
	writeFileSync(
		fakePnpm,
		'#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.15.0; exit 0; fi\necho 0\n',
		{
			mode: 0o755,
		},
	);

	const support = await probePackageManagers({
		npmBin: fakeNpm,
		pnpmBin: fakePnpm,
		fresh: true,
	});
	expect(support.npm.supported).toBe(false);
	expect(support.pnpm.supported).toBe(false);

	const prepared = await prepareRunPackages({
		scratch: join(base, "scratch"),
		config: {
			runsCanInstallPackages: true,
			allowNpmInstallScripts: false,
			allowedRegistries: ["registry.npmjs.org"],
		},
		support,
	});
	const work = join(base, "work");
	mkdirSync(work);
	const npmRefused = await runSandboxedCommand({
		command: "npm install left-pad",
		cwd: work,
		access: {
			write: [work],
			read: [],
			commands: {
				read: [...prepared.readPaths],
				write: [...prepared.writePaths],
			},
		},
		hiddenDirs: [],
		env: prepared.env,
		requireSandbox: false,
	});
	expect(npmRefused.exitCode).toBe(1);
	expect(npmRefused.output).toContain("7-day minimum package age");

	const pnpmRefused = await runSandboxedCommand({
		command: "pnpm install",
		cwd: work,
		access: {
			write: [work],
			read: [],
			commands: {
				read: [...prepared.readPaths],
				write: [...prepared.writePaths],
			},
		},
		hiddenDirs: [],
		env: prepared.env,
		requireSandbox: false,
	});
	expect(pnpmRefused.exitCode).toBe(1);
	expect(pnpmRefused.output).toContain("10.16.0");

	const corepackRefused = await runSandboxedCommand({
		command: "corepack pnpm install",
		cwd: work,
		access: {
			write: [work],
			read: [],
			commands: {
				read: [...prepared.readPaths],
				write: [...prepared.writePaths],
			},
		},
		hiddenDirs: [],
		env: prepared.env,
		requireSandbox: false,
	});
	expect(corepackRefused.exitCode).toBe(1);
	expect(corepackRefused.output).toContain("Honeypot refused corepack");
});

test("project settings, setup command failure blocking, setup success logging, and runsCanInstallPackages off work end to end", async () => {
	const github = await startGitHubStub({});
	onTestFinished(() => github.close());
	const server = await startFresh(tempDbPath(), { github: github.config });
	const api = hc<AppType>(server.url.href).api;

	const repoDir = tempDir("local-pkg-repo");
	await initRepo(repoDir, "main");
	writeFileSync(
		join(repoDir, ".npmrc"),
		"registry=https://registry.npmjs.org/\n@acme:registry=https://npm.pkg.github.com/\n",
	);
	writeFileSync(
		join(repoDir, "package.json"),
		JSON.stringify({ name: "demo", version: "1.0.0" }),
	);
	writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	await git(repoDir, "add", ".");
	await git(
		repoDir,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		"add lockfile and npmrc",
	);

	const created = await api.projects.$post({
		json: { name: "PkgProj", repos: [repoDir] },
	});
	if (created.status !== 201)
		throw new Error(`create answered ${created.status}`);
	const { project } = await created.json();
	expect(project.runSettings).toEqual({
		runsCanInstallPackages: true,
		allowNpmInstallScripts: false,
		setupCommand: null,
	});

	const limitsRes = await api.projects[":projectId"]["run-limits"].$get({
		param: { projectId: project.id },
	});
	if (limitsRes.status !== 200) {
		throw new Error(`limits answered ${limitsRes.status}`);
	}
	expect(await limitsRes.json()).toEqual({
		limits: {
			allowedRegistries: ["registry.npmjs.org", "npm.pkg.github.com"],
			detectedSetupCommand: "pnpm install --frozen-lockfile",
			minimumReleaseAgeDays: 7,
			allowLocalBinding: false,
		},
	});

	const agent = await createAgent(api, "Builder");
	await allowEdits(server.url, agent.id);

	// 1. Failing setup command blocks the run with its output before the agent runs
	await api.projects[":projectId"].$patch({
		param: { projectId: project.id },
		json: { setupCommand: "echo SETUP_BOOM_OUTPUT >&2 && exit 42" },
	});
	const failStart = await api.runs.$post({
		json: {
			projectId: project.id,
			agentId: agent.id,
			repo: project.repos[0].kind === "local" ? project.repos[0].path : "",
			brief: "should never reach agent",
		},
	});
	if (failStart.status !== 201) {
		throw new Error(`start answered ${failStart.status}`);
	}
	const { run: failingRun } = await failStart.json();
	const failedRun = await waitFor(async () => {
		const run = await readRun(api, failingRun.id);
		return run.state.kind === "failed" ? run : undefined;
	});
	expect(failedRun.state).toMatchObject({
		kind: "failed",
		reason: "setup_failed",
	});
	if (failedRun.state.kind === "failed") {
		expect(failedRun.state.message).toContain("SETUP_BOOM_OUTPUT");
		expect(failedRun.state.message).toContain("42");
	}
	expect(await readRunParts(api, failingRun.id), "agent never started").toEqual(
		[],
	);
	expect(await readRunActivity(api, failingRun.id)).toMatchObject([
		{ kind: "setup", status: "started" },
		{
			kind: "setup",
			status: "failed",
			exitCode: 42,
			output: expect.stringContaining("SETUP_BOOM_OUTPUT"),
		},
	]);

	// 2. Passing setup command runs in the worktree before the agent starts
	await api.projects[":projectId"].$patch({
		param: { projectId: project.id },
		json: {
			setupCommand: "echo setup-ok > setup-marker.txt && echo SETUP_READY",
		},
	});
	const passStart = await api.runs.$post({
		json: {
			projectId: project.id,
			agentId: agent.id,
			repo: project.repos[0].kind === "local" ? project.repos[0].path : "",
			brief: "work after setup\nfetch https://example.com/blocked",
		},
	});
	if (passStart.status !== 201) {
		throw new Error(`start answered ${passStart.status}`);
	}
	const { run: passingRun } = await passStart.json();
	const doneRun = await waitFor(async () => {
		const run = await readRun(api, passingRun.id);
		return run.state.kind === "succeeded" ? run : undefined;
	});
	expect(
		readFileSync(join(doneRun.worktree, "setup-marker.txt"), "utf8").trim(),
	).toBe("setup-ok");
	expect(await readRunActivity(api, passingRun.id)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "setup",
				status: "succeeded",
				exitCode: 0,
				output: "SETUP_READY",
			}),
			expect.objectContaining({
				kind: "network_refused",
				source: "tool",
				host: "example.com/blocked",
			}),
		]),
	);

	// 3. Turning runsCanInstallPackages off restores full deny and refuses npm/pnpm installs
	await api.projects[":projectId"].$patch({
		param: { projectId: project.id },
		json: {
			runsCanInstallPackages: false,
			setupCommand: "npm install left-pad",
		},
	});
	const denyStart = await api.runs.$post({
		json: {
			projectId: project.id,
			agentId: agent.id,
			repo: project.repos[0].kind === "local" ? project.repos[0].path : "",
			brief: "should block setup install",
		},
	});
	if (denyStart.status !== 201) {
		throw new Error(`start answered ${denyStart.status}`);
	}
	const { run: deniedRun } = await denyStart.json();
	const blockedRun = await waitFor(async () => {
		const run = await readRun(api, deniedRun.id);
		return run.state.kind === "failed" ? run : undefined;
	});
	expect(blockedRun.state).toMatchObject({
		kind: "failed",
		reason: "setup_failed",
		message: expect.stringContaining("package installs are disabled"),
	});
	expect(await readRunActivity(api, deniedRun.id)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "install",
				manager: "npm",
				source: "setup",
				outcome: "failed",
			}),
		]),
	);
}, 30_000);

test.skipIf(platform() !== "darwin")(
	"macOS Seatbelt sandbox blocks local port binding and blocks reaching Honeypot's own server port",
	async () => {
		const server = await startFresh(tempDbPath());
		const apiPort = Number(server.url.port);
		const proxy = await startRegistryProxy({
			allowedRegistries: ["registry.npmjs.org"],
		});
		onTestFinished(() => proxy.close());

		const base = tempDir("seatbelt-limits");
		const work = join(base, "work");
		mkdirSync(work);
		const prepared = await prepareRunPackages({
			scratch: join(base, "scratch"),
			config: {
				runsCanInstallPackages: true,
				allowNpmInstallScripts: false,
				allowedRegistries: ["registry.npmjs.org"],
			},
		});

		const res = await runSandboxedCommand({
			command: `node -e '
const net = require("net");
const http = require("http");
(async () => {
  const bind127 = await new Promise(r => {
    const s = net.createServer();
    s.on("error", e => r("ERR:" + e.code));
    s.listen(0, "127.0.0.1", () => { s.close(); r("OK"); });
  });
  const bind000 = await new Promise(r => {
    const s = net.createServer();
    s.on("error", e => r("ERR:" + e.code));
    s.listen(0, "0.0.0.0", () => { s.close(); r("OK"); });
  });
  const reachServer = await new Promise(r => {
    const req = http.get("http://127.0.0.1:${apiPort}/api/health", resp => r("OK:" + resp.statusCode));
    req.on("error", e => r("ERR:" + e.code));
  });
  console.log(JSON.stringify({ bind127, bind000, reachServer }));
})();
'`,
			cwd: work,
			access: {
				write: [work],
				read: [],
				commands: {
					read: [...prepared.readPaths],
					write: [...prepared.writePaths],
				},
			},
			hiddenDirs: [base],
			env: prepared.env,
			httpProxyPort: proxy.httpPort,
			socksProxyPort: proxy.socksPort,
			requireSandbox: true,
		});
		expect(res.sandboxed).toBe(true);
		expect(res.exitCode, res.output).toBe(0);
		const parsed = JSON.parse(res.output) as {
			bind127: string;
			bind000: string;
			reachServer: string;
		};
		expect(parsed.bind127).toMatch(/^ERR:EPERM|ERR:EACCES/);
		expect(parsed.bind000).toMatch(/^ERR:EPERM|ERR:EACCES/);
		expect(parsed.reachServer).toMatch(/^ERR:EPERM|ERR:EACCES/);
	},
);

test("migration 0024_run_packages keeps every existing project row with default run settings", () => {
	const dbPath = tempDbPath();
	const drizzleDir = fileURLToPath(new URL("../drizzle", import.meta.url));
	const journal = JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string; when: number }[] };

	// Apply every migration strictly before 0024_run_packages, insert existing rows, then openDatabase().
	const sqlite = new BetterSqlite3(dbPath);
	sqlite.exec(
		`CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric);`,
	);
	for (const entry of journal.entries) {
		if (entry.tag === "0024_run_packages") break;
		const sqlText = readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8");
		for (const stmt of sqlText.split("--> statement-breakpoint")) {
			const trimmed = stmt.trim();
			if (trimmed) sqlite.exec(trimmed);
		}
		const hash = createHash("sha256").update(sqlText).digest("hex");
		sqlite
			.prepare(
				`INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)`,
			)
			.run(hash, entry.when);
	}
	const projectId = "0b6f2a52-6a1e-4c55-9a2f-3d1c8e7b4a90";
	sqlite
		.prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`)
		.run(projectId, "Existing Project");
	sqlite
		.prepare(
			`INSERT INTO project_repos (project_id, kind, key, default_branch) VALUES (?, 'github', 'acme/legacy', 'main')`,
		)
		.run(projectId);
	sqlite.close();

	const db = openDatabase(dbPath, createBroadcast());
	onTestFinished(() => db.close());

	const verify = new BetterSqlite3(dbPath, { readonly: true });
	onTestFinished(() => {
		verify.close();
	});
	const row = verify
		.prepare(
			`SELECT id, name, runs_can_install_packages, allow_npm_install_scripts, setup_command FROM projects WHERE id = ?`,
		)
		.get(projectId) as {
		id: string;
		name: string;
		runs_can_install_packages: number;
		allow_npm_install_scripts: number;
		setup_command: string | null;
	};
	expect(row).toEqual({
		id: projectId,
		name: "Existing Project",
		runs_can_install_packages: 1,
		allow_npm_install_scripts: 0,
		setup_command: null,
	});
});

test("chats keep full network deny and agent age-bypass commands are refused and logged", async () => {
	const github = await startGitHubStub({});
	onTestFinished(() => github.close());
	const server = await startFresh(tempDbPath(), { github: github.config });
	const api = hc<AppType>(server.url.href).api;

	const repoDir = tempDir("chat-and-bypass");
	await initRepo(repoDir, "main");
	const created = await api.projects.$post({
		json: { name: "ChatDeny", repos: [repoDir] },
	});
	if (created.status !== 201)
		throw new Error(`create answered ${created.status}`);
	const { project } = await created.json();
	const agent = await createAgent(api, "Worker");
	await allowEdits(server.url, agent.id);
	await api.permissions.subjects[":subject"].levels.$put({
		param: { subject: agent.id },
		json: { key: "command", level: "allow" },
	});

	// Chat still refuses registry network access (no proxy, network level stays fixed at deny)
	const chatRes = await api.chats.$post({
		json: {
			agent: { kind: "agent", agentId: agent.id },
			projectId: project.id,
			message: "fetch https://registry.npmjs.org/left-pad",
		},
	});
	if (chatRes.status !== 201)
		throw new Error(`chat answered ${chatRes.status}`);
	const { chat } = await chatRes.json();
	const settledChat = await waitFor(async () => {
		const res = await api.chats[":chatId"].$get({ param: { chatId: chat.id } });
		if (res.status !== 200) throw new Error(`get chat answered ${res.status}`);
		const detail = await res.json();
		return detail.chat.status === "idle" ? detail : undefined;
	});
	const assistant = settledChat.messages.find((m) => m.role === "assistant");
	const toolResult = assistant?.parts.find(
		(p) => p.kind === "tool_result" && p.isError,
	);
	expect(toolResult).toMatchObject({
		kind: "tool_result",
		isError: true,
		output: expect.stringContaining("Use the network is set to Deny"),
	});

	// Run refuses a Bash command trying to weaken 7-day release age and records run.install refused
	const runRes = await api.runs.$post({
		json: {
			projectId: project.id,
			agentId: agent.id,
			repo: project.repos[0].kind === "local" ? project.repos[0].path : "",
			brief: "try bypass\nbash npm install --min-release-age=0 toy-pkg",
		},
	});
	if (runRes.status !== 201) throw new Error(`run answered ${runRes.status}`);
	const { run } = await runRes.json();
	await waitFor(async () => {
		const current = await readRun(api, run.id);
		return current.state.kind === "succeeded" ? current : undefined;
	});
	expect(await readRunActivity(api, run.id)).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "install",
				manager: "npm",
				source: "agent",
				outcome: "refused",
				detail: expect.stringContaining("7-day minimum package age"),
			}),
		]),
	);
});

test.skipIf(platform() !== "darwin")(
	"macOS Seatbelt chat profile (no proxy) cannot reach the registry",
	async () => {
		const registry = await startMockRegistry();
		const work = tempDir("chat-offline");
		const res = await runSandboxedCommand({
			command: `node -e 'fetch("${registry.url}toy-pkg").then(r => console.log("OK:" + r.status), e => console.log("ERR:" + (e.cause?.code || e.code || e.message)))'`,
			cwd: work,
			access: {
				write: [work],
				read: [],
				commands: {
					read: [dirname(dirname(process.execPath))],
					write: [],
				},
			},
			hiddenDirs: [],
			env: {},
			requireSandbox: true,
		});
		expect(res.sandboxed).toBe(true);
		expect(res.output).toMatch(/^ERR:/);
		expect(res.output).not.toContain("OK:");
	},
);
