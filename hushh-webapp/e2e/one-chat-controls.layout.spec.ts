import { expect, test } from "@playwright/test";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/one-chat-controls.tsx",
    aliases: { "@/lib/capacitor/native-navigation": "e2e/fixtures/files-move-boundaries.tsx" },
  });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Chat mirrors Profile and the model menu fits its viewport at ${width}px in ${theme}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "no-preference" });
      await page.setContent(`<!doctype html><html class="${theme}"><head><style>${fixture.css}</style></head><body><div id="root"></div></body></html>`);
      await page.addScriptTag({ content: fixture.script });
      const picker = page.getByTestId("agent-chat-model-picker");
      await expect(picker).toHaveRole("combobox");
      await expect(picker).toHaveAccessibleName("Model and runtime, Gemini Helium");
      await awaitProductFont(page);

      const left = page.locator('[data-agent-history-drawer][data-state="open"]');
      const right = page.locator('[data-retained-side-pane="right"][data-state="open"]');
      for (const pane of [left, right]) {
        await expect(pane).toBeVisible();
        await pane.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)).then(() => undefined));
        await expect(pane).toBeInViewport({ ratio: 0.99 });
      }
      const history = await left.boundingBox();
      const profile = await right.boundingBox();
      expect(history?.width).toBe(width === 390 ? width : 430);
      expect(profile?.width).toBe(history!.width);
      expect(history!.x).toBeCloseTo(width - profile!.x - profile!.width, 0);

      const menu = page.getByRole("listbox");
      const panel = page.locator(width < 640 ? '[data-slot="sheet-content"]' : '[data-slot="popover-content"]')
        .filter({ has: menu });
      for (const model of ["Gemini 4 Hydrogen", "Connect your Puppy", "Gemini Helium"]) {
        const trigger = (await picker.boundingBox())!;
        await picker.click();
        await expect(panel).toBeVisible();
        await expect(menu.getByRole("option")).toHaveCount(3);
        await expect(menu.getByRole("option", { name: /Connect your Puppy/ })).toContainText("Not paired");
        if (model === "Gemini 4 Hydrogen") {
          await expect(menu.getByRole("option", { name: /Gemini Helium/ })).toContainText("Default");
        }
        await expect(page.locator("select:visible, [data-slot=select-search]")).toHaveCount(0);
        await panel.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)).then(() => undefined));
        await expect(panel).toBeInViewport({ ratio: 0.99 });
        const frame = (await panel.boundingBox())!;
        const row = (await menu.getByRole("option").first().boundingBox())!;
        const inset = row.x - frame.x;
        expect(inset).toBeGreaterThan(0);
        expect(inset).toBeCloseTo(frame.x + frame.width - row.x - row.width, 0);
        if (width < 640) {
          expect(frame.x + frame.width / 2).toBeCloseTo(width / 2, 0);
          expect(frame.y).toBeGreaterThan(trigger.y + trigger.height);
        } else {
          const radiusDelta = await panel.evaluate(element => {
            const option = element.querySelector('[role="option"]')!;
            return parseFloat(getComputedStyle(element).borderTopLeftRadius)
              - parseFloat(getComputedStyle(option).borderTopLeftRadius);
          });
          expect(radiusDelta).toBeGreaterThan(0);
          expect(frame.x + frame.width).toBeCloseTo(trigger.x + trigger.width, 0);
          expect(frame.y).toBeGreaterThanOrEqual(trigger.y + trigger.height);
        }
        const choice = menu.getByRole("option", { name: model });
        await expect(choice).toBeEnabled();
        await choice.click();
        await expect(menu).toBeHidden();
        await expect(picker).toHaveAccessibleName(`Model and runtime, ${model === "Connect your Puppy" ? "Puppy One" : model}`);
      }
      expect(errors).toEqual([]);
    });
  }
}
