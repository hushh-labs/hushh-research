/**
 * Disconnect is the one action here that deletes data, so it names the mailbox twice: on its row and in the confirmation.
 * Nothing is disconnected until the owner confirms, and only the mailbox that was named.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailHero } from "@/components/gmail/mail-hero";
import { MailManageMailboxes } from "@/components/gmail/mail-manage-mailboxes";

// The confirmation dialog's focus scope restores focus on a 0 ms timer after it unmounts. Let that
// timer run while the DOM still exists, or it fires after teardown and fails the whole shard.
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("Manage mailboxes", () => {
  it("disconnects only the mailbox the owner named, and only after they confirm", async () => {
    const onDisconnect = vi.fn().mockResolvedValue(true);
    render(<MailManageMailboxes mailboxes={[{ id: "a", email: "a@example.test" }, { id: "b", email: "b@example.test" }]} busy={false} onDisconnect={onDisconnect} />);
    fireEvent.click(screen.getByTestId("mail-manage-mailboxes"));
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
      <MailHero variant="overview" keep action={<button type="button">Review emails</button>}><h2>2 emails need you</h2></MailHero>
      <MailManageMailboxes mailboxes={[{ id: "a", email: "a@example.test" }]} busy={false} onDisconnect={vi.fn()} />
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

  it("adds another mailbox, and offers it only while one fits", async () => {
    const onAdd = vi.fn();
    const box = [{ id: "a", email: "a@example.test" }];
    const { rerender } = render(<MailManageMailboxes mailboxes={box} busy={false} onDisconnect={vi.fn()} onAdd={onAdd} />);
    fireEvent.click(screen.getByTestId("mail-manage-mailboxes"));
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    expect(onAdd).toHaveBeenCalledOnce();
    rerender(<MailManageMailboxes mailboxes={box} busy={false} onDisconnect={vi.fn()} />);
    fireEvent.click(screen.getByTestId("mail-manage-mailboxes"));
    expect(await screen.findByText("a@example.test")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });
});
