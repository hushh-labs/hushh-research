/**
 * The mailbox menu: every mailbox with what needs the owner, the chosen one checked, and Add account
 * only while another mailbox still fits. A lapsed mailbox is never selected: choosing it signs it in again.
 * Disconnect and Reconnect are not in the menu: with several mailboxes a row could not say which one it affects.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailboxProvider, MailboxSwitch, type MailHeaderAccount, type MailHeaderProps } from "@/components/gmail/mail-header";

const box = (id: string, over: Partial<MailHeaderAccount> = {}): MailHeaderAccount => ({ id, email: `${id}@example.test`, ...over });

function open(accounts: MailHeaderAccount[], extra: Partial<MailHeaderProps> = {}) {
  const handlers = { onChoose: vi.fn(), onAddAccount: vi.fn(), onReconnectAccount: vi.fn() };
  render(<MailboxProvider value={{ email: "a@example.test", accounts, selectedId: "a", counts: { a: 4, b: 2 }, ...handlers, ...extra }}><MailboxSwitch /></MailboxProvider>);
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
    expect(three.onChoose).not.toHaveBeenCalled();
  });

  it("leads with All mailboxes when several mailboxes can be read, shows the total, and chooses it as all", async () => {
    const menu = open([box("a"), box("b")], { email: "All mailboxes", selectedId: "all", allMail: { count: 6 } });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("All mailboxes");
    const all = await screen.findByTestId("mail-account-all");
    expect(all).toHaveTextContent("All mailboxes");
    expect(all).toHaveTextContent("6");
    // It is the first thing in the list, ahead of every mailbox, and is the one marked selected.
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows[0]).toBe(all);
    expect(all.querySelector('[aria-label="Selected"]')).not.toBeNull();
    fireEvent.click(rows[1]!);
    expect(menu.onChoose).toHaveBeenCalledWith("a");
  });

  it("counts what is unread when it filters a list, never what needs the owner, and leaves out what is not known", async () => {
    render(<MailboxProvider value={{ email: "a@example.test", accounts: [box("a"), box("b")], selectedId: "a", allMail: { count: 6 }, counts: { a: 4, b: 2 } }}>
      <MailboxSwitch filter={{ unread: { a: 1200, b: null } }} />
    </MailboxProvider>);
    const chip = screen.getByTestId("mail-account-chip");
    expect(chip).toHaveAttribute("data-on");
    fireEvent.keyDown(chip, { key: "Enter" });
    expect((await screen.findAllByRole("menuitemradio")).map((row) => row.textContent)).toEqual(["All mailboxes", "a@example.test, 1,200 unread1,200", "b@example.test"]);
  });

  it("shows nothing for a single mailbox, whose address would say nothing new, and nothing for none", () => {
    const show = (accounts: MailHeaderAccount[]) => render(<MailboxProvider value={{ email: "a@example.test", accounts, selectedId: "a", onAddAccount: vi.fn() }}><MailboxSwitch /></MailboxProvider>);
    show([box("a")]);
    expect(screen.queryByTestId("mail-account-chip")).toBeNull();
    expect(screen.queryByText("a@example.test")).toBeNull();
    cleanup();
    show([]);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
