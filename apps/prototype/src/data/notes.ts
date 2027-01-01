import { diffLines } from "@primepaw/ui";

/**
 * Mock notes, after the "LLM wiki" idea: what you say or hand over is kept word
 * for word as a source, and the Librarian writes and links the pages made from it.
 * You read the pages; you change them by talking to the Librarian.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.now();

export const librarian = {
	name: "Librarian",
	color: "#06b6d4",
};

export const pageKinds = ["topic", "person", "decision", "answer"] as const;
export type PageKind = (typeof pageKinds)[number];
export const kindLabels: Record<PageKind, { one: string; many: string }> = {
	topic: { one: "Topic", many: "Topics" },
	person: { one: "Person", many: "People" },
	decision: { one: "Decision", many: "Decisions" },
	answer: { one: "Saved answer", many: "Saved answers" },
};

/** A page the Librarian writes. Its body is Markdown, and `[[Title]]` links to a page or a source. */
export interface NotePage {
	id: string;
	title: string;
	kind: PageKind;
	summary: string;
	body: string;
	updatedAt: number;
}

/** Something you gave the Librarian, exactly as it was. Never edited. */
export interface NoteSource {
	id: string;
	title: string;
	kind: "note" | "link";
	url?: string;
	body: string;
	addedAt: number;
}

export interface PageEdit {
	before: NotePage | null;
	after: NotePage;
}

/** One time the Librarian changed pages. It can be undone until a later change touches the same pages. */
export interface NoteChange {
	id: string;
	title: string;
	at: number;
	edits: PageEdit[];
	undone?: boolean;
}

/** A change to one page, before it is worked out against the page as it is now. */
export type Edit =
	| { type: "replace"; pageId: string; find: string; replace: string }
	| { type: "append"; pageId: string; line: string }
	| { type: "create"; page: Omit<NotePage, "updatedAt"> };

export interface FindingOption {
	label: string;
	/** None leaves the pages as they are. */
	edits: Edit[];
	/** What the record says once this was picked. */
	outcome: string;
}

/** Something a check turned up that needs your decision. */
export interface Finding {
	id: string;
	kind: "contradiction" | "orphan" | "missing";
	title: string;
	detail: string;
	options: FindingOption[];
	/** Whether the pages still have the problem. */
	applies: (pages: NotePage[]) => boolean;
}

export type NotePart =
	| { type: "text"; text: string }
	| { type: "step"; label: string; done: boolean }
	| { type: "filed"; changeId: string }
	| { type: "findings"; ids: string[] };

export interface NoteMessage {
	id: string;
	role: "user" | "assistant";
	createdAt: number;
	parts: NotePart[];
	/** The page you asked to talk about. */
	aboutId?: string;
	/** An answer worth keeping: offered as a page. */
	answerTo?: string;
	savedAs?: string;
	stopped?: boolean;
}

/* ── Seed ─────────────────────────────────────────────────────────────── */

export const initialSources: NoteSource[] = [
	{
		id: "src-standup",
		title: "Standup notes, Monday",
		kind: "note",
		body: "gift cards: aiming for Feb 28. Mina owns it, fraud review is the long pole. Theo says checkout p95 is back to 900ms after the index came back",
		addedAt: now - 9 * DAY,
	},
	{
		id: "src-mina",
		title: "1:1 with Mina",
		kind: "note",
		body: "Mina wants written decisions, not calls. Worried about fraud review capacity. Wants to hire a second risk analyst in Q2. Kid starts school in March so mornings are tight",
		addedAt: now - 6 * DAY,
	},
	{
		id: "src-postmortem",
		title: "Checkout slowdown postmortem",
		kind: "link",
		url: "https://docs.primepaw.dev/postmortems/checkout-slowdown",
		body: "A migration dropped the index on `orders.customer_id`. Checkout p95 went from 840ms to 6.2s for 47 minutes. The index was rebuilt with `CREATE INDEX CONCURRENTLY`.\n\nActions: lint migrations for dropped indexes, alert when p95 passes 2s, and rehearse rollbacks every quarter.",
		addedAt: now - 5 * DAY,
	},
	{
		id: "src-support",
		title: "Support macros review",
		kind: "note",
		body: "the refund macro tells customers 14 days. I thought we said 30?? check",
		addedAt: now - 3 * DAY,
	},
	{
		id: "src-shape-up",
		title: "Shape Up, chapters 1 to 4",
		kind: "note",
		body: "fixed time, variable scope. appetite instead of estimate. six weeks then a cooldown. want to try this for the next storefront cycle",
		addedAt: now - 2 * DAY,
	},
];

export const initialPages: NotePage[] = [
	{
		id: "gift-card-launch",
		title: "Gift card launch",
		kind: "topic",
		summary: "Balance check and redemption at checkout, led by Mina",
		body: `Customers will see a gift card's balance at checkout and redeem it there.

- **Owner:** [[Mina Okafor]]
- **Target date:** February 28
- **Waiting on:** fraud review

## What could slip it

Fraud review is the longest step, and there is one risk analyst. [[Standup notes, Monday]] [[1:1 with Mina]]

## Related

Redemption adds a call to the payment step, so it depends on [[Checkout latency]] staying low.
`,
		updatedAt: now - 6 * DAY,
	},
	{
		id: "checkout-latency",
		title: "Checkout latency",
		kind: "topic",
		summary: "Why checkout slowed to 6.2s, and what keeps it under 1s",
		body: `Checkout p95 is about 900ms. It reached 6.2s for 47 minutes when a migration dropped an index. [[Checkout slowdown postmortem]]

## What fixed it

The index on \`orders.customer_id\` was rebuilt with \`CREATE INDEX CONCURRENTLY\`, which doesn't block writes.

## Still open

- Lint migrations for dropped indexes
- Alert when p95 passes 2s
- Follow the [[Rollback rehearsals]] plan every quarter

[[Theo Lindqvist]] watches the dashboard.
`,
		updatedAt: now - 5 * DAY,
	},
	{
		id: "refund-policy",
		title: "Refund policy",
		kind: "topic",
		summary: "How long customers have, and who approves exceptions",
		body: `Customers can return an order within 30 days. [[Mina Okafor]] approves exceptions above $200.

Refunds to a gift card go back to the same card. See [[Gift card launch]].
`,
		updatedAt: now - 8 * DAY,
	},
	{
		id: "support-macros",
		title: "Support macros",
		kind: "topic",
		summary: "The saved replies support uses, and what is wrong with them",
		body: `The refund macro tells customers they have 14 days. [[Support macros review]]

It links to the [[Refund policy]].
`,
		updatedAt: now - 3 * DAY,
	},
	{
		id: "ways-of-working",
		title: "Six-week cycles",
		kind: "topic",
		summary: "Fixed time, variable scope, from Shape Up",
		body: `Work is given an appetite, not an estimate. The time is fixed and the scope moves. Each six-week cycle ends in a cooldown. [[Shape Up, chapters 1 to 4]]

You want to try it on the next storefront cycle.
`,
		updatedAt: now - 2 * DAY,
	},
	{
		id: "mina-okafor",
		title: "Mina Okafor",
		kind: "person",
		summary: "Leads payments. Prefers decisions in writing",
		body: `Leads payments and owns the [[Gift card launch]].

- Prefers written decisions to calls
- Mornings are tight from March
- Wants to hire a second risk analyst in Q2

From [[1:1 with Mina]].
`,
		updatedAt: now - 6 * DAY,
	},
	{
		id: "theo-lindqvist",
		title: "Theo Lindqvist",
		kind: "person",
		summary: "Platform engineer. Watches checkout performance",
		body: `Platform engineer. Reports on [[Checkout latency]] at standup. [[Standup notes, Monday]]
`,
		updatedAt: now - 9 * DAY,
	},
	{
		id: "index-builds",
		title: "Build indexes concurrently",
		kind: "decision",
		summary: "Every index on a live table is built without blocking writes",
		body: `**Decided:** every index on a live table is built with \`CREATE INDEX CONCURRENTLY\`.

**Why:** a plain build blocks writes for as long as it runs, and checkout can't wait. See [[Checkout latency]].
`,
		updatedAt: now - 5 * DAY,
	},
];

export const initialChanges: NoteChange[] = [
	{
		id: "ch-shape-up",
		title: "Shape Up, chapters 1 to 4",
		at: now - 2 * DAY,
		edits: initialPages
			.filter((p) => p.id === "ways-of-working")
			.map((after) => ({ before: null, after })),
	},
];

export const initialMessages: NoteMessage[] = [
	{
		id: "nm-1",
		role: "user",
		createdAt: now - 2 * DAY,
		parts: [
			{
				type: "text",
				text: "reading Shape Up. fixed time, variable scope. appetite instead of estimate. six weeks then a cooldown. want to try this for the next storefront cycle",
			},
		],
	},
	{
		id: "nm-2",
		role: "assistant",
		createdAt: now - 2 * DAY,
		parts: [
			{
				type: "text",
				text: "I started a page on [[Six-week cycles]] and noted that you want to try it on the next storefront cycle. No other page links to it yet.",
			},
			{ type: "filed", changeId: "ch-shape-up" },
		],
	},
];

export const noteSuggestions = [
	"Gift cards slip to March 14. Mina needs two more weeks for fraud review",
	"What do I know about checkout latency?",
	"Check my notes for problems",
];

/* ── Checks ───────────────────────────────────────────────────────────── */

const bodyOf = (pages: NotePage[], id: string) =>
	pages.find((p) => p.id === id)?.body ?? "";

export const findings: Finding[] = [
	{
		id: "f-refund-window",
		kind: "contradiction",
		title: "How long do customers have to return an order?",
		detail: "[[Refund policy]] says 30 days. [[Support macros]] says 14 days.",
		options: [
			{
				label: "30 days",
				edits: [
					{
						type: "replace",
						pageId: "support-macros",
						find: "The refund macro tells customers they have 14 days.",
						replace:
							"The refund macro says 14 days and needs correcting: customers have 30 days.",
					},
				],
				outcome: "You said 30 days",
			},
			{
				label: "14 days",
				edits: [
					{
						type: "replace",
						pageId: "refund-policy",
						find: "within 30 days",
						replace: "within 14 days",
					},
				],
				outcome: "You said 14 days",
			},
		],
		applies: (pages) =>
			bodyOf(pages, "refund-policy").includes("within 30 days") &&
			bodyOf(pages, "support-macros").includes("they have 14 days"),
	},
	{
		id: "f-rollbacks",
		kind: "missing",
		title: "Start a page on rollback rehearsals?",
		detail: "[[Checkout latency]] links to it, but the page doesn't exist.",
		options: [
			{
				label: "Start the page",
				edits: [
					{
						type: "create",
						page: {
							id: "rollback-rehearsals",
							title: "Rollback rehearsals",
							kind: "topic",
							summary: "A quarterly practice run, agreed after the slowdown",
							body: "Rehearse a rollback every quarter. It was agreed after the checkout slowdown. [[Checkout slowdown postmortem]]\n\nNo date or owner is written down yet. See [[Checkout latency]].\n",
						},
					},
				],
				outcome: "You had the page started",
			},
			{ label: "Not now", edits: [], outcome: "You left it" },
		],
		applies: (pages) => !pages.some((p) => p.title === "Rollback rehearsals"),
	},
	{
		id: "f-cycles",
		kind: "orphan",
		title: "Should Gift card launch mention six-week cycles?",
		detail:
			"Nothing links to [[Six-week cycles]], and [[Gift card launch]] is storefront work.",
		options: [
			{
				label: "Link them",
				edits: [
					{
						type: "append",
						pageId: "gift-card-launch",
						line: "The next storefront cycle may run as one of the [[Six-week cycles]].",
					},
				],
				outcome: "You had them linked",
			},
			{ label: "Leave it", edits: [], outcome: "You left it" },
		],
		applies: (pages) =>
			!pages.some((p) => p.body.includes("[[Six-week cycles]]")),
	},
];

/* ── Reading and changing pages ───────────────────────────────────────── */

const titlesIn = (body: string) =>
	[...body.matchAll(/\[\[([^\]]+)\]\]/g)].flatMap((m) => (m[1] ? [m[1]] : []));

export const linksTo = (pages: NotePage[], title: string) =>
	pages.filter((p) => p.title !== title && titlesIn(p.body).includes(title));

export const sourcesOf = (page: NotePage, sources: NoteSource[]) => {
	const titles = titlesIn(page.body);
	return sources.filter((s) => titles.includes(s.title));
};

/** Works edits out against the pages as they are now. An edit that no longer fits is left out. */
export function planEdits(
	pages: NotePage[],
	edits: Edit[],
	at: number,
): PageEdit[] {
	const out = new Map<string, PageEdit>();
	for (const edit of edits) {
		if (edit.type === "create") {
			if (pages.some((p) => p.id === edit.page.id)) continue;
			out.set(edit.page.id, {
				before: null,
				after: { ...edit.page, updatedAt: at },
			});
			continue;
		}
		const before = pages.find((p) => p.id === edit.pageId);
		if (!before) continue;
		const current = out.get(edit.pageId)?.after ?? before;
		const body =
			edit.type === "append"
				? `${current.body.trimEnd()}\n\n${edit.line}\n`
				: current.body.replace(edit.find, () => edit.replace);
		if (body !== current.body)
			out.set(edit.pageId, {
				before,
				after: { ...current, body, updatedAt: at },
			});
	}
	return [...out.values()];
}

export function applyEdits(pages: NotePage[], edits: PageEdit[]): NotePage[] {
	const after = new Map(edits.map((e) => [e.after.id, e.after]));
	return [
		...pages.map((p) => after.get(p.id) ?? p),
		...edits.filter((e) => !e.before).map((e) => e.after),
	];
}

/** Whether every page is still as this change left it, so undoing it loses nothing newer. */
export const canUndo = (change: NoteChange, pages: NotePage[]) =>
	!change.undone &&
	change.edits.every((e) => pages.find((p) => p.id === e.after.id) === e.after);

export function undoEdits(pages: NotePage[], change: NoteChange): NotePage[] {
	const before = new Map(change.edits.map((e) => [e.after.id, e.before]));
	return pages.flatMap((p) => {
		const old = before.get(p.id);
		return old === undefined ? [p] : old === null ? [] : [old];
	});
}

export function editSize({ before, after }: PageEdit) {
	const lines = diffLines(before?.body ?? "", after.body);
	return {
		additions: lines.filter((l) => l.type === "added").length,
		deletions: lines.filter((l) => l.type === "removed").length,
	};
}

/* ── What the Librarian does with a message ───────────────────────────── */

export interface Reply {
	steps: string[];
	text: string;
	/** Kept as soon as the message is sent, whatever becomes of the reply. */
	source?: NoteSource;
	filing?: { title: string; edits: Edit[] };
	findingIds?: string[];
	answerTo?: string;
}

const STOP = new Set(
	"a about an and any are at be but by can did do does for from had has have how i in is it know me my need needs of on or our say says so tell that the their them they this to us was we were what when where which who why will with you".split(
		" ",
	),
);
const wordsOf = (text: string) =>
	(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
		.filter((w) => w.length > 2 && !STOP.has(w))
		// "cards" and "card" are the same word here.
		.map((w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w));

/** Pages that share words with the text, best first. A word in the title counts for more. */
function matching(pages: NotePage[], text: string, titleOnly = false) {
	const asked = new Set(wordsOf(text));
	return pages
		.map((page) => {
			const title = new Set(wordsOf(page.title));
			const rest = new Set(wordsOf(`${page.summary} ${page.body}`));
			let score = 0;
			for (const w of asked)
				score += title.has(w) ? 3 : !titleOnly && rest.has(w) ? 1 : 0;
			return { page, score };
		})
		.filter((m) => m.score > (titleOnly ? 0 : 1))
		.sort((a, b) => b.score - a.score)
		.slice(0, 3)
		.map((m) => m.page);
}

const isQuestion = (text: string) =>
	/\?\s*$/.test(text) ||
	/^(what|who|when|where|why|how|which|did|do|does|is|are|summari[sz]e|find|show|tell me)\b/i.test(
		text,
	);
const isCheck = (text: string) =>
	/^(check|tidy|review|clean up) (up )?(my |the )?(notes|pages|wiki)\b/i.test(
		text,
	);

const shorten = (text: string, words: number) => {
	const all = text
		.replace(/[[\]`]/g, "")
		.trim()
		.split(/\s+/);
	return all.length > words
		? `${all.slice(0, words).join(" ")}…`
		: all.join(" ");
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A title nothing else has, because links go by title. */
function freeTitle(title: string, taken: string[]) {
	if (!taken.includes(title)) return title;
	let n = 2;
	while (taken.includes(`${title} (${n})`)) n++;
	return `${title} (${n})`;
}
const listOf = (titles: string[]) =>
	new Intl.ListFormat("en").format(titles.map((t) => `[[${t}]]`));

export function replyTo(
	text: string,
	{
		pages,
		sources,
		about,
		id,
	}: {
		pages: NotePage[];
		sources: NoteSource[];
		about?: NotePage;
		/** Names the source and any page this message starts. */
		id: string;
	},
): Reply {
	const at = Date.now();
	const taken = [...pages, ...sources].map((x) => x.title);

	if (isCheck(text)) {
		const open = findings.filter((f) => f.applies(pages));
		return {
			steps: [`Read all ${pages.length} pages`, "Compared dates and numbers"],
			text: open.length
				? `I found ${open.length} ${open.length === 1 ? "thing" : "things"} to settle. Nothing changes until you pick.`
				: "I found nothing to settle.",
			findingIds: open.map((f) => f.id),
		};
	}

	const url = text.match(/https?:\/\/\S+/)?.[0];
	if (url) {
		const { hostname, pathname } = URL.canParse(url)
			? new URL(url)
			: { hostname: url, pathname: "" };
		if (/(^|\.)(docs\.google\.com|notion\.so|slack\.com)$/.test(hostname))
			return {
				steps: [`Tried to open ${hostname}`],
				text: `${hostname} asked for a sign-in, so I couldn't read the page and saved nothing. Paste the text here and I'll file it.`,
			};
		const slug = pathname.split("/").filter(Boolean).pop() ?? hostname;
		const title = freeTitle(
			capital(slug.replace(/\.\w+$/, "").replace(/[-_]+/g, " ")),
			taken,
		);
		const reading = pages.find((p) => p.id === "reading-list");
		const line = `- [[${title}]] from ${hostname}`;
		return {
			steps: [`Read ${hostname}`, "Read the index"],
			text: `I saved [[${title}]] and put it on your [[Reading list]]. Tell me what you take from it and I'll connect it to your other pages.`,
			source: {
				id: `src-${id}`,
				title,
				kind: "link",
				url,
				body: "The text of the page is kept here. This prototype doesn't fetch real pages.",
				addedAt: at,
			},
			filing: {
				title,
				edits: [
					reading
						? { type: "append", pageId: reading.id, line }
						: {
								type: "create",
								page: {
									id: "reading-list",
									title: "Reading list",
									kind: "topic",
									summary: "Links you saved, newest last",
									body: `${line}\n`,
								},
							},
				],
			},
		};
	}

	if (isQuestion(text)) {
		const found = about
			? [about, ...matching(pages, text).filter((p) => p.id !== about.id)]
			: matching(pages, text);
		const [first, ...rest] = found;
		if (!first)
			return {
				steps: ["Read the index"],
				text: "Nothing in your notes covers that. Tell me what you know, or paste a link, and I'll start a page.",
			};
		const lead = first.body.split("\n\n## ")[0]?.trim() ?? first.summary;
		return {
			steps: ["Read the index", ...found.map((p) => `Read ${p.title}`)],
			text: `From [[${first.title}]]:\n\n${lead}${
				rest.length
					? `\n\nAlso related:\n\n${rest.map((p) => `- [[${p.title}]]: ${p.summary}`).join("\n")}`
					: ""
			}`,
			answerTo: text,
		};
	}

	const when = new Intl.DateTimeFormat("en", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	}).format(at);
	const title = freeTitle(`Note, ${when}`, taken);
	const filed = capital(shorten(text, 8));
	const source: NoteSource = {
		id: `src-${id}`,
		title,
		kind: "note",
		body: text,
		addedAt: at,
	};

	const start = text.match(
		/^start a page (?:on|about) ([^:.\n]+)[:.]?\s*([\s\S]*)$/i,
	);
	const wanted = start?.[1] && shorten(start[1], 12);
	if (wanted && !taken.includes(wanted)) {
		const known = start[2]?.trim();
		return {
			steps: ["Read the index"],
			text: known
				? `I started [[${wanted}]] with what you told me.`
				: `I started [[${wanted}]]. It's empty so far: tell me what you know.`,
			source,
			filing: {
				title: filed,
				edits: [
					{
						type: "create",
						page: {
							id: `p-${id}`,
							title: wanted,
							kind: "topic",
							summary: known ? shorten(known, 12) : "Nothing written down yet",
							body: `${known ? capital(known) : "Nothing is written down yet."} [[${title}]]\n`,
						},
					},
				],
			},
		};
	}

	const launch = pages.find((p) => p.id === "gift-card-launch");
	if (
		!about &&
		/gift card/i.test(text) &&
		/march 14/i.test(text) &&
		launch?.body.includes("February 28")
	)
		return {
			steps: ["Read the index", "Read Gift card launch", "Read Mina Okafor"],
			text: "I moved the target date on [[Gift card launch]] from February 28 to March 14, and recorded the decision and why. March is also when [[Mina Okafor]]'s mornings get tight, so I noted that on Mina's page.",
			source,
			filing: {
				title: filed,
				edits: [
					{
						type: "replace",
						pageId: "gift-card-launch",
						find: "February 28",
						replace: `March 14, moved from February 28 [[${title}]]`,
					},
					{
						type: "append",
						pageId: "mina-okafor",
						line: `Needs two more weeks for the gift card fraud review, which now ends in March, when mornings are tight. [[${title}]]`,
					},
					{
						type: "create",
						page: {
							id: `p-${id}`,
							title: freeTitle("Move gift cards to March 14", taken),
							kind: "decision",
							summary: "Two more weeks for fraud review",
							body: `**Decided:** the [[Gift card launch]] moves from February 28 to March 14.\n\n**Why:** [[Mina Okafor]] needs two more weeks for fraud review. [[${title}]]\n`,
						},
					},
				],
			},
		};

	const targets = about ? [about] : matching(pages, text, true);
	if (targets.length)
		return {
			steps: ["Read the index", ...targets.map((p) => `Read ${p.title}`)],
			text: `I added this to ${listOf(targets.map((p) => p.title))}.`,
			source,
			filing: {
				title: filed,
				edits: targets.map((p) => ({
					type: "append",
					pageId: p.id,
					line: `${capital(text)} [[${title}]]`,
				})),
			},
		};

	const pageTitle = freeTitle(capital(shorten(text, 5)), taken);
	return {
		steps: ["Read the index"],
		text: `None of your pages covered this, so I started [[${pageTitle}]]. Tell me more and I'll build it up.`,
		source,
		filing: {
			title: filed,
			edits: [
				{
					type: "create",
					page: {
						id: `p-${id}`,
						title: pageTitle,
						kind: "topic",
						summary: shorten(text, 12),
						body: `${capital(text)}\n\nFrom [[${title}]].\n`,
					},
				},
			],
		},
	};
}
