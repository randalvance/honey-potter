import {
	AgentAvatar,
	Button,
	Conversation,
	ConversationContent,
	ConversationScrollButton,
	Message,
	MessageContent,
	Shimmer,
	Spinner,
	Suggestion,
} from "@primepaw/ui";
import { BookmarkIcon, CheckIcon, FileTextIcon, XIcon } from "lucide-react";

import { PromptBox } from "@/components/chat/prompt-box";
import {
	librarian,
	type NoteMessage,
	type NotePart,
	noteSuggestions,
} from "@/data/notes";
import { useNotes } from "@/data/notes-store";
import { href } from "@/lib/router";

import { ChangeCard } from "./change-card";
import { FindingCard } from "./finding-card";
import { COMPOSER_ID, NoteText } from "./note-text";

const dictations = [
	"Theo is moving to the infrastructure team in April",
	"What did we decide about building indexes?",
	"Idea: show the gift card balance in the order confirmation email",
];

function Part({
	part,
	messageId,
	streaming,
}: {
	part: NotePart;
	messageId: string;
	streaming: boolean;
}) {
	const { changes } = useNotes();
	switch (part.type) {
		case "text":
			return <NoteText streaming={streaming}>{part.text}</NoteText>;
		case "step":
			return (
				<p className="flex items-center gap-2 text-xs text-muted-foreground">
					{part.done ? (
						<CheckIcon aria-hidden className="size-3.5" />
					) : (
						<Spinner aria-hidden className="size-3.5" />
					)}
					{part.label}
				</p>
			);
		case "filed": {
			const change = changes.find((c) => c.id === part.changeId);
			if (!change) return null;
			const n = change.edits.length;
			return (
				<ChangeCard
					change={change}
					heading={
						change.undone
							? "These pages are back as they were. What you wrote is still in Sources."
							: `Filed in ${n} ${n === 1 ? "page" : "pages"}`
					}
				/>
			);
		}
		case "findings":
			return (
				<div className="space-y-2">
					{part.ids.map((id) => (
						<FindingCard key={id} id={id} messageId={messageId} />
					))}
				</div>
			);
	}
}

function LibrarianMessage({
	message,
	streaming,
}: {
	message: NoteMessage;
	streaming: boolean;
}) {
	const { pages, saveAnswer } = useNotes();
	const saved = pages.find((p) => p.title === message.savedAs);
	return (
		<Message from="assistant" className="max-w-full">
			<div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
				<AgentAvatar name={librarian.name} color={librarian.color} size="sm" />
				{librarian.name}
			</div>
			<MessageContent className="w-full">
				{message.parts.map((part, i) => (
					<Part
						key={i}
						part={part}
						messageId={message.id}
						streaming={streaming && i === message.parts.length - 1}
					/>
				))}
				{message.stopped && (
					<p className="text-xs text-muted-foreground">
						Stopped by you. No pages changed.
					</p>
				)}
			</MessageContent>
			{message.answerTo &&
				(saved ? (
					<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<CheckIcon aria-hidden className="size-3.5" />
						Saved as{" "}
						<a
							className="text-link underline underline-offset-4"
							href={href({ name: "notes", view: "page", id: saved.id })}
						>
							{saved.title}
						</a>
					</p>
				) : (
					<Button
						variant="outline"
						size="xs"
						className="self-start"
						onClick={() => saveAnswer(message.id)}
					>
						<BookmarkIcon aria-hidden />
						Save as a page
					</Button>
				))}
		</Message>
	);
}

/** Where you write things down, ask about them, and have them changed. */
export function NotesConversation() {
	const { messages, pages, status, aboutId, setAboutId, send, stop } =
		useNotes();
	const last = messages[messages.length - 1];
	const busy = status !== "ready";
	const about = pages.find((p) => p.id === aboutId);

	return (
		<>
			<Conversation className="flex-1">
				<ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-6">
					{messages.map((m) => {
						if (m.role === "assistant")
							return (
								<LibrarianMessage
									key={m.id}
									message={m}
									streaming={busy && m.id === last?.id}
								/>
							);
						const page = pages.find((p) => p.id === m.aboutId);
						return (
							<Message key={m.id} from="user">
								<MessageContent>
									{page && (
										<p className="text-xs text-muted-foreground">
											About {page.title}
										</p>
									)}
									{m.parts.map((p, i) =>
										p.type === "text" ? (
											<p key={i} className="whitespace-pre-wrap break-words">
												{p.text}
											</p>
										) : null,
									)}
								</MessageContent>
							</Message>
						);
					})}
					{status === "submitted" && (
						<Message from="assistant">
							<Shimmer className="text-sm">Reading your message…</Shimmer>
						</Message>
					)}
				</ConversationContent>
				<ConversationScrollButton aria-label="Scroll to the latest message" />
			</Conversation>
			<div className="mx-auto w-full max-w-3xl space-y-3 px-4 pb-4">
				{!busy && !about && (
					<div className="flex flex-wrap gap-2">
						{noteSuggestions
							.filter(
								(s) =>
									!messages.some((m) =>
										m.parts.some((p) => p.type === "text" && p.text === s),
									),
							)
							.map((s) => (
								<Suggestion
									key={s}
									suggestion={s}
									onClick={send}
									className="h-auto min-h-7 max-w-full py-1 text-left whitespace-normal"
								/>
							))}
					</div>
				)}
				<PromptBox
					autoFocus
					inputId={COMPOSER_ID}
					label="Message the Librarian"
					placeholder="Write a note, paste a link, or ask your notes something…"
					dictations={dictations}
					status={status}
					onSend={send}
					onStop={stop}
					header={
						about && (
							<span className="flex max-w-full items-center gap-1.5 rounded-md bg-secondary py-0.5 pr-0.5 pl-2 text-xs text-secondary-foreground">
								<FileTextIcon aria-hidden className="size-3.5 shrink-0" />
								<span className="truncate">About {about.title}</span>
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label={`Stop talking about ${about.title}`}
									onClick={() => setAboutId(undefined)}
								>
									<XIcon aria-hidden />
								</Button>
							</span>
						)
					}
				/>
			</div>
		</>
	);
}
