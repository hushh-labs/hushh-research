import { expect, type Page } from "@playwright/test";
import path from "node:path";

export async function assertMutualListLayout(page: Page, width: number) {
  await expect(
    page.getByRole("heading", { level: 1, name: "25 mutual connections" }),
  ).toBeVisible();
  await expect(page.getByText("Showing 20 of 25")).toBeVisible();

  const list = page.getByTestId("mutual-connections-list");
  // A retained roster can still have a layout box off screen. It must not
  // expose a second set of keyboard or screen-reader actions in this visit.
  await expect(page.getByRole("tabpanel", { name: "Connections", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Options for Alex Chen", exact: true })).toHaveCount(0);
  await expect(list.getByRole("button", { name: /^Open Mutual Person \d{2}'s profile$/ })).toHaveCount(20);
  const listBox = await list.boundingBox();
  if (!listBox) throw new Error("Mutual connections list should have a rendered box.");
  expect(listBox.width).toBeGreaterThan(width === 393 ? 300 : 760);
  expect(listBox.width).toBeLessThanOrEqual(width === 393 ? 393 : 880);
  const header = list.locator("header");
  expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

  const firstAction = page.getByRole("button", {
    name: "Open Mutual Person 01's profile",
  });
  const actionBox = await firstAction.boundingBox();
  if (!actionBox) throw new Error("Mutual profile action should have a rendered box.");
  expect(actionBox.x).toBeGreaterThanOrEqual(listBox.x);
  expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(listBox.x + listBox.width);
  expect(actionBox.height).toBeGreaterThanOrEqual(44);
  await expect(firstAction).toBeVisible();

  if (process.env.MUTUAL_EVIDENCE_DIR) {
    await page.screenshot({
      path: path.join(process.env.MUTUAL_EVIDENCE_DIR, `mutual-list-top-${width}.png`),
    });
  }
}
