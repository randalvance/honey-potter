import type {
	PermissionRequest,
	PermissionRequestId,
	Question,
	QuestionId,
	RequestOwner,
} from "@honey-potter/server/api";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

export type DesktopServerState =
	| { readonly kind: "starting"; readonly port: number }
	| {
			readonly kind: "managed";
			readonly serverUrl: string;
			readonly port: number;
			readonly pid: number;
	  }
	| {
			readonly kind: "attached";
			readonly serverUrl: string;
			readonly port: number;
	  }
	| { readonly kind: "node_missing"; readonly message: string }
	| {
			readonly kind: "failed";
			readonly message: string;
			readonly detail?: string;
	  };

export interface DesktopNotification {
	readonly id: string;
	readonly title: string;
	readonly body: string;
	readonly route: string;
}

export interface TauriGlobal {
	readonly core?: {
		invoke<T = unknown>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T>;
	};
	readonly event?: {
		listen<T>(
			event: string,
			handler: (event: { readonly payload: T }) => void,
		): Promise<() => void>;
	};
}

export interface DesktopWindowLike {
	readonly __TAURI__?: TauriGlobal;
	readonly location?: { readonly protocol: string };
}

function defaultWindow(): DesktopWindowLike | undefined {
	if (typeof window === "undefined") return undefined;
	return window as unknown as DesktopWindowLike;
}

export function isDesktop(
	win: DesktopWindowLike | undefined = defaultWindow(),
): boolean {
	return typeof win?.__TAURI__?.core?.invoke === "function";
}

export function usesDesktopApiOrigin(
	win: DesktopWindowLike | undefined = defaultWindow(),
): boolean {
	return isDesktop(win) && win?.location?.protocol === "tauri:";
}

function invokeDesktop<T>(
	cmd: string,
	args?: Record<string, unknown>,
	win: DesktopWindowLike | undefined = defaultWindow(),
): Promise<T | null> {
	const invoke = win?.__TAURI__?.core?.invoke;
	if (typeof invoke !== "function") return Promise.resolve(null);
	return invoke<T>(cmd, args);
}

export function getDesktopServerState(
	win?: DesktopWindowLike,
): Promise<DesktopServerState | null> {
	return invokeDesktop<DesktopServerState>(
		"desktop_server_state",
		undefined,
		win,
	);
}

export function retryDesktopServer(
	win?: DesktopWindowLike,
): Promise<DesktopServerState | null> {
	return invokeDesktop<DesktopServerState>(
		"desktop_retry_server",
		undefined,
		win,
	);
}

export async function setDesktopBadgeCount(
	count: number,
	win?: DesktopWindowLike,
): Promise<void> {
	if (!isDesktop(win)) return;
	const normalized =
		Number.isFinite(count) && count > 0 ? Math.floor(count) : null;
	await invokeDesktop("desktop_set_badge_count", { count: normalized }, win);
}

export async function sendDesktopNotification(
	notification: DesktopNotification,
	win?: DesktopWindowLike,
): Promise<void> {
	if (!isDesktop(win)) return;
	await invokeDesktop(
		"desktop_notify",
		{
			title: notification.title,
			body: notification.body,
			route: notification.route,
		},
		win,
	);
}

export type FolderDialogOpener = (options: {
	readonly directory: true;
	readonly multiple: false;
}) => Promise<string | string[] | null>;

export async function pickDesktopFolder(
	win: DesktopWindowLike | undefined = defaultWindow(),
	openFolder: FolderDialogOpener = openDialog,
): Promise<string | null> {
	if (!isDesktop(win)) return null;
	const selected = await openFolder({ directory: true, multiple: false });
	return typeof selected === "string" && selected !== "" ? selected : null;
}

export async function syncDesktopFactoriesPaused(
	paused: boolean,
	win?: DesktopWindowLike,
): Promise<void> {
	if (!isDesktop(win)) return;
	await invokeDesktop("desktop_set_factories_paused", { paused }, win);
}

function subscribeDesktopEvent<T>(
	eventName: string,
	handler: (payload: T) => void,
	win: DesktopWindowLike | undefined = defaultWindow(),
	onReady?: () => void,
): () => void {
	const listen = win?.__TAURI__?.event?.listen;
	if (!isDesktop(win) || typeof listen !== "function") return () => {};
	let disposed = false;
	let unlisten: (() => void) | undefined;
	void listen<T>(eventName, (event) => {
		if (!disposed) handler(event.payload);
	}).then((fn) => {
		if (disposed) {
			fn();
		} else {
			unlisten = fn;
			onReady?.();
		}
	});
	return () => {
		disposed = true;
		unlisten?.();
	};
}

export function subscribeDesktopServerState(
	onState: (state: DesktopServerState) => void,
	win?: DesktopWindowLike,
	onReady?: () => void,
): () => void {
	return subscribeDesktopEvent("desktop:server-state", onState, win, onReady);
}

export function subscribeDesktopNavigation(
	onRoute: (route: string) => void,
	win?: DesktopWindowLike,
): () => void {
	return subscribeDesktopEvent<string>(
		"desktop:navigate",
		(route) => {
			if (typeof route === "string" && route.startsWith("/")) onRoute(route);
		},
		win,
	);
}

export function ownerRoute(owner: RequestOwner): string {
	return owner.kind === "chat"
		? `/chat/${owner.chatId}`
		: `/runs/${owner.runId}`;
}

function truncate(text: string, maxLength: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLength) return singleLine;
	return `${singleLine.slice(0, maxLength - 1)}…`;
}

export interface NotificationTracker {
	diffQuestions(waiting: readonly Question[]): DesktopNotification[];
	diffRequests(waiting: readonly PermissionRequest[]): DesktopNotification[];
}

export function createNotificationTracker(): NotificationTracker {
	let seededQuestions = false;
	let seededRequests = false;
	const seenQuestions = new Set<QuestionId>();
	const seenRequests = new Set<PermissionRequestId>();

	return {
		diffQuestions(waiting) {
			if (!seededQuestions) {
				seededQuestions = true;
				for (const question of waiting) seenQuestions.add(question.id);
				return [];
			}
			const notifications: DesktopNotification[] = [];
			for (const question of waiting) {
				if (seenQuestions.has(question.id)) continue;
				seenQuestions.add(question.id);
				notifications.push({
					id: question.id,
					title: `${question.botName} has a question`,
					body: `${question.ownerLabel}: ${truncate(question.text, 140)}`,
					route: ownerRoute(question.owner),
				});
			}
			return notifications;
		},

		diffRequests(waiting) {
			if (!seededRequests) {
				seededRequests = true;
				for (const request of waiting) seenRequests.add(request.id);
				return [];
			}
			const notifications: DesktopNotification[] = [];
			for (const request of waiting) {
				if (seenRequests.has(request.id)) continue;
				seenRequests.add(request.id);
				const target = truncate(request.action.target, 120);
				notifications.push({
					id: request.id,
					title: `${request.botName} needs permission`,
					body: `${request.ownerLabel}: ${request.action.kind} (${target})`,
					route: ownerRoute(request.owner),
				});
			}
			return notifications;
		},
	};
}
