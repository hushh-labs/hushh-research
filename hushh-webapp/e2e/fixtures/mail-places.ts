import { expect, type Page } from "@playwright/test";

export const mailTab = (page: Page, name: string) => page.getByRole("tablist", { name: "Mail" }).getByRole("tab", { name, exact: true });
/** Opens a place in Mail without scrolling to its tab first: a place keeps the scroll it is left at. */
export const goToMail = (page: Page, name: string) => mailTab(page, name).evaluate((tab: HTMLElement) => tab.click());
export const atMail = (page: Page, name: string) => expect(mailTab(page, name)).toHaveAttribute("aria-selected", "true");
