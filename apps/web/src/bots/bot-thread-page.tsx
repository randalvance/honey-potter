import type {
	BotId,
	Chat,
	ChatId,
	ChatMessage,
	ChatStatus,
	PermissionRequest,
	Question,
} from "@honey-potter/server/api";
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
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { BotAvatar } from "@/components/bot-avatar";
import { TranscriptParts } from "@/components/transcript-parts";
import { ApiRequestError, client, unwrap } from "@/lib/api";
import {
	botQueries,
	chatKeys,
	chatQueries,
	permissionQueries,
	projectQueries,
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

function messageText(message: ChatMessage): string {
	return message.parts
		.filter((part) => part.kind === "text")
		.map((part) => part.text)
		.join("\n");
}

function isWorkerReportMessage(text: string): boolean {
	return text.startsWith('Worker chat "');
}

export function BotThreadNewPage() {
	const botId = useParams().botId as BotId | undefined;
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const bot = useQuery({
		...botQueries.bots.detail(botId as BotId),
		enabled: Boolean(botId),
	});
	const projects = useQuery(projectQueries.list());

	const createThread = useMutation({
		mutationFn: async (message: string) =>
			await unwrap(
				client.api.chats.$post({
					json: {
						kind: "thread",
						bot: { kind: "bot", botId: botId as BotId },
						message,
					},
				}),
			),
		onSuccess: (detail) => {
			queryClient.setQueryData(chatKeys.detail(detail.chat.id), detail);
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
			void navigate(`/bots/${botId}/threads/${detail.chat.id}`);
		},
	});

	if (!botId) return <Navigate to="/bots" replace />;
	if (bot.error instanceof ApiRequestError && bot.error.status === 404) {
		return <Navigate to="/bots" replace />;
	}
	if (bot.error) return <FormError error={bot.error} />;
	if (!bot.data) return <p className="text-muted-foreground">Loading…</p>;

	const homeProject = bot.data.homeProjectId
		? projects.data?.find((p) => p.id === bot.data.homeProjectId)
		: undefined;

	return (
		<div className="flex h-[calc(100svh-6rem)] min-h-0 flex-col gap-4">
			<header className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
				<div className="flex min-w-0 items-center gap-3">
					<span aria-hidden="true" className="inline-flex shrink-0">
						<BotAvatar
							name={bot.data.name}
							avatarUrl={bot.data.avatarUrl}
							size="md"
						/>
					</span>
					<div className="min-w-0">
						<h2 className="truncate font-heading text-lg font-semibold">
							New thread with {bot.data.name}
						</h2>
						<p className="text-xs text-muted-foreground">
							{homeProject
								? `Home project: ${homeProject.name}`
								: "App-wide bot"}
						</p>
					</div>
				</div>
				<Button asChild variant="outline" size="sm">
					<Link to={`/bots/${bot.data.id}`}>Bot profile</Link>
				</Button>
			</header>
			<div className="min-h-0 flex-1">
				<ConversationEmptyState
					title={`Start a thread with ${bot.data.name}`}
					description="Threads use this bot's soul, prompt, and memory. The bot can start worker chats in your projects and always takes new messages right away."
				/>
			</div>
			<div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
				<FormError error={createThread.error} />
				<PromptInputProvider>
					<PromptInput
						onSubmit={async ({ text }) => {
							const message = text.trim();
							if (!message || createThread.isPending) return;
							await createThread.mutateAsync(message);
						}}
					>
						<PromptInputBody>
							<PromptInputTextarea
								aria-label={`Message ${bot.data.name}`}
								placeholder={`Message ${bot.data.name}…`}
							/>
						</PromptInputBody>
						<PromptInputFooter>
							<PromptInputTools />
							<PromptInputSubmit
								status={createThread.isPending ? "submitted" : "ready"}
								disabled={createThread.isPending}
							/>
						</PromptInputFooter>
					</PromptInput>
				</PromptInputProvider>
			</div>
		</div>
	);
}

export function BotThreadPage() {
	const params = useParams();
	const botId = params.botId as BotId | undefined;
	const threadId = params.threadId as ChatId | undefined;
	if (!botId || !threadId) return <Navigate to="/bots" replace />;
	return <BotThreadView key={threadId} botId={botId} threadId={threadId} />;
}

function BotThreadView({
	botId,
	threadId,
}: {
	botId: BotId;
	threadId: ChatId;
}) {
	const queryClient = useQueryClient();
	const detail = useQuery(chatQueries.detail(threadId));
	const projects = useQuery(projectQueries.list());
	const requests = useQuery(permissionQueries.ofChat(threadId));
	const questions = useQuery(questionQueries.ofChat(threadId));
	const { notice, onConflict } = useConflictNotice();
	const decisions = useQuery(
		permissionQueries.decisions({ chatId: threadId, limit: 200 }),
	);

	const sendMessage = useMutation({
		mutationFn: async (message: string) =>
			await unwrap(
				client.api.chats[":chatId"].messages.$post({
					param: { chatId: threadId },
					json: { message },
				}),
			),
		onSuccess: (updated) => {
			queryClient.setQueryData(chatKeys.detail(threadId), updated);
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
		},
	});

	const stopTurn = useMutation({
		mutationFn: async () =>
			await unwrap(
				client.api.chats[":chatId"].stop.$post({
					param: { chatId: threadId },
				}),
			),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: chatKeys.detail(threadId),
			});
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
		},
	});

	if (detail.error instanceof ApiRequestError && detail.error.status === 404) {
		return <Navigate to={`/bots/${botId}`} replace />;
	}
	if (detail.error) return <FormError error={detail.error} />;
	if (!detail.data) return <p className="text-muted-foreground">Loading…</p>;

	const { chat, messages, workers } = detail.data;
	if (chat.kind !== "thread") {
		return <Navigate to={`/chat/${chat.id}`} replace />;
	}
	const botName = chat.bot.kind === "bot" ? chat.bot.name : "Bot";
	const botAvatarUrl = chat.bot.kind === "bot" ? chat.bot.avatarUrl : undefined;
	const isWaiting = chat.status === "waiting";
	const isRunning = chat.status === "running" || isWaiting;
	const waiting = (requests.data as PermissionRequest[] | undefined)?.find(
		(request) => request.state.kind === "waiting",
	);
	const question = (questions.data as Question[] | undefined)?.find(
		(entry) => entry.state.kind === "waiting",
	);
	const notes = decisionNotes(decisions.data ?? []);
	const projectNameById = new Map(
		(projects.data ?? []).map((p) => [p.id, p.name]),
	);

	return (
		<div className="flex h-[calc(100svh-6rem)] min-h-0 flex-col gap-4">
			<header className="flex flex-col gap-2 border-b pb-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-3">
						<span aria-hidden="true" className="inline-flex shrink-0">
							<BotAvatar
								name={botName}
								avatarUrl={botAvatarUrl}
								size="md"
								active={isRunning}
							/>
						</span>
						<div className="min-w-0">
							<h2 className="truncate font-heading text-lg font-semibold">
								{chat.title}
							</h2>
							<div className="flex items-center gap-2 text-xs text-muted-foreground">
								<Link
									to={`/bots/${botId}`}
									className="text-link hover:underline"
								>
									{botName}
								</Link>
								<span>·</span>
								<span>Thread</span>
							</div>
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<Badge variant={statusVariant[chat.status]}>
							{statusLabel[chat.status]}
						</Badge>
						{isRunning && (
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={stopTurn.isPending}
								onClick={() => stopTurn.mutate()}
							>
								Stop
							</Button>
						)}
						<Button asChild variant="outline" size="sm">
							<Link to={`/bots/${botId}/threads/new`}>New thread</Link>
						</Button>
					</div>
				</div>
				{chat.error && (
					<p role="alert" className="text-sm text-destructive">
						{chat.error}
					</p>
				)}
				{workers.length > 0 && (
					<section
						aria-label="Worker chats"
						className="flex flex-wrap items-center gap-2 pt-1"
					>
						<span className="text-xs font-medium text-muted-foreground">
							Workers:
						</span>
						{workers.map((worker) => (
							<WorkerChip
								key={worker.id}
								worker={worker}
								projectName={
									worker.projectId
										? projectNameById.get(worker.projectId)
										: undefined
								}
							/>
						))}
					</section>
				)}
			</header>
			<Conversation className="min-h-0 flex-1">
				<ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-2 py-4">
					{messages.map((message) => (
						<ThreadMessageRow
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
			<div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
				{notice}
				<FormError error={sendMessage.error ?? stopTurn.error} />
				<PromptInputProvider>
					<PromptInput
						onSubmit={async ({ text }) => {
							if (sendMessage.isPending) return;
							const message = text.trim();
							if (!message) return;
							await sendMessage.mutateAsync(message);
						}}
					>
						<PromptInputBody>
							<PromptInputTextarea
								aria-label={`Message ${botName}`}
								placeholder={
									isRunning
										? `Send ${botName} a new message right away…`
										: `Message ${botName}…`
								}
							/>
						</PromptInputBody>
						<PromptInputFooter>
							<PromptInputTools />
							<PromptInputSubmit
								status={sendMessage.isPending ? "submitted" : "ready"}
								disabled={sendMessage.isPending}
							/>
						</PromptInputFooter>
					</PromptInput>
				</PromptInputProvider>
			</div>
		</div>
	);
}

function WorkerChip({
	worker,
	projectName,
}: {
	worker: Chat;
	projectName?: string;
}) {
	return (
		<Link
			to={`/chat/${worker.id}`}
			className="inline-flex max-w-xs items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1 text-xs transition-colors hover:bg-muted"
		>
			{projectName && (
				<span className="shrink-0 font-medium text-muted-foreground">
					{projectName}
				</span>
			)}
			<span className="truncate">{worker.title}</span>
			<Badge
				variant={statusVariant[worker.status]}
				className="h-4 shrink-0 px-1.5 text-[10px]"
			>
				{statusLabel[worker.status]}
			</Badge>
		</Link>
	);
}

function ThreadMessageRow({
	message,
	notes,
	paused,
}: {
	message: ChatMessage;
	notes: ReadonlyMap<string, string>;
	paused: boolean;
}) {
	if (message.role === "user") {
		const text = messageText(message);
		if (isWorkerReportMessage(text)) {
			return (
				<div
					role="note"
					aria-label="Worker chat report"
					className="rounded-lg border bg-muted/40 px-3.5 py-2.5 text-sm"
				>
					<p className="mb-1 text-xs font-medium text-muted-foreground">
						Worker report
					</p>
					<div className="whitespace-pre-wrap">{text}</div>
				</div>
			);
		}
		return (
			<Message from="user">
				<MessageContent className="whitespace-pre-wrap">{text}</MessageContent>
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
