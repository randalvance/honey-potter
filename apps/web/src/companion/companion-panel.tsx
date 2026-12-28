import type { ChatId } from "@honeypot/server/api";
import {
	Badge,
	Button,
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { CompanionActionHistory } from "@/companion/action-history";
import { CompanionThread } from "@/companion/companion-thread";
import { agentQueries, chatQueries } from "@/lib/queries";

export function CompanionPanel({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const companion = useQuery(agentQueries.companion());
	const chats = useQuery(chatQueries.list());
	const companionChats = (chats.data ?? []).filter(
		(chat) => chat.agent.kind === "companion",
	);
	const [selectedId, setSelectedId] = useState<ChatId | "new" | undefined>(
		undefined,
	);
	const [showHistory, setShowHistory] = useState(false);

	const activeChatId: ChatId | undefined =
		selectedId === "new"
			? undefined
			: selectedId !== undefined &&
					companionChats.some((chat) => chat.id === selectedId)
				? selectedId
				: companionChats[0]?.id;

	const companionName = companion.data?.agent?.name;

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				side="right"
				className="flex w-full flex-col gap-0 p-0 sm:max-w-xl"
			>
				<SheetHeader className="border-b px-4 py-3 pr-12">
					<div className="flex flex-wrap items-center gap-2">
						<SheetTitle>Companion</SheetTitle>
						{companionName && <Badge variant="outline">{companionName}</Badge>}
					</div>
					<SheetDescription>
						Inspect your projects, boards, tasks, factories, runs, and budget.
					</SheetDescription>
					<div className="mt-2 flex flex-wrap items-center gap-2">
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => {
								setSelectedId("new");
								setShowHistory(false);
							}}
						>
							New thread
						</Button>
						<Button
							type="button"
							variant={showHistory ? "secondary" : "ghost"}
							size="sm"
							aria-expanded={showHistory}
							onClick={() => setShowHistory((current) => !current)}
						>
							History ({companionChats.length})
						</Button>
						<Button asChild variant="ghost" size="sm" className="ml-auto">
							<Link
								to={activeChatId ? `/companion/${activeChatId}` : "/companion"}
								onClick={() => onOpenChange(false)}
							>
								Open page
							</Link>
						</Button>
					</div>
				</SheetHeader>
				{showHistory ? (
					<div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4">
						<section aria-label="Companion threads">
							<h3 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
								Threads
							</h3>
							{companionChats.length === 0 ? (
								<p className="text-sm text-muted-foreground">
									No companion threads yet.
								</p>
							) : (
								<ul
									aria-label="Companion threads"
									className="flex flex-col gap-1"
								>
									{companionChats.map((chat) => (
										<li key={chat.id}>
											<button
												type="button"
												onClick={() => {
													setSelectedId(chat.id);
													setShowHistory(false);
												}}
												aria-current={
													chat.id === activeChatId ? "true" : undefined
												}
												className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-muted/60 aria-[current=true]:bg-muted"
											>
												<span className="truncate font-medium">
													{chat.title}
												</span>
												{chat.status !== "idle" && (
													<Badge
														variant={
															chat.status === "failed"
																? "destructive"
																: "default"
														}
														className="shrink-0"
													>
														{chat.status === "waiting"
															? "Waiting"
															: chat.status === "running"
																? "Running"
																: "Failed"}
													</Badge>
												)}
											</button>
										</li>
									))}
								</ul>
							)}
						</section>
						<section aria-label="Action history">
							<h3 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
								Action history
							</h3>
							<CompanionActionHistory
								onSelectChat={(chatId) => {
									setSelectedId(chatId);
									setShowHistory(false);
								}}
							/>
						</section>
					</div>
				) : (
					<div className="flex min-h-0 flex-1 flex-col p-4">
						<CompanionThread
							chatId={activeChatId}
							compact
							onCreated={(id) => setSelectedId(id)}
							onMissing={() => setSelectedId("new")}
							onNavigate={() => onOpenChange(false)}
						/>
					</div>
				)}
			</SheetContent>
		</Sheet>
	);
}
