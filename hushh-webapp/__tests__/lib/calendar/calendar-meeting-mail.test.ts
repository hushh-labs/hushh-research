import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { readMeetingMail } from "@/lib/calendar/calendar-meeting-mail";

const mail = vi.hoisted(() => ({
  private: vi.fn(), accounts: vi.fn(), account: vi.fn(), search: vi.fn(), shared: vi.fn(),
}));
vi.mock("@/lib/one/connector-custody", () => ({ ownerUsesPrivateConnectorCustody: mail.private }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateMailAccounts: mail.accounts }));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: mail }));
vi.mock("@/lib/mail/mail-overview-client", () => ({ searchMail: mail.shared }));

const address = "work@example.test";
const account = { email: address, status: "connected", accountId: "work", credentialId: "ref", capabilities: { read: true } };
const input = {
  userId: "owner", accountEmail: address, title: "Weekly review", organizer: "guest@example.test",
  signal: new AbortController().signal,
};
const item = { subject: "Weekly review", sender: "Guest" };

describe("Calendar brief mailbox selection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    publishValidatedAuthSessionPrincipal({ ownerId: "owner", firebaseUid: "owner", accountGeneration: 0 });
    mail.private.mockResolvedValue(true);
    mail.accounts.mockResolvedValue([account]);
    mail.account.mockResolvedValue({ address });
    mail.search.mockResolvedValue({ items: [{ ...item, body: "private" }] });
  });

  it("uses the matching private Mail connection and only returns sender and subject", async () => {
    expect(await readMeetingMail(input)).toEqual([item]);
    expect(mail.account).toHaveBeenCalledWith("work", "ref", input.signal);
    expect(mail.search).toHaveBeenCalledWith({ address }, 'subject:"Weekly review" from:guest@example.test', input.signal);
    expect(mail.shared).not.toHaveBeenCalled();
  });

  it("never falls back to another mailbox, a missing grant or a different owner", async () => {
    expect(await readMeetingMail({ ...input, accountEmail: "other@example.test" })).toEqual([]);
    mail.accounts.mockResolvedValue([{ ...account, capabilities: { read: false } }]);
    expect(await readMeetingMail(input)).toEqual([]);
    expect(await readMeetingMail({ ...input, userId: "changed" })).toEqual([]);
    expect(mail.account).not.toHaveBeenCalled();
    expect(mail.shared).not.toHaveBeenCalled();
  });

  it("requires a current vault capability and discards another account's results", async () => {
    mail.private.mockResolvedValue(false);
    expect(await readMeetingMail(input)).toEqual([]);
    expect(mail.shared).not.toHaveBeenCalled();
    const authorized = { ...input, getVaultOwnerToken: () => "test-only" };
    mail.shared.mockResolvedValueOnce({ account: "other@example.test", items: [item] })
      .mockResolvedValueOnce({ account: address, items: [item] });
    expect(await readMeetingMail(authorized)).toEqual([]);
    expect(await readMeetingMail(authorized)).toEqual([item]);
    expect(mail.shared).toHaveBeenCalledWith(expect.objectContaining({ expectedAccount: address }));
  });
});
