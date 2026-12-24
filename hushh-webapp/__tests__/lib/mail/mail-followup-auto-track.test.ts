import { beforeEach, expect, it, vi } from "vitest";
import { promoteBrief } from "@/lib/mail/mail-auto-track";
import { parseMailBrief } from "@/lib/mail/mail-brief-client";

const api = vi.hoisted(() => ({ track: vi.fn(), load: vi.fn(), promoteMail: vi.fn(), accounts: vi.fn() }));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: api }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: api }));
vi.mock("@/lib/services/private-google-connections", () => ({ privateMailAccounts: api.accounts }));
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const box = { account: "x", connection: "y", address: "owner@example.test" };
const source = "ms1." + "x".repeat(24);
const evidence = { source_id: source, quote: "Send your order number.", from: "Vendor",
  on: "2026-12-20", direction: "received" };
const ask = { id: "a", title: "Send order number", reason: "Supplier needs an order number.",
  kind: "reply", term: null, due: null, status: "open", evidence: [evidence], auto_track: true };
function brief(obligations: unknown[], role = "direct") {
  return parseMailBrief({
    account: box.account, generated_at: "2026-12-20T00:00:00Z", coverage: { messages: 1, window_days: 7, may_be_partial: false },
    attention: [{ ...ask, person: "Vendor", context: null, asked_role: role, obligations,
      action: { kind: "draft_reply", source_id: source, draft: null } }], updates: [],
  });
}
function run(value: ReturnType<typeof brief>) {
  return promoteBrief(value, box, session, new AbortController().signal, () => true);
}
beforeEach(() => {
  vi.resetAllMocks();
  api.load.mockResolvedValue({ tasks: [] });
  api.accounts.mockResolvedValue([{ status: "connected", accountId: "x", credentialId: "y", capabilities: { read: true } }]);
  api.track.mockImplementation(async (_box, source, title, _signal, _quotes, known) => ({
    ...box, source, title, quote: known.quote, waiting_on: known.kind === "reply" ? "owner" : "participant",
  }));
  api.promoteMail.mockResolvedValue({ success: true });
});
it("promotes each independently verified open request once per message", async () => {
  const second = { ...ask, id: "b", title: "Follow up on the permit", kind: "follow_up",
    evidence: [{ ...evidence, direction: "sent", quote: "Can you send the permit?" }] };
  await run(brief([ask, ask, second]));
  expect(api.track).toHaveBeenCalledTimes(2);
  expect(api.promoteMail).toHaveBeenCalledOnce();
  expect(api.promoteMail.mock.calls[0][2]).toMatchObject([{ waiting_on: "owner" }, { waiting_on: "participant" }]);
});
it("skips unstamped, resolved, cc-only, incomplete, mismatched and previously dismissed requests", async () => {
  await run(brief([{ ...ask, auto_track: undefined }, { ...ask, status: "resolved", resolution: evidence }]));
  await run(brief([ask], "cc_only"));
  const incomplete = brief([ask]);
  await run({ ...incomplete, coverage: { ...incomplete.coverage, mayBePartial: true } });
  await run({ ...brief([ask]), scanInProgress: true });
  await run({ ...brief([ask]), account: "other" });
  api.load.mockResolvedValue({ tasks: [{ status: "deleted", mailFollowup: { ...box, quote: evidence.quote, source } }] });
  await run(brief([ask]));
  expect(api.track).not.toHaveBeenCalled();
  expect(api.promoteMail).not.toHaveBeenCalled();
});
it("refuses a different quote or revoked mailbox grant before persisting", async () => {
  api.track.mockResolvedValueOnce({ ...box, title: ask.title, waiting_on: "owner", quote: "Different", source });
  await expect(run(brief([ask]))).rejects.toThrow("verified");
  api.accounts.mockResolvedValue([]);
  await expect(run(brief([ask]))).rejects.toThrow("access changed");
  expect(api.promoteMail).not.toHaveBeenCalled();
});

it("promotes a verified ask on a completed sync even when other threads are recovering", async () => {
  const data = brief([ask, { ...ask, auto_track: undefined }]);
  const partial = {
    ...data,
    verification: { recovering: true, threads: 2 },
    incomplete: ["attention" as const],
    coverage: { ...data.coverage, mayBePartial: true, syncComplete: true },
  };
  await run({ ...partial, scanInProgress: true });
  await run({ ...partial, scanPaused: true });
  await run({ ...partial, coverage: { ...partial.coverage, syncComplete: false } });
  await run({ ...data, coverage: { ...data.coverage, syncComplete: false } });
  expect(api.track).not.toHaveBeenCalled();
  await run(partial);
  expect(api.track).toHaveBeenCalledOnce();
  expect(api.promoteMail).toHaveBeenCalledOnce();
});

it("honors an exact Overview dismissal or active snooze, scoped to mailbox and message", async () => {
  const decision = {
    sourceAgent: "gmail", status: "deleted",
    mailReminder: { account: box.account, connection: box.connection, subject: "attention", state: "dismissed", item: ask.id, stamp: source },
  };
  api.load.mockResolvedValueOnce({ tasks: [decision] });
  await run(brief([ask]));
  api.load.mockResolvedValueOnce({ tasks: [{ ...decision, status: "pending",
    personalReminder: { state: "pending", dueAt: new Date(Date.now() + 60_000).toISOString() },
    mailReminder: { ...decision.mailReminder, state: "snoozed" } }] });
  await run(brief([ask]));
  expect(api.track).not.toHaveBeenCalled();
  api.load.mockResolvedValueOnce({ tasks: [
    { ...decision, mailReminder: { ...decision.mailReminder, connection: "old" } },
    { ...decision, mailReminder: { ...decision.mailReminder, stamp: "another-source" } },
  ] });
  await run(brief([ask]));
  expect(api.track).toHaveBeenCalledOnce();
});

it("does not write verified requests after the unlocked session or grant changes", async () => {
  const controller = new AbortController();
  api.track.mockImplementationOnce(async () => {
    controller.abort();
    return { ...box, source, title: ask.title, quote: evidence.quote, waiting_on: "owner" };
  });
  await promoteBrief(brief([ask]), box, session, controller.signal, () => true);
  expect(api.promoteMail).not.toHaveBeenCalled();
});
