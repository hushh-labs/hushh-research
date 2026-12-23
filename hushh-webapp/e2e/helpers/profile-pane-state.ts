import { expect, type Page } from "@playwright/test";

/**
 * Profile stays mounted after it closes, so it reopens without a rebuild.
 * Closed therefore means out of sight, out of reach and hidden from
 * assistive technology, not removed from the page.
 */
export async function expectProfilePaneClosed(page: Page) {
  const pane = page.getByTestId("profile-pane");
  await expect(pane).toHaveCount(1);
  await expect(pane).toHaveAttribute("data-state", "closed");
  await expect(pane).toHaveAttribute("aria-hidden", "true");
  await expect(pane).toHaveJSProperty("inert", true);
  await expect(pane).not.toBeVisible();
}
