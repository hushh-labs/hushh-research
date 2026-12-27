import { expect, test, type Page } from "@playwright/test";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(true, { aliases: { "@/lib/mail/mail-saved-drafts": "e2e/fixtures/mail-followups-saved-drafts.ts" } });
});
test.afterAll(() => fixture?.dispose());
async function open(page: Page, width: number, journey: string, attrs = "", theme: "light" | "dark" = "light") {
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  await page.clock.install({ time: new Date("2026-11-22T08:00:00Z") });
  await page.route("http://localhost/followups", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<html class="${theme}" data-journey="${journey}" ${attrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><main id="root"></main><script src="/fixture.js"></script></body></html>`,
    }),
  );
  await page.route("http://localhost/fixture.js", (route) =>
    route.fulfill({
      contentType: "application/javascript; charset=utf-8",
      body: fixture.script,
    }),
  );
  await page.goto("http://localhost/followups");
}
/** Opens the other tab of the same page. */
const show = (page: Page, view: "overview" | "followups") =>
  page.evaluate((detail) => { window.dispatchEvent(new CustomEvent("view", { detail })); }, view);

for (const width of [393, 1280]) {
  test(`Document watch and review at ${width}px`, async ({ page }, info) => {
    await open(page, width, "document");
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await button("Track a conversation").click();
    const picker = page.getByRole("dialog");
    await picker.getByPlaceholder("Person or topic").fill("agreement");
    await picker.getByRole("button", { name: /Signed agreement/ }).click();
    await button("Track").click();
    await expect(page.getByRole("region", { name: "In progress" }).getByRole("article")).toHaveCount(1);
    await page.screenshot({
      path: info.outputPath("board.png"),
      fullPage: true,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.clock.fastForward(61000);
    await expect(
      page.getByRole("region", { name: "In progress" }).getByRole("article"),
    ).toHaveCount(1);
    await page.evaluate(() => {
      document.documentElement.dataset.reply = "signed";
    });
    await page.clock.fastForward(61000);
    await page.getByRole("button", { name: /^Done/ }).click();
    await expect(
      page.getByRole("region", { name: "Done" }).getByRole("article"),
    ).toHaveCount(1);
    const checks = await page.locator("html").getAttribute("data-checks");
    await page.clock.fastForward(121000);
    await expect(page.locator("html")).toHaveAttribute("data-checks", checks!);
    await button("Review docs").click();
    await button("Open signed.pdf").click();
    await button("I’ve reviewed it").click();
    await button("Draft reply").click();
    await expect(page.getByLabel("What would you like to say?")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Draft reply", exact: true }).click();
    await expect(page.getByLabel("Message")).toHaveValue(
      "Draft for a@example.test",
    );
  });
}

// One list. Measure the rendered targets and row bounds, not class names.
for (const width of [360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Follow-ups is one tidy list at ${width}px (${theme})`, async ({ page }, info) => {
      const errors: string[] = [];
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      await open(page, width, "board", "", theme);
      const list = page.getByRole("region", { name: "Follow-ups" });
      await expect(list.getByRole("heading", { level: 3 })).toHaveText(["In progress 2", "Done 1"]);
      await expect(page.getByRole("tab")).toHaveCount(0);
      await expect(list.getByRole("region", { name: "In progress" }).getByRole("article").first()).toContainText("Waiting on them since Nov 18");
      await list.getByRole("button", { name: /^Done/ }).click();
      const read = () => page.getByRole("article").evaluateAll(elements => elements.map(element => {
        const row = element.getBoundingClientRect();
        const panel = element.parentElement!.getBoundingClientRect();
        const box = (selector: string) => element.querySelector(selector)?.getBoundingClientRect();
        const buttons = Array.from(element.querySelectorAll("button"), button => button.getBoundingClientRect());
        const title = box("h4")!, who = box("small span")!, next = box("p")!, more = buttons.at(-1)!;
        return {
          left: row.left, width: row.width, panelRadius: getComputedStyle(element.closest("ul") ?? element.parentElement!).borderRadius,
          titleSize: getComputedStyle(element.querySelector("h4")!).fontSize,
          moreRight: panel.right - more.right,
          target: Math.min(...buttons.map(button => Math.min(button.height, button.width))),
          pill: box('[data-slot="mail-action-pill"]')?.height ?? 32,
          whoUnderTitle: who.top >= title.bottom - 1 && Math.abs(who.left - title.left) < 1,
          nextBesideWho: Math.abs(next.top - who.top) < 2 && next.left >= who.right,
          clipped: Array.from(element.querySelectorAll("h4,p,time,button"))
            .some(node => node.getBoundingClientRect().right > row.right + 1 || node.getBoundingClientRect().left < row.left - 1),
        };
      }));
      const rows = await read();
      expect(rows).toHaveLength(3);
      // What the owner has to do is on the Overview, in the same kind of row.
      await show(page, "overview");
      await expect(page.getByRole("heading", { name: "4 emails need you" })).toBeVisible();
      await expect(page.getByTestId("attention-list").getByRole("article")).toHaveCount(4);
      rows.push(...await read());
      expect(rows).toHaveLength(7);
      for (const row of rows) {
        expect(row).toMatchObject({ left: rows[0]!.left, width: rows[0]!.width, titleSize: "14px",
          pill: 32, whoUnderTitle: true, nextBesideWho: true, clipped: false });
        expect(row.panelRadius).not.toBe("0px");
        expect(row.target).toBeGreaterThanOrEqual(44);
      }
      await page.screenshot({ path: info.outputPath(`list-${width}-${theme}.png`), fullPage: true });
      await page.getByRole("button", { name: /^Actions for/ }).first().click();
      const items = page.getByRole("menuitem");
      await expect(items).toHaveText(["View conversation", "Why am I seeing this?", "Plan follow-up", "Move to in progress", "Snooze", "Mark done", "Dismiss"]);
      for (const box of await items.evaluateAll(nodes => nodes.map(node => (node as HTMLElement).offsetHeight))) expect(box).toBeGreaterThanOrEqual(44);
      if (width === 390 || width === 1280) await page.screenshot({ path: info.outputPath(`menu-${width}-${theme}.png`) });
      await items.filter({ hasText: "Snooze" }).click();
      await expect(page.getByRole("dialog", { name: "Snooze" })).toBeVisible();
      if (width === 390 || width === 1280) await page.screenshot({ path: info.outputPath(`snooze-${width}-${theme}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(errors).toEqual([]);
    });
  }
}

test("a change shows at once and Undo puts it back", async ({ page }) => {
  await open(page, 390, "board");
  const headings = page.getByRole("heading", { name: /need you|^In progress|^Done/ });
  /** One change is counted on both tabs. */
  const counts = async ([need, ...rest]: readonly string[]) => {
    await show(page, "followups");
    await expect(headings).toHaveText(rest);
    await show(page, "overview");
    await expect(headings).toHaveText([need!]);
  };
  await show(page, "overview");
  const pick = async (item: string) => {
    await page.getByRole("button", { name: /^Actions for/ }).first().click();
    await page.getByRole("menuitem", { name: item }).click();
  };
  const all = ["4 emails need you", "In progress 2", "Done 1"];
  for (const [item, after] of [
    ["Mark done", ["3 emails need you", "In progress 2", "Done 2"]],
    ["Dismiss", ["3 emails need you", "In progress 2", "Done 1"]],
    ["Move to in progress", ["3 emails need you", "In progress 3", "Done 1"]],
  ] as const) {
    await pick(item);
    await counts(after);
    await page.getByRole("button", { name: "Undo" }).click();
    await counts(all);
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
  }
  await page.evaluate(() => { document.documentElement.dataset.refuse = "1"; });
  await pick("Dismiss");
  await expect(page.getByText("This follow-up could not be updated. Try again.")).toBeVisible();
  await counts(all);
});

for (const width of [360, 390, 768, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Tracking shows the conversation, then what is watched, at ${width}px (${theme})`, async ({ page }, info) => {
      await open(page, width, "board", 'data-long="12"', theme);
      await page.getByRole("button", { name: "Track a conversation" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: /Signed agreement/ }).click();
      const facts = dialog.getByRole("region", { name: "This follow-up" });
      await expect(facts).toBeVisible();
      const emails = dialog.getByRole("list", { name: "Emails in this conversation" });
      await expect(emails.getByRole("listitem")).toHaveCount(3);
      await expect(emails.getByRole("listitem").nth(1)).toContainText("The email this came from");
      expect((await facts.boundingBox())!.y).toBeGreaterThan((await emails.boundingBox())!.y);
      // The choice stays in reach however long the email is.
      for (const name of ["Track", "Choose another"]) {
        const button = (await dialog.getByRole("button", { name, exact: true }).boundingBox())!;
        expect(button.height).toBeGreaterThanOrEqual(44);
        expect(button.y + button.height).toBeLessThanOrEqual(900);
      }
      await page.screenshot({ path: info.outputPath(`track-${width}-${theme}.png`) });
      await facts.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`track-facts-${width}-${theme}.png`) });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.getByRole("button", { name: /^Actions for/ }).first().click();
      await page.getByRole("menuitem", { name: "View conversation" }).click();
      await expect(page.getByRole("dialog", { name: "Conversation" }).getByText("The email this came from")).toBeVisible();
      await page.screenshot({ path: info.outputPath(`conversation-${width}-${theme}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
}

// Send is immediate: no scheduled delay, a visible "Sending…", and one send even when clicked twice.
for (const width of [393, 1280]) {
  test(`Smart Reply fills an editable draft and Send sends once at ${width}px`, async ({ page }, info) => {
    await open(page, width, "board", 'data-smart="1" data-send-ms="1500"');
    await show(page, "overview");
    await page.getByRole("button", { name: "Draft reply", exact: true }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Draft reply", exact: true }).click();
    const message = page.getByLabel("Message");
    await expect(message).toContainText("I will confirm shortly");
    // Cc and Bcc are one compact control at the top right of the To line until asked for.
    await expect(page.getByLabel("Add Cc")).toHaveCount(0);
    await expect(page.getByLabel("Add Bcc")).toHaveCount(0);
    await expect(page.getByText("Saving links this reply to a follow-up.")).toHaveCount(0);
    const reveal = page.getByRole("button", { name: "Cc Bcc" });
    await expect(reveal).toBeVisible();
    const toLine = await page.getByTestId("draft-recipients").boundingBox();
    const control = (await reveal.boundingBox())!;
    expect(control.height).toBeGreaterThanOrEqual(44);
    expect(control.x + control.width).toBeLessThanOrEqual(toLine!.x + toLine!.width + 9);
    expect(control.y).toBeLessThan(toLine!.y + 30);
    await page.screenshot({ path: info.outputPath(`draft-compact-${width}.png`), fullPage: true });
    const chips = page.getByTestId("smart-replies");
    await expect(chips.getByRole("button")).toHaveCount(2);
    await chips.getByRole("button", { name: "Ask for another day" }).click();
    await expect(message).toHaveValue(/Could we move it to Friday/);
    // The owner edits; a later suggestion never overwrites that without asking.
    await message.fill("Hi,\n\nFriday works, with one change.\n\nThanks,\nNeha");
    await chips.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Replace your edits" })).toBeVisible();
    await page.getByRole("button", { name: "Keep mine" }).click();
    await expect(message).toHaveValue(/Friday works, with one change/);
    await expect(page.getByText(/Sending in about/)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`draft-smart-${width}.png`), fullPage: true });
    const send = page.getByRole("button", { name: "Confirm and send", exact: true });
    await expect(send).toBeVisible();
    await send.dblclick();
    // It waits 30 seconds with Undo, and goes out once.
    await expect(page.getByText(/^Sending in \d+ seconds/)).toBeVisible();
    expect(await page.locator("html").getAttribute("data-sends")).toBeNull();
    await expect(page.getByText(/did not finish/i)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`draft-sending-${width}.png`), fullPage: true });
    await page.clock.fastForward(32_000);
    await page.clock.fastForward(2000);
    await expect(page.locator("html")).toHaveAttribute("data-sends", "1");
    await page.clock.fastForward(3000);
    expect(await page.locator("html").getAttribute("data-sends")).toBe("1");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("Cc and Bcc open from the compact control and keep what the owner typed", async ({ page }, info) => {
  await open(page, 393, "board", 'data-smart="1"');
  await show(page, "overview");
  await page.getByRole("button", { name: "Draft reply", exact: true }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Draft reply", exact: true }).click();
  await page.getByRole("button", { name: "Cc Bcc" }).click();
  const cc = page.getByLabel("Add Cc");
  await expect(cc).toBeFocused();
  await expect(page.getByLabel("Add Bcc")).toBeVisible();
  await cc.fill("lead@example.test");
  await cc.press("Enter");
  await expect(page.getByRole("list", { name: "Cc recipients" })).toContainText("lead@example.test");
  await expect(page.getByRole("button", { name: "Cc Bcc" })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
  await page.screenshot({ path: info.outputPath("draft-cc-open-393.png"), fullPage: true });
});
