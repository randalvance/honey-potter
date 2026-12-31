import { spawn, spawnSync } from "node:child_process";
import {
	accessSync,
	constants as fsConstants,
	mkdtempSync,
	rmSync,
} from "node:fs";
import {
	createConnection,
	createServer as createNetServer,
	type Server as NetServer,
	type Socket,
} from "node:net";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type FolderAccess, real } from "./access.ts";

export interface SandboxedCommandOptions {
	readonly command: string;
	readonly cwd: string;
	readonly access: FolderAccess;
	readonly hiddenDirs: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	/** When set, outbound network is limited strictly to `127.0.0.1:<httpProxyPort>`. Otherwise network is fully denied. */
	readonly httpProxyPort?: number;
	readonly socksProxyPort?: number;
	/**
	 * When true, fails if neither macOS Seatbelt nor Linux bubblewrap is available.
	 * Real (`claude`) runs always require the OS sandbox; `stub` tests on CI runners without `bwrap` may pass false.
	 */
	readonly requireSandbox: boolean;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly maxOutputBytes?: number;
}

export interface SandboxedCommandResult {
	readonly exitCode: number;
	readonly output: string;
	readonly sandboxed: boolean;
}

const allowedInheritedEnv =
	/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z_]+|TERM|TZ|TMPDIR)$/;

const defaultMaxOutputBytes = 64 * 1024;
const defaultTimeoutMs = 10 * 60 * 1000;

/**
 * Runs a shell command inside the OS sandbox under the same folder, env, and network limits as an agent command:
 * - Folder limits: denies reading `homedir()` and `hiddenDirs`, allows reading `access`, writes only `access.write` + `access.commands.write`.
 * - Network: fully denied, except outbound TCP to `localhost:<httpProxyPort>` (and deny-all `<socksProxyPort>`) when configured.
 * - Local binding (`network-bind` / `localhost:*`) is ALWAYS denied.
 */
export async function runSandboxedCommand(
	options: SandboxedCommandOptions,
): Promise<SandboxedCommandResult> {
	const env = buildSandboxedEnv(options);
	const os = platform();
	if (os === "darwin" && isExecutable("/usr/bin/sandbox-exec")) {
		const profile = buildSeatbeltProfile(options);
		return execCaptured(
			"/usr/bin/sandbox-exec",
			["-p", profile, "/bin/sh", "-c", options.command],
			options,
			env,
			true,
		);
	}
	if (os === "linux" && findBinary("bwrap")) {
		const bwrap = findBinary("bwrap") as string;
		return runLinuxBwrap(bwrap, options, env);
	}
	if (options.requireSandbox) {
		throw new Error(
			os === "darwin"
				? "Honey Potter cannot run the setup command because /usr/bin/sandbox-exec is unavailable."
				: "Honey Potter cannot run the setup command without bubblewrap (bwrap). Install bubblewrap to run setup commands safely.",
		);
	}
	return execCaptured("/bin/sh", ["-c", options.command], options, env, false);
}

function buildSandboxedEnv(
	options: SandboxedCommandOptions,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && allowedInheritedEnv.test(key)) {
			env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(options.env)) {
		env[key] = value;
	}
	if (options.httpProxyPort !== undefined) {
		const proxyUrl = `http://127.0.0.1:${options.httpProxyPort}`;
		env.HTTP_PROXY = proxyUrl;
		env.http_proxy = proxyUrl;
		env.HTTPS_PROXY = proxyUrl;
		env.https_proxy = proxyUrl;
		env.npm_config_proxy = proxyUrl;
		env.npm_config_https_proxy = proxyUrl;
		if (options.socksProxyPort !== undefined) {
			const socksUrl = `socks5h://127.0.0.1:${options.socksProxyPort}`;
			env.ALL_PROXY = socksUrl;
			env.all_proxy = socksUrl;
		}
	} else {
		delete env.HTTP_PROXY;
		delete env.http_proxy;
		delete env.HTTPS_PROXY;
		delete env.https_proxy;
		delete env.ALL_PROXY;
		delete env.all_proxy;
	}
	return env;
}

/**
 * Generates a Seatbelt SBPL profile matching ADR 0006 with no `network-bind` and no `localhost:*`.
 * Only the single ephemeral `httpProxyPort` (and deny-all `socksProxyPort`) is opened for outbound TCP when set.
 */
export function buildSeatbeltProfile(
	options: Pick<
		SandboxedCommandOptions,
		"access" | "hiddenDirs" | "httpProxyPort" | "socksProxyPort"
	>,
): string {
	const escapeSbpl = (p: string) =>
		real(resolve(p)).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const home = escapeSbpl(homedir());
	const denyRead = [...new Set([home, ...options.hiddenDirs.map(escapeSbpl)])];
	const allowRead = [
		...new Set(
			[
				...options.access.write,
				...options.access.read,
				...options.access.commands.read,
				...options.access.commands.write,
			].map(escapeSbpl),
		),
	];
	const ancestors = new Set<string>();
	for (const allowed of allowRead) {
		let cur = dirname(allowed);
		while (cur !== dirname(cur)) {
			ancestors.add(cur);
			cur = dirname(cur);
		}
	}
	const allowWriteDirs = [
		...new Set(
			[
				...options.access.write,
				...options.access.commands.write,
				"/tmp",
				"/private/tmp",
				...(process.env.TMPDIR ? [process.env.TMPDIR] : []),
			].map(escapeSbpl),
		),
	];
	const denyWrite = [...new Set(options.access.read.map(escapeSbpl))];

	const lines: string[] = [
		"(version 1)",
		"(allow default)",
		// Close network completely first; never allow network-bind or localhost:*.
		"(deny network*)",
	];
	if (options.httpProxyPort !== undefined) {
		lines.push(
			`(allow network-outbound (remote ip "localhost:${options.httpProxyPort}"))`,
		);
	}
	if (options.socksProxyPort !== undefined) {
		lines.push(
			`(allow network-outbound (remote ip "localhost:${options.socksProxyPort}"))`,
		);
	}
	for (const dir of denyRead) {
		lines.push(`(deny file-read* (subpath "${dir}"))`);
	}
	for (const ancestor of ancestors) {
		lines.push(`(allow file-read-metadata (literal "${ancestor}"))`);
	}
	for (const dir of allowRead) {
		lines.push(`(allow file-read* (subpath "${dir}"))`);
	}
	lines.push("(deny file-write*)");
	for (const dir of allowWriteDirs) {
		lines.push(`(allow file-write* (subpath "${dir}"))`);
	}
	lines.push('(allow file-write* (literal "/dev/null"))');
	lines.push('(allow file-write* (literal "/dev/tty"))');
	for (const dir of denyWrite) {
		lines.push(`(deny file-write* (subpath "${dir}"))`);
	}
	return lines.join("\n");
}

/**
 * Builds bubblewrap arguments for Linux. Always passes `--unshare-net` so the command cannot
 * bypass the proxy to reach external hosts or host loopback services. When `proxyBridge` is set,
 * only the single Unix domain socket bridged to Honey Potter's loopback proxy crosses into the sandbox.
 */
export function buildBwrapArgs(
	options: Pick<
		SandboxedCommandOptions,
		| "command"
		| "cwd"
		| "access"
		| "hiddenDirs"
		| "httpProxyPort"
		| "socksProxyPort"
	>,
	proxyBridge?: {
		readonly httpSock: string;
		readonly socksSock?: string;
	},
): string[] {
	const args: string[] = [
		"--die-with-parent",
		"--unshare-net",
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		"--tmpfs",
		"/tmp",
	];
	// Hide home and Honey Potter folders with empty tmpfs mounts before binding allowed paths back.
	const hidden = new Set([
		resolve(homedir()),
		...options.hiddenDirs.map((d) => resolve(d)),
	]);
	for (const dir of hidden) {
		args.push("--tmpfs", dir);
	}
	const readPaths = new Set([
		...options.access.read,
		...options.access.commands.read,
	]);
	for (const dir of readPaths) {
		const abs = resolve(dir);
		args.push("--ro-bind", abs, abs);
	}
	const writePaths = new Set([
		...options.access.write,
		...options.access.commands.write,
	]);
	for (const dir of writePaths) {
		const abs = resolve(dir);
		args.push("--bind", abs, abs);
	}
	if (proxyBridge !== undefined) {
		args.push("--bind", proxyBridge.httpSock, proxyBridge.httpSock);
		if (proxyBridge.socksSock !== undefined) {
			args.push("--bind", proxyBridge.socksSock, proxyBridge.socksSock);
		}
		args.push(
			"--chdir",
			resolve(options.cwd),
			"--",
			process.execPath,
			"-e",
			bwrapProxyBridgeScript,
			proxyBridge.httpSock,
			proxyBridge.socksSock ?? "",
			options.command,
		);
		return args;
	}
	args.push(
		"--chdir",
		resolve(options.cwd),
		"--",
		"/bin/sh",
		"-c",
		options.command,
	);
	return args;
}

const bwrapProxyBridgeScript = `
const net = require("node:net");
const { spawn } = require("node:child_process");
const [httpSock, socksSock, cmd] = process.argv.slice(1);
function bridge(sockPath) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((client) => {
      client.on("error", () => {});
      const upstream = net.createConnection(sockPath);
      upstream.on("error", () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
}
(async () => {
  const http = await bridge(httpSock);
  const socks = socksSock ? await bridge(socksSock) : undefined;
  const proxyUrl = "http://127.0.0.1:" + http.port;
  const env = {
    ...process.env,
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    npm_config_proxy: proxyUrl,
    npm_config_https_proxy: proxyUrl,
  };
  if (socks) {
    const socksUrl = "socks5h://127.0.0.1:" + socks.port;
    env.ALL_PROXY = socksUrl;
    env.all_proxy = socksUrl;
  }
  const child = spawn("/bin/sh", ["-c", cmd], { stdio: "inherit", env });
  child.once("exit", (code, sig) => {
    http.srv.close();
    socks?.srv.close();
    process.exit(code ?? (sig ? 128 : 1));
  });
})();
`;

async function runLinuxBwrap(
	bwrap: string,
	options: SandboxedCommandOptions,
	env: Record<string, string>,
): Promise<SandboxedCommandResult> {
	// Verify user/net namespaces work (e.g. Docker default AppArmor profiles may block bwrap).
	const probe = spawnSync(
		bwrap,
		["--unshare-net", "--ro-bind", "/", "/", "true"],
		{
			stdio: "ignore",
		},
	);
	if (probe.status !== 0) {
		if (options.requireSandbox) {
			throw new Error(
				"Honey Potter cannot start bubblewrap (--unshare-net) in this environment.",
			);
		}
		return execCaptured(
			"/bin/sh",
			["-c", options.command],
			options,
			env,
			false,
		);
	}
	if (options.httpProxyPort === undefined) {
		const args = buildBwrapArgs(options);
		return execCaptured(bwrap, args, options, env, true);
	}
	const bridgeDir = mkdtempSync(join(tmpdir(), "honey-potter-bwrap-"));
	const httpSock = join(bridgeDir, "http.sock");
	const socksSock =
		options.socksProxyPort === undefined
			? undefined
			: join(bridgeDir, "socks.sock");
	const bridges: { close(): Promise<void> }[] = [];
	try {
		bridges.push(await startUnixToTcpBridge(httpSock, options.httpProxyPort));
		if (socksSock !== undefined && options.socksProxyPort !== undefined) {
			bridges.push(
				await startUnixToTcpBridge(socksSock, options.socksProxyPort),
			);
		}
		const args = buildBwrapArgs(options, {
			httpSock,
			...(socksSock === undefined ? {} : { socksSock }),
		});
		return await execCaptured(bwrap, args, options, env, true);
	} finally {
		await Promise.all(bridges.map((b) => b.close()));
		rmSync(bridgeDir, { recursive: true, force: true });
	}
}

function startUnixToTcpBridge(
	sockPath: string,
	targetPort: number,
): Promise<{ close(): Promise<void> }> {
	const sockets = new Set<Socket>();
	const server: NetServer = createNetServer((client) => {
		sockets.add(client);
		client.on("error", () => {});
		client.once("close", () => sockets.delete(client));
		const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
		sockets.add(upstream);
		upstream.on("error", () => client.destroy());
		upstream.once("close", () => {
			sockets.delete(upstream);
			client.destroy();
		});
		client.once("close", () => upstream.destroy());
		client.pipe(upstream);
		upstream.pipe(client);
	});
	return new Promise((resolvePromise, rejectPromise) => {
		server.once("error", rejectPromise);
		server.listen(sockPath, () => {
			server.off("error", rejectPromise);
			resolvePromise({
				close: () =>
					new Promise<void>((done) => {
						for (const s of sockets) s.destroy();
						server.close(() => done());
					}),
			});
		});
	});
}

function execCaptured(
	file: string,
	args: readonly string[],
	options: SandboxedCommandOptions,
	env: Record<string, string>,
	sandboxed: boolean,
): Promise<SandboxedCommandResult> {
	const maxBytes = options.maxOutputBytes ?? defaultMaxOutputBytes;
	const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(options.signal.reason ?? new Error("aborted"));
			return;
		}
		const child = spawn(file, [...args], {
			cwd: options.cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		const append = (chunk: Buffer) => {
			if (totalBytes >= maxBytes) {
				truncated = true;
				return;
			}
			const remaining = maxBytes - totalBytes;
			if (chunk.length > remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes += remaining;
				truncated = true;
			} else {
				chunks.push(chunk);
				totalBytes += chunk.length;
			}
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 2000).unref();
		}, timeoutMs);
		timer.unref();

		const onAbort = () => {
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 2000).unref();
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (error) => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			rejectPromise(error);
		});

		child.once("close", (code, sig) => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			if (options.signal?.aborted) {
				rejectPromise(options.signal.reason ?? new Error("aborted"));
				return;
			}
			let output = Buffer.concat(chunks).toString("utf8").trim();
			if (truncated) output += "\n[output truncated]";
			if (timedOut) {
				output = `${output ? `${output}\n` : ""}Setup command timed out after ${Math.round(timeoutMs / 1000)}s.`;
			}
			resolvePromise({
				exitCode: timedOut ? 124 : (code ?? (sig ? 128 : 1)),
				output,
				sandboxed,
			});
		});
	});
}

function isExecutable(path: string): boolean {
	try {
		accessSync(path, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function findBinary(name: string): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(":")) {
		if (!dir) continue;
		const full = `${dir}/${name}`;
		if (isExecutable(full)) return full;
	}
	return undefined;
}
