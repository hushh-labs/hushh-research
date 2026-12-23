/**
 * The mailbox menu: a switch for every mailbox with what needs the owner, and Add account only while another
 * mailbox still fits. A lapsed mailbox has no switch: choosing it signs it in again. Disconnect and Reconnect are
 * not in the menu.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailboxProvider, MailboxSwitch, type MailHeaderAccount, type MailHeaderProps } from "@/components/gmail/mail-header";

const box = (id: string, over: Partial<MailHeaderAccount> = {}): MailHeaderAccount => ({ id, email: `${id}@example.test`, ...over });

function open(accounts: MailHeaderAccount[], extra: Partial<MailHeaderProps> = {}) {
  const handlers = { onShow: vi.fn(), onAddAccount: vi.fn(), onReconnectAccount: vi.fn() };
  render(<MailboxProvider value={{ accounts, shown: ["a"], counts: { a: 4, b: 2 }, ...handlers, ...extra }}><MailboxSwitch /></MailboxProvider>);
  fireEvent.keyDown(screen.getByTestId("mail-account-chip"), { key: "Enter" });
  return handlers;
}
afterEach(cleanup);

describe("the mailbox menu", () => {
  it("offers Add account only below three mailboxes, counts a lapsed one toward the three, and has no Disconnect or Reconnect", async () => {
    const two = open([box("a"), box("b")]);
    fireEvent.click(await screen.findByTestId("mail-add-account"));
    expect(two.onAddAccount).toHaveBeenCalledOnce();
    cleanup();
    const three = open([box("a"), box("b"), box("c", { needsReconnect: true })]);
    expect(await screen.findAllByTestId("mail-account-option")).toHaveLength(2);
    expect(screen.queryByTestId("mail-add-account")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Disconnect|Reconnect/ })).toBeNull();
    expect(screen.queryByText(/Reconnect/)).toBeNull();
    fireEvent.click(screen.getByTestId("mail-account-lapsed"));
    expect(three.onReconnectAccount).toHaveBeenCalledWith("c");
    expect(three.onShow).not.toHaveBeenCalled();
  });

  const rows = () => screen.getAllByRole("menuitemcheckbox");
  const on = () => rows().map((row) => row.getAttribute("aria-checked") === "true");
  const close = () => fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  it("switches any mix on, stays open meanwhile, and tells Mail once when it closes", () => {
    const menu = open([box("a"), box("b"), box("c")], { shown: ["a", "b", "c"], counts: { a: 1, b: 2 } });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("All mailboxes");
    expect(rows().map((row) => row.textContent)).toEqual(["a@example.test1 needs you", "b@example.test2 need you", "c@example.test"]);
    expect(on()).toEqual([true, true, true]);
    fireEvent.click(rows()[1]!);
    fireEvent.click(rows()[0]!);
    fireEvent.click(rows()[0]!);
    expect(on()).toEqual([true, false, true]);
    expect(menu.onShow).not.toHaveBeenCalled();
    close();
    expect(menu.onShow).toHaveBeenCalledExactlyOnceWith(["a", "c"]);
  });

  it("never switches the last one off, and says nothing when the mix ends as it began", () => {
    const menu = open([box("a"), box("b")], { shown: ["a", "b"] });
    fireEvent.click(rows()[0]!);
    expect(rows()[1]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(rows()[1]!);
    expect(on()).toEqual([false, true]);
    fireEvent.click(rows()[0]!);
    close();
    expect(menu.onShow).not.toHaveBeenCalled();
  });

  it("names one mailbox by its address, and some of them by how many", () => {
    open([box("a"), box("b"), box("c")], { shown: ["b"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("b@example.test");
    cleanup();
    open([box("a"), box("b"), box("c")], { shown: ["a", "c"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("2 mailboxes");
  });

  it("shows nothing for a single mailbox, whose address would say nothing new, and nothing for none", () => {
    const show = (accounts: MailHeaderAccount[]) => render(<MailboxProvider value={{ accounts, shown: ["a"], onAddAccount: vi.fn() }}><MailboxSwitch /></MailboxProvider>);
    show([box("a")]);
    expect(screen.queryByTestId("mail-account-chip")).toBeNull();
    expect(screen.queryByText("a@example.test")).toBeNull();
    cleanup();
    show([]);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
