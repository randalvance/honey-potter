import type { Chat, ChatId, ChatStatus } from "@honeypot/server/api";
import { Badge, Button } from "@primepaw/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, NavLink, useNavigate, useParams } from "react-router";
import { CompanionActionHistory } from "@/companion/action-history";
import { CompanionThread } from "@/companion/companion-thread";
import { client, unwrap } from "@/lib/api";
import { agentQueries, chatKeys, chatQueries } from "@/lib/queries";
import { FormError } from "@/projects/form-error";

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

export function CompanionPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const activeChatId = useParams().chatId as ChatId | undefined;
	const companion = useQuery(agentQueries.companion());
	const chats = useQuery(chatQueries.list());
	const companionChats = (chats.data ?? []).filter(
		(chat) => chat.agent.kind === "companion",
	);

	const removeChat = useMutation({
		mutationFn: (id: ChatId) =>
			unwrap(client.api.chats[":chatId"].$delete({ param: { chatId: id } })),
		onSuccess: (_data, id) => {
			queryClient.removeQueries({ queryKey: chatKeys.detail(id) });
			void queryClient.invalidateQueries({ queryKey: chatKeys.list });
			if (activeChatId === id) {
				void navigate("/companion");
			}
		},
	});

	const companionName = companion.data?.agent?.name;
	const [sidebarTab, setSidebarTab] = useState<"threads" | "actions">(
		"threads",
	);

	return (
		<div className="flex h-[calc(100svh-6rem)] gap-6">
			<aside
				aria-label="Companion threads"
				className="flex w-80 shrink-0 flex-col gap-4 border-r pr-4"
			>
				<div className="flex items-center justify-between gap-2">
					<h1 className="font-heading text-2xl font-semibold">Companion</h1>
					<Button asChild size="sm">
						<Link to="/companion">New thread</Link>
					</Button>
				</div>
				<div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
					<div className="min-w-0">
						<p className="text-xs text-muted-foreground">Agent</p>
						<p className="truncate font-medium">
							{companionName ?? "Custom profile"}
						</p>
					</div>
					<Button asChild variant="outline" size="sm">
						<Link to="/agents/companion">Settings</Link>
					</Button>
				</div>
				<div className="flex gap-1 rounded-lg border bg-background p-0.5">
					<Button
						type="button"
						variant={sidebarTab === "threads" ? "secondary" : "ghost"}
						size="sm"
						className="flex-1"
						onClick={() => setSidebarTab("threads")}
					>
						Threads
					</Button>
					<Button
						type="button"
						variant={sidebarTab === "actions" ? "secondary" : "ghost"}
						size="sm"
						className="flex-1"
						onClick={() => setSidebarTab("actions")}
					>
						Action history
					</Button>
				</div>
				<FormError error={chats.error ?? removeChat.error} />
				<div className="min-h-0 flex-1 overflow-y-auto">
					{sidebarTab === "actions" ? (
						<CompanionActionHistory
							onSelectChat={(id) => void navigate(`/companion/${id}`)}
						/>
					) : (
						<>
							{companionChats.length === 0 && (
								<p className="text-sm text-muted-foreground">
									No companion history yet.
								</p>
							)}
							<ul
								aria-label="Companion history"
								className="flex flex-col gap-1"
							>
								{companionChats.map((chat) => (
									<CompanionHistoryItem
										key={chat.id}
										chat={chat}
										deleting={
											removeChat.isPending && removeChat.variables === chat.id
										}
										onDelete={() => removeChat.mutate(chat.id)}
									/>
								))}
							</ul>
						</>
					)}
				</div>
			</aside>
			<div className="flex min-w-0 flex-1 flex-col">
				<CompanionThread
					chatId={activeChatId}
					onCreated={(id) => void navigate(`/companion/${id}`)}
					onMissing={() => void navigate("/companion", { replace: true })}
				/>
			</div>
		</div>
	);
}

function CompanionHistoryItem({
	chat,
	deleting,
	onDelete,
}: {
	chat: Chat;
	deleting: boolean;
	onDelete: () => void;
}) {
	return (
		<li className="group flex items-start gap-1">
			<NavLink
				to={`/companion/${chat.id}`}
				className="flex min-w-0 flex-1 flex-col gap-1 rounded-md px-2.5 py-2 text-sm transition-colors hover:bg-muted/60 aria-[current=page]:bg-muted"
			>
				<span className="truncate font-medium">{chat.title}</span>
				{chat.status !== "idle" && (
					<span className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<Badge
							variant={statusVariant[chat.status]}
							className="h-4 px-1.5 text-[10px]"
						>
							{statusLabel[chat.status]}
						</Badge>
					</span>
				)}
			</NavLink>
			<Button
				type="button"
				variant="ghost"
				size="icon-sm"
				aria-label={`Delete ${chat.title}`}
				disabled={deleting}
				onClick={onDelete}
				className="mt-1 shrink-0 text-muted-foreground hover:text-destructive"
			>
				<span aria-hidden="true">×</span>
			</Button>
		</li>
	);
}
