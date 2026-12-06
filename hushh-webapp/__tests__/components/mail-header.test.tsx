/**
 * The mailbox menu: every mailbox with what needs the owner, the chosen one checked, and Add account
 * only while another mailbox still fits. A lapsed mailbox is never selected: choosing it signs it in again.
 * Disconnect and Reconnect are not in the menu: with several mailboxes a row could not say which one it affects.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailHeader, type MailHeaderAccount } from "@/components/gmail/mail-header";

const box = (id: string, over: Partial<MailHeaderAccount> = {}): MailHeaderAccount => ({ id, email: `${id}@example.test`, ...over });

function open(accounts: MailHeaderAccount[], extra: Partial<Parameters<typeof MailHeader>[0]> = {}) {
  const handlers = { onChoose: vi.fn(), onAddAccount: vi.fn(), onReconnectAccount: vi.fn() };
  render(<MailHeader email="a@example.test" attentionCount={4} accounts={accounts} selectedId="a" counts={{ a: 4, b: 2 }} {...handlers} {...extra} />);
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

  it("leads with All Mail when several mailboxes can be read, shows the total, and chooses it as all", async () => {
    const menu = open([box("a"), box("b")], { email: "All Mail", selectedId: "all", allMail: { count: 6 } });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("All Mail");
    const all = await screen.findByTestId("mail-account-all");
    expect(all).toHaveTextContent("All Mail");
    expect(all).toHaveTextContent("6");
    // It is the first thing in the list, ahead of every mailbox, and is the one marked selected.
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows[0]).toBe(all);
    expect(all.querySelector('[aria-label="Selected"]')).not.toBeNull();
    fireEvent.click(rows[1]!);
    expect(menu.onChoose).toHaveBeenCalledWith("a");
  });

  it("has no All Mail row for a single mailbox", async () => {
    open([box("a")]);
    await screen.findAllByTestId("mail-account-option");
    expect(screen.queryByTestId("mail-account-all")).toBeNull();
  });
});
