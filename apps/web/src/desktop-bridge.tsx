import type { PermissionRequest, Question } from "@honey-potter/server/api";
import { Badge, Button } from "@primepaw/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router";
import { setApiOrigin } from "@/lib/api";
import {
	createNotificationTracker,
	type DesktopServerState,
	getDesktopServerState,
	isDesktop,
	retryDesktopServer,
	sendDesktopNotification,
	setDesktopBadgeCount,
	subscribeDesktopNavigation,
	subscribeDesktopServerState,
	syncDesktopFactoriesPaused,
	usesDesktopApiOrigin,
} from "@/lib/desktop";
import { factoryQueries, syncQueryCache } from "@/lib/queries";

const DesktopStateContext = createContext<DesktopServerState | null>(null);

export function useDesktopServerState(): DesktopServerState | null {
	return useContext(DesktopStateContext);
}

export function DesktopGate({ children }: { children: ReactNode }) {
	const queryClient = useQueryClient();
	const desktop = isDesktop();
	const [state, setState] = useState<DesktopServerState | null>(null);
	const [retrying, setRetrying] = useState(false);

	useEffect(() => {
		if (!desktop) return;
		let active = true;
		const applyState = (next: DesktopServerState, fromSnapshot = false) => {
			if (!active) return;
			if (
				usesDesktopApiOrigin() &&
				(next.kind === "managed" || next.kind === "attached")
			) {
				setApiOrigin(next.serverUrl);
			}
			setState((current) => {
				if (
					fromSnapshot &&
					next.kind === "starting" &&
					current !== null &&
					current.kind !== "starting"
				) {
					return current;
				}
				return next;
			});
		};
		const unlisten = subscribeDesktopServerState(
			(next) => applyState(next),
			undefined,
			() => {
				void getDesktopServerState().then((initial) => {
					if (initial) applyState(initial, true);
				});
			},
		);
		return () => {
			active = false;
			unlisten();
		};
	}, [desktop]);

	const readyServerUrl =
		state?.kind === "managed" || state?.kind === "attached"
			? state.serverUrl
			: undefined;

	useEffect(() => {
		if (!desktop || readyServerUrl === undefined) return;
		return syncQueryCache(queryClient);
	}, [desktop, queryClient, readyServerUrl]);

	if (!desktop) return <>{children}</>;

	if (state === null || state.kind === "starting") {
		const port = state?.port;
		return (
			<div className="flex min-h-svh items-center justify-center p-6">
				<div className="flex max-w-md flex-col gap-2 rounded-xl border bg-card p-6 text-center">
					<h1 className="font-heading text-lg font-semibold">
						Starting Honey Potter
					</h1>
					<p className="text-sm text-muted-foreground">
						{port === undefined
							? "Connecting to the local Honey Potter server."
							: `Starting the local Honey Potter server on 127.0.0.1:${port}.`}
					</p>
				</div>
			</div>
		);
	}

	if (state.kind === "node_missing" || state.kind === "failed") {
		const title =
			state.kind === "node_missing"
				? "Node.js not found"
				: "Honey Potter server could not start";
		const handleRetry = () => {
			setRetrying(true);
			void retryDesktopServer()
				.then((next) => {
					if (next) setState(next);
				})
				.finally(() => setRetrying(false));
		};
		return (
			<div className="flex min-h-svh items-center justify-center p-6">
				<div
					role="alert"
					className="flex w-full max-w-lg flex-col gap-3 rounded-xl border bg-card p-6"
				>
					<h1 className="font-heading text-lg font-semibold">{title}</h1>
					<p className="text-sm text-muted-foreground">{state.message}</p>
					{state.kind === "node_missing" && (
						<p className="text-sm text-muted-foreground">
							Install Node.js 22.22 or later (for example with Homebrew or nvm),
							or set{" "}
							<code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
								HONEY_POTTER_NODE_PATH
							</code>{" "}
							to your Node binary, then retry.
						</p>
					)}
					{state.kind === "failed" && state.detail && (
						<pre className="max-h-48 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
							{state.detail}
						</pre>
					)}
					<div className="pt-1">
						<Button type="button" disabled={retrying} onClick={handleRetry}>
							{retrying ? "Retrying…" : "Retry"}
						</Button>
					</div>
				</div>
			</div>
		);
	}

	return (
		<DesktopStateContext.Provider value={state}>
			{children}
		</DesktopStateContext.Provider>
	);
}

export function DesktopShellBridge({
	waitingCount,
	questions,
	requests,
}: {
	waitingCount: number;
	questions: readonly Question[] | undefined;
	requests: readonly PermissionRequest[] | undefined;
}) {
	if (!isDesktop()) return null;
	return (
		<DesktopShellBridgeActive
			waitingCount={waitingCount}
			questions={questions}
			requests={requests}
		/>
	);
}

function DesktopShellBridgeActive({
	waitingCount,
	questions,
	requests,
}: {
	waitingCount: number;
	questions: readonly Question[] | undefined;
	requests: readonly PermissionRequest[] | undefined;
}) {
	const navigate = useNavigate();
	const trackerRef = useRef(createNotificationTracker());
	const factories = useQuery(factoryQueries.list());
	const paused = factories.data?.paused;

	useEffect(() => {
		void setDesktopBadgeCount(waitingCount);
	}, [waitingCount]);

	useEffect(() => {
		if (questions === undefined) return;
		const fresh = trackerRef.current.diffQuestions(questions);
		for (const notification of fresh) {
			void sendDesktopNotification(notification);
		}
	}, [questions]);

	useEffect(() => {
		if (requests === undefined) return;
		const fresh = trackerRef.current.diffRequests(requests);
		for (const notification of fresh) {
			void sendDesktopNotification(notification);
		}
	}, [requests]);

	useEffect(() => {
		if (paused === undefined) return;
		void syncDesktopFactoriesPaused(paused);
	}, [paused]);

	useEffect(() => {
		return subscribeDesktopNavigation((route) => {
			void navigate(route);
		});
	}, [navigate]);

	return null;
}

export function DesktopAttachedNotice() {
	const state = useDesktopServerState();
	if (state?.kind !== "attached") return null;
	return (
		<Badge
			role="status"
			variant="secondary"
			title={`Connected to the Honey Potter server already running at ${state.serverUrl}. Quitting this app leaves that server running.`}
		>
			Using running server :{state.port}
		</Badge>
	);
}
