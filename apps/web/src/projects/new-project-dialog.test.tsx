import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openMock } = vi.hoisted(() => ({
	openMock: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
	open: openMock,
}));

import { ApiRequestError } from "@/lib/api";
import { type DesktopWindowLike, pickDesktopFolder } from "@/lib/desktop";
import {
	extractProjectFormErrors,
	joinFolderPath,
	NewFolderFields,
	suggestFolderName,
} from "@/projects/new-project-dialog";
import { browseRepoFolder } from "@/projects/repo-source-field";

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

function findButtonProps(
	node: ReactNode,
	label: string,
): Record<string, unknown> | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const match = findButtonProps(child, label);
			if (match) return match;
		}
		return undefined;
	}
	if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
	if (node.props.children === label) {
		return node.props as Record<string, unknown>;
	}
	return findButtonProps(node.props.children, label);
}

afterEach(() => {
	openMock.mockReset();
});

describe("NewProjectDialog folder helpers", () => {
	test("suggestFolderName derives a clean editable folder name from the project name", () => {
		expect(suggestFolderName("Billing Service")).toBe("billing-service");
		expect(suggestFolderName("  Honey Potter 2  ")).toBe("honey-potter-2");
		expect(suggestFolderName("api_v2.service")).toBe("api_v2.service");
		expect(suggestFolderName("a/b\\c")).toBe("a-b-c");
		expect(suggestFolderName("...")).toBe("");
		expect(suggestFolderName("   ")).toBe("");
	});

	test("joinFolderPath computes the full resulting path without double slashes", () => {
		expect(joinFolderPath("/Users/dev/projects", "billing-service")).toBe(
			"/Users/dev/projects/billing-service",
		);
		expect(joinFolderPath("/Users/dev/projects/", "billing-service")).toBe(
			"/Users/dev/projects/billing-service",
		);
		expect(joinFolderPath("/", "billing-service")).toBe("/billing-service");
		expect(joinFolderPath("~/projects", "app")).toBe("~/projects/app");
		expect(joinFolderPath("", "app")).toBeNull();
		expect(joinFolderPath("/Users/dev", "   ")).toBeNull();
	});

	test("extractProjectFormErrors maps server issues to the matching fields and keeps form errors separate", () => {
		const multiField = new ApiRequestError(400, {
			code: "invalid_request",
			message: "invalid json",
			issues: [
				{ path: "name", message: "Project name is required." },
				{ path: "newFolder.parent", message: "Use an absolute folder path." },
				{
					path: "newFolder.name",
					message: "Folder name can't contain path separators.",
				},
			],
		});
		expect(extractProjectFormErrors(multiField)).toEqual({
			name: "Project name is required.",
			parent: "Use an absolute folder path.",
			folderName: "Folder name can't contain path separators.",
		});

		const conflict = new ApiRequestError(409, {
			code: "conflict",
			message: "/tmp/app already exists.",
			issues: [{ path: "newFolder.name", message: "/tmp/app already exists." }],
		});
		expect(extractProjectFormErrors(conflict)).toEqual({
			folderName: "/tmp/app already exists.",
		});

		const missingParent = new ApiRequestError(422, {
			code: "folder_unavailable",
			message: "There's no folder at /missing.",
			issues: [
				{ path: "newFolder.parent", message: "There's no folder at /missing." },
			],
		});
		expect(extractProjectFormErrors(missingParent)).toEqual({
			parent: "There's no folder at /missing.",
		});

		const missingGitIdentity = new ApiRequestError(422, {
			code: "folder_unavailable",
			message: "Git needs your name and email before creating a repository.",
		});
		expect(extractProjectFormErrors(missingGitIdentity)).toEqual({
			form: "Git needs your name and email before creating a repository.",
		});

		expect(extractProjectFormErrors(null)).toEqual({});
	});
});

describe("NewFolderFields", () => {
	const baseProps = {
		projectName: "Billing Service",
		parent: "/Users/example/projects",
		folderName: "billing-service",
		canBrowse: false,
		browsingParent: false,
		errors: {},
		onProjectNameChange: vi.fn(),
		onParentChange: vi.fn(),
		onFolderNameChange: vi.fn(),
		onBrowseParent: vi.fn(),
	};

	test("renders the full resulting path preview and hides Browse in browser mode", () => {
		const html = renderToStaticMarkup(<NewFolderFields {...baseProps} />);
		expect(html).not.toContain(">Browse<");
		expect(html).toContain("/Users/example/projects/billing-service");
		expect(html).toContain("main");
		expect(html).toContain('aria-label="New folder preview"');
	});

	test("hides the path preview until both parent and folder name are present", () => {
		const html = renderToStaticMarkup(
			<NewFolderFields {...baseProps} parent="" />,
		);
		expect(html).not.toContain('aria-label="New folder preview"');
	});

	test("shows the Browse button in desktop mode, wires its handler, and disables it while browsing", async () => {
		const onBrowseParent = vi.fn();
		const element = NewFolderFields({
			...baseProps,
			canBrowse: true,
			onBrowseParent,
		});
		const buttonProps = findButtonProps(element, "Browse");
		expect(buttonProps?.type).toBe("button");
		expect(buttonProps?.disabled).toBe(false);
		(buttonProps?.onClick as (() => void) | undefined)?.();
		expect(onBrowseParent).toHaveBeenCalledTimes(1);

		const busyHtml = renderToStaticMarkup(
			<NewFolderFields {...baseProps} canBrowse browsingParent />,
		);
		expect(busyHtml).toContain(">Browse<");
		expect(busyHtml).toContain("disabled");

		openMock.mockResolvedValueOnce("/Users/example/work");
		let parentValue = "";
		const picked = await browseRepoFolder(
			() => pickDesktopFolder(desktopWindow),
			(next) => {
				parentValue = next;
			},
		);
		expect(picked).toBe(true);
		expect(openMock).toHaveBeenCalledWith({
			directory: true,
			multiple: false,
		});
		expect(parentValue).toBe("/Users/example/work");
	});

	test("renders field errors next to their inputs and form errors at the bottom", () => {
		const html = renderToStaticMarkup(
			<NewFolderFields
				{...baseProps}
				errors={{
					name: "Project name is required.",
					parent: "There's no folder at /missing.",
					folderName: "Folder already exists.",
					form: "Git identity not configured.",
				}}
			/>,
		);
		expect(html).toContain("Project name is required.");
		expect(html).toContain("There&#x27;s no folder at /missing.");
		expect(html).toContain("Folder already exists.");
		expect(html).toContain("Git identity not configured.");
		expect(html).toContain('aria-invalid="true"');
	});
});
