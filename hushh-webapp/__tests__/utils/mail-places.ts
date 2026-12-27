import { fireEvent, screen, within } from "@testing-library/react";
import { expect } from "vitest";

const TABS = ["Overview", "Inbox", "Follow-ups"];
/** The Inbox tab opens on Main, which is what the menu calls it. */
const listName = (name: string) => (name === "Inbox" ? "Main" : name);
export const mailTab = (name: string) => within(screen.getByRole("tablist", { name: "Mail" })).getByRole("tab", { name });
export const mailMenu = () => screen.getByRole("button", { name: /Choose a list$/ });
export const openMailMenu = () => { fireEvent.keyDown(mailMenu(), { key: "Enter" }); return screen.getAllByRole("menuitemradio"); };

/** Opens a place in Mail the way an owner does: a top tab, then the menu for a list under Inbox. */
export function goToMail(name: string) {
  if (name === "Overview" || name === "Follow-ups" || !screen.queryByRole("button", { name: /Choose a list$/ })) fireEvent.click(mailTab(TABS.includes(name) ? name : "Inbox"));
  if (name === "Overview" || name === "Follow-ups") return;
  // With no mailbox connected there are no lists, so the Inbox tab has no menu.
  if (name === "Inbox" && !screen.queryByRole("button", { name: /Choose a list$/ })) return;
  openMailMenu();
  fireEvent.click(screen.getByRole("menuitemradio", { name: new RegExp(`^${listName(name)}(,|$)`) }));
}

export function expectMailPlace(name: string) {
  // The Inbox tab names the list that is open under it.
  expect(mailTab(name)).toHaveAttribute("aria-selected", "true");
  if (name === "Overview" || name === "Follow-ups") expect(screen.queryByRole("button", { name: /Choose a list$/ })).toBeNull();
  else expect(mailMenu()).toHaveAccessibleName(`${listName(name)}. Choose a list`);
}
