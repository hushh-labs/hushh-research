import { expect, type Page } from "@playwright/test";

/** Confirm that a roster option opens one accessible, legible removal choice. */
export async function assertConnectionRemoveDialog(page: Page, name: string, viewportWidth: number) {
  await page.getByRole("button", { name: `Options for ${name}`, exact: true }).click();
  await page.getByTestId("connect-row-options-menu")
    .getByRole("menuitem", { name: "Remove connection", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(page.locator('[data-slot="alert-dialog-overlay"]')).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Remove connection" })).toBeVisible();
  await expect(dialog).toContainText(`Remove ${name} from your connections?`);
  await expect(dialog.locator('[data-slot="alert-dialog-footer"] button')).toHaveCount(3);
  await expect(dialog.getByRole("button", { name: "Block user", exact: true })).toBeEnabled();

  const removeAction = dialog.getByRole("button", { name: "Remove", exact: true });
  await expect(removeAction).toBeVisible();
  await expect(removeAction.locator("svg")).toHaveCount(0);
  const appearance = await removeAction.evaluate((button) => {
    const label = button.querySelector(":scope > span");
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--app-destructive)";
    document.body.append(probe);
    const toRgba = (color: string): number[] => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const buttonBounds = button.getBoundingClientRect();
    const labelBounds = label?.getBoundingClientRect();
    const buttonRgba = toRgba(getComputedStyle(button).backgroundColor);
    const systemRedRgba = toRgba(getComputedStyle(probe).backgroundColor);
    const maxChannelDelta = Math.max(
      ...buttonRgba.map((value, index) => Math.abs(value - (systemRedRgba[index] ?? 0))),
    );
    const result = {
      labelOffset: labelBounds
        ? Math.abs(labelBounds.left + labelBounds.width / 2 - (buttonBounds.left + buttonBounds.width / 2))
        : null,
      maxChannelDelta,
      isSystemRedFamily: buttonRgba[0] >= 200 && buttonRgba[0] - buttonRgba[1] >= 100 && buttonRgba[0] - buttonRgba[2] >= 100,
    };
    probe.remove();
    return result;
  });
  expect(appearance.labelOffset).not.toBeNull();
  expect(appearance.labelOffset!).toBeLessThan(2);
  expect(appearance.isSystemRedFamily).toBe(true);
  expect(appearance.maxChannelDelta).toBeLessThanOrEqual(24);

  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  expect(Math.abs(bounds!.x + bounds!.width / 2 - viewportWidth / 2)).toBeLessThan(2);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
}
