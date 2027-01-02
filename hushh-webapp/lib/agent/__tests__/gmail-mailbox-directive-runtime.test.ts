import { describe, expect, it, vi } from "vitest";

import { gmailMailboxDetails, runGmailMailboxDirective } from "@/lib/agent/gmail-mailbox-directive-runtime";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";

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
          proposalId: "gmod_example1",
          action: "add_label",
          label: "Receipts",
          messages: [{ subject: "Invoice" }, { subject: "Receipt" }],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
      auth,
    );

    expect(EmailDeliveryService.executeMailboxProposal).toHaveBeenCalledWith({
      ...auth,
      proposalId: "gmod_example1",
    });
    expect(result).toMatchObject({
      delegate_agent_id: "agent_email",
      status: "completed",
      detail: "Added the label “Receipts” to 2 emails.",
    });
  });

  it("tells two emails with one sender and subject apart by when they came", () => {
    const invoice = { subject: "Your invoice", sender: "Shop" };
    const notes = gmailMailboxDetails({ messages: [
      { ...invoice, receivedAt: "2026-12-01T09:00:00+00:00" }, { ...invoice, receivedAt: "2026-12-01T17:30:00+00:00" },
      { ...invoice, receivedAt: null }, { ...invoice, receivedAt: "not a date" }, invoice,
    ] });
    expect(notes[0]).toMatch(/^Shop · Your invoice · .*2026/);
    expect(notes[1]).toMatch(/^Shop · Your invoice · .*:30/);
    expect(new Set(notes.slice(0, 2)).size).toBe(2);
    expect(notes.slice(2)).toEqual(Array(3).fill("Shop · Your invoice"));
  });

  it("only offers the sealed inverse of an exact, fully confirmed archive", async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const undo = { proposalId: "gmod_inverse1", count: 1, expiresAt };
    const review = { kind: "action" as const, payload: {
      type: "gmail.execute_mailbox_proposal", proposalId: "gmod_original", action: "archive",
      messages: [{ subject: "Reviewed" }], expiresAt,
    } };
    const execute = vi.mocked(EmailDeliveryService.executeMailboxProposal);
    execute.mockResolvedValueOnce({ action: "archive", count: 1, undo });
    expect(await runGmailMailboxDirective(review, auth)).toMatchObject({ mailboxUndo: undo });
    execute.mockResolvedValueOnce({ action: "archive", count: 2, undo });
    await expect(runGmailMailboxDirective(review, auth)).rejects.toThrow("Check Gmail");
    execute.mockClear();
    review.payload.expiresAt = new Date(0).toISOString();
    await expect(runGmailMailboxDirective(review, auth)).rejects.toThrow("invalid");
    expect(execute).not.toHaveBeenCalled();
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
