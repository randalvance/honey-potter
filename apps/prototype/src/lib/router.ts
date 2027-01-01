import { useSyncExternalStore } from "react";

import { type InboxTab, inboxTabs } from "@/data/types";

/**
 * Tiny hash router — enough for a prototype with deep links and back/forward.
 *   #/                              home (new Triage thread)
 *   #/t/:id                         thread
 *   #/inbox[/:tab[/:id]]            inbox: tab is needs (default), updates or done
 *   #/notes                         notes: the conversation, with the list of pages
 *   #/notes/page/:id[/:changeId]    a page, or what one change did to it
 *   #/notes/source/:id              something you gave the Librarian
 *   #/notes/sources, /changes       the list of sources, and of changes
 *   #/factories[/:id[/:cardId]]     factory board, optionally pointing at a card
 *   #/settings                      settings → general (appearance)
 *   #/settings/workspaces[/:id]     workspace manager
 *   #/settings/workspaces/new       new workspace dialog
 *   #/settings/agents[/:id]         agent manager
 *   #/settings/skills[/:id]         skill manager
 *   #/settings/mcp[/:id]            MCP server manager
 */
export type NotesView =
	| { view: "pages" | "sources" | "changes" }
	| { view: "page"; id: string; changeId?: string }
	| { view: "source"; id: string };

export type Route =
	| { name: "home" }
	| { name: "thread"; id: string }
	| { name: "inbox"; tab: InboxTab; id?: string }
	| ({ name: "notes" } & NotesView)
	| { name: "factories"; id?: string; cardId?: string }
	| { name: "settings" }
	| { name: "workspaces"; id?: string }
	| { name: "agents"; id?: string }
	| { name: "skills"; id?: string }
	| { name: "mcp"; id?: string };

/** Routes that render inside Settings. */
export const settingsSections = [
	"workspaces",
	"agents",
	"skills",
	"mcp",
] as const;
export type SettingsSection = (typeof settingsSections)[number];

export const isSettingsRoute = (r: Route) =>
	r.name === "settings" ||
	(settingsSections as readonly string[]).includes(r.name);

export function parseRoute(hash: string): Route {
	const [, section, a, b, c] = hash.replace(/^#/, "").split("/");
	switch (section) {
		case "t":
			return a ? { name: "thread", id: a } : { name: "home" };
		case "inbox":
			return a !== undefined && (inboxTabs as readonly string[]).includes(a)
				? { name: "inbox", tab: a as InboxTab, id: b || undefined }
				: { name: "inbox", tab: "needs" };
		case "notes":
			if (a === "page" && b)
				return { name: "notes", view: a, id: b, changeId: c || undefined };
			if (a === "source" && b) return { name: "notes", view: a, id: b };
			return {
				name: "notes",
				view: a === "sources" || a === "changes" ? a : "pages",
			};
		case "factories":
			return {
				name: "factories",
				id: a || undefined,
				cardId: (a && b) || undefined,
			};
		case "settings":
			if (
				a !== undefined &&
				(settingsSections as readonly string[]).includes(a)
			)
				return { name: a as SettingsSection, id: b || undefined };
			return { name: "settings" };
		default:
			return { name: "home" };
	}
}

export function href(route: Route): string {
	switch (route.name) {
		case "home":
			return "#/";
		case "thread":
			return `#/t/${route.id}`;
		case "inbox":
			return route.id
				? `#/inbox/${route.tab}/${route.id}`
				: route.tab === "needs"
					? "#/inbox"
					: `#/inbox/${route.tab}`;
		case "notes":
			if (route.view === "pages") return "#/notes";
			if (route.view === "page")
				return `#/notes/page/${route.id}${route.changeId ? `/${route.changeId}` : ""}`;
			return route.view === "source"
				? `#/notes/source/${route.id}`
				: `#/notes/${route.view}`;
		case "factories":
			return `#/factories${route.id ? `/${route.id}${route.cardId ? `/${route.cardId}` : ""}` : ""}`;
		case "settings":
			return "#/settings";
		default:
			return `#/settings/${route.name}${route.id ? `/${route.id}` : ""}`;
	}
}

export function navigate(route: Route, { replace = false } = {}) {
	const next = href(route);
	if (replace) history.replaceState(null, "", next);
	else if (location.hash !== next) location.hash = next;
	if (replace) window.dispatchEvent(new HashChangeEvent("hashchange"));
}

const subscribe = (cb: () => void) => {
	window.addEventListener("hashchange", cb);
	return () => window.removeEventListener("hashchange", cb);
};

/** Last route outside Settings, so "Back to app" returns where you were. */
let lastAppHash = isSettingsRoute(parseRoute(location.hash))
	? "#/"
	: location.hash || "#/";
window.addEventListener("hashchange", () => {
	if (!isSettingsRoute(parseRoute(location.hash)))
		lastAppHash = location.hash || "#/";
});
export const getLastAppHash = () => lastAppHash;

export function useRoute(): Route {
	const hash = useSyncExternalStore(subscribe, () => location.hash);
	return parseRoute(hash);
}
