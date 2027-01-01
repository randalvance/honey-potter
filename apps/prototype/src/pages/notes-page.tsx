import {
	Button,
	PageHeader,
	PageTitle,
	PromptInputProvider,
	ResizeHandle,
	Sheet,
	SheetContent,
	SheetTitle,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@primepaw/ui";
import { PanelRightIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { COMPOSER_ID, UncoverContext } from "@/components/notes/note-text";
import { NotesConversation } from "@/components/notes/notes-conversation";
import { NotesPanel } from "@/components/notes/notes-panel";
import { href, type NotesView, navigate } from "@/lib/router";
import { useMediaQuery } from "@/lib/use-media-query";

const WIDTH = { min: 320, max: 640, start: 420 };

/**
 * Notes: a conversation with the Librarian, and beside it the pages it keeps from
 * what you say. On a narrow screen the pages are a sheet over the conversation.
 */
export function NotesPage({ route }: { route: NotesView }) {
	const drafting = useRef(false);
	const wide = useMediaQuery("(min-width: 1024px)");
	const [width, setWidth] = useState(WIDTH.start);
	// What you chose with the button, until the window changes shape.
	const [choice, setChoice] = useState<boolean>();
	const open = choice ?? (wide || route.view !== "pages");
	const target = href({ name: "notes", ...route });

	// A new shape starts from its own default.
	useEffect(() => setChoice(undefined), [wide]);
	// Following a link to a page shows it, even with the panel hidden.
	useEffect(() => {
		if (target !== "#/notes") setChoice(true);
	}, [target]);

	const close = () => {
		setChoice(false);
		// So that the same link opens it again.
		navigate({ name: "notes", view: "pages" });
	};
	const uncover = () => {
		if (wide) return;
		drafting.current = true;
		close();
	};
	const label = open ? "Hide pages" : "Show pages";

	return (
		<PromptInputProvider>
			<div className="flex h-svh flex-col overflow-hidden">
				<PageHeader>
					<PageTitle>Notes</PageTitle>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								variant="ghost"
								size="icon-sm"
								className="ml-auto aria-expanded:bg-accent aria-expanded:text-accent-foreground"
								aria-label={label}
								aria-expanded={open}
								onClick={() => (open ? close() : setChoice(true))}
							>
								<PanelRightIcon aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{label}</TooltipContent>
					</Tooltip>
				</PageHeader>
				<div className="flex min-h-0 flex-1">
					<div className="flex min-w-0 flex-1 flex-col">
						<NotesConversation />
					</div>
					{wide && open && (
						<>
							<ResizeHandle
								value={width}
								min={WIDTH.min}
								max={WIDTH.max}
								defaultValue={WIDTH.start}
								onChange={setWidth}
								panel="right"
								aria-label="Resize the pages"
							/>
							<div className="flex shrink-0 flex-col" style={{ width }}>
								<NotesPanel view={route} />
							</div>
						</>
					)}
				</div>
				{!wide && (
					<Sheet open={open} onOpenChange={(next) => !next && close()}>
						<SheetContent
							side="right"
							showCloseButton={false}
							aria-describedby={undefined}
							onCloseAutoFocus={(e) => {
								if (!drafting.current) return;
								drafting.current = false;
								e.preventDefault();
								document.getElementById(COMPOSER_ID)?.focus();
							}}
							className="gap-0 p-0 data-[side=right]:w-full"
						>
							<SheetTitle className="sr-only">Pages</SheetTitle>
							<UncoverContext value={uncover}>
								<NotesPanel view={route} onClose={close} />
							</UncoverContext>
						</SheetContent>
					</Sheet>
				)}
			</div>
		</PromptInputProvider>
	);
}
