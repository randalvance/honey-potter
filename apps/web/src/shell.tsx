import type { StreamStatus } from "@honeypot/server/events";
import { Badge, Button, Kbd, KbdGroup } from "@primepaw/ui";
import { useQuery } from "@tanstack/react-query";
import { SettingsIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { NavLink, Outlet } from "react-router";
import { CompanionPanel } from "@/companion/companion-panel";
import { DesktopAttachedNotice, DesktopShellBridge } from "@/desktop-bridge";
import { chatQueries, permissionQueries, questionQueries } from "@/lib/queries";
import { useStreamStatus } from "@/lib/server-events";
import { sections } from "@/sections";

const statusLabel: Record<StreamStatus, string> = {
	connecting: "Connecting",
	live: "Live",
	reconnecting: "Reconnecting",
};

export function Shell() {
	const status = useStreamStatus();
	const [panelOpen, setPanelOpen] = useState(false);
	const requestsQuery = useQuery(permissionQueries.waiting());
	const questionsQuery = useQuery(questionQueries.waiting());
	const requests = requestsQuery.data ?? [];
	const questions = questionsQuery.data ?? [];
	const chats = useQuery(chatQueries.list()).data ?? [];
	const waiting = requests.length + questions.length;
	const companionWaiting = chats.filter(
		(chat) => chat.agent.kind === "companion" && chat.status === "waiting",
	).length;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "k"
			) {
				event.preventDefault();
				setPanelOpen((open) => !open);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	return (
		<div className="flex min-h-svh">
			<aside
				aria-label="Navigation"
				className="flex w-56 flex-col gap-4 border-r p-3"
			>
				<div className="px-2.5 pt-1 font-heading font-semibold">Honeypot</div>
				<nav aria-label="Sections" className="flex flex-col gap-1">
					{sections.map(({ path, label }) => (
						<Button
							key={path}
							asChild
							variant="ghost"
							className="justify-start aria-[current=page]:bg-muted"
						>
							<NavLink to={path}>
								{label}
								{path === "inbox" && waiting > 0 && (
									<Badge
										className="ml-auto"
										aria-label={`${waiting} waiting for you`}
									>
										{waiting}
									</Badge>
								)}
								{path === "companion" && companionWaiting > 0 && (
									<Badge
										className="ml-auto"
										aria-label={`${companionWaiting} companion thread waiting for you`}
									>
										{companionWaiting}
									</Badge>
								)}
							</NavLink>
						</Button>
					))}
				</nav>
				<div className="mt-auto border-t pt-3">
					<Button
						asChild
						variant="ghost"
						className="w-full justify-start aria-[current=page]:bg-muted"
					>
						<NavLink to="settings">
							<SettingsIcon className="size-4" aria-hidden />
							Settings
						</NavLink>
					</Button>
				</div>
			</aside>
			<div className="flex min-w-0 flex-1 flex-col">
				<header className="flex h-12 items-center justify-end gap-3 border-b px-6">
					<Button
						type="button"
						variant="outline"
						size="sm"
						aria-expanded={panelOpen}
						onClick={() => setPanelOpen(true)}
						className="gap-2"
					>
						<span>Companion</span>
						{companionWaiting > 0 && (
							<Badge variant="default" className="h-4 px-1.5 text-[10px]">
								{companionWaiting}
							</Badge>
						)}
						<KbdGroup aria-hidden>
							<Kbd>⌘</Kbd>
							<Kbd>K</Kbd>
						</KbdGroup>
					</Button>
					<DesktopAttachedNotice />
					<Badge
						role="status"
						aria-label="Event stream"
						variant={status === "live" ? "default" : "secondary"}
					>
						{statusLabel[status]}
					</Badge>
				</header>
				<main className="flex-1 p-6">
					<Outlet />
				</main>
			</div>
			<CompanionPanel open={panelOpen} onOpenChange={setPanelOpen} />
			<DesktopShellBridge
				waitingCount={waiting}
				questions={questionsQuery.data}
				requests={requestsQuery.data}
			/>
		</div>
	);
}
