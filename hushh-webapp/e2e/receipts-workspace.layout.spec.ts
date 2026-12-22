import { expect, test, type Page } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

// A mailbox of saved receipts only. No payment service exists in this release: every call to one is recorded and
// must never happen, and the screens must load without it.
let script: string;
let css: string;
let disposeFixture: (() => void) | undefined;

test.beforeAll(async () => {
  const fixture = await buildMailWorkspaceFixture(false, {
    module: true,
    aliases: { "@/lib/services/private-agent-specialist-chat": "e2e/fixtures/receipt-workspace-hosting.ts" },
  });
  script = fixture.script;
  css = fixture.css;
  disposeFixture = fixture.dispose;
});
test.afterAll(() => disposeFixture?.());

async function openReceipts(
  page: Page,
  width: number,
  options: {
    rise?: boolean;
    notice?: boolean;
    theme?: "light" | "dark";
    stress?: "receipts-ref" | "overflow-chaos" | "resolver-chaos";
    autoEnrich?: boolean;
  } = {},
) {
  const theme = options.theme ?? "light";
  const stress = options.stress ?? "receipts-ref";
  await page.setViewportSize({ width, height: width < 500 ? 852 : 1000 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  await page.clock.setFixedTime(new Date("2026-12-10T10:00:00"));
  // This bundled fixture runs without the Next.js public directory or image optimizer.
  await page.route(/\/(?:_next\/image.*|brand\/)hushh-mark\.png/, route =>
    route.fulfill({ path: "public/brand/hushh-mark.png", contentType: "image/png" }));
  await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/mail-workspace", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="${theme}" data-workspace="receipts" data-stress="${stress}"${options.rise ? ' data-rise="1"' : ""}${options.notice ? ' data-notice="1"' : ""}${options.autoEnrich ? ' data-auto-enrich="1"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  await awaitProductFont(page);
  await expect(page.getByRole("tablist", { name: "Receipts view" })).toBeVisible();
}

const paymentCalls: string[] = [];
test.beforeEach(({ page }) => {
  paymentCalls.length = 0;
  page.on("request", (request) => { if (/\/receipts\/payments|\/api\/one\/mail\/receipts/.test(request.url())) paymentCalls.push(request.url()); });
});
test.afterEach(() => expect(paymentCalls).toEqual([]));

async function showRecurring(page: Page) {
  await page.getByRole("tab", { name: "Recurring" }).click();
  await expect(page.getByRole("heading", { name: "Choose your bills" })).toBeVisible();
}

/** The bottom bar must never cover the last thing on the screen once it is scrolled into view. */
async function expectLastRowClearsBottomBar(page: Page, rowTestId: string) {
  const last = page.getByTestId(rowTestId).last();
  await last.scrollIntoViewIfNeeded();
  await page.evaluate(() => { const root = document.querySelector('[data-app-scroll-root="true"]')!; root.scrollTop = root.scrollHeight; });
  const row = (await last.boundingBox())!;
  const bar = (await page.locator("nav[data-app-bottom-nav]").first().boundingBox())!;
  expect(row.y + row.height).toBeLessThanOrEqual(bar.y + 1);
}

for (const width of [375, 393, 1024, 1440]) {
  test(`All receipts matches the reference structure at ${width}px`, async ({ page }, testInfo) => {
    await openReceipts(page, width);
    const workspaceTabs = page.getByRole("tablist", { name: "Gmail workspace" });
    await expect(workspaceTabs.getByRole("tab")).toHaveText(["Overview", "Follow-ups", "Receipts"]);
    await expect(workspaceTabs.getByRole("tab", { name: "Receipts" })).toHaveAttribute("aria-selected", "true");
    const header = page.getByTestId("receipts-header");
    await expect(header.getByRole("heading", { name: "Receipts", level: 2 })).toHaveClass(/\bsr-only\b/);
    const tabs = header.getByRole("tablist", { name: "Receipts view" });
    await expect(tabs.getByRole("tab")).toHaveText(["All receipts", "Recurring", "History"]);
    await expect(tabs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const all = tabs.getByRole("tab", { name: "All receipts" });
    await expect(all).toHaveAttribute("aria-selected", "true");
    await expect(all).toHaveCSS("border-bottom-width", "2px");
    await expect(all).toHaveCSS("border-bottom-color", await all.evaluate(element => getComputedStyle(element).color));
    await expect(header.getByRole("button", { name: "Activity", exact: true })).toHaveCount(0);
    const main = (await workspaceTabs.boundingBox())!;
    const row = (await header.boundingBox())!;
    const links = (await tabs.boundingBox())!;

    expect(links.y).toBeGreaterThanOrEqual(main.y + main.height);
    await expect(page.getByRole("button", { name: /^(?:sync(?:ing)? receipts|sync unavailable)/i })).toHaveCount(0);
    const hero = header.locator('[data-mail-hero="receipts"]');
    await expect(hero.getByRole("heading")).toContainText("₹24,899 spent");
    await expect(hero).toContainText("December 2026");
    await expect(hero.getByRole("heading")).toHaveCSS("font-size", "16px");
    await expect(hero.getByRole("button", { name: "Breakdown" })).toHaveCSS("font-size", "12px");
    const banner = (await hero.boundingBox())!;
    expect(banner.y - (main.y + main.height)).toBeLessThan(64);
    expect(links.y - (banner.y + banner.height)).toBeLessThan(32);
    expect(links.y).toBeGreaterThanOrEqual(banner.y + banner.height);
    const hitBoxes = await header.locator("button:visible").evaluateAll((elements) =>
      elements.map((element) => [element.getAttribute("role"), element.getBoundingClientRect().height] as const),
    );
    for (const [role, height] of hitBoxes) expect(height, role ?? "Receipt header control").toBeGreaterThanOrEqual(44);
    expect(Math.abs(links.x - row.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(links.width - row.width)).toBeLessThanOrEqual(1);
    for (const tab of await tabs.getByRole("tab").all()) {
      expect(Math.abs((await tab.boundingBox())!.width - row.width / 3)).toBeLessThanOrEqual(1);
    }
    await expect(page.getByTestId("receipt-category-filter")).toHaveCount(0);
    await expect(page.locator("select")).toHaveCount(0);
    const card = page.getByTestId("insight-card");
    await expect(card).toContainText("From One");
    await expect.poll(() => card.locator("[data-hushh-mark] img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await expect(card.getByRole("heading")).toHaveCSS("font-size", "14px");
    await expect(card.getByTestId("insight-card-body").locator("p")).toHaveCSS("font-size", "12px");
    await expect(card).toContainText("You pay for 5 subscription plans");
    await expect(card).toContainText("₹1,395 a month");
    await expect(card.getByRole("button", { name: "Review plans" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Review plans" })).toHaveCSS("border-radius", "9999px");
    await expect(page.getByRole("button", { name: /See all/ })).toBeVisible();
    await expect(page.getByPlaceholder("Search receipts")).toBeVisible();
    await expect(page.getByTestId("receipt-date-filter")).toHaveText("All dates");
    await page.getByTestId("receipt-type-filter").click();
    const types = page.getByRole("listbox");
    await expect(types.getByRole("option", { name: "All types", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(types.getByRole("option", { name: "Due", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    const december = page.getByTestId("receipt-month-group").first();
    await expect(december.getByRole("heading", { name: "December 2026" })).toBeVisible();
    await expect(december.getByTestId("receipt-month-summary")).toContainText("2 payments");
    await expect(december.getByTestId("receipt-month-summary")).toContainText("₹24,899");
    const rows = december.getByTestId("receipt-row");
    await expect(rows.nth(0)).toContainText("Orbit Mobile");
    await expect(rows.nth(0)).toContainText("Recurring payment");
    await expect(rows.nth(1)).toContainText("Maple Homes");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`all-receipts-${width}.png`), animations: "disabled" });
  });

  test(`Recurring shows detected bills with reason, date and amount at ${width}px`, async ({ page }, testInfo) => {
    await openReceipts(page, width);
    await showRecurring(page);
    await expect(page.getByRole("tab", { name: "History" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Add bill/ })).toBeVisible();
    await expect(page.getByTestId("recurring-view")).toContainText("It doesn’t pay bills.");
    await expect(page.getByText(/Step \d of/)).toHaveCount(0);
    await expect(page.getByTestId("bill-count")).toContainText("recurring payments");
    const rows = page.getByTestId("bill-row");
    const electricity = rows.filter({ hasText: "Electricity bill" });
    await expect(electricity).toContainText("Monthly · 26 Dec");
    await expect(electricity).toContainText("Last");
    await expect(electricity).toContainText("₹1,780");
    await expect(electricity).toContainText("est.");
    await expect(rows.filter({ hasText: "Maple Homes" })).toContainText("₹24,000");
    await expect(rows.filter({ hasText: "Wi-Fi" })).toContainText("Monthly · 30 Dec");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`recurring-${width}.png`), animations: "disabled" });
  });
}

test("Track, skip, change date and stop a bill; each choice survives a reload and is kept in History", async ({ page }, testInfo) => {
  await openReceipts(page, 393);
  await showRecurring(page);
  const wifi = () => page.getByTestId("bill-row").filter({ hasText: "Wi-Fi" });
  await wifi().getByRole("checkbox", { name: "Select Wi-Fi" }).check();
  await expect(page.getByTestId("bill-selection-bar")).toContainText("1 bill selected");
  await page.getByRole("button", { name: "Track selected bills" }).click();
  await expect(wifi()).toHaveAttribute("data-bill-status", "tracking");

  await wifi().getByTestId("bill-menu").click();
  await page.getByRole("menuitem", { name: "Skip this one" }).click();
  await expect(page.getByTestId("recurring-notice")).toContainText("Skipped Wi-Fi on 30 Dec. Next is 30 Jan.");
  await expect(wifi()).toContainText("30 Jan");

  await wifi().getByTestId("bill-menu").click();
  await page.getByRole("menuitem", { name: "Change date" }).click();
  await page.getByLabel("Next bill date").fill("2027-02-03");
  await page.getByRole("button", { name: "Save date" }).click();
  await expect(wifi()).toContainText("3 Feb");
  await expect(wifi()).not.toContainText("est.");

  await page.reload();
  await awaitProductFont(page);
  await showRecurring(page);
  await expect(wifi()).toHaveAttribute("data-bill-status", "tracking");
  await expect(wifi()).toContainText("3 Feb");

  await page.getByRole("tab", { name: "History" }).click();
  const history = page.getByTestId("history-sheet");
  await expect(history).toContainText("You moved Wi-Fi from 30 Jan to 3 Feb");
  await expect(history).toContainText("You skipped Wi-Fi on 30 Dec");
  await expect(history).toContainText("You started tracking Wi-Fi");
  await page.screenshot({ path: testInfo.outputPath("history-393.png") });
  await showRecurring(page);

  await wifi().getByTestId("bill-menu").click();
  await page.getByRole("menuitem", { name: "Stop tracking" }).click();
  await page.getByRole("button", { name: "Stop tracking" }).click();
  await expect(page.getByTestId("bill-row").filter({ hasText: "Wi-Fi" })).toHaveCount(0);
  await page.reload();
  await awaitProductFont(page);
  await showRecurring(page);
  await expect(page.getByText(/Stopped \(1\)/)).toBeVisible();
});

test("Add bill tracks a manual bill that is still there after a reload", async ({ page }, testInfo) => {
  await openReceipts(page, 393);
  await showRecurring(page);
  await page.getByRole("button", { name: /Add bill/ }).click();
  const sheet = page.getByTestId("add-bill-sheet");
  await sheet.getByLabel("Bill name").fill("Water bill");
  await sheet.getByRole("radio", { name: "Varies" }).click();
  await page.screenshot({ path: testInfo.outputPath("add-bill-393.png") });
  await page.getByRole("button", { name: "Add bill" }).last().click();
  await expect(page.getByTestId("bill-row").filter({ hasText: "Water bill" })).toHaveAttribute("data-bill-status", "tracking");
  await page.reload();
  await awaitProductFont(page);
  await showRecurring(page);
  await expect(page.getByTestId("bill-row").filter({ hasText: "Water bill" })).toHaveAttribute("data-bill-status", "tracking");
});

test("A bill more than 20% above usual is shown with its comparison and evidence", async ({ page }, testInfo) => {
  await openReceipts(page, 393, { rise: true });
  const card = page.getByTestId("insight-card");
  await expect(card).toContainText("Electricity bill went up 32.7%");
  await expect(card).toContainText("Electricity bill is ₹1,950, up 32.7% from your usual ₹1,470.");
  await card.getByRole("button", { name: "Review bill" }).click();
  const review = page.getByTestId("insight-review");
  await expect(review).toContainText("Usual (middle of the last 3 paid)");
  await expect(review.getByRole("button")).toHaveCount(4);
  await page.screenshot({ path: testInfo.outputPath("price-rise-393.png") });
  await review.getByRole("button").first().click();
  await expect(page.getByTestId("receipt-detail")).toBeVisible();
  await page.keyboard.press("Escape");
  await showRecurring(page);
  await expect(page.getByTestId("bill-row").filter({ hasText: "Electricity bill" }).getByTestId("row-price-rise")).toContainText("Up 32.7% from usual");
});

test("Review plans records keep or cancel; a cancellation stays pending, and Not an issue is remembered", async ({ page }, testInfo) => {
  await openReceipts(page, 393);
  await page.getByRole("button", { name: /See all/ }).click();
  await expect(page.getByTestId("insights-list")).toContainText("You pay for 5 subscription plans");
  await page.getByTestId("insights-list").getByRole("button", { name: /subscription plans/ }).click();
  const review = page.getByTestId("insight-review");
  await expect(review.getByTestId("insight-plan")).toHaveCount(5);
  await review.getByRole("radio", { name: "cancel" }).first().click();
  await page.getByRole("button", { name: "Save choices" }).click();
  await expect(review).toContainText("Marked to cancel · waiting for the provider to confirm");
  await page.screenshot({ path: testInfo.outputPath("review-plans-393.png") });
  await page.reload();
  await awaitProductFont(page);
  await expect(page.getByTestId("insight-card")).toBeVisible();
  await page.getByRole("button", { name: "Review plans" }).click();
  await expect(page.getByTestId("insight-review")).toContainText("Marked to cancel · waiting for the provider to confirm");
  await expect(page.getByTestId("insight-review")).not.toContainText("confirmed the cancellation");
  await page.getByRole("button", { name: /View receipt/ }).first().click();
  await expect(page.getByTestId("receipt-detail")).toBeVisible();
});

test("Recurring and History remain separate from Receipt Activity", async ({ page }) => {
  await openReceipts(page, 393);
  await showRecurring(page);
  await page.getByRole("tab", { name: "History" }).click();
  await expect(page.getByTestId("history-sheet")).toBeVisible();
  await page.getByRole("tab", { name: "All receipts" }).click();
  await expect(page.getByTestId("history-sheet")).toBeHidden();
  await page.getByRole("tab", { name: "History" }).click();
  await page.getByRole("button", { name: /Activity/ }).click();
  await expect(page.getByTestId("activity-sheet")).toBeVisible();
});

test("Manage mailboxes offers Disconnect from all three Mail tabs", async ({ page }) => {
  await openReceipts(page, 375);
  const workspaceTabs = page.getByRole("tablist", { name: "Gmail workspace" });
  for (const name of ["Receipts", "Overview", "Follow-ups"]) {
    await workspaceTabs.getByRole("tab", { name, exact: true }).click();
    await expect(workspaceTabs.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: /^(?:sync(?:ing)? receipts|sync unavailable)/i })).toHaveCount(0);
    await page.getByRole("button", { name: "Manage mailboxes" }).click();
    const dialog = page.getByRole("dialog", { name: "Mailboxes" });
    const disconnect = dialog.getByRole("button", { name: /^Disconnect .+@/ });
    await expect(disconnect).toBeEnabled();
    await disconnect.click();
    const confirmation = page.getByRole("alertdialog", { name: /^Disconnect .+@/ });
    await expect(confirmation).toHaveAttribute("data-testid", "mail-disconnect-confirm");
    await confirmation.getByRole("button", { name: "Keep connected" }).click();
    await expect(confirmation).toBeHidden();
    await expect(disconnect).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

test("Search and filters work, and the last rows stay above the bottom bar", async ({ page }) => {
  await openReceipts(page, 393);
  await page.getByPlaceholder("Search receipts").fill("maple");
  await expect(page.getByTestId("receipt-row")).toHaveCount(4);
  await page.getByPlaceholder("Search receipts").fill("");
  const type = page.getByTestId("receipt-type-filter");
  const date = page.getByTestId("receipt-date-filter");
  const options = page.getByRole("listbox");
  await type.click();
  await options.getByRole("option", { name: "Recurring", exact: true }).click();
  await expect(page.getByTestId("receipt-row").first()).toBeVisible();
  await date.click();
  await options.getByRole("option", { name: "Last 30 days", exact: true }).click();
  // Closing the filter restores focus and scrolls its trigger into view.
  await expect(options).toBeHidden();
  await expect(date).toBeFocused();
  await expect(page.getByTestId("receipt-row")).toHaveCount(6);
  await expectLastRowClearsBottomBar(page, "receipt-row");
  await type.click();
  await options.getByRole("option", { name: "All types", exact: true }).click();
  await date.click();
  await options.getByRole("option", { name: "All dates", exact: true }).click();
  await showRecurring(page);
  await expectLastRowClearsBottomBar(page, "bill-row");
});

test("A long merchant name wraps without pushing the amount off screen", async ({ page }) => {
  await openReceipts(page, 393);
  const rows = page.getByTestId("receipt-row");
  const box = (await rows.first().boundingBox())!;
  const amount = (await rows.first().locator("span.tabular-nums").first().boundingBox())!;
  expect(amount.x + amount.width).toBeLessThanOrEqual(box.x + box.width);
});


// ---- One noticed, from the mailbox check ---------------------------------------------------------------
// MODEL STAND-IN: the backend answer below is scripted. It proves how the real Receipts component shows an
// answer, opens its sources, remembers a choice and checks again only when the evidence changes. The real
// model is exercised separately (see consent-protocol/tests/live).
const sealed = (seed: string) => `grs1_${seed}`.padEnd(48, "x");
const PLAN_NAMES = ["Alpha TV", "Beta Stream", "Gamma Play", "Delta Sports", "Epsilon Kids"];
const PLAN_MINOR = [29900, 39900, 19900, 24900, 24900];
const noticeAnswer = (over: Record<string, unknown> = {}) => ({
  account_key: "synthetic-account", generated_at: "2026-12-10T10:00:00+00:00", model: "stand-in", coverage: { providers: 5, messages: 22 },
  findings: [
    {
      id: "nf_plans_0001", kind: "plan_review", headline: "You pay for 5 TV and streaming plans", reason: "₹1,395 a month. Do you still use them all?", strength: "question",
      provider: null, action: { id: "review_plans", label: "Review plans" }, evidence: [],
      plans: PLAN_NAMES.map((name, index) => ({ label: name, domain: `${name.toLowerCase().replace(/[^a-z]/g, "")}.example`, category: "streaming", period: "monthly", amount_minor: PLAN_MINOR[index], currency: "INR", evidence_id: `ev_plan_${index}0000000`, open_key: sealed(`plan${index}`), paid_on: "2026-11-04" })),
      facts: { count: 5, currency: "INR", monthly_total_minor: 139500, category: "streaming" }, attribution: null, score: 60, generated_at: "2026-12-10T10:00:00+00:00",
    },
    {
      id: "nf_inactive_0001", kind: "inactive_plan", headline: "Still using this ₹399 plan?", reason: "Beta Stream says this account hasn't watched anything in 60 days.", strength: "clear",
      provider: { name: "Beta Stream", domain: "betastream.example" }, action: { id: "review_plan", label: "Review plan" },
      evidence: [
        { evidence_id: "ev_paid_0000001", open_key: sealed("paid"), role: "paid", quote: "Total ₹399.00 paid", on: "2026-11-04", subject: "Your payment receipt", from: "Beta Stream", domain: "betastream.example" },
        { evidence_id: "ev_note_0000001", open_key: sealed("note"), role: "provider_notice", quote: "you haven't watched anything on this account in 60 days", on: "2026-12-02", subject: "We haven't seen you", from: "Beta Stream", domain: "betastream.example" },
      ],
      plans: [], facts: { amount_minor: 39900, currency: "INR", last_paid_on: "2026-11-04", notice_on: "2026-12-02", stated: "60 days", period: "monthly" },
      attribution: { by: "Beta Stream", on: "2026-12-02", statement: "you haven't watched anything on this account in 60 days", evidence_id: "ev_note_0000001" }, score: 75, generated_at: "2026-12-10T10:00:00+00:00",
    },
  ],
  resolved: [], cancellations: [], none_reason: "", ...over,
});

async function stubNotice(page: Page, answer: () => unknown, calls: Array<Record<string, unknown>>) {
  await page.route("http://localhost/api/kai/gmail/receipts/notice", async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(answer()) });
  });
  await page.route("http://localhost/api/kai/gmail/receipts/notice/source", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ subject: "We haven't seen you", from_name: "Beta Stream", from_domain: "betastream.example", received_at: "2026-12-02T08:00:00+00:00", excerpt: "Hi Alex. Hi, you haven't watched anything on this account in 60 days. We'd love to have you back.", truncated: false }),
  }));
}

for (const width of [393, 1440]) {
  test(`One noticed from the mailbox check: card, evidence and email at ${width}px`, async ({ page }, testInfo) => {
    const calls: Array<Record<string, unknown>> = [];
    await stubNotice(page, () => noticeAnswer(), calls);
    await openReceipts(page, width, { notice: true });
    const card = page.getByTestId("insight-card");
    await expect(card).toContainText("You pay for 5 TV and streaming plans");
    await expect(card).toContainText("₹1,395 a month. Do you still use them all?");
    await expect(card.getByRole("button", { name: "Review plans" })).toBeVisible();
    await expect(card.getByRole("button", { name: /See all \(2\)/ })).toBeVisible();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ user_id: "synthetic-owner", account_key: "synthetic-account" });
    expect((calls[0]!.receipt_keys as string[]).every((key) => key.startsWith("grs1_"))).toBe(true);
    await expect(page.getByPlaceholder("Search receipts")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`notice-card-${width}.png`), animations: "disabled" });

    // Why is One showing me this: the card opens the plans and the emails behind them.
    await card.getByRole("button", { name: "Review plans" }).click();
    const review = page.getByTestId("insight-review");
    await expect(review).toContainText("Why you’re seeing this");
    await expect(review.getByTestId("insight-plan")).toHaveCount(5);
    await expect(review.getByTestId("insight-plan").first()).toContainText("₹299 a month");
    await page.screenshot({ path: testInfo.outputPath(`notice-review-plans-${width}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");

    // The second finding: a provider's own statement, quoted and dated, with the email one tap away.
    await page.getByRole("button", { name: /See all/ }).click();
    await page.getByTestId("insights-list").getByRole("button", { name: /Still using this ₹399 plan/ }).click();
    await expect(review).toContainText("Their email · Beta Stream · 2 Dec");
    await expect(review).toContainText("“you haven't watched anything on this account in 60 days”");
    await page.screenshot({ path: testInfo.outputPath(`notice-review-inactive-${width}.png`), animations: "disabled" });
    await review.getByRole("button", { name: "View email" }).nth(1).click();
    await expect(page.getByTestId("notice-source-excerpt")).toContainText("We'd love to have you back.");
    await expect(page.getByTestId("notice-quote-mark")).toHaveText("you haven't watched anything on this account in 60 days");
    await page.screenshot({ path: testInfo.outputPath(`notice-email-${width}.png`), animations: "disabled" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("Keep it is remembered across a reload, and the same evidence never asks a model again", async ({ page }, testInfo) => {
  const calls: Array<Record<string, unknown>> = [];
  await stubNotice(page, () => noticeAnswer({ findings: [noticeAnswer().findings[1]] }), calls);
  await openReceipts(page, 393, { notice: true });
  const card = page.getByTestId("insight-card");
  await expect(card).toContainText("Still using this ₹399 plan?");
  await page.screenshot({ path: testInfo.outputPath("notice-card-with-email-393.png"), animations: "disabled" });
  // The card links the provider's own email, and opening it decides nothing.
  await card.getByRole("button", { name: "View emails" }).click();
  await card.getByRole("button", { name: "View email", exact: true }).nth(1).click();
  await expect(page.getByTestId("notice-source-excerpt")).toContainText("We'd love to have you back.");
  await expect(page.getByTestId("notice-quote-mark")).toHaveText("you haven't watched anything on this account in 60 days");
  await page.keyboard.press("Escape");
  await expect(card).toContainText("Still using this ₹399 plan?");
  await card.getByRole("button", { name: "Review plan" }).click();
  await page.getByRole("button", { name: "Keep it" }).click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await awaitProductFont(page);
  await expect(page.getByRole("tablist", { name: "Receipts view" })).toBeVisible();
  await expect(page.getByTestId("receipt-month-group").first()).toBeVisible();
  await expect(page.getByTestId("insight-card")).toHaveCount(0);
  await page.waitForTimeout(2500);
  expect(calls).toHaveLength(1);
});

for (const width of [375, 1440]) {
  test(`mixed currencies, extreme unbroken tokens, BiDi merchant, and 16-icon Category Picker have zero horizontal overflow at ${width}px`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const longEvidenceToken = "VERIFICATION_TOKEN_" + "X".repeat(60);
    await page.route("http://localhost/api/kai/gmail/receipts/detail", async (route) => {
      const body = route.request().postDataJSON() as { source_id: string };
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          item: {
            id: 301,
            source_id: body.source_id,
            receipt_key: body.source_id,
            source_kind: "gmail_live",
            gmail_message_id: "overflow-msg-1",
            gmail_thread_id: null,
            merchant_name: "M".repeat(90),
            merchant_domain: "overflow.example",
            sender_domain: "overflow.example",
            from_name: "Billing",
            from_email: "billing@overflow.example",
            order_id: null,
            amount: 24899,
            amount_decimal: "24899.00",
            currency: "INR",
            receipt_date: "2026-12-08",
            transaction_date: "2026-12-08",
            gmail_internal_date: "2026-12-08T10:00:00Z",
            subject: "Annual Invoice",
            preview: null,
            snippet: null,
            category: "HyperUnbrokenCategoryNameForOverflowTest",
            icon_hint: "cloud",
            category_confidence: 1,
            status: "paid",
            document_kind: "receipt",
            identifiers: [{ kind: "order", value: "ORD-" + "Z".repeat(56) }],
            classification_confidence: 0.99,
            classification_source: "agent",
            event_type: "purchase",
          },
          email_excerpt: null,
          source_evidence: [{ kind: "amount", text: longEvidenceToken }],
        }),
      });
    });

    await openReceipts(page, width, { stress: "overflow-chaos" });
    const monthSummary = page.getByTestId("receipt-month-summary").first();
    await expect(monthSummary).toContainText("₹24,899");
    await expect(monthSummary).toContainText("12.345");
    await expect(monthSummary).toContainText("1 pending confirmation");
    await expect(monthSummary).not.toContainText("¥1,500");
    await expect(page.getByTestId("receipt-row").filter({ hasText: "Tokyo Rail" })).toContainText("¥1,500");

    // BiDi override char \u202E must be stripped in rendered DOM!
    const renderedText = await page.locator("body").innerText();
    expect(renderedText).toContain("NorthwindBank");
    expect(renderedText).not.toContain("\u202E");

    // Zero horizontal overflow on the list screen with 5 currencies + 90-char merchant + 40-char category.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // Open Detail on the 90-char unbroken merchant and verify 60-char evidence token + zero horizontal overflow.
    await page.getByTestId("receipt-row").first().click();
    const detail = page.getByTestId("receipt-detail");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText(longEvidenceToken);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // Open Category Picker -> long scope pill + 16-icon grid must fit inside 375px with ZERO horizontal overflow.
    await detail.getByTestId("receipt-category-edit-trigger").click();
    const picker = page.getByTestId("receipt-category-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByTestId("category-scope-merchant")).toContainText("(2)");
    await picker.getByTestId("create-category-trigger").click();
    await expect(picker.getByTestId("create-category-form")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const pickerBox = (await picker.boundingBox())!;
    expect(pickerBox.x + pickerBox.width).toBeLessThanOrEqual(width + 1);
    const lastIconBox = (await picker.getByTestId("category-icon-general").boundingBox())!;
    expect(lastIconBox.x + lastIconBox.width).toBeLessThanOrEqual(width + 1);

    // Escape unwinds Category Picker -> Detail -> List cleanly.
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(detail).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test(`Phase 4 manual resolver chaos: 503 busy recovery, offline disable/restore, and Escape abort at ${width}px`, async ({ page, context }) => {
    const pageErrors: string[] = [];
    const unexpectedConsoleErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      // Ignore Chromium's built-in DevTools network log for the intentionally scripted 503 response.
      if (text.includes("status of 503")) return;
      unexpectedConsoleErrors.push(text);
    });
    const { PDFDocument } = await import("pdf-lib");
    const pdf = await PDFDocument.create();
    for (const title of ["Invoice", "Statement"]) pdf.addPage([420, 595]).drawText(title);
    const base64 = await pdf.saveAsBase64();
    const invoiceRequests: string[] = [];
    let releaseDetail!: () => void;
    let releaseInvoice!: () => void;
    const detailReady = new Promise<void>((resolve) => { releaseDetail = resolve; });
    const invoiceReady = new Promise<void>((resolve) => { releaseInvoice = resolve; });
    await page.route("http://localhost/api/kai/gmail/receipts/detail", async (route) => {
      const body = route.request().postDataJSON() as { source_id: string; invoice_index?: number };
      if (body.invoice_index !== undefined) {
        expect(body.invoice_index).toBe(0);
        invoiceRequests.push(body.source_id);
      }
      const isApollo = body.source_id.includes("401");
      if (isApollo) await (body.invoice_index === undefined ? detailReady : invoiceReady);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...(body.invoice_index === 0 ? { invoice_pdf: { index: 0, base64 } } : {}),
          item: {
            invoice_pdf_count: isApollo ? 1 : 0,
            id: isApollo ? 401 : 402,
            source_id: body.source_id,
            receipt_key: body.source_id,
            source_kind: "gmail_live",
            gmail_message_id: isApollo ? "resolver-msg-1" : "resolver-msg-2",
            gmail_thread_id: null,
            merchant_name: isApollo ? "Apollo Clinic" : "City Dental",
            merchant_domain: isApollo ? "apollo.example" : "dental.example",
            sender_domain: isApollo ? "apollo.example" : "dental.example",
            from_name: isApollo ? "Apollo Clinic" : "City Dental",
            from_email: isApollo ? "billing@apollo.example" : "billing@dental.example",
            order_id: null,
            amount: null,
            amount_decimal: null,
            currency: null,
            receipt_date: isApollo ? "2026-12-09" : "2026-12-08",
            transaction_date: isApollo ? "2026-12-09" : "2026-12-08",
            gmail_internal_date: "2026-12-09T10:00:00Z",
            subject: "Invoice attached",
            preview: null,
            snippet: null,
            category: "Healthcare",
            icon_hint: "health",
            category_confidence: 0.95,
            status: null,
            document_kind: "invoice",
            resolvable_signals: [isApollo ? "attachment_ocr" : "thread_context"],
            classification_confidence: 0.95,
            classification_source: "agent",
            event_type: "purchase",
          },
          email_excerpt: null,
          source_evidence: [],
        }),
      });
    });

    let resolveAttempt = 0;
    let releaseHanging!: () => void;
    let hangingStarted!: () => void;
    const hangingStartedPromise = new Promise<void>((resolve) => { hangingStarted = resolve; });
    await page.route("http://localhost/api/kai/gmail/receipts/resolve", async (route) => {
      resolveAttempt += 1;
      const body = route.request().postDataJSON() as { source_id: string };
      if (resolveAttempt === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            detail: { code: "GMAIL_RECEIPT_RESOLVE_BUSY", message: "Busy", retryable: true },
          }),
        });
        return;
      }
      if (resolveAttempt === 2) {
        await new Promise((resolve) => setTimeout(resolve, 160));
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            status: "resolved",
            item: {
              id: 401,
              source_id: body.source_id,
              receipt_key: body.source_id,
              source_kind: "gmail_live",
              gmail_message_id: "resolver-msg-1",
              merchant_name: "Apollo Clinic",
              category: "Healthcare",
              icon_hint: "health",
              category_confidence: 0.95,
              amount: 1450,
              amount_decimal: "1450.00",
              currency: "INR",
              status: "paid",
              document_kind: "invoice",
              transaction_date: "2026-12-09",
              attention_state: "none",
              extraction_tier: "tier2_adk_deep",
              amount_provenance: "attachment_ocr",
              line_items: [{ description: "MRI Scan", quantity: 1, amount_decimal: "1450.00" }],
              resolvable_signals: [],
              enrichment_state: "resolved",
              classification_confidence: 0.96,
              classification_source: "agent",
              event_type: "purchase",
            },
          }),
        });
        return;
      }
      // Attempt 3: hang until caller aborts via Escape.
      hangingStarted();
      await new Promise<void>((resolve) => { releaseHanging = resolve; });
      await route.abort("aborted").catch(() => undefined);
    });

    await openReceipts(page, width, { stress: "resolver-chaos", autoEnrich: false });

    // 1. Open Apollo Clinic -> 503 busy copy -> Try again -> Checking details… -> resolved!
    await page.getByTestId("receipt-row").filter({ hasText: "Apollo Clinic" }).click();
    const receiptDialog = page.getByRole("dialog", { name: "Apollo Clinic", exact: true });
    try {
      await expect(receiptDialog.getByText("Saved amount", { exact: true })).toBeVisible();
      await expect(receiptDialog.getByRole("status")).toContainText("Opening the original receipt…");
    } finally {
      releaseDetail();
    }
    const detail = page.getByTestId("receipt-detail");
    await expect(detail).toBeVisible();
    expect(invoiceRequests).toHaveLength(0);
    await expect(detail.getByRole("link", { name: "Open in Gmail" })).toHaveAttribute("href", /^https:\/\/mail\.google\.com\/mail\/\?authuser=.+#all\/resolver-msg-1$/);
    try {
      const openInvoice = detail.getByRole("button", { name: "Open invoice PDF" });
      await expect(openInvoice).toHaveCSS("border-radius", "9999px");
      await openInvoice.click();
      await expect(detail.getByText("Opening PDF…", { exact: true })).toBeVisible();
      await expect(detail.locator("canvas")).toHaveCount(0);
    } finally {
      releaseInvoice();
    }
    await expect(detail.locator('canvas[aria-label="Document preview, page 1"]')).toBeVisible();
    await detail.getByRole("button", { name: "Next page", exact: true }).click();
    await expect(detail.locator('canvas[aria-label="Document preview, page 2"]')).toBeVisible();
    await expect(detail.getByRole("button", { name: "Previous page" })).toBeEnabled();
    await detail.getByRole("button", { name: "Close PDF" }).click();
    await expect(detail.locator("canvas")).toHaveCount(0);
    expect(invoiceRequests).toHaveLength(1);
    await detail.getByTestId("receipt-resolve-button").click();
    await expect(detail).toContainText("Deep receipt resolution is busy. Please try again shortly.");
    await expect(detail.getByTestId("receipt-resolve-button")).toHaveText("Try again");

    await detail.getByTestId("receipt-resolve-button").click();
    await expect(detail.getByTestId("receipt-resolve-button")).toContainText("Checking details…");
    await expect(detail.getByTestId("receipt-resolve-button")).toHaveCount(0);
    await expect(detail).toContainText("1,450.00");
    await expect(detail).toContainText("Scanned attachment");
    await expect(detail.getByTestId("receipt-line-items")).toContainText("MRI Scan");
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);

    // 2. Open City Dental -> offline disables button & shows note -> online restores it!
    await page.getByTestId("receipt-row").filter({ hasText: "City Dental" }).click();
    await expect(detail).toBeVisible();
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(detail.getByTestId("receipt-resolve-button")).toBeDisabled();
    await expect(detail).toContainText("Connect to the internet to check attachments or thread details.");
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(detail.getByTestId("receipt-resolve-button")).toBeEnabled();

    // 3. Click Resolve details while hanging -> Escape dismisses cleanly & aborts with zero console errors!
    await detail.getByTestId("receipt-resolve-button").click();
    await hangingStartedPromise;
    await expect(detail.getByTestId("receipt-resolve-button")).toContainText("Checking details…");
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
    releaseHanging?.();
    await page.waitForTimeout(100);
    expect(pageErrors).toEqual([]);
    expect(unexpectedConsoleErrors).toEqual([]);
  });
}

test("Phase 4 frugal max-2 auto-enrich preserves <= 1px zero-CLS and aborts on tab hide at 393px", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  const calls: string[] = [];
  const gates: Array<() => void> = [];
  let inFlight = 0;
  let maxConcurrency = 0;

  await page.route("http://localhost/api/kai/gmail/receipts/resolve", async (route) => {
    const body = route.request().postDataJSON() as { source_id: string };
    calls.push(body.source_id);
    inFlight += 1;
    maxConcurrency = Math.max(maxConcurrency, inFlight);
    await new Promise<void>((resolve) => {
      gates.push(() => {
        inFlight -= 1;
        resolve();
      });
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "unavailable", item: null }),
    }).catch(() => undefined);
  });

  await openReceipts(page, 393, { stress: "resolver-chaos", autoEnrich: true });

  // Wait for Row 1 (Apollo Clinic) to enter "Checking details…" strictly 1 at a time.
  const apolloRow = page.getByTestId("receipt-row").filter({ hasText: "Apollo Clinic" });
  const dentalRow = page.getByTestId("receipt-row").filter({ hasText: "City Dental" });
  const opticsRow = page.getByTestId("receipt-row").filter({ hasText: "Vision Optics" });
  await expect(apolloRow.getByTestId("receipt-row-resolving")).toHaveText("Checking details…");
  await expect(dentalRow).toContainText("Needs review");
  expect(calls).toHaveLength(1);
  expect(maxConcurrency).toBe(1);

  // Measure Row 2 & Row 3 BEFORE Row 2 switches from "Needs review" -> "Checking details…".
  const beforeDentalBox = (await dentalRow.boundingBox())!;
  const beforeOpticsBox = (await opticsRow.boundingBox())!;

  // Complete Row 1 -> Row 2 starts "Checking details…" with <= 1px layout shift (zero-CLS)!
  gates.shift()?.();
  await expect(dentalRow.getByTestId("receipt-row-resolving")).toHaveText("Checking details…");
  const duringDentalBox = (await dentalRow.boundingBox())!;
  const duringOpticsBox = (await opticsRow.boundingBox())!;
  expect(Math.abs(duringDentalBox.height - beforeDentalBox.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(duringOpticsBox.y - beforeOpticsBox.y)).toBeLessThanOrEqual(1);
  expect(calls).toHaveLength(2);
  expect(maxConcurrency).toBe(1);

  // Complete Row 2 -> max-2 cap reached, Row 3 (Vision Optics) is NEVER auto-enriched!
  gates.shift()?.();
  await expect(dentalRow.getByTestId("receipt-row-resolving")).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(calls).toHaveLength(2);

  // Reload to test visibilitychange -> hidden aborting an in-flight auto-enrich immediately.
  calls.length = 0;
  gates.length = 0;
  await page.reload();
  await awaitProductFont(page);
  await expect(apolloRow.getByTestId("receipt-row-resolving")).toHaveText("Checking details…");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(apolloRow.getByTestId("receipt-row-resolving")).toHaveCount(0);
  gates.shift()?.();
  await page.waitForTimeout(150);
  expect(calls).toHaveLength(1);
  expect(consoleErrors).toEqual([]);
});

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Receipts card sources and filters at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.name));
      page.on("console", message => { if (message.type() === "error") errors.push(message.type()); });
      await openReceipts(page, width, { theme });
      const card = page.getByTestId("insight-card");
      const disclosure = card.getByRole("button", { name: "View emails", exact: true });
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("receipt-category-filter")).toHaveCount(0);
      await expect(page.locator("select")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`receipts-${theme}-${width}.png`), animations: "disabled" });
      await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      await card.getByRole("button", { name: /View receipt/ }).first().click();
      await expect(page.getByTestId("receipt-detail")).toBeVisible();
      await page.keyboard.press("Escape");
      await disclosure.click();
      await page.getByTestId("receipt-type-filter").click();
      await page.getByRole("option", { name: "Filter by category" }).click();
      await expect(page.getByTestId("receipt-category-filter")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}
