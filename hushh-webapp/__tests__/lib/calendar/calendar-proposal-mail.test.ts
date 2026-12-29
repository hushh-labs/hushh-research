import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  accounts: vi.fn(), status: vi.fn(), account: vi.fn(), prepare: vi.fn(), send: vi.fn(), current: vi.fn(),
}));
vi.mock("@/lib/services/private-google-connections", async original => ({
  ...await original<typeof import("@/lib/services/private-google-connections")>(), privateGoogleAccounts: mock.accounts,
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { account: mock.account } }));
vi.mock("@/lib/services/gmail-receipts-service", () => ({ GmailReceiptsService: { getStatus: mock.status } }));
vi.mock("@/lib/services/email-delivery-service", async original => ({
  ...await original<typeof import("@/lib/services/email-delivery-service")>(),
  EmailDeliveryService: { prepare: mock.prepare, send: mock.send },
}));
vi.mock("@/lib/auth/session-owner", async original => ({
  ...await original<typeof import("@/lib/auth/session-owner")>(),
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner" }), isValidatedAuthSessionOwnerCurrent: mock.current,
}));

import { EmailDeliveryError } from "@/lib/services/email-delivery-service";
import { reviewProposal, sendProposal } from "@/lib/calendar/calendar-proposal-mail";

const address = "work@example.test";
const login = { accountId: "work", credentialId: "work-login", email: address, status: "connected", capabilities: { manage: true }, isDefault: false };
const opening = { start_at: "2030-12-29T17:30:00Z", end_at: "2030-12-29T18:00:00Z" };
const ctx: Parameters<typeof reviewProposal>[0] = {
  userId: "owner", accountId: "calendar", expectedAccountEmail: "Work@example.test", custody: "private",
  zone: "Asia/Kolkata", startAt: "", endAt: "", getIdToken: async () => "auth",
  event: { id: "meeting", title: "Project report", calendar_id: "primary", can_respond: true, response_status: "accepted",
    start: { dateTime: "2030-12-29T15:00:00Z" }, end: { dateTime: "2030-12-29T15:30:00Z" },
    organizer: { email: "maya@example.test", displayName: "Maya" }, conflicts: [] },
};
const shared = { ...ctx, custody: "shared" as const, getVaultOwnerToken: () => "vault" };
const action = { senderLabel: address, actionId: "confirmed" };
beforeEach(() => {
  vi.clearAllMocks();
  mock.current.mockReturnValue(true);
  mock.accounts.mockResolvedValue([{ ...login, isDefault: true, email: "home@example.test", accountId: "home" }, login]);
  mock.prepare.mockResolvedValue(action);
  mock.status.mockResolvedValue({ connected: true, google_email: address, send_permission_granted: true });
  mock.send.mockResolvedValue({ actionId: action.actionId, outcomeUnknown: false });
});

describe("Calendar proposal delivery", () => {
  it("binds the non-default mailbox even on an answered invitation and reuses the same key after response loss", async () => {
    const one = await reviewProposal(ctx, opening);
    expect(one.draft.body).toBe("Hi Maya,\n\nCould we meet on Sun 29 Dec, 11:00–11:30 PM IST instead?");
    expect(mock.prepare).not.toHaveBeenCalled();
    mock.send.mockRejectedValueOnce(new Error("response lost"));
    expect((await sendProposal(ctx, one, one.draft.body))?.action).toBe("stop");
    mock.prepare.mockRejectedValueOnce(new EmailDeliveryError("spent", 409, "EMAIL_ACTION_OUTCOME_UNKNOWN"));
    const two = await reviewProposal(ctx, opening);
    expect((await sendProposal(ctx, two, "Edited"))?.action).toBe("stop");
    const [first, second] = mock.prepare.mock.calls.map(([params]) => params);
    expect(first).toMatchObject({ requireDraftKey: true, draft: { to: "maya@example.test",
      senderMailbox: { account: "work", connection: "work-login", address }, proposalId: expect.stringMatching(/^gmod_[0-9a-f]{40}$/) } });
    expect(second.draft.proposalId).toBe(first.draft.proposalId);
    expect(mock.send).toHaveBeenCalledTimes(1);
  });

  it("resolves an older login without an email using only its own credential", async () => {
    mock.accounts.mockResolvedValue([{ ...login, email: null }]);
    mock.account.mockResolvedValue({ account: "work", connection: "work-login", address });
    expect((await reviewProposal(ctx, opening)).sender?.address).toBe(address);
    mock.account.mockResolvedValue({ account: "other", connection: "work-login", address });
    expect((await reviewProposal(ctx, opening)).sender).toBeUndefined();
  });

  it("separates failed checks, missing accounts and grants needing reconnect", async () => {
    mock.accounts.mockRejectedValueOnce(new Error("offline"));
    expect((await reviewProposal(ctx, opening)).problem?.action).toBe("retry");
    mock.accounts.mockResolvedValue([{ ...login, email: "home@example.test" }]);
    expect((await reviewProposal(ctx, opening)).problem?.action).toBe("connect");
    for (const row of [{ ...login, status: "needs_reauth" }, { ...login, credentialId: null, custody: "hub" },
      { ...login, capabilities: { manage: false } }]) {
      mock.accounts.mockResolvedValue([row]);
      const blocked = await reviewProposal(ctx, opening);
      expect(blocked.problem?.action).toBe("reconnect");
      await sendProposal(ctx, blocked, "Do not send");
    }
    expect(mock.prepare).not.toHaveBeenCalled();
  });

  it("accepts only a single organizer address", async () => {
    const event = { ...ctx.event, organizer: { email: "one@example.test,two@example.test" } };
    const blocked = await reviewProposal({ ...ctx, event }, opening);
    expect(blocked.problem?.action).toBe("stop");
    expect(mock.accounts).not.toHaveBeenCalled();
  });

  it("refuses a changed sender or recipient, expired time, empty text and a signed-out owner", async () => {
    const one = await reviewProposal(ctx, opening);
    await sendProposal({ ...ctx, expectedAccountEmail: "other@example.test" }, one, "Edited");
    await sendProposal({ ...ctx, event: { ...ctx.event, organizer: { email: "other@example.test" } } }, one, "Edited");
    await sendProposal(ctx, { ...one, opening: { ...opening, start_at: "2000-01-01" } }, "Edited");
    await sendProposal(ctx, one, " ");
    expect(mock.prepare).not.toHaveBeenCalled();
    mock.current.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await sendProposal(ctx, one, "Edited");
    mock.prepare.mockResolvedValue({ ...action, senderLabel: "home@example.test" });
    await sendProposal(ctx, one, "Edited");
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("requires the shared mailbox permission, vault and reviewed sender token", async () => {
    mock.status.mockResolvedValueOnce({ connected: true, google_email: address, send_permission_granted: false });
    expect((await reviewProposal(shared, opening)).problem?.action).toBe("reconnect");
    const one = await reviewProposal(shared, opening);
    await sendProposal({ ...shared, getVaultOwnerToken: () => null }, one, "Edited");
    expect(mock.prepare).not.toHaveBeenCalled();
    await sendProposal(shared, one, "Edited");
    expect(mock.send).not.toHaveBeenCalled();
    mock.prepare.mockResolvedValue({ ...action, senderToken: "bound" });
    expect(await sendProposal(shared, one, "Edited")).toBeNull();
    expect(mock.send.mock.calls[0]![0]).toMatchObject({ senderToken: "bound", vaultOwnerToken: "vault" });
    expect(mock.prepare.mock.calls[0]![0].idempotencyKey).toBe(mock.prepare.mock.calls[1]![0].idempotencyKey);
  });

  it.each(["IDEMPOTENCY_PAYLOAD_MISMATCH", "ACTION_NOT_SENDABLE"])("stops on a previous proposal conflict (%s)", async code => {
    const one = await reviewProposal(shared, opening);
    mock.prepare.mockRejectedValueOnce(new EmailDeliveryError("conflict", 409, code));
    expect(await sendProposal(shared, one, "Edited")).toMatchObject({ action: "stop", message: expect.stringContaining("Sent Mail") });
    expect(mock.send).not.toHaveBeenCalled();
  });

  it("never calls an unknown receipt sent or treats it as a safe retry", async () => {
    const one = await reviewProposal(ctx, opening);
    mock.send.mockResolvedValue({ actionId: action.actionId, outcomeUnknown: true });
    expect((await sendProposal(ctx, one, "Edited"))?.action).toBe("stop");
    mock.send.mockResolvedValue({ actionId: "wrong", outcomeUnknown: false });
    expect((await sendProposal(ctx, one, "Edited"))?.action).toBe("stop");
  });
});
