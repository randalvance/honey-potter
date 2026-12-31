import type { StoredEvent } from "@honey-potter/server/api";
import { connectEvents, type StreamStatus } from "@honey-potter/server/events";
import { useSyncExternalStore } from "react";
import { getApiOrigin } from "@/lib/api";

export interface ServerEventListener {
	onStatus?(status: StreamStatus): void;
	onEvent?(event: StoredEvent): void;
}

let status: StreamStatus = "connecting";
let stream: { close(): void } | undefined;
let streamOrigin: string | undefined;
const listeners = new Set<ServerEventListener>();

function ensureStream() {
	const origin = getApiOrigin();
	if (stream && streamOrigin === origin) return;
	stream?.close();
	streamOrigin = origin;
	stream = connectEvents({
		baseUrl: origin,
		EventSource,
		onStatus: (next) => {
			status = next;
			for (const listener of listeners) listener.onStatus?.(next);
		},
		onEvent: (event) => {
			for (const listener of listeners) listener.onEvent?.(event);
		},
	});
}

export function subscribeServerEvents(
	listener: ServerEventListener,
): () => void {
	listeners.add(listener);
	ensureStream();
	return () => {
		listeners.delete(listener);
		if (listeners.size > 0) return;
		stream?.close();
		stream = undefined;
		status = "connecting";
	};
}

export function useStreamStatus(): StreamStatus {
	return useSyncExternalStore(
		(notify) => subscribeServerEvents({ onStatus: notify }),
		() => status,
	);
}
