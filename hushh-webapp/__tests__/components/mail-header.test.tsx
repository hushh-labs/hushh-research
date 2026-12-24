/**
 * The mailbox menu: a switch for every mailbox with what needs the owner, and Add account only while another
 * mailbox still fits. A lapsed mailbox has no switch: choosing it signs it in again. Disconnect and Reconnect are
 * not in the menu.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailAddress, MailboxProvider, MailboxSwitch, type MailHeaderAccount, type MailHeaderProps } from "@/components/gmail/mail-header";

const box = (id: string, over: Partial<MailHeaderAccount> = {}): MailHeaderAccount => ({ id, email: `${id}@example.test`, ...over });

function open(accounts: MailHeaderAccount[], extra: Partial<MailHeaderProps> = {}) {
  const handlers = { onShow: vi.fn(), onAddAccount: vi.fn(), onReconnectAccount: vi.fn() };
  render(<MailboxProvider value={{ accounts, shown: ["a"], counts: { a: 4, b: 2 }, ...handlers, ...extra }}><MailboxSwitch /></MailboxProvider>);
  fireEvent.click(screen.getByTestId("mail-account-chip"));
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

  it("tells Mail at each switch, stays open, and never switches the last one off", async () => {
    const onShow = vi.fn();
    function Live() {
      const [shown, setShown] = useState<readonly string[]>(["a", "b", "c"]);
      // A place in Mail can start over with every mix. The menu has to outlive it.
      return (
        <MailboxProvider value={{ accounts: [box("a"), box("b"), box("c")], shown, counts: { a: 1, b: 2 }, onShow: (ids) => { onShow(ids); setShown(ids); } }}>
          <MailboxSwitch key={shown.join()} />
        </MailboxProvider>
      );
    }
    render(<Live />);
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("All mailboxes");
    fireEvent.click(screen.getByTestId("mail-account-chip"));
    expect(rows().map((row) => row.textContent)).toEqual(["a@example.test1 needs you", "b@example.test2 need you", "c@example.test"]);
    const menu = screen.getByRole("menu", { name: "Mailboxes" });
    fireEvent.click(rows()[1]!);
    expect(onShow).toHaveBeenLastCalledWith(["a", "c"]);
    fireEvent.click(rows()[0]!);
    expect(onShow).toHaveBeenLastCalledWith(["c"]);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(on()).toEqual([false, false, true]);
    expect(rows()[2]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(rows()[2]!);
    expect(onShow).toHaveBeenCalledTimes(2);
    close();
    expect(screen.queryByRole("menu")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("mail-account-chip")).toHaveFocus());
  });

  it("shortens a long address before the @ and says all of it", () => {
    render(<MailAddress email="maximiliana.featherstonehaugh@northfold.example.com" />);
    expect(screen.getByText("@northfold.example.com")).toBeInTheDocument();
    expect(screen.getByTitle("maximiliana.featherstonehaugh@northfold.example.com")).toBeInTheDocument();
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
