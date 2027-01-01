import {
	Button,
	cn,
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
	Input,
} from "@primepaw/ui";
import {
	ArrowLeftIcon,
	FileTextIcon,
	LinkIcon,
	MessageSquareIcon,
	StickyNoteIcon,
	XIcon,
} from "lucide-react";
import { useState } from "react";

import {
	kindLabels,
	linksTo,
	type NotePage,
	type NoteSource,
	pageKinds,
	sourcesOf,
} from "@/data/notes";
import { useNotes } from "@/data/notes-store";
import { href, type NotesView, type Route } from "@/lib/router";
import { ago } from "@/lib/time";

import { ChangeCard } from "./change-card";
import { NoteText, useDraft } from "./note-text";
import { PageDiff } from "./page-diff";

const to = (view: NotesView): string =>
	href({ name: "notes", ...view } as Route);

/** A page's own headings sit below its title. */
const proseClass =
	"text-sm [&_h2]:mt-5 [&_h2]:mb-1.5 [&_h2]:text-sm [&_h2]:font-semibold";

const rowClass =
	"flex gap-2.5 rounded-md px-2 py-1.5 outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring";

function Row({
	to: target,
	icon,
	title,
	detail,
	at,
}: {
	to: string;
	icon: React.ReactNode;
	title: string;
	detail?: string;
	at?: number;
}) {
	return (
		<li>
			<a href={target} className={rowClass}>
				<span className="mt-0.5 shrink-0 text-muted-foreground [&_svg]:size-4">
					{icon}
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex items-baseline gap-2">
						<span className="truncate text-sm font-medium">{title}</span>
						{at !== undefined && (
							<span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
								{ago(at)}
							</span>
						)}
					</span>
					{detail && (
						<span className="block truncate text-xs text-muted-foreground">
							{detail}
						</span>
					)}
				</span>
			</a>
		</li>
	);
}

const sourceIcon = (source: NoteSource) =>
	source.kind === "link" ? (
		<LinkIcon aria-hidden />
	) : (
		<StickyNoteIcon aria-hidden />
	);

const byNewest = <T,>(items: T[], at: (item: T) => number) =>
	[...items].sort((a, b) => at(b) - at(a));

function PageList() {
	const { pages } = useNotes();
	const [query, setQuery] = useState("");
	const q = query.trim().toLowerCase();
	const found = pages.filter((p) =>
		`${p.title} ${p.summary} ${p.body}`.toLowerCase().includes(q),
	);
	return (
		<div className="space-y-4 p-3">
			<Input
				type="search"
				aria-label="Search pages"
				placeholder="Search pages…"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
			/>
			{found.length === 0 && (
				<Empty>
					<EmptyHeader>
						<EmptyTitle>No pages match</EmptyTitle>
						<EmptyDescription>
							Ask the Librarian instead: it also reads for meaning.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			)}
			{pageKinds.map((kind) => {
				const items = byNewest(
					found.filter((p) => p.kind === kind),
					(p) => p.updatedAt,
				);
				return items.length ? (
					<section key={kind} aria-labelledby={`notes-${kind}`}>
						<h2
							id={`notes-${kind}`}
							className="px-2 pb-1 text-xs font-medium text-muted-foreground"
						>
							{kindLabels[kind].many}
						</h2>
						<ul>
							{items.map((p) => (
								<Row
									key={p.id}
									to={to({ view: "page", id: p.id })}
									icon={<FileTextIcon aria-hidden />}
									title={p.title}
									detail={p.summary}
									at={p.updatedAt}
								/>
							))}
						</ul>
					</section>
				) : null;
			})}
		</div>
	);
}

function SourceList() {
	const { sources } = useNotes();
	return (
		<div className="space-y-2 p-3">
			<h2 className="sr-only">Sources</h2>
			<p className="px-2 text-xs text-muted-foreground">
				What you gave the Librarian, word for word. Pages are made from these.
			</p>
			<ul>
				{byNewest(sources, (s) => s.addedAt).map((s) => (
					<Row
						key={s.id}
						to={to({ view: "source", id: s.id })}
						icon={sourceIcon(s)}
						title={s.title}
						detail={s.kind === "link" ? s.url : s.body}
						at={s.addedAt}
					/>
				))}
			</ul>
		</div>
	);
}

function ChangeList() {
	const { changes } = useNotes();
	return (
		<div className="space-y-3 p-3">
			<h2 className="sr-only">Changes</h2>
			{changes.map((c) => (
				<ChangeCard
					key={c.id}
					change={c}
					heading={
						<>
							<span className="block truncate text-sm font-medium text-foreground">
								{c.title}
							</span>
							{ago(c.at)}
						</>
					}
				/>
			))}
		</div>
	);
}

function Related({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	return (
		<section className="space-y-1 border-t pt-3">
			<h3 className="px-2 text-xs font-medium text-muted-foreground">
				{title}
			</h3>
			<ul>{children}</ul>
		</section>
	);
}

function PageArticle({ page }: { page: NotePage }) {
	const { pages, sources, changes, setAboutId } = useNotes();
	const draft = useDraft();
	const from = sourcesOf(page, sources);
	const inbound = linksTo(pages, page.title);
	const lastChange = changes.find(
		(c) => !c.undone && c.edits.some((e) => e.after.id === page.id),
	);
	return (
		<article className="space-y-5 p-4" aria-labelledby="note-title">
			<header className="space-y-2">
				<p className="text-xs text-muted-foreground">
					{kindLabels[page.kind].one} · Updated {ago(page.updatedAt)}
					{lastChange && (
						<>
							{" · "}
							<a
								className="underline underline-offset-4 hover:text-foreground"
								href={to({
									view: "page",
									id: page.id,
									changeId: lastChange.id,
								})}
							>
								See last change
							</a>
						</>
					)}
				</p>
				<h2
					id="note-title"
					className="text-lg font-semibold tracking-tight text-balance"
				>
					{page.title}
				</h2>
				<Button
					variant="outline"
					size="sm"
					onClick={() => {
						setAboutId(page.id);
						draft();
					}}
				>
					<MessageSquareIcon aria-hidden />
					Discuss or change
				</Button>
			</header>
			<div className={proseClass}>
				<NoteText headingOffset={1}>{page.body}</NoteText>
			</div>
			{inbound.length > 0 && (
				<Related title="Linked from">
					{inbound.map((p) => (
						<Row
							key={p.id}
							to={to({ view: "page", id: p.id })}
							icon={<FileTextIcon aria-hidden />}
							title={p.title}
							detail={p.summary}
						/>
					))}
				</Related>
			)}
			{from.length > 0 && (
				<Related title="Made from">
					{from.map((s) => (
						<Row
							key={s.id}
							to={to({ view: "source", id: s.id })}
							icon={sourceIcon(s)}
							title={s.title}
							at={s.addedAt}
						/>
					))}
				</Related>
			)}
		</article>
	);
}

function SourceArticle({ source }: { source: NoteSource }) {
	const { pages } = useNotes();
	const usedIn = linksTo(pages, source.title);
	return (
		<article className="space-y-5 p-4" aria-labelledby="note-title">
			<header className="space-y-2">
				<p className="text-xs text-muted-foreground">
					{source.kind === "link" ? "Link" : "Note"} · Added{" "}
					{ago(source.addedAt)}
				</p>
				<h2
					id="note-title"
					className="text-lg font-semibold tracking-tight text-balance"
				>
					{source.title}
				</h2>
				{source.url && (
					<a
						href={source.url}
						target="_blank"
						rel="noreferrer"
						className="block text-xs break-all text-link underline underline-offset-4"
					>
						{source.url}
					</a>
				)}
			</header>
			{source.kind === "note" ? (
				<p className="text-sm break-words whitespace-pre-wrap">{source.body}</p>
			) : (
				<div className={proseClass}>
					<NoteText headingOffset={1}>{source.body}</NoteText>
				</div>
			)}
			{usedIn.length > 0 ? (
				<Related title="Used in">
					{usedIn.map((p) => (
						<Row
							key={p.id}
							to={to({ view: "page", id: p.id })}
							icon={<FileTextIcon aria-hidden />}
							title={p.title}
							detail={p.summary}
						/>
					))}
				</Related>
			) : (
				<p className="border-t pt-3 text-xs text-muted-foreground">
					No page uses this yet.
				</p>
			)}
		</article>
	);
}

function Missing({ what }: { what: string }) {
	return (
		<Empty>
			<EmptyHeader>
				<EmptyTitle>{what} not found</EmptyTitle>
				<EmptyDescription>
					It may have been undone. Changes lists everything the Librarian did.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

function Body({ view }: { view: NotesView }) {
	const { pages, sources, changes } = useNotes();
	switch (view.view) {
		case "pages":
			return <PageList />;
		case "sources":
			return <SourceList />;
		case "changes":
			return <ChangeList />;
		case "source": {
			const source = sources.find((s) => s.id === view.id);
			return source ? (
				<SourceArticle source={source} />
			) : (
				<Missing what="Source" />
			);
		}
		case "page": {
			const page = pages.find((p) => p.id === view.id);
			if (!view.changeId)
				return page ? <PageArticle page={page} /> : <Missing what="Page" />;
			const change = changes.find((c) => c.id === view.changeId);
			const edit = change?.edits.find((e) => e.after.id === view.id);
			if (!change || !edit) return <Missing what="Change" />;
			return <PageDiff change={change} edit={edit} exists={!!page} />;
		}
	}
}

/** The pages made from what you said, what they were made from, and every change to them. You read here; you change things in the conversation. */
export function NotesPanel({
	view,
	onClose,
}: {
	view: NotesView;
	/** Shows a close button, for when the panel covers the conversation. */
	onClose?: () => void;
}) {
	const { pages, sources, changes } = useNotes();
	const lists = [
		{ view: "pages", label: "Pages", count: pages.length },
		{ view: "sources", label: "Sources", count: sources.length },
		{ view: "changes", label: "Changes", count: changes.length },
	] as const;
	const parent =
		view.view === "page" ? "pages" : view.view === "source" ? "sources" : null;
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
				{parent && (
					<Button asChild variant="ghost" size="icon-sm">
						<a href={to({ view: parent })} aria-label={`All ${parent}`}>
							<ArrowLeftIcon aria-hidden />
						</a>
					</Button>
				)}
				<nav aria-label="Notes" className="flex min-w-0 gap-1">
					{lists.map((l) => {
						const current = l.view === view.view;
						return (
							<Button
								key={l.view}
								asChild
								variant="ghost"
								size="sm"
								className={cn(
									current || l.view === parent
										? "bg-accent text-accent-foreground"
										: "text-muted-foreground",
								)}
							>
								<a
									href={to({ view: l.view })}
									aria-current={current ? "page" : undefined}
								>
									{l.label}
									<span className="text-xs tabular-nums">{l.count}</span>
								</a>
							</Button>
						);
					})}
				</nav>
				{onClose && (
					<Button
						variant="ghost"
						size="icon-sm"
						className="ml-auto"
						aria-label="Close"
						onClick={onClose}
					>
						<XIcon aria-hidden />
					</Button>
				)}
			</div>
			<div
				key={JSON.stringify(view)}
				className="min-h-0 flex-1 overflow-y-auto"
			>
				<Body view={view} />
			</div>
		</div>
	);
}
