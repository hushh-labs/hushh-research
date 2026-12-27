/**
 * The mailbox menu: a switch for every mailbox with what needs the owner, and Add account only while another
 * mailbox still fits. A lapsed mailbox has no switch: choosing it signs it in again. Disconnect and Reconnect are
 * not in the menu.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TopBarRouteAccessoryHost } from "@/components/app-ui/top-bar-route-accessory";
import { MailAddress, MailboxProvider, MailboxSwitch, type MailHeaderAccount, type MailHeaderProps } from "@/components/gmail/mail-header";
import { mailboxNames, type MailboxNames } from "@/lib/mail/mailbox-names";

const mail = vi.hoisted(() => ({ session: null as { mailboxNames: MailboxNames } | null }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => mail.session }));

const box = (id: string, over: Partial<MailHeaderAccount> = {}): MailHeaderAccount => ({ id, email: `${id}@example.test`, ...over });

function open(accounts: MailHeaderAccount[], extra: Partial<MailHeaderProps> = {}) {
  const handlers = { onShow: vi.fn(), onAddAccount: vi.fn(), onReconnectAccount: vi.fn() };
  render(<MailboxProvider value={{ accounts, shown: ["a"], counts: { a: 4, b: 2 }, ...handlers, ...extra }}><MailboxSwitch /></MailboxProvider>);
  press();
  return handlers;
}
afterEach(() => { cleanup(); mail.session = null; });
const press = () => fireEvent.keyDown(screen.getByTestId("mail-account-chip"), { key: "Enter" });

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
    expect(screen.getByTestId("mail-account-lapsed")).toHaveTextContent("c@example.testNeeds sign-in");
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
      return (
        <MailboxProvider value={{ accounts: [box("a"), box("b"), box("c")], shown, counts: { a: 1, b: 2 }, onShow: (ids) => { onShow(ids); setShown(ids); } }}>
          <MailboxSwitch />
        </MailboxProvider>
      );
    }
    render(<Live />);
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("All mailboxes");
    press();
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

  it("names the mailboxes that are on, and says how many once they do not fit", () => {
    open([box("a"), box("b"), box("c")], { shown: ["b"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("b@example.test");
    cleanup();
    open([box("a"), box("b"), box("c")], { shown: ["a", "c"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("a@example.test, c@example.test");
    cleanup();
    open([box("a"), box("b"), box("c"), box("d")], { shown: ["a", "b", "c"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("3 mailboxes");
  });

  it("lists each mailbox by name with its address under it, and says Work and Personal on the button", async () => {
    const accounts = [box("a"), { id: "b", email: "sam@gmail.com" }, box("c", { needsReconnect: true })];
    mail.session = { mailboxNames: mailboxNames(accounts.map(({ email }) => email), [{ address: "c@example.test", name: "Shop" }]) };
    open(accounts, { shown: ["a", "b"], unavailable: ["c"] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("Work, Personal");
    expect(screen.getByTestId("mail-account-chip")).toHaveAccessibleName("Mailbox Work (a@example.test), Personal (sam@gmail.com). Change");
    expect(screen.getByRole("menu")).toHaveTextContent("Show mail from");
    expect(rows().map((row) => row.textContent)).toEqual(["Work4 need youa@example.test", "Personal2 need yousam@gmail.com"]);
    expect(rows()[1]).toHaveAccessibleName("Personal, sam@gmail.com, 2 need you");
    expect(screen.getByTestId("mail-account-lapsed")).toHaveTextContent("ShopNeeds sign-inc@example.test");
  });

  it("opens Manage mailboxes once the menu has given its focus back", async () => {
    const onManage = vi.fn(() => expect(screen.getByTestId("mail-account-chip")).toHaveFocus());
    open([box("a")], { onManage });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage mailboxes" }));
    await waitFor(() => expect(onManage).toHaveBeenCalledOnce());
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not say All mailboxes while one of them cannot be read, and names the one that was chosen", () => {
    const accounts = [box("a"), box("b"), box("c", { needsReconnect: true })];
    render(<MailboxProvider value={{ accounts, shown: ["a", "b"], unavailable: ["c"], onShow: vi.fn() }}><MailboxSwitch /></MailboxProvider>);
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("a@example.test, b@example.test");
    cleanup();
    render(<MailboxProvider value={{ accounts, shown: [], unavailable: ["c"], onShow: vi.fn() }}><MailboxSwitch /></MailboxProvider>);
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("c@example.test");
  });

  it("names a single mailbox in full, offers another one, and never switches it off", async () => {
    const one = open([box("a")]);
    expect(screen.getByRole("menuitemcheckbox")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitemcheckbox"));
    expect(one.onShow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("mail-add-account"));
    expect(one.onAddAccount).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.getByRole("button", { name: "Mailbox a@example.test. Change" })).toBeVisible());
  });

  it("names a single mailbox that needs sign-in, and signs it in when chosen", () => {
    const one = open([box("a", { needsReconnect: true })], { shown: [] });
    expect(screen.getByTestId("mail-account-chip")).toHaveTextContent("a@example.test");
    fireEvent.click(screen.getByTestId("mail-account-lapsed"));
    expect(one.onReconnectAccount).toHaveBeenCalledWith("a");
  });

  it("shows nothing before there is a mailbox", () => {
    render(<MailboxProvider value={{ accounts: [], shown: [], onAddAccount: vi.fn() }}><MailboxSwitch /></MailboxProvider>);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("sits in the top bar beside the profile picture", () => {
    render(<><div data-testid="bar"><TopBarRouteAccessoryHost /></div><MailboxProvider value={{ accounts: [box("a")], shown: ["a"] }}><MailboxSwitch /></MailboxProvider></>);
    expect(screen.getByTestId("bar")).toContainElement(screen.getByTestId("mail-account-chip"));
  });
});
