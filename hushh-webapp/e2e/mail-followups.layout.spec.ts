import { expect, test, type Page } from "@playwright/test";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(true);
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
      body: `<html class="${theme}" data-journey="${journey}" ${attrs}><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><main id="root"></main><script src="/fixture.js"></script></body></html>`,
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
    await expect(
      page.getByText("1 conversation", { exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("board.png"),
      fullPage: true,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.clock.fastForward(61000);
    await expect(
      page.getByRole("region", { name: "In Progress" }).getByRole("article"),
    ).toHaveCount(1);
    await page.evaluate(() => {
      document.documentElement.dataset.reply = "signed";
    });
    await page.clock.fastForward(61000);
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
    await expect(page.getByLabel("Message")).toHaveValue(
      "Draft for a@example.test",
    );
  });
}

// The Follow-ups board is independent floating cards, each fitted to its own words: titles and reasons take
// at most two lines and only the lines they use, nothing runs past the card's padding, and there are no gaps.
for (const width of [360, 393, 744, 760, 768, 812, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Follow-ups cards fit their words, with no overflow or gaps, at ${width}px (${theme})`, async ({ page }, info) => {
      await open(page, width, "board", "", theme);
      await expect(page.getByRole("article").first()).toBeVisible();
      // Measure the actual action labels, including View conversation.
      const cards = await page.getByRole("article").evaluateAll((elements) =>
        elements.map((element) => {
          const box = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const pad = { left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight), bottom: parseFloat(style.paddingBottom) };
          const parts = Array.from(element.children) as HTMLElement[];
          const last = parts[parts.length - 1]!.getBoundingClientRect();
          const title = element.querySelector("h4")!.getBoundingClientRect();
          const reason = element.querySelector("p")!.getBoundingClientRect();
          // Every part, and every button inside the action row, stays inside the card's padding.
          const reach = Math.max(...Array.from(element.querySelectorAll("*")).map((node) => (node as HTMLElement).getBoundingClientRect().right));
          return {
            width: Math.round(box.width),
            radius: getComputedStyle(element.closest("section")!).borderTopLeftRadius,
            titleSize: getComputedStyle(element.querySelector("h4")!).fontSize,
            minTarget: Math.min(...Array.from(element.querySelectorAll("button"),node=>node.getBoundingClientRect().height)),
            overflowRight: Math.round(reach - (box.right - pad.right)),
            titleLines: Math.round(title.height / 22),
            reasonLines: Math.round(reason.height / 19),
            gapBetweenTitleAndReason: Math.round(reason.top - title.bottom),
            emptyBelow: Math.round(box.bottom - last.bottom - pad.bottom - 1),
            // The card's action and "Why this?" sit on one line: their centres match, and neither is cut off.
            actionRowSpread: (() => {
              const centres = Array.from(element.querySelectorAll("footer button")).map((button) => {
                const rect = (button as HTMLElement).getBoundingClientRect();
                return rect.top + rect.height / 2;
              });
              return Math.round(Math.max(...centres) - Math.min(...centres));
            })(),
            actionClipped: Array.from(element.querySelectorAll("footer button")).some((button) => (button as HTMLElement).scrollWidth > (button as HTMLElement).clientWidth + 1),
          };
        }),
      );
      expect(cards.length).toBeGreaterThan(1);
      for (const card of cards) {
        expect(card.radius).toBe("20px");
        expect(card.titleSize).toBe("14px");
        expect(card.minTarget).toBeGreaterThanOrEqual(44);
        expect(card.overflowRight).toBeLessThanOrEqual(1);
        expect(card.titleLines).toBeLessThanOrEqual(2);
        expect(card.reasonLines).toBeLessThanOrEqual(2);
        expect(card.gapBetweenTitleAndReason).toBeLessThanOrEqual(5);
        expect(Math.abs(card.emptyBelow)).toBeLessThanOrEqual(2);
        expect(card.actionRowSpread).toBeLessThanOrEqual(1);
        expect(card.actionClipped).toBe(false);
      }
      expect(new Set(cards.map((card) => card.width)).size).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: info.outputPath(`board-${width}-${theme}.png`), fullPage: true });
    });
  }
}

// The Done list swipes like the Feed: right keeps the conversation exactly as it was, left removes it.
for (const width of [393, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Done list swipes to keep or remove at ${width}px (${theme})`, async ({ page }, info) => {
      await open(page, width, "board", "", theme);
      await page.getByRole("button", { name: "View Done conversations" }).click();
      const dialog = page.getByRole("dialog", { name: "Done" });
      await expect(dialog).toBeVisible();
      const rows = dialog.getByRole("listitem");
      await expect(rows).toHaveCount(1);
      const row = dialog.getByRole("button", { name: "Pricing sheet sent to Priya" });
      // A dialog in the middle of the screen at every width, never a sheet rising from the bottom edge.
      await expect(page.locator('[data-task-surface="sheet"]')).toHaveCount(0);
      await expect.poll(async () => {
        const frame = (await dialog.boundingBox())!;
        return Math.round(900 - (frame.y + frame.height) - frame.y) / 900;
      }, { message: "dialog is vertically centred, not anchored to the bottom" }).toBeLessThan(0.05);
      // The dialog opens with a short zoom: measure the row once it has stopped moving.
      let previous = "";
      await expect.poll(async () => {
        const now = JSON.stringify(await row.boundingBox());
        const still = now === previous;
        previous = now;
        return still;
      }).toBe(true);
      const box = (await row.boundingBox())!;
      const y = box.y + box.height / 2;
      const drag = async (from: number, to: number, shot: string) => {
        await page.mouse.move(from, y);
        await page.mouse.down();
        await page.mouse.move((from + to) / 2, y + 1, { steps: 4 });
        await page.mouse.move(to, y + 1, { steps: 4 });
        await page.screenshot({ path: info.outputPath(`${shot}-${width}-${theme}.png`) });
      };
      // Keep: a right swipe moves the row, shows Keep, and leaves the row where it was.
      await drag(box.x + 24, box.x + 124, "done-keep");
      expect(await row.evaluate((el) => (el as HTMLElement).style.transform)).toMatch(/translate3d\(1\d\dpx/);
      await page.mouse.up();
      await expect(rows).toHaveCount(1);
      await expect.poll(async () => Math.round((await row.boundingBox())!.x)).toBe(Math.round(box.x));
      // Remove: a left swipe shows Remove, and the conversation leaves Done.
      await drag(box.x + box.width - 24, box.x + box.width - 124, "done-remove");
      expect(await row.evaluate((el) => (el as HTMLElement).style.transform)).toMatch(/translate3d\(-1\d\dpx/);
      await page.mouse.up();
      await expect(dialog.getByText("Pricing sheet sent to Priya")).toHaveCount(0);
      await expect(dialog.getByText("No conversations here.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
}

// Send now is immediate: no scheduled delay, a visible "Sending…", and one send even when clicked twice.
for (const width of [393, 1280]) {
  test(`Smart Reply fills an editable draft and Send now sends once at ${width}px`, async ({ page }, info) => {
    await open(page, width, "board", 'data-smart="1" data-send-ms="1500"');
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
    const toLine = await page.getByText("To", { exact: true }).locator("xpath=ancestor::dl[1]").boundingBox();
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
    const send = page.getByRole("button", { name: "Send now", exact: true });
    await expect(send).toBeVisible();
    await send.dblclick();
    await expect(page.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await expect(page.getByText(/did not finish/i)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`draft-sending-${width}.png`), fullPage: true });
    await page.clock.fastForward(2000);
    await expect(page.locator("html")).toHaveAttribute("data-sends", "1");
    await page.clock.fastForward(3000);
    expect(await page.locator("html").getAttribute("data-sends")).toBe("1");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("Cc and Bcc open from the compact control and keep what the owner typed", async ({ page }, info) => {
  await open(page, 393, "board", 'data-smart="1"');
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
