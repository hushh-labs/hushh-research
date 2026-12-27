/**
 * Disconnect is the one action here that deletes data, so it names the mailbox twice: on its row and in the confirmation.
 * Nothing is disconnected until the owner confirms, and only the mailbox that was named.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailHero } from "@/components/gmail/mail-hero";
import { MailManageMailboxes, type ManagedMailbox } from "@/components/gmail/mail-manage-mailboxes";
import { mailboxNames, type MailboxNames } from "@/lib/mail/mailbox-names";

const mail = vi.hoisted(() => ({ session: null as { mailboxNames: MailboxNames } | null }));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => mail.session }));

// The confirmation dialog's focus scope restores focus on a 0 ms timer after it unmounts. Let that
// timer run while the DOM still exists, or it fires after teardown and fails the whole shard.
afterEach(async () => {
  cleanup();
  mail.session = null;
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const box = (id: string, over: Partial<ManagedMailbox> = {}): ManagedMailbox => ({ id, email: `${id}@example.test`, detail: "Connected", ...over });

describe("Manage mailboxes", () => {
  it("says how each mailbox stands, and signs in only the one that needs it", () => {
    const onSignIn = vi.fn();
    const onOpenChange = vi.fn();
    render(<MailManageMailboxes open onOpenChange={onOpenChange} busy={false} onDisconnect={vi.fn()} onSignIn={onSignIn} mailboxes={[
      box("a", { detail: "Connected · Primary · Reading & changes" }), box("b", { detail: "Needs sign-in", needsSignIn: true }),
    ]} />);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "a@example.testConnected · Primary · Reading & changesDisconnect", "b@example.testNeeds sign-inSign inDisconnect",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Sign in to b@example.test" }));
    expect(onSignIn).toHaveBeenCalledExactlyOnceWith("b");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("disconnects only the mailbox the owner named, and only after they confirm", async () => {
    const onDisconnect = vi.fn().mockResolvedValue(true);
    render(<MailManageMailboxes open onOpenChange={vi.fn()} mailboxes={[box("a"), box("b")]} busy={false} onDisconnect={onDisconnect} />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect b@example.test" }));
    expect(await screen.findByText("Disconnect b@example.test?")).toBeTruthy();
    expect(onDisconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep connected" }));
    expect(onDisconnect).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect a@example.test" }));
    fireEvent.click(screen.getByTestId("mail-disconnect-confirm-action"));
    await waitFor(() => expect(onDisconnect).toHaveBeenCalledOnce());
    expect(onDisconnect).toHaveBeenCalledWith("a");
  });

  it("brings a dismissed banner back, and keeps what the banner offered meanwhile", () => {
    render(<>
      <MailHero keep action={<button type="button">Review emails</button>}><h2>2 emails need you</h2></MailHero>
      <MailManageMailboxes open={false} onOpenChange={vi.fn()} mailboxes={[box("a")]} busy={false} onDisconnect={vi.fn()} />
    </>);
    expect(screen.queryByRole("button", { name: "Show banner" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide banner" }));
    expect(window.localStorage.getItem("hushh:mail-banner")).toBe("hidden");
    expect(screen.queryByRole("button", { name: "Hide banner" })).toBeNull();
    expect(screen.getByRole("button", { name: "Review emails" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "2 emails need you" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show banner" }));
    expect(screen.getByRole("button", { name: "Hide banner" })).toBeVisible();
  });

  it("offers to bring the banner back only where there is one", () => {
    window.localStorage.setItem("hushh:mail-banner", "hidden");
    render(<MailManageMailboxes open={false} onOpenChange={vi.fn()} bannerHere={false} mailboxes={[box("a")]} busy={false} onDisconnect={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Show banner" })).toBeNull();
  });

  it("adds another mailbox, and offers it only while one fits", async () => {
    const onAdd = vi.fn();
    const mailboxes = [box("a")];
    const { rerender } = render(<MailManageMailboxes open onOpenChange={vi.fn()} mailboxes={mailboxes} busy={false} onDisconnect={vi.fn()} onAdd={onAdd} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    expect(onAdd).toHaveBeenCalledOnce();
    rerender(<MailManageMailboxes open onOpenChange={vi.fn()} mailboxes={mailboxes} busy={false} onDisconnect={vi.fn()} />);
    expect(await screen.findByText("a@example.test")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });

  it("renames a mailbox, refuses a name another one has, and says when it was not saved", async () => {
    mail.session = { mailboxNames: mailboxNames(["a@example.test", "sam@gmail.com"], []) };
    const onRename = vi.fn().mockResolvedValue(undefined);
    render(<MailManageMailboxes open onOpenChange={vi.fn()} mailboxes={[box("a"), box("b", { email: "sam@gmail.com" })]} busy={false} onDisconnect={vi.fn()} onRename={onRename} />);
    const rename = () => screen.getByRole("button", { name: "Rename Work (a@example.test)" });
    fireEvent.click(rename());
    const field = screen.getByRole("textbox", { name: "Name for a@example.test" });
    expect(field).toHaveValue("Work");
    const save = (name: string) => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: name } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    };
    save(" personal ");
    expect(screen.getByRole("alert")).toHaveTextContent("Another mailbox is called personal.");
    expect(onRename).not.toHaveBeenCalled();
    save("  Side   shop ");
    expect(onRename).toHaveBeenLastCalledWith("a", "Side shop");
    await waitFor(() => expect(rename()).toHaveFocus());
    onRename.mockRejectedValue(new Error("That didn’t save. Try again."));
    fireEvent.click(rename());
    save("");
    expect(onRename).toHaveBeenLastCalledWith("a", "");
    expect(await screen.findByRole("alert")).toHaveTextContent("That didn’t save. Try again.");
    // The address is there when something is about to be deleted.
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Personal (sam@gmail.com)" }));
    expect(await screen.findByText("Disconnect Personal (sam@gmail.com)?")).toBeTruthy();
  });
});
