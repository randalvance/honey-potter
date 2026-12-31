import { lookup } from "node:dns/promises";
import {
	createServer as createHttpServer,
	type Server as HttpServer,
	request as httpRequest,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import {
	createConnection,
	createServer as createNetServer,
	isIP,
	type Server as NetServer,
	type Socket,
} from "node:net";

export interface RefusedNetworkRequest {
	readonly host: string;
	readonly port?: number;
	readonly method?: string;
	readonly reason: string;
}

export interface RegistryProxyOptions {
	/** Normalized allowed registry authorities: `hostname` (default port) or `hostname:port`. */
	readonly allowedRegistries: readonly string[];
	/**
	 * Permits forwarding to loopback addresses (127.0.0.1 / ::1 / localhost) when listed in `allowedRegistries`.
	 * Production runs leave this false so an untrusted `.npmrc` cannot proxy into Honey Potter or other local services.
	 */
	readonly allowLoopback?: boolean;
	readonly onRefused?: (request: RefusedNetworkRequest) => void;
}

export interface RegistryProxy {
	readonly httpPort: number;
	readonly socksPort: number;
	readonly allowedRegistries: readonly string[];
	close(): Promise<void>;
}

/**
 * Starts a run-scoped loopback HTTP forward/CONNECT proxy allowing only the configured package registries,
 * paired with a deny-all SOCKS5 listener so Claude Code's sandbox never opens an unrestricted SOCKS tunnel.
 */
export async function startRegistryProxy(
	options: RegistryProxyOptions,
): Promise<RegistryProxy> {
	const allowLoopback = options.allowLoopback === true;
	const allowed = new Set(
		options.allowedRegistries.map((entry) => entry.toLowerCase()),
	);
	const sockets = new Set<Socket>();

	const track = (socket: Socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
	};

	const refuse = (req: RefusedNetworkRequest) => {
		options.onRefused?.(req);
	};

	const checkTarget = async (
		rawHost: string,
		port: number,
		method: string,
	): Promise<
		| { readonly ok: true; readonly address: string; readonly family: 4 | 6 }
		| { readonly ok: false; readonly reason: string }
	> => {
		const host = normalizeHostname(rawHost);
		if (
			host === undefined ||
			!Number.isInteger(port) ||
			port < 1 ||
			port > 65535
		) {
			const reason = `Malformed host or port (${rawHost}:${port}).`;
			refuse({ host: rawHost, port, method, reason });
			return { ok: false, reason };
		}
		if (!isAllowedAuthority(allowed, host, port)) {
			const reason = `Host ${formatAuthority(host, port)} is not in the allowed package registries.`;
			refuse({ host, port, method, reason });
			return { ok: false, reason };
		}
		if (!allowLoopback && isDisallowedHostLiteral(host)) {
			const reason = `Host ${host} is a loopback or private address and is not allowed.`;
			refuse({ host, port, method, reason });
			return { ok: false, reason };
		}
		if (isIP(host) !== 0) {
			if (!allowLoopback && isPrivateOrSpecialIp(host)) {
				const reason = `Address ${host} is private or loopback and is not allowed.`;
				refuse({ host, port, method, reason });
				return { ok: false, reason };
			}
			return { ok: true, address: host, family: isIP(host) === 6 ? 6 : 4 };
		}
		let resolved: { address: string; family: number }[];
		try {
			resolved = await lookup(host, { all: true, verbatim: true });
		} catch (error) {
			const reason = `Could not resolve ${host}: ${error instanceof Error ? error.message : String(error)}`;
			refuse({ host, port, method, reason });
			return { ok: false, reason };
		}
		const safe = resolved.find(
			(entry) => allowLoopback || !isPrivateOrSpecialIp(entry.address),
		);
		if (!safe) {
			const reason = `Host ${host} resolved only to private or loopback addresses.`;
			refuse({ host, port, method, reason });
			return { ok: false, reason };
		}
		return {
			ok: true,
			address: safe.address,
			family: safe.family === 6 ? 6 : 4,
		};
	};

	const httpServer = createHttpServer((req, res) => {
		void handleHttpForward(req, res, checkTarget, refuse);
	});
	httpServer.on("clientError", (_err, socket) => {
		socket.destroy();
	});
	httpServer.on("connection", track);
	httpServer.on("connect", (req, clientSocket, head) => {
		track(clientSocket as Socket);
		void handleConnect(
			req,
			clientSocket as Socket,
			head,
			checkTarget,
			refuse,
			track,
		);
	});

	const socksServer = createNetServer((socket) => {
		track(socket);
		handleDenySocks(socket, refuse);
	});

	const [httpPort, socksPort] = await Promise.all([
		listenHttp(httpServer),
		listenNet(socksServer),
	]);

	let closing: Promise<void> | undefined;
	return {
		httpPort,
		socksPort,
		allowedRegistries: [...allowed],
		close() {
			closing ??= (async () => {
				for (const socket of sockets) socket.destroy();
				await Promise.all([closeHttp(httpServer), closeNet(socksServer)]);
			})();
			return closing;
		},
	};
}

async function handleConnect(
	req: IncomingMessage,
	clientSocket: Socket,
	head: Buffer,
	checkTarget: (
		host: string,
		port: number,
		method: string,
	) => Promise<
		| { readonly ok: true; readonly address: string; readonly family: 4 | 6 }
		| { readonly ok: false; readonly reason: string }
	>,
	refuse: (req: RefusedNetworkRequest) => void,
	track: (socket: Socket) => void,
): Promise<void> {
	const parsed = parseConnectTarget(req.url ?? "");
	if (!parsed) {
		const reason = `Malformed CONNECT target: ${req.url ?? ""}`;
		refuse({ host: req.url ?? "", method: "CONNECT", reason });
		clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		return;
	}
	const verdict = await checkTarget(parsed.host, parsed.port, "CONNECT");
	if (!verdict.ok) {
		clientSocket.end(
			`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${verdict.reason}\n`,
		);
		return;
	}
	const upstream = createConnection({
		host: verdict.address,
		port: parsed.port,
		family: verdict.family,
	});
	track(upstream);
	let established = false;
	upstream.once("connect", () => {
		established = true;
		clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length > 0) upstream.write(head);
		upstream.pipe(clientSocket);
		clientSocket.pipe(upstream);
	});
	upstream.on("error", () => {
		if (!established && !clientSocket.destroyed) {
			clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		}
		clientSocket.destroy();
	});
	clientSocket.on("error", () => upstream.destroy());
	clientSocket.once("close", () => upstream.destroy());
	upstream.once("close", () => clientSocket.destroy());
}

async function handleHttpForward(
	req: IncomingMessage,
	res: ServerResponse,
	checkTarget: (
		host: string,
		port: number,
		method: string,
	) => Promise<
		| { readonly ok: true; readonly address: string; readonly family: 4 | 6 }
		| { readonly ok: false; readonly reason: string }
	>,
	refuse: (req: RefusedNetworkRequest) => void,
): Promise<void> {
	const method = req.method ?? "GET";
	const rawUrl = req.url ?? "";
	const parsed = URL.parse(rawUrl);
	if (
		!parsed ||
		(parsed.protocol !== "http:" && parsed.protocol !== "https:")
	) {
		const reason = `Direct or unsupported proxy request (${rawUrl}).`;
		refuse({ host: req.headers.host ?? rawUrl, method, reason });
		res.writeHead(403, { "content-type": "text/plain" });
		res.end(`${reason}\n`);
		return;
	}
	const port =
		parsed.port !== ""
			? Number(parsed.port)
			: parsed.protocol === "https:"
				? 443
				: 80;
	const verdict = await checkTarget(parsed.hostname, port, method);
	if (!verdict.ok) {
		res.writeHead(403, { "content-type": "text/plain" });
		res.end(`${verdict.reason}\n`);
		return;
	}
	const headers: Record<string, string | string[] | undefined> = {
		...req.headers,
	};
	delete headers["proxy-connection"];
	delete headers["proxy-authorization"];
	const upstream = httpRequest(
		{
			host: verdict.address,
			family: verdict.family,
			port,
			method,
			path: `${parsed.pathname}${parsed.search}`,
			headers: {
				...headers,
				host: parsed.host,
			},
		},
		(upstreamRes) => {
			res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
			upstreamRes.pipe(res);
		},
	);
	upstream.on("error", () => {
		if (!res.headersSent) {
			res.writeHead(502, { "content-type": "text/plain" });
		}
		res.end("Bad Gateway\n");
	});
	req.pipe(upstream);
}

/**
 * Accepts SOCKS5 greeting only far enough to extract the target host/port for the refusal log,
 * then replies with status `0x02` (connection not allowed by ruleset) and closes the socket.
 */
function handleDenySocks(
	socket: Socket,
	refuse: (req: RefusedNetworkRequest) => void,
): void {
	let stage: "greeting" | "request" | "done" = "greeting";
	let buffer = Buffer.alloc(0);
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		if (stage === "done") return;
		buffer = Buffer.concat([buffer, chunk]);
		if (stage === "greeting") {
			if (buffer.length < 2) return;
			if (buffer[0] !== 0x05) {
				stage = "done";
				refuse({
					host: "unknown",
					method: "SOCKS",
					reason: "SOCKS proxy connections are denied.",
				});
				socket.destroy();
				return;
			}
			const nMethods = buffer[1] ?? 0;
			if (buffer.length < 2 + nMethods) return;
			buffer = buffer.subarray(2 + nMethods);
			stage = "request";
			// No auth required, so the client sends the target address before we reject it.
			socket.write(Buffer.from([0x05, 0x00]));
		}
		if (stage === "request") {
			const parsed = parseSocks5Request(buffer);
			if (parsed === "incomplete") return;
			stage = "done";
			refuse({
				host: parsed.host,
				...(parsed.port === undefined ? {} : { port: parsed.port }),
				method: "SOCKS5",
				reason: `SOCKS5 connection to ${parsed.host} is denied. Only HTTP/HTTPS package registry traffic is allowed.`,
			});
			socket.end(
				Buffer.from([
					0x05, 0x02, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
				]),
			);
		}
	});
}

function parseSocks5Request(
	buffer: Buffer,
): "incomplete" | { readonly host: string; readonly port?: number } {
	if (buffer.length < 4) return "incomplete";
	const atyp = buffer[3];
	if (atyp === 0x01) {
		if (buffer.length < 10) return "incomplete";
		const host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
		const port = buffer.readUInt16BE(8);
		return { host, port };
	}
	if (atyp === 0x03) {
		if (buffer.length < 5) return "incomplete";
		const len = buffer[4] ?? 0;
		if (buffer.length < 5 + len + 2) return "incomplete";
		const host = buffer.subarray(5, 5 + len).toString("utf8");
		const port = buffer.readUInt16BE(5 + len);
		return { host, port };
	}
	if (atyp === 0x04) {
		if (buffer.length < 22) return "incomplete";
		const parts: string[] = [];
		for (let i = 4; i < 20; i += 2) {
			parts.push(buffer.readUInt16BE(i).toString(16));
		}
		const port = buffer.readUInt16BE(20);
		return { host: parts.join(":"), port };
	}
	return { host: "unknown" };
}

function parseConnectTarget(
	target: string,
): { readonly host: string; readonly port: number } | undefined {
	if (target.startsWith("[")) {
		const end = target.indexOf("]:");
		if (end === -1) return undefined;
		const host = target.slice(1, end);
		const port = Number(target.slice(end + 2));
		return Number.isInteger(port) ? { host, port } : undefined;
	}
	const colon = target.lastIndexOf(":");
	if (colon <= 0) return undefined;
	const host = target.slice(0, colon);
	const port = Number(target.slice(colon + 1));
	return Number.isInteger(port) ? { host, port } : undefined;
}

function normalizeHostname(raw: string): string | undefined {
	const cleaned = raw
		.trim()
		.replace(/^\[|\]$/g, "")
		.toLowerCase();
	if (cleaned === "" || /\s/.test(cleaned)) return undefined;
	return cleaned.endsWith(".") ? cleaned.slice(0, -1) : cleaned;
}

function formatAuthority(host: string, port: number): string {
	return port === 80 || port === 443 ? host : `${host}:${port}`;
}

function isAllowedAuthority(
	allowed: ReadonlySet<string>,
	host: string,
	port: number,
): boolean {
	if (allowed.has(`${host}:${port}`)) return true;
	if ((port === 443 || port === 80) && allowed.has(host)) return true;
	return false;
}

export function isDisallowedHostLiteral(host: string): boolean {
	const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		normalized === "localhost" ||
		normalized.endsWith(".localhost") ||
		normalized.endsWith(".local")
	) {
		return true;
	}
	return isIP(normalized) !== 0 && isPrivateOrSpecialIp(normalized);
}

export function isPrivateOrSpecialIp(address: string): boolean {
	const lower = address.toLowerCase();
	if (lower.startsWith("::ffff:")) {
		return isPrivateOrSpecialIp(lower.slice("::ffff:".length));
	}
	if (isIP(lower) === 4) {
		const octets = lower.split(".").map(Number);
		const [a = 0, b = 0] = octets;
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			a >= 224
		);
	}
	if (isIP(lower) === 6) {
		return (
			lower === "::" ||
			lower === "::1" ||
			lower.startsWith("fc") ||
			lower.startsWith("fd") ||
			lower.startsWith("fe8") ||
			lower.startsWith("fe9") ||
			lower.startsWith("fea") ||
			lower.startsWith("feb") ||
			lower.startsWith("ff")
		);
	}
	return true;
}

function listenHttp(server: HttpServer): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("unexpected proxy address"));
			} else {
				resolve(addr.port);
			}
		});
	});
}

function listenNet(server: NetServer): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("unexpected socks address"));
			} else {
				resolve(addr.port);
			}
		});
	});
}

function closeHttp(server: HttpServer): Promise<void> {
	return new Promise((resolve) => {
		server.closeAllConnections();
		server.close(() => resolve());
	});
}

function closeNet(server: NetServer): Promise<void> {
	return new Promise((resolve) => server.close(() => resolve()));
}
