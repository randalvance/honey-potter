import { expect, type Page, test } from "@playwright/test";

import { THEME_STORAGE_KEY } from "../../../libs/ui/src/themes/registry.ts";

// What the Librarian does with what you write, and what you can do about it.
test.beforeEach(async ({ page }, testInfo) => {
	const theme = testInfo.project.metadata.theme as string;
	await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [
		THEME_STORAGE_KEY,
		theme,
	] as const);
});

const composer = (page: Page) =>
	page.getByRole("textbox", { name: "Message the Librarian" });

/** Sends a message and waits until the reply is complete. */
const say = async (page: Page, text: string) => {
	await composer(page).fill(text);
	await composer(page).press("Enter");
	await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0, {
		timeout: 15_000,
	});
};
const card = (page: Page) =>
	page.getByRole("log").locator('[data-slot="change-card"]').last();

test("a note changes its pages, shows what changed, and can be undone", async ({
	page,
}) => {
	await page.goto("/#/notes");
	await say(
		page,
		"Gift cards slip to March 14. Mina needs two more weeks for fraud review",
	);
	await expect(card(page)).toContainText("Filed in 3 pages");

	await card(page)
		.getByRole("link", { name: "What changed on Gift card launch" })
		.click();
	const diff = page.getByRole("region", {
		name: "Changes to Gift card launch",
	});
	await expect(diff).toContainText("February 28");
	await expect(diff).toContainText("March 14");

	await page.getByRole("link", { name: "View page" }).click();
	const article = page.getByRole("article", { name: "Gift card launch" });
	await expect(article).toContainText("March 14, moved from February 28");

	await card(page).getByRole("button", { name: /^Undo/ }).click();
	await expect(article).not.toContainText("March 14");
	await expect(card(page)).toContainText("Undone");

	// What you wrote outlives the undo.
	await page.getByRole("link", { name: /^Sources/ }).click();
	await expect(
		page.getByText(/^Gift cards slip to March 14/).last(),
	).toBeVisible();
});

test("a later change to the same page takes Undo off the earlier one", async ({
	page,
}) => {
	await page.goto("/#/notes");
	await say(page, "Theo is out next week");
	await say(page, "Theo prefers mornings");
	const cards = page.getByRole("log").locator('[data-slot="change-card"]');
	await expect(cards.nth(1)).toContainText("Changed again since");
	await cards.nth(2).getByRole("button", { name: /^Undo/ }).click();
	await expect(
		cards.nth(1).getByRole("button", { name: /^Undo/ }),
	).toBeVisible();
});

test("an answer links its pages and can be kept as one", async ({ page }) => {
	await page.goto("/#/notes");
	await say(page, "What do I know about checkout latency?");
	const log = page.getByRole("log");
	await expect(
		log.getByRole("link", { name: "Checkout latency" }).first(),
	).toBeVisible();
	await log.getByRole("button", { name: "Save as a page" }).click();
	await log
		.getByRole("link", { name: "What do I know about checkout latency?" })
		.click();
	await expect(
		page.getByRole("article", {
			name: "What do I know about checkout latency?",
		}),
	).toContainText("Checkout p95");
});

test("a question your notes don't cover says so", async ({ page }) => {
	await page.goto("/#/notes");
	await say(page, "Who won the 1998 chess olympiad?");
	await expect(
		page.getByText("Nothing in your notes covers that."),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Save as a page" }),
	).toHaveCount(0);
});

test("a check asks, and your pick changes the page that was wrong", async ({
	page,
}) => {
	await page.goto("/#/notes");
	await say(page, "Check my notes for problems");
	const finding = page.getByRole("article", {
		name: "How long do customers have to return an order?",
	});
	await finding.getByRole("button", { name: "14 days" }).click();
	await expect(finding).toContainText("You said 14 days");
	await page.goto("/#/notes/page/refund-policy");
	await expect(
		page.getByRole("article", { name: "Refund policy" }),
	).toContainText("within 14 days");
});

test("stopping a reply changes no pages and keeps what you wrote", async ({
	page,
}) => {
	await page.goto("/#/notes");
	await composer(page).fill("Mina is on leave in May");
	await composer(page).press("Enter");
	await page.getByRole("button", { name: "Stop" }).click();
	await expect(page.getByText("No pages changed.")).toBeVisible();
	// A whole other reply goes by, so the stopped one would have filed by now.
	await say(page, "What do I know about checkout latency?");
	await page.goto("/#/notes/page/mina-okafor");
	await expect(
		page.getByRole("article", { name: "Mina Okafor" }),
	).not.toContainText("leave in May");
	await page.getByRole("link", { name: /^Sources/ }).click();
	await expect(
		page.getByRole("link", { name: /Mina is on leave in May/ }),
	).toBeVisible();
});

test("a link to a page that doesn't exist starts it", async ({ page }) => {
	await page.goto("/#/notes/page/checkout-latency");
	await page.getByRole("button", { name: /^Rollback rehearsals/ }).click();
	await expect(composer(page)).toBeFocused();
	await expect(composer(page)).toHaveValue(
		"Start a page on Rollback rehearsals: ",
	);
	await composer(page).pressSequentially("first one is in April");
	await composer(page).press("Enter");
	await expect(card(page)).toContainText("Rollback rehearsals", {
		timeout: 15_000,
	});
	await expect(
		page
			.getByRole("article", { name: "Checkout latency" })
			.getByRole("link", { name: "Rollback rehearsals" }),
	).toBeVisible();
});

test("on a narrow screen, discussing a page uncovers the conversation", async ({
	page,
}) => {
	await page.setViewportSize({ width: 800, height: 800 });
	await page.goto("/#/notes/page/refund-policy");
	await page.getByRole("button", { name: "Discuss or change" }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(composer(page)).toBeFocused();
	await expect(page.getByText("About Refund policy")).toBeVisible();
	await say(page, "Sale items are final");
	await expect(card(page)).toContainText("Refund policy");
});
