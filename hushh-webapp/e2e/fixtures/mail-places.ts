import { expect, type Page } from "@playwright/test";

const TABS = ["Overview", "Inbox", "Follow-ups"];
/** The Inbox tab opens on Main, which is what the menu calls it. */
const listName = (name: string) => (name === "Inbox" ? "Main" : name);
export const mailTab = (page: Page, name: string) => page.getByRole("tablist", { name: "Mail" }).getByRole("tab", { name, exact: true });
export const mailMenu = (page: Page) => page.getByRole("button", { name: /Choose a list$/ });

/** Opens a place in Mail without scrolling to the control first: a place keeps the scroll it is left at. */
export async function goToMail(page: Page, name: string) {
  if (name === "Overview" || name === "Follow-ups" || !await mailMenu(page).count()) await mailTab(page, TABS.includes(name) ? name : "Inbox").evaluate((tab: HTMLElement) => tab.click());
  if (name === "Overview" || name === "Follow-ups") return;
  // With no mailbox connected there are no lists, so the Inbox tab has no menu.
  if (name === "Inbox" && !await mailMenu(page).count()) return;
  await mailMenu(page).evaluate((button: HTMLElement) => {
    button.focus({ preventScroll: true });
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await page.getByRole("menuitemradio", { name: new RegExp(`^${listName(name)}(,|$)`) }).evaluate((item: HTMLElement) => item.click());
  await expect(page.getByRole("menu")).toHaveCount(0);
}

export async function atMail(page: Page, name: string) {
  // The Inbox tab names the list that is open under it.
  await expect(mailTab(page, name)).toHaveAttribute("aria-selected", "true");
  if (name === "Overview" || name === "Follow-ups") return expect(mailMenu(page)).toHaveCount(0);
  await expect(mailMenu(page)).toHaveAccessibleName(`${listName(name)}. Choose a list`);
}

/** Compact is a choice in the Inbox's menu of lists. */
export async function toggleCompact(page: Page) {
  await mailMenu(page).click();
  await page.getByRole("menuitemcheckbox", { name: "Compact view" }).click();
  // The menu stays, so the rows can be seen changing behind it.
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}
