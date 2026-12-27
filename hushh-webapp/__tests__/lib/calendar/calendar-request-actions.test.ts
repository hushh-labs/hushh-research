import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ load: vi.fn(), trackMail: vi.fn(), setStatus: vi.fn(), track: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  TodoListPkmService: { load: mocks.load, trackMail: mocks.trackMail, setStatus: mocks.setStatus },
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { track: mocks.track } }));
vi.mock("@/lib/mail/mail-card-record", () => ({ trackedFor: () => undefined }));

import type { MailRequest } from "@/lib/calendar/calendar-mail-requests";
import { completeMailRequest, holdsMailbox } from "@/lib/calendar/calendar-request-actions";
import { PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const box = { account: "default", connection: "login-a", address: "owner@example.com" };
const request = {
  box, source: "message-1", quote: "Please send the report", detail: "", kind: "action",
  action: { id: "mail:1", title: "Send the report", due: null },
} as unknown as MailRequest;
const found = { account: "default", connection: "login-a", source: "message-1", key: "key-1" };
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" } as never;
let lanes = [{ mailbox: { accountId: "default", credentialId: "login-a" } }];
const done = () => completeMailRequest(session, request, new AbortController().signal, () => holdsMailbox(lanes, box));
const reconnect = () => { lanes = [{ mailbox: { accountId: "default", credentialId: "login-b" } }]; };

describe("marking an email request done", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.load.mockResolvedValueOnce({ tasks: [] }).mockResolvedValue({
      tasks: [{ mailFollowup: { key: "key-1", account: "default", connection: "login-a" } }],
    });
    mocks.track.mockResolvedValue(found);
    mocks.trackMail.mockResolvedValue({ success: true });
    mocks.setStatus.mockResolvedValue({ success: true });
    lanes = [{ mailbox: { accountId: "default", credentialId: "login-a" } }];
  });

  it("keeps the request and marks it done", async () => {
    await done();
    expect(mocks.setStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "done" }));
  });

  it("saves nothing when the vault locks while the request is being found", async () => {
    mocks.track.mockImplementation(async () => { advanceVaultSessionEpoch(); return found; });
    await expect(done()).rejects.toThrow("Your vault changed");
    expect(mocks.trackMail).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it("does not make the second save when the vault locks during the first", async () => {
    mocks.trackMail.mockImplementation(async () => { advanceVaultSessionEpoch(); return { success: true }; });
    await expect(done()).rejects.toThrow("Your vault changed");
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it("saves nothing when the mailbox is reconnected while the request is being found", async () => {
    mocks.track.mockImplementation(async () => { reconnect(); return found; });
    await expect(done()).rejects.toThrow("Your mailbox changed. Open the request again.");
    expect(mocks.trackMail).not.toHaveBeenCalled();
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it("keeps the first save and does not mark it done when the mailbox changes after it", async () => {
    for (const change of [reconnect, () => window.dispatchEvent(new Event(PRIVATE_MAIL_GRANTS_CHANGED))]) {
      mocks.load.mockReset().mockResolvedValueOnce({ tasks: [] }).mockResolvedValue({
        tasks: [{ mailFollowup: { key: "key-1", account: "default", connection: "login-a" } }],
      });
      mocks.trackMail.mockReset().mockImplementation(async () => { change(); return { success: true }; });
      lanes = [{ mailbox: { accountId: "default", credentialId: "login-a" } }];
      await expect(done()).rejects.toThrow("saved but not marked done");
      expect(mocks.trackMail).toHaveBeenCalledTimes(1);
      expect(mocks.setStatus).not.toHaveBeenCalled();
    }
  });
});
