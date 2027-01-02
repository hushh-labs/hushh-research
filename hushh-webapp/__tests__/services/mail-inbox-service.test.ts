/**
 * The Inbox client: what it asks the private agent for, and how it words every way that can end.
 * A change is prepared once and confirmed once. A lost answer is never reported as done or refused.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAIL_PAGE_SIZE } from "@/lib/mail/mail-inbox-model";
import { ApiService } from "@/lib/services/api-service";
import { isOwnerPodRoute } from "@/lib/services/pod-app-access";
import {
  MailChangePermissionError,
  MailInboxNotAvailableError,
  MailInboxService,
  MailOutcomeUnknownError,
  MailPageExpiredError,
} from "@/lib/services/mail-inbox-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), wakePod: vi.fn() } }));

const pod = vi.mocked(ApiService.ownerPodRequest);
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "a".repeat(32), connection: "11111111-1111-4111-8111-111111111111", address: "me@example.test" };
const PROPOSAL = "gmod_synthetic_proposal_001";
const signal = () => new AbortController().signal;
const refused = (status: number, code?: string) =>
  Response.json({ detail: code ? { code } : "not found" }, { status });
const prepared = (action = "archive") =>
  Response.json({ status: "confirmation_required", proposal_id: PROPOSAL, action });
const confirmed = (result: object) =>
  Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "executed", action: "archive", ...result } });
const page = {
  items: [{
    source: sid("a"), thread_ref: "t1", subject: "Lunch", sender: "Ada", sender_address: "ada@example.test",
    preview: "Friday?", received_at: "2026-12-14T09:00:00+00:00", unread: true, starred: false,
    has_attachment: false, message_count: 3,
  }],
  next_cursor: "mc1.next", total: 2341,
};

beforeEach(() => { pod.mockReset(); });

describe("the owner's labels and a wide choice", () => {
  it("names a label by its id, and says an older agent needs an update for it", async () => {
    pod.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST"));
    await MailInboxService.page(box, { folder: "label", label: "Label_7" }, signal());
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toEqual({ account: box.account, connection: box.connection, folder: "label", label: "Label_7" });
    await expect(MailInboxService.page(box, { folder: "label", label: "Label_7" }, signal())).rejects.toBeInstanceOf(MailInboxNotAvailableError);
  });

  it("chooses with one read, and an older agent chooses nothing", async () => {
    const choice = { items: [{ source: sid("a"), thread_ref: "t1", unread: true }], more: true };
    pod.mockResolvedValueOnce(Response.json(choice)).mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST"));
    await expect(MailInboxService.choose(box, { folder: "inbox" }, signal())).resolves.toEqual(choice);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toMatchObject({ folder: "inbox", choose: true });
    await expect(MailInboxService.choose(box, { folder: "inbox" }, signal())).rejects.toBeInstanceOf(MailInboxNotAvailableError);
    expect(pod).toHaveBeenCalledTimes(2);
  });

  it("refuses a menu whose label id is not one of the owner's own labels", async () => {
    const menu = (id: string) => Response.json({ menu: { receipts: { count: 500, more: true }, labels: [{ id, name: "Trips", count: 3 }] } });
    pod.mockResolvedValueOnce(menu("Label_7")).mockResolvedValueOnce(menu("TRASH"));
    await expect(MailInboxService.menu(box, signal())).resolves.toMatchObject({ labels: [{ id: "Label_7" }] });
    await expect(MailInboxService.menu(box, signal())).rejects.toThrow();
  });
});

describe("a page of conversations", () => {
  it("asks for one folder and returns the page, its next position and total", async () => {
    pod.mockResolvedValueOnce(Response.json(page));
    await expect(MailInboxService.page(box, { folder: "inbox" }, signal())).resolves.toEqual(page);
    const [path, init] = pod.mock.calls[0]!;
    expect(path).toBe("gmail/followups/inbox");
    expect(JSON.parse(String(init!.body))).toEqual({ account: box.account, connection: box.connection, folder: "inbox" });
  });

  it("sends the words and the position in the body, never in the address", async () => {
    pod.mockResolvedValueOnce(Response.json({ ...page, total: null }));
    await MailInboxService.page(box, { folder: "all", query: " from:ada ", cursor: "mc1.next" }, signal());
    const [path, init] = pod.mock.calls[0]!;
    expect(path).not.toContain("ada");
    expect(JSON.parse(String(init!.body))).toMatchObject({ folder: "all", query: "from:ada", cursor: "mc1.next" });
  });

  it("asks an older agent, which does not know a smaller page, for a whole one", async () => {
    pod.mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST")).mockResolvedValueOnce(Response.json(page));
    await expect(MailInboxService.page(box, { folder: "inbox", limit: 12 }, signal())).resolves.toEqual(page);
    const [asked, again] = pod.mock.calls.map(([, init]) => JSON.parse(String(init!.body)));
    expect(asked).toMatchObject({ limit: 12 });
    expect(again).not.toHaveProperty("limit");
  });

  it("sends each filter as its own checked value, and says an older agent needs an update for them", async () => {
    pod.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST"));
    const filters = { days: 30, attachment: true, unread: false, to: { name: "Maya", address: "maya@example.test" } } as const;
    await MailInboxService.page(box, { folder: "sent", filters }, signal());
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).filters).toEqual({ newer_than_days: 30, has_attachment: true, to: "maya@example.test" });
    await expect(MailInboxService.page(box, { folder: "sent", filters }, signal())).rejects.toBeInstanceOf(MailInboxNotAvailableError);
  });

  it.each(["important", "promotions"] as const)("says an older agent needs an update to show %s, and only that", async (folder) => {
    pod.mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST")).mockResolvedValueOnce(refused(422, "INVALID_MAIL_REQUEST"));
    await expect(MailInboxService.page(box, { folder }, signal())).rejects.toBeInstanceOf(MailInboxNotAvailableError);
    await expect(MailInboxService.page(box, { folder: "inbox" }, signal())).rejects.not.toBeInstanceOf(MailInboxNotAvailableError);
  });

  it.each([
    [refused(404), MailInboxNotAvailableError],
    [refused(409, "MAIL_PAGE_TOKEN_EXPIRED"), MailPageExpiredError],
  ])("names a failure the screen can recover from", async (response, kind) => {
    pod.mockResolvedValueOnce(response);
    await expect(MailInboxService.page(box, { folder: "inbox" }, signal())).rejects.toBeInstanceOf(kind);
  });
});

describe("changing conversations", () => {
  const act = (sources = [sid("a"), sid("b")], from = signal()) => MailInboxService.act(box, "archive", sources, from);

  it("prepares the change, confirms it once and says which conversations were done", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed({ done: [sid("a")], failed: [sid("b")] }));
    await expect(act()).resolves.toEqual({ action: "archive", done: [sid("a")], failed: [sid("b")] });
    expect(pod.mock.calls.map(([path]) => path)).toEqual(["actions/gmail/mailbox", `actions/${PROPOSAL}/confirm`]);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toEqual({
      action: "archive", account: box.account, connection: box.connection, sources: [sid("a"), sid("b")],
    });
  });

  it.each([
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server failure", () => Promise.resolve(refused(502, "GMAIL_MAILBOX_OUTCOME_UNKNOWN"))],
    ["an already used change", () => Promise.resolve(refused(409, "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE"))],
    ["a conversation missing from the answer", () => Promise.resolve(confirmed({ done: [sid("a")], failed: [] }))],
    ["an uncertain result", () => Promise.resolve(confirmed({ status: "outcome_unknown", done: [sid("a")], failed: [], unknown: [sid("b")] }))],
  ])("reports %s as unknown and never sends it again", async (_name, answer) => {
    pod.mockResolvedValueOnce(prepared()).mockImplementationOnce(answer);
    await expect(act()).rejects.toBeInstanceOf(MailOutcomeUnknownError);
    expect(pod).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2])("asks for permission when Gmail changes are not allowed (step %i)", async (step) => {
    if (step === 2) pod.mockResolvedValueOnce(prepared());
    pod.mockResolvedValueOnce(refused(403, "GMAIL_MODIFY_PERMISSION_REQUIRED"));
    await expect(act()).rejects.toBeInstanceOf(MailChangePermissionError);
  });

  it("says when it takes back a Trash, and never asks an older agent for more than that", async () => {
    const answer = () => confirmed({ action: "untrash", done: [sid("a")], failed: [] });
    const sent = () => pod.mock.calls.filter(([path]) => path === "actions/gmail/mailbox").map(([, init]) => JSON.parse(String(init!.body)).undo);
    pod.mockResolvedValueOnce(prepared("untrash")).mockResolvedValueOnce(answer());
    await MailInboxService.act(box, "untrash", [sid("a")], signal(), true);
    expect(sent()).toEqual([true]);
    for (const action of ["untrash", "trash"] as const) {
      pod.mockResolvedValueOnce(refused(422, "GMAIL_MAILBOX_INVALID"));
      await expect(MailInboxService.act(box, action, [sid("a")], signal(), true)).rejects.toBeInstanceOf(MailInboxNotAvailableError);
    }
    expect(sent()).toEqual([true, true, true]);
    // Restore is a change of its own, and the other changes have nothing more to say.
    pod.mockResolvedValueOnce(prepared("untrash")).mockResolvedValueOnce(answer());
    await MailInboxService.act(box, "untrash", [sid("a")], signal());
    pod.mockResolvedValueOnce(prepared("unarchive")).mockResolvedValueOnce(confirmed({ action: "unarchive", done: [sid("a")], failed: [] }));
    await MailInboxService.act(box, "unarchive", [sid("a")], signal(), true);
    expect(sent().slice(3)).toEqual([undefined, undefined]);
  });

  it("says an older private agent cannot do this yet", async () => {
    pod.mockResolvedValueOnce(refused(404));
    await expect(act()).rejects.toBeInstanceOf(MailInboxNotAvailableError);
  });

  it("reports conversations that are already gone without confirming anything", async () => {
    pod.mockResolvedValueOnce(Response.json({ status: "no_match", action: "archive" }));
    await expect(act()).resolves.toEqual({ action: "archive", done: [], failed: [sid("a"), sid("b")] });
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when the owner leaves before the change is confirmed", async () => {
    const leaving = new AbortController();
    pod.mockImplementationOnce(async () => { leaving.abort(); return prepared(); });
    await expect(act(undefined, leaving.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty or oversized selection before asking", async () => {
    await expect(act([])).rejects.toBeInstanceOf(RangeError);
    await expect(act(Array.from({ length: MAIL_PAGE_SIZE + 1 }, (_, i) => sid(`m${i}`)))).rejects.toBeInstanceOf(RangeError);
    expect(pod).not.toHaveBeenCalled();
  });
});

it("may reach both routes on the owner's own agent", () => {
  expect(isOwnerPodRoute("gmail/followups/inbox")).toBe(true);
  expect(isOwnerPodRoute("actions/gmail/mailbox")).toBe(true);
});

it("bounds historical receipt reads by the next local midnight in epoch seconds", async () => {
  pod.mockResolvedValueOnce(Response.json({ net: [], counted: 0, not_counted: 0, partial: false, rows: [] }));
  const start = new Date("2026-03-01T00:00:00-05:00");
  const end = new Date("2026-04-01T00:00:00-04:00");
  await MailInboxService.receiptsSince(box, start, signal(), end);
  const [path, init] = pod.mock.calls[0]!;
  expect(path).toBe(`connectors/gmail/accounts/${box.account}/receipts/month`);
  expect(JSON.parse(String(init?.body))).toEqual({
    credential_id: box.connection, since: start.getTime() / 1000, before: end.getTime() / 1000,
  });
});
