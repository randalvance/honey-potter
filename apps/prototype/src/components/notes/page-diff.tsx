import { Button, cn, DiffStat, diffLines } from "@primepaw/ui";

import { editSize, type NoteChange, type PageEdit } from "@/data/notes";
import { href } from "@/lib/router";
import { ago } from "@/lib/time";

const marks = {
	added: { sign: "+", word: "Added: ", tone: "bg-success/15" },
	removed: { sign: "−", word: "Removed: ", tone: "bg-destructive/15" },
	same: { sign: "", word: "", tone: "text-muted-foreground" },
};

/** A line without its Markdown marks, which mean little to someone reading a page. */
const plain = (line: string) =>
	line.replace(/^#+ |\[\[|\]\]|\*\*|`/g, "").replace(/^- /, "• ");

/** What one change did to a page. Pages are prose, so lines wrap, unlike in a code diff. */
export function PageDiff({
	change,
	edit,
	exists,
}: {
	change: NoteChange;
	edit: PageEdit;
	/** Whether there is still a page to go back to. */
	exists: boolean;
}) {
	const { before, after } = edit;
	const old = (before?.body ?? "").split("\n");
	const current = after.body.split("\n");
	const lines = diffLines(before?.body ?? "", after.body).map((line) => ({
		type: line.type,
		key: `${line.type}-${line.type === "removed" ? line.before : line.after}`,
		text:
			(line.type === "removed" ? old[line.before] : current[line.after]) ?? "",
	}));
	return (
		<section aria-labelledby="note-title" className="space-y-4 p-4">
			<header className="space-y-2">
				<p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
					{change.undone ? "Undone change" : before ? "Edited" : "Page started"}{" "}
					{ago(change.at)}
					<DiffStat {...editSize(edit)} />
				</p>
				<h2
					id="note-title"
					className="text-lg font-semibold tracking-tight text-balance"
				>
					Changes to {after.title}
				</h2>
				{exists && (
					<Button asChild variant="outline" size="sm">
						<a href={href({ name: "notes", view: "page", id: after.id })}>
							View page
						</a>
					</Button>
				)}
			</header>
			<ul className="overflow-hidden rounded-lg border py-1 text-sm">
				{lines
					.filter((line) => line.text.trim())
					.map((line) => {
						const { sign, word, tone } = marks[line.type];
						return (
							<li key={line.key} className={cn("flex gap-2 px-3 py-1", tone)}>
								<span aria-hidden className="w-3 shrink-0 font-mono">
									{sign}
								</span>
								<span className="min-w-0 break-words">
									{word && <span className="sr-only">{word}</span>}
									{plain(line.text)}
								</span>
							</li>
						);
					})}
			</ul>
		</section>
	);
}
