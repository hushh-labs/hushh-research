import { expect, test, type CDPSession, type Page } from "../helpers/test";

type Mount = (page: Page, dark?: boolean, delayInbox?: boolean, inbox?: boolean, command?: string,
  options?: { workspace?: boolean }) => Promise<string[]>;

const touch = (cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
  cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
async function drag(cdp: CDPSession, from: [number, number], to: [number, number], steps = 12) {
  await touch(cdp, "touchStart", ...from);
  for (let step = 1; step <= steps; step += 1) {
    await touch(cdp, "touchMove", from[0] + ((to[0] - from[0]) * step) / steps, from[1] + ((to[1] - from[1]) * step) / steps);
  }
}

/** Real touches on the real screens: what moves, what must not, and what is never built twice. */
export function registerMessagesMotionCases({ mount, fixture }: { mount: Mount; fixture: (page: Page, code: string) => Promise<unknown> }) {
  test.describe("message motion", () => {
    test.use({ hasTouch: true, isMobile: true });
    test.beforeEach(({ browserName }) => { test.skip(browserName !== "chromium", "Trusted touches need the Chromium protocol."); });

    test("People and Circles follow the finger, and the heading and tabs stay", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const errors = await mount(page, false, false, true, "idle", { workspace: true });
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const cdp = await page.context().newCDPSession(page);
      const root = page.locator("[data-direct-message-page]");
      const people = root.locator('[data-lane-list="people"]'), circles = root.locator('[data-lane-list="circles"]');
      const tabs = await people.locator("[data-lane-tabs]").boundingBox();
      await drag(cdp, [330, 420], [130, 424]);
      await expect(root).toHaveAttribute("data-lane-swiping", "people");
      expect(await circles.locator("[data-lane-tabs]").boundingBox()).toEqual(tabs);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await touch(cdp, "touchEnd");
      await expect(root).toHaveAttribute("data-chat-lane", "circles");
      await expect(root).not.toHaveAttribute("data-lane-swiping");
      await drag(cdp, [80, 420], [330, 424]); await touch(cdp, "touchEnd");
      await expect(root).toHaveAttribute("data-chat-lane", "people");
      expect(errors).toEqual([]);
    });

    for (const lane of ["People", "Circles"] as const) {
      test(`${lane}: swipe a message to reply, and the plus opens one sheet`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await mount(page, false, false, lane === "Circles", "idle", { workspace: lane === "Circles" });
        if (lane === "Circles") {
          await page.getByRole("tab", { name: "Circles 3" }).click();
          await page.getByRole("button", { name: /Weekend friends/ }).click();
        }
        const text = page.getByText(lane === "People" ? "Let’s meet tomorrow. I’ll share the details here 😊"
          : "Hey everyone! Great to have us all here.", { exact: true }).first();
        await text.scrollIntoViewIfNeeded();
        const cdp = await page.context().newCDPSession(page);
        const box = (await text.boundingBox())!;
        const y = box.y + box.height / 2;
        await drag(cdp, [box.x + 10, y], [box.x + 90, y + 2]);
        await expect(page.locator('[data-swipe-tracking="true"]')).toHaveCount(1);
        await touch(cdp, "touchEnd");
        await expect(page.getByRole("button", { name: "Cancel reply" })).toBeVisible();
        await page.getByRole("button", { name: "Add attachment", exact: true }).click();
        const sheet = page.getByTestId("message-attach-sheet");
        await expect.poll(async () => { const at = (await sheet.boundingBox())!; return Math.round(at.y + at.height); }).toBe(844);
      });
    }

    test("a sent message keeps its row and moves in once", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await mount(page);
      await page.waitForTimeout(3_200);
      await fixture(page, "fixture.holdSend()");
      await page.locator("[data-direct-message-composer-input]").fill("Only one bubble");
      await page.getByRole("button", { name: "Send message" }).click();
      const row = page.locator("[data-message-row][data-pending-message]");
      await expect(row).toHaveCount(1);
      await row.evaluate((node) => { (node as HTMLElement).dataset.sameRow = "yes"; });
      await fixture(page, "fixture.releaseSend()");
      await expect(page.locator("[data-pending-message]")).toHaveCount(0);
      await expect(page.locator("[data-message-row]").filter({ hasText: "Only one bubble" })).toHaveAttribute("data-same-row", "yes");
    });
  });
}
