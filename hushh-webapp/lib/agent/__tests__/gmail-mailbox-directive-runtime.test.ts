import { describe, expect, it, vi } from "vitest";

import { runGmailMailboxDirective } from "@/lib/agent/gmail-mailbox-directive-runtime";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";

vi.mock("@/lib/services/email-delivery-service", () => ({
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
