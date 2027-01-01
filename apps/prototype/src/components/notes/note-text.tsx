import { MessageResponse, usePromptInputController } from "@primepaw/ui";
import { createContext, useContext } from "react";

import { useNotes } from "@/data/notes-store";
import { href } from "@/lib/router";

export const COMPOSER_ID = "notes-composer";

/** Uncovers the conversation when the pages are in a sheet over it. */
export const UncoverContext = createContext(() => {});

/** Moves you to the composer, with words in it for you to finish. */
export function useDraft() {
	const { textInput } = usePromptInputController();
	const uncover = useContext(UncoverContext);
	return (text?: string) => {
		if (text !== undefined) textInput.setInput(text);
		uncover();
		document.getElementById(COMPOSER_ID)?.focus();
	};
}

/** A `[[Title]]` in something the Librarian wrote. A page that doesn't exist yet is an offer to start it. */
function NoteLink({ title }: { title: string }) {
	const { pages, sources } = useNotes();
	const draft = useDraft();
	const page = pages.find((p) => p.title === title);
	const source = sources.find((s) => s.title === title);
	if (page || source)
		return (
			<a
				href={href(
					page
						? { name: "notes", view: "page", id: page.id }
						: { name: "notes", view: "source", id: source?.id ?? "" },
				)}
				className={
					page
						? "rounded-sm font-medium text-link underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
						: "rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
				}
			>
				{title}
			</a>
		);
	return (
		<button
			type="button"
			title="No page yet. Start one"
			onClick={() => draft(`Start a page on ${title}: `)}
			className="rounded-sm text-left text-muted-foreground underline decoration-dashed underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
		>
			{title}
			<span className="sr-only"> (no page yet, start one)</span>
		</button>
	);
}

const inlineCode = (text: string) => {
	const title = text.match(/^\[\[(.+)\]\]$/)?.[1];
	return title ? <NoteLink title={title} /> : null;
};

/** Markdown with `[[Title]]` links. */
export function NoteText({
	children,
	streaming,
	headingOffset,
}: {
	children: string;
	streaming?: boolean;
	headingOffset?: number;
}) {
	const linked = children
		.replace(/\[\[([^\]]+)\]\]/g, "`[[$1]]`")
		// A link that is still streaming in stays hidden until it is whole.
		.replace(streaming ? /\[\[[^\]]*\]?$/ : /$^/, "");
	return (
		<MessageResponse
			isAnimating={streaming}
			inlineCode={inlineCode}
			headingOffset={headingOffset}
		>
			{linked}
		</MessageResponse>
	);
}
