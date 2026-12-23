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
    test(`Chat mirrors Profile and the model menu stays anchored at ${width}px in ${theme}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "no-preference" });
      await page.setContent(`<!doctype html><html class="${theme}"><head><style>${fixture.css}</style></head><body><div id="root"></div></body></html>`);
      await page.addScriptTag({ content: fixture.script });
      const picker = page.getByRole("combobox", { name: "One's model" });
      await expect(picker).toHaveText("Gemini Helium");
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

      for (const model of ["Gemini 4 Hydrogen", "Gemini Helium"]) {
        const trigger = (await picker.boundingBox())!;
        await picker.click();
        const menu = page.getByRole("listbox");
        await expect(menu).toHaveCSS("animation-name", "morphy-select-enter");
        await expect(menu.getByRole("option")).toHaveCount(2);
        await expect(page.locator("select:visible, [data-slot=select-search]")).toHaveCount(0);
        const geometry = await menu.evaluate(async element => {
          await Promise.all(element.getAnimations().map(animation => animation.finished));
          const row = element.querySelector("[data-slot=select-item]")!;
          const outer = element.getBoundingClientRect();
          const inner = row.getBoundingClientRect();
          const style = getComputedStyle(element);
          return {
            left: inner.left - outer.left,
            right: outer.right - inner.right,
            radiusDelta: parseFloat(style.borderTopLeftRadius) - parseFloat(getComputedStyle(row).borderTopLeftRadius),
            padding: inner.top - outer.top - parseFloat(style.borderTopWidth),
            rightEdge: outer.right,
          };
        });
        expect(geometry.left).toBeGreaterThan(0);
        expect(geometry.left).toBeCloseTo(geometry.right, 0);
        expect(geometry.radiusDelta).toBeGreaterThan(0);
        expect(geometry.radiusDelta).toBeCloseTo(geometry.padding, 0);
        expect(geometry.rightEdge).toBeCloseTo(trigger.x + trigger.width, 0);
        await menu.getByRole("option", { name: model }).click();
        await expect(menu).toBeHidden();
        await expect(picker).toHaveText(model);
      }
      expect(errors).toEqual([]);
    });
  }
}
