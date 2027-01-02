import { describe, expect, it, vi } from "vitest";

import { gmailMailboxDetails, gmailUndoFailure, runGmailMailboxDirective, runGmailUndo } from "@/lib/agent/gmail-mailbox-directive-runtime";
import { EmailDeliveryError, EmailDeliveryService } from "@/lib/services/email-delivery-service";

vi.mock("@/lib/services/email-delivery-service", async (original) => ({
  ...(await original<typeof import("@/lib/services/email-delivery-service")>()),
  EmailDeliveryService: { executeMailboxProposal: vi.fn() },
}));

const auth = { firebaseIdToken: "firebase", vaultOwnerToken: "HCT:test" };

describe("runGmailMailboxDirective", () => {
  it("executes only the reviewed proposal id and reports the outcome per action", async () => {
    vi.mocked(EmailDeliveryService.executeMailboxProposal).mockResolvedValue({
      action: "add_label",
      count: 2,
    });

    const result = await runGmailMailboxDirective(
      {
        kind: "action",
        payload: {
          type: "gmail.execute_mailbox_proposal",
          proposalId: "gmod_example",
          action: "add_label",
          label: "Receipts",
          messages: [{ subject: "Invoice" }],
        },
      },
      auth,
    );

    expect(EmailDeliveryService.executeMailboxProposal).toHaveBeenCalledWith({
      ...auth,
      proposalId: "gmod_example",
    });
    expect(result).toMatchObject({
      delegate_agent_id: "agent_email",
      status: "completed",
      detail: "Added the label “Receipts” to 2 emails.",
    });
  });

  it("offers the agent's Undo, and runs it by its own id", async () => {
    const execute = vi.mocked(EmailDeliveryService.executeMailboxProposal);
    const payload = { type: "gmail.execute_mailbox_proposal", proposalId: "gmod_x", action: "archive" };
    const expires_at = new Date(Date.now() + 60_000).toISOString();
    execute.mockResolvedValueOnce({ action: "archive", count: 2, undo: { proposal_id: "gmod_undo", expires_at } });
    const { gmailUndo } = await runGmailMailboxDirective({ kind: "action", payload }, auth);
    expect(gmailUndo).toEqual({ proposalId: "gmod_undo", expiresAt: expires_at, title: "Archived 2 emails." });
    execute.mockResolvedValueOnce({ action: "undo", count: 2 });
    const stillAsked = () => true;
    await expect(runGmailUndo(gmailUndo!, async () => auth, stillAsked)).resolves.toBe("Undone. 2 emails are back as they were.");
    // Asked once more in the step that sends.
    expect(execute).toHaveBeenLastCalledWith({ ...auth, proposalId: "gmod_undo" }, stillAsked);
    // An agent from before Undo, or one whose time is up, offers nothing.
    for (const undo of [undefined, { proposal_id: "gmod_undo", expires_at: "2001-01-01T00:00:00Z" }]) {
      execute.mockResolvedValueOnce({ action: "archive", count: 2, undo });
      expect(await runGmailMailboxDirective({ kind: "action", payload }, auth)).not.toHaveProperty("gmailUndo");
    }
  });

  it("offers Undo again only when nothing can have changed", () => {
    expect(gmailUndoFailure(Object.assign(new Error("x"), { reasonCode: "vault_locked" })).over).toBe(false);
    expect(gmailUndoFailure(new EmailDeliveryError("used", 409, "GMAIL_ACTION_NOT_PENDING")).text).toMatch(/can’t be undone any more/);
    const uncertain = gmailUndoFailure(new EmailDeliveryError("?", 409, "GMAIL_MAILBOX_OUTCOME_UNKNOWN"));
    expect(uncertain).toMatchObject({ over: true, text: expect.stringMatching(/didn’t confirm/) });
  });

  it("keeps Undo when sign-in failed before anything was asked of Gmail", async () => {
    vi.mocked(EmailDeliveryService.executeMailboxProposal).mockClear();
    const undo = { proposalId: "gmod_undo", expiresAt: "2099-01-01T00:00:00Z", title: "Archived" };
    const failure = await runGmailUndo(undo, () => Promise.reject(new Error("offline")), () => true).catch(gmailUndoFailure);
    expect(failure).toEqual({ text: "This didn’t reach Gmail, so nothing changed. Try again.", over: false });
    expect(EmailDeliveryService.executeMailboxProposal).not.toHaveBeenCalled();
  });

  it("tells two emails with one sender and subject apart by when they came", () => {
    const invoice = { subject: "Your invoice", sender: "Shop" };
    const notes = gmailMailboxDetails({ messages: [
      { ...invoice, receivedAt: "2026-12-01T09:00:00+00:00" }, { ...invoice, receivedAt: "2026-12-01T17:30:00+00:00" },
      { ...invoice, receivedAt: null }, { ...invoice, receivedAt: "not a date" }, invoice,
    ] }).map(({ note }) => note);
    expect(notes[0]).toMatch(/^Shop · .*2026/);
    expect(notes[1]).toMatch(/^Shop · .*:30/);
    expect(new Set(notes.slice(0, 2)).size).toBe(2);
    expect(notes.slice(2)).toEqual(["Shop", "Shop", "Shop"]);
  });

  it("never reaches Gmail for a directive that is not a reviewed proposal", async () => {
    vi.mocked(EmailDeliveryService.executeMailboxProposal).mockClear();
    for (const payload of [
      { type: "gmail.connect", purpose: "modify" },
      { type: "gmail.execute_mailbox_proposal", action: "trash" },
      { type: "gmail.execute_mailbox_proposal", proposalId: "gmod_x", action: "delete" },
    ]) {
      await expect(runGmailMailboxDirective({ kind: "action", payload }, auth)).rejects.toThrow(
        "Mailbox confirmation is invalid",
      );
    }
    expect(EmailDeliveryService.executeMailboxProposal).not.toHaveBeenCalled();
  });
});
