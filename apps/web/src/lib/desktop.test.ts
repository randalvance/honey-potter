import type {
	ChatId,
	PermissionRequest,
	PermissionRequestId,
	Question,
	QuestionId,
	RunId,
} from "@honey-potter/server/api";
import { describe, expect, test, vi } from "vitest";
import { resolveApiUrl, setApiOrigin } from "./api";
import {
	createNotificationTracker,
	type DesktopWindowLike,
	getDesktopServerState,
	isDesktop,
	ownerRoute,
	pickDesktopFolder,
	retryDesktopServer,
	sendDesktopNotification,
	setDesktopBadgeCount,
	subscribeDesktopNavigation,
	subscribeDesktopServerState,
	syncDesktopFactoriesPaused,
	usesDesktopApiOrigin,
} from "./desktop";

function makeQuestion(
	id: string,
	owner: Question["owner"],
	text = "Which strategy should we use?",
): Question {
	return {
		id: id as QuestionId,
		botName: "Scout",
		owner,
		ownerLabel: owner.kind === "chat" ? "Chat: release" : "Run: acme/app",
		callId: `call-${id}`,
		text,
		options: [],
		allowText: true,
		state: { kind: "waiting" },
		createdAt: "2026-12-30T10:00:00.000Z",
	};
}

function makeRequest(
	id: string,
	owner: PermissionRequest["owner"],
	target = "pnpm test",
): PermissionRequest {
	return {
		id: id as PermissionRequestId,
		subject: "companion",
		botName: "Companion",
		owner,
		ownerLabel: owner.kind === "chat" ? "Chat: ops" : "Run: acme/app",
		callId: `call-${id}`,
		tool: "Bash",
		input: { command: target },
		action: { kind: "command", target },
		risky: false,
		ruleChoices: [],
		state: { kind: "waiting" },
		createdAt: "2026-12-30T10:00:00.000Z",
	};
}

describe("browser environment (desktop features off)", () => {
	const browserWindow: DesktopWindowLike = {
		location: { protocol: "http:" },
	};

	test("isDesktop and usesDesktopApiOrigin are false in a browser", () => {
		expect(isDesktop(browserWindow)).toBe(false);
		expect(isDesktop(undefined)).toBe(false);
		expect(usesDesktopApiOrigin(browserWindow)).toBe(false);
	});

	test("all desktop commands and subscriptions are no-ops in a browser", async () => {
		expect(await getDesktopServerState(browserWindow)).toBeNull();
		expect(await retryDesktopServer(browserWindow)).toBeNull();
		await expect(
			setDesktopBadgeCount(3, browserWindow),
		).resolves.toBeUndefined();
		await expect(
			sendDesktopNotification(
				{
					id: "q-1",
					title: "Scout has a question",
					body: "Run: acme/app: Deploy?",
					route: "/inbox",
				},
				browserWindow,
			),
		).resolves.toBeUndefined();
		await expect(
			syncDesktopFactoriesPaused(true, browserWindow),
		).resolves.toBeUndefined();
		const openFolder = vi.fn(async () => "/Users/example/repo");
		expect(await pickDesktopFolder(browserWindow, openFolder)).toBeNull();
		expect(openFolder).not.toHaveBeenCalled();

		const onState = vi.fn();
		const onRoute = vi.fn();
		const unsubState = subscribeDesktopServerState(onState, browserWindow);
		const unsubNav = subscribeDesktopNavigation(onRoute, browserWindow);
		unsubState();
		unsubNav();
		expect(onState).not.toHaveBeenCalled();
		expect(onRoute).not.toHaveBeenCalled();
	});

	test("resolveApiUrl keeps relative paths untouched when no desktop origin is set", () => {
		setApiOrigin(undefined);
		expect(resolveApiUrl("/api/health")).toBe("/api/health");
		expect(resolveApiUrl("http://127.0.0.1:4317/api/health")).toBe(
			"http://127.0.0.1:4317/api/health",
		);
	});
});

describe("Tauri desktop environment", () => {
	function makeDesktopWindow(protocol: "tauri:" | "http:" = "tauri:") {
		const invoke = vi.fn(async () => null);
		const listeners = new Map<
			string,
			(event: { readonly payload: unknown }) => void
		>();
		const unlisten = vi.fn();
		const listen = vi.fn(
			async (
				eventName: string,
				handler: (event: { readonly payload: unknown }) => void,
			) => {
				listeners.set(eventName, handler);
				return unlisten;
			},
		);
		const win: DesktopWindowLike = {
			location: { protocol },
			__TAURI__: {
				core: {
					invoke: invoke as NonNullable<
						NonNullable<DesktopWindowLike["__TAURI__"]>["core"]
					>["invoke"],
				},
				event: {
					listen: listen as NonNullable<
						NonNullable<DesktopWindowLike["__TAURI__"]>["event"]
					>["listen"],
				},
			},
		};
		return { win, invoke, listen, listeners, unlisten };
	}

	test("detects Tauri and enables API origin rewriting only on tauri://", () => {
		const prod = makeDesktopWindow("tauri:");
		const dev = makeDesktopWindow("http:");
		expect(isDesktop(prod.win)).toBe(true);
		expect(usesDesktopApiOrigin(prod.win)).toBe(true);
		expect(isDesktop(dev.win)).toBe(true);
		expect(usesDesktopApiOrigin(dev.win)).toBe(false);

		setApiOrigin("http://127.0.0.1:4499");
		expect(resolveApiUrl("/api/questions?waiting=true")).toBe(
			"http://127.0.0.1:4499/api/questions?waiting=true",
		);
		setApiOrigin(undefined);
	});

	test("forwards Dock badge count, notifications, and pause state to Tauri commands", async () => {
		const { win, invoke } = makeDesktopWindow();
		await setDesktopBadgeCount(4, win);
		await setDesktopBadgeCount(0, win);
		await sendDesktopNotification(
			{
				id: "q-1",
				title: "Scout has a question",
				body: "Chat: release: Ship it?",
				route: "/chat/abc",
			},
			win,
		);
		await syncDesktopFactoriesPaused(true, win);

		expect(invoke).toHaveBeenNthCalledWith(1, "desktop_set_badge_count", {
			count: 4,
		});
		expect(invoke).toHaveBeenNthCalledWith(2, "desktop_set_badge_count", {
			count: null,
		});
		expect(invoke).toHaveBeenNthCalledWith(3, "desktop_notify", {
			title: "Scout has a question",
			body: "Chat: release: Ship it?",
			route: "/chat/abc",
		});
		expect(invoke).toHaveBeenNthCalledWith(4, "desktop_set_factories_paused", {
			paused: true,
		});
	});

	test("pickDesktopFolder opens single directory picker in desktop mode and normalizes cancel", async () => {
		const { win } = makeDesktopWindow();
		const openFolder = vi
			.fn<
				(options: {
					readonly directory: true;
					readonly multiple: false;
				}) => Promise<string | string[] | null>
			>()
			.mockResolvedValueOnce("/Users/example/project")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("");

		expect(await pickDesktopFolder(win, openFolder)).toBe(
			"/Users/example/project",
		);
		expect(openFolder).toHaveBeenCalledWith({
			directory: true,
			multiple: false,
		});
		expect(await pickDesktopFolder(win, openFolder)).toBeNull();
		expect(await pickDesktopFolder(win, openFolder)).toBeNull();
	});

	test("navigation listener accepts only local app routes and cleans up on unsubscribe", async () => {
		const { win, listeners, unlisten } = makeDesktopWindow();
		const onRoute = vi.fn();
		const unsubscribe = subscribeDesktopNavigation(onRoute, win);
		await Promise.resolve();

		const handler = listeners.get("desktop:navigate");
		expect(handler).toBeDefined();
		handler?.({ payload: "/runs/run-1" });
		handler?.({ payload: "https://evil.example/phish" });
		expect(onRoute).toHaveBeenCalledTimes(1);
		expect(onRoute).toHaveBeenCalledWith("/runs/run-1");

		unsubscribe();
		expect(unlisten).toHaveBeenCalledTimes(1);
	});

	test("subscribeDesktopServerState invokes onReady only after listen resolves and skips it if unsubscribed first", async () => {
		const makeDeferredWindow = () => {
			let resolveListen!: (unlisten: () => void) => void;
			const unlisten = vi.fn();
			const { win } = makeDesktopWindow();
			const deferredWin: DesktopWindowLike = {
				location: win.location,
				__TAURI__: {
					core: win.__TAURI__?.core,
					event: {
						listen: vi.fn(
							() =>
								new Promise<() => void>((resolve) => {
									resolveListen = resolve;
								}),
						),
					},
				},
			};
			return {
				win: deferredWin,
				unlisten,
				resolve: () => resolveListen(unlisten),
			};
		};

		const first = makeDeferredWindow();
		const onReady = vi.fn();
		const unsubscribe = subscribeDesktopServerState(
			vi.fn(),
			first.win,
			onReady,
		);
		expect(onReady).not.toHaveBeenCalled();

		first.resolve();
		await Promise.resolve();
		expect(onReady).toHaveBeenCalledTimes(1);
		unsubscribe();
		expect(first.unlisten).toHaveBeenCalledTimes(1);

		const second = makeDeferredWindow();
		const onReadyCancelled = vi.fn();
		const cancel = subscribeDesktopServerState(
			vi.fn(),
			second.win,
			onReadyCancelled,
		);
		cancel();
		second.resolve();
		await Promise.resolve();
		expect(onReadyCancelled).not.toHaveBeenCalled();
		expect(second.unlisten).toHaveBeenCalledTimes(1);
	});
});

describe("notification tracker and routing", () => {
	test("seeds initial waiting items without notifying, then notifies once per new question or request", () => {
		const tracker = createNotificationTracker();
		const q1 = makeQuestion("q-1", {
			kind: "chat",
			chatId: "chat-1" as ChatId,
		});
		const q2 = makeQuestion(
			"q-2",
			{ kind: "run", runId: "run-2" as RunId },
			"Should we keep the legacy route?",
		);
		const r1 = makeRequest("r-1", { kind: "run", runId: "run-1" as RunId });
		const r2 = makeRequest(
			"r-2",
			{ kind: "chat", chatId: "chat-2" as ChatId },
			"git status",
		);

		expect(tracker.diffQuestions([q1])).toEqual([]);
		expect(tracker.diffQuestions([q1, q2])).toEqual([
			{
				id: "q-2",
				title: "Scout has a question",
				body: "Run: acme/app: Should we keep the legacy route?",
				route: "/runs/run-2",
			},
		]);
		expect(tracker.diffQuestions([q1, q2])).toEqual([]);

		expect(tracker.diffRequests([r1])).toEqual([]);
		expect(tracker.diffRequests([r1, r2])).toEqual([
			{
				id: "r-2",
				title: "Companion needs permission",
				body: "Chat: ops: command (git status)",
				route: "/chat/chat-2",
			},
		]);
		expect(tracker.diffRequests([r1, r2])).toEqual([]);
	});

	test("ownerRoute maps chat and run owners to app paths", () => {
		expect(ownerRoute({ kind: "chat", chatId: "c-1" as ChatId })).toBe(
			"/chat/c-1",
		);
		expect(ownerRoute({ kind: "run", runId: "r-1" as RunId })).toBe(
			"/runs/r-1",
		);
	});
});
