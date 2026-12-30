import { expect, test, type Page, type Locator } from "@playwright/test";
import type { MountMessages } from "./messages-presentation-cases";

// Each round trip returns to the same draft/reaction state. Give each Unicode
// case its own unchanged deadline instead of accumulating three UI journeys.
export function registerMessagesReactionCases({ mount, fixture, holdMessage }: {
  mount: MountMessages;
  fixture: (page: Page, code: string) => Promise<void>;
  holdMessage: (page: Page, row: Locator) => Promise<void>;
}): void {
  for (const width of [320, 393, 1440]) {
    for (const dark of [false, true]) {
      for (const emoji of ["🐱", "👩🏽‍💻", "🇮🇳"]) {
        test(`message menu offers quick reactions and the full picker fits at ${width}px ${dark ? "dark" : "light"} using ${emoji}`, async ({ page }) => {
          await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
          const errors = await mount(page, dark);
          await fixture(page, "fixture.remoteChange('maya-78', 'Choose any reaction')");
          const message = page.locator('[data-chat-message="maya-78"]');
          await expect(message).toContainText("Choose any reaction");
          await holdMessage(page, message);
          const menu = page.getByRole("menu");
          await expect(menu.getByRole("menuitem", { name: "Reply", exact: true })).toBeVisible();
          const quick = menu.getByRole("group", { name: "Quick reactions" });
          await expect(quick.getByRole("menuitem", { name: "React ❤️", exact: true })).toBeVisible();
          await expect(quick.getByRole("menuitem", { name: "More reactions…" })).toBeVisible();
          const targets = await quick.getByRole("menuitem").evaluateAll((nodes) =>
            nodes.map(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })),
          );
          expect(targets).toHaveLength(6);
          expect(targets.every(({ width, height }) => width >= 44 && height >= 44)).toBe(true);
          await page.screenshot({ path: test.info().outputPath(`message-menu-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
          await page.keyboard.press("Escape");
          // Radix restores focus after its exit animation. Wait before fill(),
          // whose focus and keyboard insertion are separate WebKit operations.
          await expect(menu).toHaveCount(0);
          await expect(message.getByRole("button", { name: "Message options", exact: true })).toBeFocused();
          const draft = page.locator("[data-direct-message-composer-input]");
          // Finish the dropdown's delayed focus restoration before entering a draft.
          await expect(menu).toHaveCount(0);
          await draft.click();
          await expect(draft).toBeFocused();
          await draft.fill("Keep this draft");
          await expect(draft, "draft must exist before opening the reaction picker").toHaveValue("Keep this draft");
          const avatarOffset = async () => {
            const avatar = (await message.getByRole("link", { name: "View Maya Rao's profile" }).boundingBox())!;
            const bubble = (await message.locator("[data-chat-bubble]").boundingBox())!;
            return avatar.y + avatar.height - bubble.y - bubble.height;
          };
          const originalAvatarOffset = await avatarOffset();
          await holdMessage(page, message);
          await quick.getByRole("menuitem", { name: "More reactions…" }).click();
          const picker = page.getByRole("dialog", { name: "Emoji picker", exact: true });
          await expect(picker).toBeVisible();
          await expect(picker.getByRole("tab", { name: "Animals and nature", exact: true })).toBeVisible();
          const box = (await picker.boundingBox())!;
          expect(box.width, "picker width fits desktop or mobile cap").toBeLessThanOrEqual(width <= 464 ? 352 : 456);
          expect(box.height, "picker height fits single-scroll cap").toBeLessThanOrEqual(width <= 464 ? 352 : 456);
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(width === 320 ? 568 : 900);
          await picker.getByPlaceholder("Search emoji").fill(emoji);
          if (emoji === "🐱") {
            await fixture(page, "fixture.remoteChange('maya-78', 'Choose any reaction')");
            await expect(picker).toBeVisible();
          }
          await picker.getByRole("button", { name: `Use ${emoji}`, exact: true }).click();
          await expect(picker).toHaveCount(0);
          await expect(message.getByRole("button", { name: `${emoji} reaction, 1`, exact: true })).toBeVisible();
          expect(await page.evaluate(() => (window as any).directChatFixture.sends.length)).toBe(0);
          await expect(draft).toHaveValue("Keep this draft");
          expect(Math.abs(await avatarOffset() - originalAvatarOffset)).toBeLessThan(1);
          await message.getByRole("button", { name: `${emoji} reaction, 1`, exact: true }).click();
          await expect(message.getByRole("button", { name: `${emoji} reaction, 1`, exact: true })).toHaveCount(0);
          expect(Math.abs(await avatarOffset() - originalAvatarOffset)).toBeLessThan(1);
          expect(await page.evaluate(() => (window as any).directChatFixture.sends.length)).toBe(0);
          await holdMessage(page, message);
          await page.keyboard.press("Escape");
          await message.getByRole("button", { name: "React to message", exact: true }).click();
          await expect(page.getByRole("dialog", { name: "Emoji picker", exact: true })).toBeVisible();
          await page.screenshot({ path: test.info().outputPath(`full-reactions-${width}-${dark ? "dark" : "light"}.png`), animations: "disabled" });
          await fixture(page, "fixture.changeOwner()");
          await expect(page.getByRole("dialog", { name: "Emoji picker", exact: true })).toHaveCount(0);
          expect(errors).toEqual([]);
        });
      }
    }
  }
}
