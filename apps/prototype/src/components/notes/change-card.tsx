import { Button, DiffStat } from "@primepaw/ui";
import { FilePenLineIcon, FilePlusIcon, Undo2Icon } from "lucide-react";

import { canUndo, editSize, type NoteChange } from "@/data/notes";
import { useNotes } from "@/data/notes-store";
import { href } from "@/lib/router";

const linkClass =
	"rounded-sm outline-none hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring";

/** What one change did, page by page, with the way back. */
export function ChangeCard({
	change,
	heading,
}: {
	change: NoteChange;
	heading: React.ReactNode;
}) {
	const { pages, undo } = useNotes();
	const undoable = canUndo(change, pages);
	return (
		<div data-slot="change-card" className="rounded-xl border bg-card">
			<div className="flex min-h-10 items-center justify-between gap-3 border-b py-1.5 pr-2 pl-3">
				<div className="min-w-0 text-xs text-muted-foreground">{heading}</div>
				{undoable ? (
					<Button
						variant="ghost"
						size="xs"
						aria-label={`Undo: ${change.title}`}
						onClick={() => undo(change.id)}
					>
						<Undo2Icon aria-hidden />
						Undo
					</Button>
				) : (
					<span className="shrink-0 pr-1 text-xs text-muted-foreground">
						{change.undone ? "Undone" : "Changed again since"}
					</span>
				)}
			</div>
			<ul className="p-1.5">
				{change.edits.map((edit) => {
					const { after, before } = edit;
					const Icon = before ? FilePenLineIcon : FilePlusIcon;
					return (
						<li
							key={after.id}
							className="flex items-center gap-2 rounded-md px-1.5 py-1 text-sm"
						>
							<Icon
								aria-hidden
								className="size-4 shrink-0 text-muted-foreground"
							/>
							<span className="min-w-0 truncate">
								{pages.some((p) => p.id === after.id) ? (
									<a
										href={href({ name: "notes", view: "page", id: after.id })}
										className={linkClass}
									>
										{after.title}
									</a>
								) : (
									after.title
								)}
							</span>
							<span className="shrink-0 text-xs text-muted-foreground">
								{before ? "Edited" : "New"}
							</span>
							<a
								href={href({
									name: "notes",
									view: "page",
									id: after.id,
									changeId: change.id,
								})}
								className={`ml-auto shrink-0 ${linkClass}`}
							>
								<span className="sr-only">What changed on {after.title}: </span>
								<DiffStat {...editSize(edit)} />
							</a>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
