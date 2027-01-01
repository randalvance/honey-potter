import type { ChatStatus } from "ai";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { uid } from "@/lib/id";

import {
	applyEdits,
	canUndo,
	type Edit,
	type FindingOption,
	initialChanges,
	initialMessages,
	initialPages,
	initialSources,
	type NoteChange,
	type NoteMessage,
	type NotePage,
	type NotePart,
	type NoteSource,
	planEdits,
	replyTo,
	undoEdits,
} from "./notes";

interface NotesValue {
	pages: NotePage[];
	sources: NoteSource[];
	/** Newest first. */
	changes: NoteChange[];
	messages: NoteMessage[];
	status: ChatStatus;
	/** The page the next message is about. */
	aboutId?: string;
	setAboutId: (id?: string) => void;
	send: (text: string) => void;
	/** Ends the reply. Pages change only at the end of one, so a stopped reply changes none. */
	stop: () => void;
	undo: (changeId: string) => void;
	/** What you picked, by `settledKey`. A later check can raise the same finding again. */
	settled: Record<string, string>;
	settle: (key: string, title: string, option: FindingOption) => void;
	saveAnswer: (messageId: string) => void;
}

export const settledKey = (messageId: string, findingId: string) =>
	`${messageId}:${findingId}`;

const NotesContext = createContext<NotesValue | null>(null);

export function useNotes() {
	const value = useContext(NotesContext);
	if (!value) throw new Error("useNotes needs a NotesProvider");
	return value;
}

export function NotesProvider({ children }: { children: React.ReactNode }) {
	const [pages, setPages] = useState(initialPages);
	const [sources, setSources] = useState(initialSources);
	const [changes, setChanges] = useState(initialChanges);
	const [messages, setMessages] = useState(initialMessages);
	const [status, setStatus] = useState<ChatStatus>("ready");
	const [aboutId, setAboutId] = useState<string>();
	const [settled, setSettled] = useState<Record<string, string>>({});
	const timers = useRef<number[]>([]);

	// A reply files its pages seconds after it was asked for, against the pages as they are by then.
	const pagesRef = useRef(pages);
	const writePages = useCallback((next: NotePage[]) => {
		pagesRef.current = next;
		setPages(next);
	}, []);

	const clearTimers = useCallback(() => {
		for (const t of timers.current) clearTimeout(t);
		timers.current = [];
	}, []);
	useEffect(() => clearTimers, [clearTimers]);

	/** Changes pages and records it. Returns the change, or null when nothing was left to change. */
	const file = useCallback(
		(title: string, edits: Edit[]) => {
			const at = Date.now();
			const planned = planEdits(pagesRef.current, edits, at);
			if (!planned.length) return null;
			const change: NoteChange = { id: uid(), title, at, edits: planned };
			writePages(applyEdits(pagesRef.current, planned));
			setChanges((cs) => [change, ...cs]);
			return change;
		},
		[writePages],
	);

	const send = useCallback(
		(raw: string) => {
			const text = raw.trim();
			if (!text || status !== "ready") return;
			const id = uid();
			const about = pagesRef.current.find((p) => p.id === aboutId);
			const reply = replyTo(text, {
				pages: pagesRef.current,
				sources,
				about,
				id,
			});
			const { source, filing, findingIds } = reply;
			if (source) setSources((ss) => [...ss, source]);
			setAboutId(undefined);
			setStatus("submitted");
			setMessages((ms) => [
				...ms,
				{
					id: `u-${id}`,
					role: "user",
					createdAt: Date.now(),
					parts: [{ type: "text", text }],
					aboutId: about?.id,
				},
			]);

			const messageId = `a-${id}`;
			const patch = (fn: (m: NoteMessage) => NoteMessage) =>
				setMessages((ms) => ms.map((m) => (m.id === messageId ? fn(m) : m)));
			const addPart = (part: NotePart) =>
				patch((m) => ({ ...m, parts: [...m.parts, part] }));
			const patchLast = (fn: (part: NotePart) => NotePart) =>
				patch((m) => ({
					...m,
					parts: m.parts.map((p, i) => (i === m.parts.length - 1 ? fn(p) : p)),
				}));

			let t = 0;
			const after = (delay: number, fn: () => void) => {
				t += delay;
				timers.current.push(window.setTimeout(fn, t));
			};

			after(500, () => {
				setStatus("streaming");
				setMessages((ms) => [
					...ms,
					{
						id: messageId,
						role: "assistant",
						createdAt: Date.now(),
						parts: [],
					},
				]);
			});
			for (const label of reply.steps) {
				after(150, () => addPart({ type: "step", label, done: false }));
				after(450, () =>
					patchLast((p) => (p.type === "step" ? { ...p, done: true } : p)),
				);
			}
			after(200, () => addPart({ type: "text", text: "" }));
			const words = reply.text.split(/(?<=\s)/);
			for (let i = 0; i < words.length; i += 3) {
				const chunk = words.slice(i, i + 3).join("");
				after(45, () =>
					patchLast((p) =>
						p.type === "text" ? { ...p, text: p.text + chunk } : p,
					),
				);
			}
			after(200, () => {
				const change = filing && file(filing.title, filing.edits);
				if (change) addPart({ type: "filed", changeId: change.id });
				if (findingIds?.length) addPart({ type: "findings", ids: findingIds });
				if (reply.answerTo) patch((m) => ({ ...m, answerTo: reply.answerTo }));
				timers.current = [];
				setStatus("ready");
			});
		},
		[status, aboutId, sources, file],
	);

	const stop = useCallback(() => {
		clearTimers();
		setStatus("ready");
		setMessages((ms) => {
			const last = ms[ms.length - 1];
			return last?.role === "assistant"
				? [
						...ms.slice(0, -1),
						{
							...last,
							stopped: true,
							parts: last.parts.filter((p) => p.type !== "step" || p.done),
						},
					]
				: [
						...ms,
						{
							id: uid(),
							role: "assistant",
							createdAt: Date.now(),
							parts: [],
							stopped: true,
						},
					];
		});
	}, [clearTimers]);

	const undo = useCallback(
		(changeId: string) => {
			const change = changes.find((c) => c.id === changeId);
			if (!change || !canUndo(change, pagesRef.current)) return;
			writePages(undoEdits(pagesRef.current, change));
			setChanges((cs) =>
				cs.map((c) => (c.id === changeId ? { ...c, undone: true } : c)),
			);
		},
		[changes, writePages],
	);

	const settle = useCallback(
		(key: string, title: string, option: FindingOption) => {
			file(title, option.edits);
			setSettled((s) => ({ ...s, [key]: option.outcome }));
		},
		[file],
	);

	const saveAnswer = useCallback(
		(messageId: string) => {
			const message = messages.find((m) => m.id === messageId);
			if (
				!message?.answerTo ||
				pagesRef.current.some((p) => p.title === message.savedAs)
			)
				return;
			const taken = [...pagesRef.current, ...sources].map((x) => x.title);
			const base = message.answerTo.replace(/[[\]`]/g, "").replace(/\s+/g, " ");
			let title = base;
			for (let n = 2; taken.includes(title); n++) title = `${base} (${n})`;
			const body = message.parts
				.flatMap((p) => (p.type === "text" ? [p.text] : []))
				.join("\n\n");
			const change = file(title, [
				{
					type: "create",
					page: {
						id: `p-${uid()}`,
						title,
						kind: "answer",
						summary: "An answer you kept",
						body: `${body}\n`,
					},
				},
			]);
			if (change)
				setMessages((ms) =>
					ms.map((m) => (m.id === messageId ? { ...m, savedAs: title } : m)),
				);
		},
		[messages, sources, file],
	);

	const value = useMemo(
		() => ({
			pages,
			sources,
			changes,
			messages,
			status,
			aboutId,
			setAboutId,
			send,
			stop,
			undo,
			settled,
			settle,
			saveAnswer,
		}),
		[
			pages,
			sources,
			changes,
			messages,
			status,
			aboutId,
			send,
			stop,
			undo,
			settled,
			settle,
			saveAnswer,
		],
	);
	return (
		<NotesContext.Provider value={value}>{children}</NotesContext.Provider>
	);
}
