import type {
	ChatId,
	ChatMessage,
	ChatStatus,
	PermissionRequest,
	Question,
} from "@honeypot/server/api";
import {
	Badge,
	Button,
	Conversation,
	ConversationContent,
	ConversationEmptyState,
	ConversationScrollButton,
	Message,
	MessageContent,
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputProvider,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
	Shimmer,
} from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { TranscriptParts } from "@/components/transcript-parts";
import { ApiRequestError, client, unwrap } from "@/lib/api";
import {
	agentQueries,
	chatKeys,
	chatQueries,
	permissionQueries,
	questionQueries,
} from "@/lib/queries";
import { useConflictNotice } from "@/permissions/conflict-notice";
import { RequestCard } from "@/permissions/request-card";
import { decisionNotes } from "@/permissions/words";
import { FormError } from "@/projects/form-error";
import { QuestionCard } from "@/questions/question-card";

const statusLabel: Record<ChatStatus, string> = {
	idle: "Idle",
	running: "Running",
	waiting: "Waiting for you",
	failed: "Failed",
};

const statusVariant: Record<
	ChatStatus,
	"default" | "secondary" | "destructive"
> = {
	idle: "secondary",
	running: "default",
	waiting: "default",
	failed: "destructive",
};

const starterPrompts = [
	"What is running across my factories right now?",
	"Show today's budget and active runs.",
	"List ready tasks that are not assigned yet.",
] as const;

function userMessageText(message: ChatMessage): string {
	return message.parts
		.filter((part) => part.kind === "text")
		.map((part) => part.text)
		.join("\n");
}

export function CompanionThread({
	chatId,
	onCreated,
	onMissing,
	onNavigate,
	compact = false,
}: {
	chatId?: ChatId;
	onCreated: (chatId: ChatId) => void;
	onMissing?: () => void;
	onNavigate?: () => void;
	compact?: boolean;
}) {
	if (chatId === undefined) {
		return (
			<CompanionNewThread
				onCreated={onCreated}
				onNavigate={onNavigate}
				compact={compact}
			/>
		);
	}
	return (
		<CompanionActiveThread
			key={chatId}
			chatId={chatId}
			onMissing={onMissing}
			onNavigate={onNavigate}
			compact={compact}
		/>
	);
}

function CompanionNewThread({
	onCreated,
	onNavigate,
	compact,
}: {
	onCreated: (chatId: ChatId) => void;
	onNavigate?: () => void;
	compact: boolean;
}) {
	const queryClient = useQueryClient();
	const companion = useQuery(agentQueries.companion());
	const createChat = useMutation({
		mutationFn: async (message: string) =>
			await unwrap(
				client.api.chats.$post({
					json: { agent: { kind: "companion" }, message },
				}),
			),
		onSuccess: (detail) => {
			queryClient.setQueryData(chatKeys.detail(detail.chat.id), detail);
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
			onCreated(detail.chat.id);
		},
	});

	const companionName = companion.data?.agent?.name;

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4">
			<div className="min-h-0 flex-1 overflow-y-auto">
				<ConversationEmptyState
					title={
						companionName ? `Talk to ${companionName}` : "Talk to the companion"
					}
					description={
						companionName
							? "Ask about projects, boards, tasks, playbooks, factories, runs, or budget."
							: "Pick an agent in companion settings so the companion uses its profile and memory."
					}
				>
					<div className="mt-4 flex flex-wrap justify-center gap-2">
						{starterPrompts.map((prompt) => (
							<Button
								key={prompt}
								type="button"
								variant="outline"
								size="sm"
								disabled={createChat.isPending}
								onClick={() => createChat.mutate(prompt)}
							>
								{prompt}
							</Button>
						))}
					</div>
					{!companionName && (
						<div className="mt-3">
							<Button asChild variant="outline" size="sm">
								<Link to="/agents/companion" onClick={onNavigate}>
									Pick companion agent in settings
								</Link>
							</Button>
						</div>
					)}
				</ConversationEmptyState>
			</div>
			<div
				className={
					compact
						? "flex w-full flex-col gap-2"
						: "mx-auto flex w-full max-w-3xl flex-col gap-2"
				}
			>
				<FormError error={createChat.error} />
				<PromptInputProvider>
					<PromptInput
						onSubmit={async ({ text }) => {
							const message = text.trim();
							if (!message || createChat.isPending) return;
							await createChat.mutateAsync(message);
						}}
					>
						<PromptInputBody>
							<PromptInputTextarea
								aria-label="Command the companion"
								placeholder="Ask the companion…"
							/>
						</PromptInputBody>
						<PromptInputFooter>
							<PromptInputTools />
							<PromptInputSubmit
								status={createChat.isPending ? "submitted" : "ready"}
								disabled={createChat.isPending}
							/>
						</PromptInputFooter>
					</PromptInput>
				</PromptInputProvider>
			</div>
		</div>
	);
}

function CompanionActiveThread({
	chatId,
	onMissing,
	onNavigate,
	compact,
}: {
	chatId: ChatId;
	onMissing?: () => void;
	onNavigate?: () => void;
	compact: boolean;
}) {
	const queryClient = useQueryClient();
	const companion = useQuery(agentQueries.companion());
	const detail = useQuery(chatQueries.detail(chatId));
	const requests = useQuery(permissionQueries.ofChat(chatId));
	const questions = useQuery(questionQueries.ofChat(chatId));
	const decisions = useQuery(
		permissionQueries.decisions({ chatId, limit: 200 }),
	);
	const { notice, onConflict } = useConflictNotice();

	const sendMessage = useMutation({
		mutationFn: async (message: string) =>
			await unwrap(
				client.api.chats[":chatId"].messages.$post({
					param: { chatId },
					json: { message },
				}),
			),
		onSuccess: (updated) => {
			queryClient.setQueryData(chatKeys.detail(chatId), updated);
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
		},
	});
	const stopTurn = useMutation({
		mutationFn: async () =>
			await unwrap(
				client.api.chats[":chatId"].stop.$post({
					param: { chatId },
				}),
			),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: chatKeys.detail(chatId) });
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
		},
	});

	if (detail.error instanceof ApiRequestError && detail.error.status === 404) {
		onMissing?.();
		return (
			<p className="text-sm text-muted-foreground">
				This conversation was deleted.
			</p>
		);
	}
	if (detail.error) return <FormError error={detail.error} />;
	if (!detail.data) return <p className="text-muted-foreground">Loading…</p>;

	const { chat, messages } = detail.data;
	const isWaiting = chat.status === "waiting";
	const isRunning = chat.status === "running" || isWaiting;
	const waiting = (requests.data as PermissionRequest[] | undefined)?.find(
		(request) => request.state.kind === "waiting",
	);
	const question = (questions.data as Question[] | undefined)?.find(
		(entry) => entry.state.kind === "waiting",
	);
	const notes = decisionNotes(decisions.data ?? []);
	const companionName = companion.data?.agent?.name ?? "Companion";

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5">
				<p className="truncate font-heading text-base font-semibold">
					{chat.title}
				</p>
				<div className="flex flex-wrap items-center gap-2">
					<Link
						to="/agents/companion"
						onClick={onNavigate}
						className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
					>
						{companionName}
					</Link>
					<Badge variant={statusVariant[chat.status]}>
						{statusLabel[chat.status]}
					</Badge>
				</div>
			</div>
			{chat.error && (
				<p role="alert" className="text-sm text-destructive">
					{chat.error}
				</p>
			)}
			<Conversation className="min-h-0 flex-1">
				<ConversationContent
					className={
						compact
							? "w-full gap-4 px-1 py-2"
							: "mx-auto w-full max-w-3xl gap-6 px-2 py-4"
					}
				>
					{messages.map((message) => (
						<CompanionMessageRow
							key={message.id}
							message={message}
							notes={notes}
							paused={isWaiting}
						/>
					))}
					{waiting && (
						<RequestCard
							key={waiting.id}
							request={waiting}
							shortcut
							onConflict={onConflict}
						/>
					)}
					{question && (
						<QuestionCard
							key={question.id}
							question={question}
							onConflict={onConflict}
						/>
					)}
				</ConversationContent>
				<ConversationScrollButton />
			</Conversation>
			<div
				className={
					compact
						? "flex w-full flex-col gap-2"
						: "mx-auto flex w-full max-w-3xl flex-col gap-2"
				}
			>
				{notice}
				<FormError error={sendMessage.error ?? stopTurn.error} />
				<PromptInputProvider>
					<PromptInput
						onSubmit={async ({ text }) => {
							if (isRunning || sendMessage.isPending) return;
							const message = text.trim();
							if (!message) return;
							await sendMessage.mutateAsync(message);
						}}
					>
						<PromptInputBody>
							<PromptInputTextarea
								aria-label="Command the companion"
								placeholder={
									isWaiting
										? "Answer the card above to carry on…"
										: "Ask the companion…"
								}
								disabled={isWaiting}
								onKeyDown={(event) => {
									if (
										(isRunning || sendMessage.isPending) &&
										event.key === "Enter" &&
										!event.shiftKey &&
										!event.nativeEvent.isComposing
									) {
										event.preventDefault();
									}
								}}
							/>
						</PromptInputBody>
						<PromptInputFooter>
							<PromptInputTools />
							<PromptInputSubmit
								status={
									isRunning
										? "streaming"
										: sendMessage.isPending
											? "submitted"
											: "ready"
								}
								onStop={isRunning ? () => stopTurn.mutate() : undefined}
								disabled={
									isRunning ? stopTurn.isPending : sendMessage.isPending
								}
							/>
						</PromptInputFooter>
					</PromptInput>
				</PromptInputProvider>
			</div>
		</div>
	);
}

function CompanionMessageRow({
	message,
	notes,
	paused,
}: {
	message: ChatMessage;
	notes: ReadonlyMap<string, string>;
	paused: boolean;
}) {
	if (message.role === "user") {
		return (
			<Message from="user">
				<MessageContent className="whitespace-pre-wrap">
					{userMessageText(message)}
				</MessageContent>
			</Message>
		);
	}
	return (
		<Message from="assistant">
			<MessageContent className="w-full">
				{message.status === "streaming" && message.parts.length === 0 ? (
					<Shimmer className="text-sm">Thinking…</Shimmer>
				) : (
					<TranscriptParts
						parts={message.parts}
						streaming={message.status === "streaming" && !paused}
						notes={notes}
					/>
				)}
				{message.model && (
					<p className="font-mono text-xs text-muted-foreground">
						{message.model}
					</p>
				)}
				{message.status === "stopped" && (
					<p className="text-xs text-muted-foreground">Stopped</p>
				)}
				{message.status === "error" && (
					<p className="text-xs text-destructive">Failed</p>
				)}
			</MessageContent>
		</Message>
	);
}
