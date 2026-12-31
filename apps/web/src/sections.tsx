import type { RouteObject } from "react-router";
import { BoardPage } from "@/boards/board-page";
import { BoardsPage } from "@/boards/boards-page";
import { BotPage } from "@/bots/bot-page";
import { BotThreadNewPage, BotThreadPage } from "@/bots/bot-thread-page";
import { BotsIndex, BotsPage } from "@/bots/bots-page";
import { CompanionPage as CompanionSettingsPage } from "@/bots/companion-page";
import { ChatNew, ChatPage, ChatThread } from "@/chat/chat-page";
import { CompanionPage } from "@/companion/companion-page";
import { FactoryListPage } from "@/factory/factory-list-page";
import { FactoryPage } from "@/factory/factory-page";
import { InboxPage, PermissionHistoryPage } from "@/permissions/inbox-page";
import { PlaybooksPage } from "@/playbooks/playbooks-page";
import { ProjectPage } from "@/projects/project-page";
import { ProjectsPage } from "@/projects/projects-page";
import { RunDetail, RunsIndex, RunsPage } from "@/runs/runs-page";
import { SettingsPage } from "@/settings/settings-page";
import { WorkflowsPage } from "@/workflows/workflows-page";

export const sections = [
	{ path: "projects", label: "Projects" },
	{ path: "companion", label: "Companion" },
	{ path: "bots", label: "Bots" },
	{ path: "workflows", label: "Workflows" },
	{ path: "playbooks", label: "Playbooks" },
	{ path: "boards", label: "Boards" },
	{ path: "factory", label: "Factory" },
	{ path: "runs", label: "Runs" },
	{ path: "chat", label: "Chat" },
	{ path: "inbox", label: "Inbox" },
] as const;

type SectionPath = (typeof sections)[number]["path"];

const sectionPages: Partial<Record<SectionPath, RouteObject[]>> = {
	projects: [
		{ index: true, element: <ProjectsPage /> },
		{ path: ":projectId", element: <ProjectPage /> },
	],
	companion: [
		{ index: true, element: <CompanionPage /> },
		{ path: ":chatId", element: <CompanionPage /> },
	],
	bots: [
		{
			element: <BotsPage />,
			children: [
				{ index: true, element: <BotsIndex /> },
				{ path: "companion", element: <CompanionSettingsPage /> },
				{ path: "new", element: <BotPage /> },
				{ path: ":botId", element: <BotPage /> },
				{ path: ":botId/threads/new", element: <BotThreadNewPage /> },
				{ path: ":botId/threads/:threadId", element: <BotThreadPage /> },
			],
		},
	],
	workflows: [{ index: true, element: <WorkflowsPage /> }],
	playbooks: [{ index: true, element: <PlaybooksPage /> }],
	boards: [
		{ index: true, element: <BoardsPage /> },
		{ path: ":boardId", element: <BoardPage /> },
		{ path: ":boardId/tasks/:taskId", element: <BoardPage /> },
	],
	factory: [
		{ index: true, element: <FactoryListPage /> },
		{ path: ":factoryId", element: <FactoryPage /> },
		{ path: ":factoryId/tasks/:taskId", element: <FactoryPage /> },
		{ path: ":factoryId/settings", element: <FactoryPage settings /> },
		{ path: ":factoryId/overview", element: <FactoryPage overview /> },
		{ path: ":factoryId/floor", element: <FactoryPage floor /> },
	],
	runs: [
		{
			element: <RunsPage />,
			children: [
				{ index: true, element: <RunsIndex /> },
				{ path: ":runId", element: <RunDetail /> },
			],
		},
	],
	inbox: [
		{ index: true, element: <InboxPage /> },
		{ path: "history", element: <PermissionHistoryPage /> },
	],
	chat: [
		{
			element: <ChatPage />,
			children: [
				{ index: true, element: <ChatNew /> },
				{ path: ":chatId", element: <ChatThread /> },
			],
		},
	],
};

export const sectionRoutes: RouteObject[] = [
	...sections.map(({ path, label }) => ({
		path,
		children: sectionPages[path] ?? [
			{
				index: true,
				element: (
					<h1 className="font-heading text-2xl font-semibold">{label}</h1>
				),
			},
		],
	})),
	{
		path: "settings",
		children: [{ index: true, element: <SettingsPage /> }],
	},
];
