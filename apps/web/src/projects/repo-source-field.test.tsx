import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openMock } = vi.hoisted(() => ({
	openMock: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
	open: openMock,
}));

import { type DesktopWindowLike, pickDesktopFolder } from "@/lib/desktop";
import {
	browseRepoFolder,
	RepoSourceField,
	type RepoSourceState,
	useRepoSource,
} from "@/projects/repo-source-field";

const desktopWindow: DesktopWindowLike = {
	location: { protocol: "tauri:" },
	__TAURI__: {
		core: {
			invoke: vi.fn(async () => null) as NonNullable<
				NonNullable<DesktopWindowLike["__TAURI__"]>["core"]
			>["invoke"],
		},
	},
};

function makeSource(overrides: Partial<RepoSourceState> = {}): RepoSourceState {
	return {
		text: "",
		setText: vi.fn(),
		canBrowse: false,
		browsing: false,
		browse: vi.fn(async () => {}),
		preview: { kind: "empty" },
		found: undefined,
		...overrides,
	};
}

function Harness() {
	const source = useRepoSource();
	return <RepoSourceField id="new-project-repo" source={source} />;
}

function renderWithWindow(win: DesktopWindowLike | undefined): string {
	const prev = (globalThis as { window?: unknown }).window;
	if (win === undefined) {
		delete (globalThis as { window?: unknown }).window;
	} else {
		(globalThis as { window?: unknown }).window = win;
	}
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={new QueryClient()}>
				<Harness />
			</QueryClientProvider>,
		);
	} finally {
		if (prev === undefined) {
			delete (globalThis as { window?: unknown }).window;
		} else {
			(globalThis as { window?: unknown }).window = prev;
		}
	}
}

function findBrowseButtonProps(
	node: ReactNode,
): Record<string, unknown> | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const match = findBrowseButtonProps(child);
			if (match) return match;
		}
		return undefined;
	}
	if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
	if (node.props.children === "Browse") {
		return node.props as Record<string, unknown>;
	}
	return findBrowseButtonProps(node.props.children);
}

afterEach(() => {
	openMock.mockReset();
});

describe("RepoSourceField browse button and form logic", () => {
	test("shows the Browse button only when running in desktop mode", () => {
		const browserHtml = renderWithWindow({ location: { protocol: "http:" } });
		expect(browserHtml).not.toContain(">Browse<");

		const desktopHtml = renderWithWindow(desktopWindow);
		expect(desktopHtml).toContain(">Browse<");
		expect(desktopHtml).toContain('type="button"');
	});

	test("wires the Browse button click handler and disables it while browsing", () => {
		const browse = vi.fn(async () => {});
		const source = makeSource({ canBrowse: true, browse });
		const element = RepoSourceField({ id: "new-project-repo", source });
		const buttonProps = findBrowseButtonProps(element);
		expect(buttonProps?.type).toBe("button");
		expect(buttonProps?.disabled).toBe(false);
		(buttonProps?.onClick as (() => void) | undefined)?.();
		expect(browse).toHaveBeenCalledTimes(1);

		const busyHtml = renderToStaticMarkup(
			<RepoSourceField
				id="new-project-repo"
				source={makeSource({ canBrowse: true, browsing: true })}
			/>,
		);
		expect(busyHtml).toContain("disabled");
	});

	test("fills the chosen absolute path when the desktop folder picker returns a folder", async () => {
		openMock.mockResolvedValueOnce("/Users/example/ledger-service");
		let fieldValue = "";

		const picked = await browseRepoFolder(
			() => pickDesktopFolder(desktopWindow),
			(next) => {
				fieldValue = next;
			},
		);

		expect(picked).toBe(true);
		expect(openMock).toHaveBeenCalledWith({
			directory: true,
			multiple: false,
		});
		expect(fieldValue).toBe("/Users/example/ledger-service");
	});

	test("leaves the field value unchanged when the picker is cancelled or fails", async () => {
		openMock.mockResolvedValueOnce(null);
		let fieldValue = "/Users/example/existing";
		const setText = vi.fn((next: string) => {
			fieldValue = next;
		});

		const cancelled = await browseRepoFolder(
			() => pickDesktopFolder(desktopWindow),
			setText,
		);
		expect(cancelled).toBe(false);
		expect(setText).not.toHaveBeenCalled();
		expect(fieldValue).toBe("/Users/example/existing");

		openMock.mockRejectedValueOnce(new Error("picker failed"));
		const failed = await browseRepoFolder(
			() => pickDesktopFolder(desktopWindow),
			setText,
		);
		expect(failed).toBe(false);
		expect(setText).not.toHaveBeenCalled();
		expect(fieldValue).toBe("/Users/example/existing");
	});
});
