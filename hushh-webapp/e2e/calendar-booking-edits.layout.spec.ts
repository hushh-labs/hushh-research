import { expect, test } from "./helpers/test";
import path from "node:path";
import { openFixture, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";

registerCalendarConnectedFixture();

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`a new meeting asks for its title and before losing edits at ${width}px ${theme}`, async ({ page }) => {
    const { errors, unexpectedRequests } = await openFixture(page, width, false, "standard", false, true);
    if (theme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
    const shot = (name: string) => page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `${name}-${width}-${theme}.png`) });
    const add = page.getByRole("button", { name: "Add", exact: true });
    const toggle = page.getByRole("button", { name: "Find free time", exact: true });
    await expect(page.locator('svg[data-calendar-art="pencil-in"] [data-art-day]')).toHaveText("14");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await add.click();
    const booking = page.getByRole("dialog", { name: "Schedule meeting", exact: true });
    await expect.poll(() => booking.evaluate(element => element.getAnimations().filter(animation => animation.playState === "running").length)).toBe(0);
    const save = booking.getByRole("button", { name: "Review", exact: true });
    const cancel = booking.getByRole("button", { name: "Cancel", exact: true });
    const actions = booking.locator("[data-calendar-booking-actions]");
    const description = booking.getByRole("textbox", { name: "Description" });
    await expect(actions).toHaveCSS("justify-content", "flex-end");
    await expect(actions).toHaveCSS("gap", "8px");
    const [actionsBox, cancelBox, reviewBox, descBox] = await Promise.all([
      actions.boundingBox(),
      cancel.boundingBox(),
      save.boundingBox(),
      description.boundingBox(),
    ]);
    expect(cancelBox!.height).toBeGreaterThanOrEqual(44);
    expect(reviewBox!.height).toBeGreaterThanOrEqual(44);
    expect(cancelBox!.y).toBeGreaterThanOrEqual(actionsBox!.y);
    expect(reviewBox!.y).toBeGreaterThanOrEqual(actionsBox!.y);
    expect(Math.abs(cancelBox!.y - reviewBox!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs((reviewBox!.x - (cancelBox!.x + cancelBox!.width)) - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs((reviewBox!.x + reviewBox!.width) - (descBox!.x + descBox!.width))).toBeLessThanOrEqual(1);
    expect(await booking.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await actions.evaluate(element => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1)).toBe(true);
    await shot("review-footer");
    await expect(save).toBeDisabled();
    await expect(booking.getByText("Enter a meeting title.", { exact: true })).toHaveCount(0);
    await expect(booking.getByText("Times are in India Standard Time.", { exact: true })).toBeVisible();
    // Nothing typed, nothing to lose: it closes at once.
    await booking.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(booking).toHaveCount(0);

    await expect(add).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await add.click();
    const title = booking.getByLabel("Title", { exact: true });
    await title.fill("Plan");
    await title.fill("");
    const problem = booking.getByText("Enter a meeting title.", { exact: true });
    await expect(problem).toBeVisible();
    const field = (await title.boundingBox())!, note = (await problem.boundingBox())!;
    expect(note.y).toBeGreaterThanOrEqual(field.y + field.height);
    expect(note.y - field.y - field.height).toBeLessThanOrEqual(12);
    await expect(save).toBeDisabled();
    await shot("booking-title");
    await title.fill("Plan");
    await expect(save).toBeEnabled();
    await page.keyboard.press("Escape");
    const ask = page.getByRole("alertdialog", { name: "Discard your changes?" });
    await expect(ask).toBeVisible();
    await shot("booking-discard");
    const box = (await ask.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    for (const name of ["Keep editing", "Discard"]) expect((await ask.getByRole("button", { name, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(43);
    await ask.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expect(ask).toHaveCount(0);
    await expect(title).toHaveValue("Plan");
    await page.keyboard.press("Escape");
    await ask.getByRole("button", { name: "Discard", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(errors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
  });
}
