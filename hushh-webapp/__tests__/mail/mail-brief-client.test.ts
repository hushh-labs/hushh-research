/**
 * The brief's two reads. A 200 that does not describe the brief is a failure,
 * never an empty brief, and the browser only ever asks with the mailbox it is
 * showing: no user, no message id, no query.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchMailBrief,
  fetchMailCompleted,
  parseMailBrief,
  parseMailCompleted,
} from "@/lib/mail/mail-brief-client";
import { MailOverviewError, mailOverviewReason } from "@/lib/mail/mail-overview-client";
import { ApiService } from "@/lib/services/api-service";

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: vi.fn(), getAuthHeaders: vi.fn((token?: string) => ({ Authorization: `Bearer ${token}` })) },
}));

const id = (name: string) => `ms1.${name.padEnd(24, "x")}`;

const evidence = (over: Record<string, unknown> = {}) => ({
  source_id: id("promise"),
  from: "Maya Rao",
  on: "2026-11-19",
  direction: "received",
  quote: "I will send the final brand assets by 21 Nov",
  ...over,
});

const attention = (over: Record<string, unknown> = {}) => ({
  id: "att_1",
  kind: "follow_up",
  title: "Get the final brand assets",
  reason: "Maya said she would send them by 21 Nov.",
  context: null,
  person: "Maya Rao",
  due: { date: "2026-11-21", role: "promised", label: "Promised 21 November" },
  term: null,
  action: { kind: "draft_followup", source_id: id("promise"), draft: null },
  evidence: [evidence()],
  ...over,
});

const update = (over: Record<string, unknown> = {}) => ({
  id: "upd_1",
  kind: "approval",
  title: "Proposal approved",
  line: "Scope and Rs 2.4 lakh budget confirmed.",
  person: "Priya Nair",
  on: "2026-11-22",
  action: { kind: "thank", source_id: id("yes"), draft: "Thank you, Priya." },
  evidence: [evidence({ direction: "sent", from: "You" }), evidence({ source_id: id("yes") })],
  ...over,
});

const brief = (over: Record<string, unknown> = {}) => ({
  account: "google-sub-1",
  generated_at: "2026-11-26T09:00:00+00:00",
  coverage: { messages: 12, window_days: 21, may_be_partial: false },
  attention: [attention()],
  updates: [update()],
  ...over,
});

function respond(body: unknown, status = 200) {
  vi.mocked(ApiService.apiFetch).mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );
}

beforeEach(() => vi.mocked(ApiService.apiFetch).mockReset());

describe("what the browser asks", () => {
  it("sends only the mailbox it is showing, with the vault owner token, and waits for a model", async () => {
    respond(brief());

    await fetchMailBrief({ vaultOwnerToken: "HCT:token", expectedAccount: "google-sub-1" });

    const [path, init] = vi.mocked(ApiService.apiFetch).mock.calls[0] ?? [];
    expect(path).toBe("/api/one/mail/overview/brief");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ expected_account: "google-sub-1" });
    expect((init as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer HCT:token");
    // The brief waits on a model: longer than a plain read, still bounded.
    expect((init as { timeoutMs: number }).timeoutMs).toBe(60_000);
  });

  it("asks for confirmed sends with the same minimal body and the ordinary timeout", async () => {
    respond({ account: "google-sub-1", items: [] });

    await fetchMailCompleted({ vaultOwnerToken: "HCT:token", expectedAccount: null });

    const [path, init] = vi.mocked(ApiService.apiFetch).mock.calls[0] ?? [];
    expect(path).toBe("/api/one/mail/overview/completed");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({});
    expect((init as { timeoutMs: number }).timeoutMs).toBe(30_000);
  });

  it("refuses to ask without a vault owner token", async () => {
    await expect(fetchMailBrief({ vaultOwnerToken: "  " })).rejects.toMatchObject({ reason: "auth_missing" });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
});

describe("one card for a conversation with several requests", () => {
  const obligation = (over: Record<string, unknown> = {}) => ({
    id: "obl_1",
    kind: "reply",
    title: "Send the signed NDA",
    reason: "Maya asked for the signed NDA.",
    due: { date: "2026-11-24", role: "needed_by", label: "Needed by 24 November" },
    term: null,
    status: "open",
    evidence: [evidence()],
    resolution: null,
    ...over,
  });

  it("carries a meeting interval separately from the reply deadline and ignores invalid intervals", () => {
    const slot = { date: "2026-12-28", start: "22:45", end: "23:00", time_zone: "Asia/Kolkata" };
    const read = (change: Record<string, unknown>) => {
      const ask = obligation({ request_type: "meeting_request", meeting_proposal: { ...slot, ...change } });
      return parseMailBrief(brief({ attention: [attention({ obligations: [ask] })] })).attention[0]!.obligations[0]!;
    };
    expect(read({})).toMatchObject({
      due: { date: "2026-11-24" },
      meetingProposal: { date: slot.date, start: slot.start, end: slot.end, timeZone: slot.time_zone },
    });
    for (const change of [{ date: "2026-02-30" }, { end: "20:00" }, { start: "25:00" }, { time_zone: "Unknown/Zone" }]) {
      expect(read(change).meetingProposal).toBeUndefined();
    }
  });

  it("reads every obligation with its own proof, due date and state", () => {
    const settled = obligation({
      id: "obl_2",
      title: "Share the photos",
      due: null,
      status: "resolved",
      resolution: evidence({ direction: "sent", from: "You", quote: "Photos attached" }),
    });
    const parsed = parseMailBrief(brief({ attention: [attention({ obligations: [obligation(), settled] })] }));
    const [card] = parsed.attention;
    expect(card!.obligations.map((item) => [item.title, item.status])).toEqual([
      ["Send the signed NDA", "open"],
      ["Share the photos", "resolved"],
    ]);
    expect(card!.obligations[0]!.due?.label).toBe("Needed by 24 November");
    expect(card!.obligations[1]!.resolution?.quote).toBe("Photos attached");
  });

  it("makes the card its own one obligation when an answer names none", () => {
    const [card] = parseMailBrief(brief()).attention;
    expect(card!.obligations).toHaveLength(1);
    expect(card!.obligations[0]).toMatchObject({ title: card!.title, status: "open", resolution: null });
  });

  it("refuses a request shown as settled without the message that settled it", () => {
    const bad = obligation({ status: "resolved", resolution: null });
    expect(() => parseMailBrief(brief({ attention: [attention({ obligations: [bad] })] }))).toThrow();
  });
});

describe("what comes back", () => {
  it("reads a valid brief into plain, typed items", () => {
    const parsed = parseMailBrief(brief());
    expect(parsed.account).toBe("google-sub-1");
    expect(parsed.coverage).toEqual({ messages: 12, windowDays: 21, mayBePartial: false });
    expect(parsed.attention[0]).toMatchObject({
      kind: "follow_up",
      person: "Maya Rao",
      due: { date: "2026-11-21", label: "Promised 21 November" },
      action: { kind: "draft_followup", sourceId: id("promise"), draft: null },
    });
    expect(parsed.updates[0]?.action).toEqual({ kind: "thank", sourceId: id("yes"), draft: "Thank you, Priya." });
  });

  it("uses the optional received address separately from the sender label", () => {
    const [card] = parseMailBrief(brief({ attention: [attention({ evidence: [
      evidence({ from: "other@example.test", sender_address: "maya@example.test" }),
      evidence({ from: "sender@example.test" }),
      evidence({ direction: "sent", from: "You", sender_address: "owner@example.test" }),
    ] })] })).attention;

    expect(card?.evidence.map(row => row.senderAddress)).toEqual(["maya@example.test", undefined, undefined]);
  });

  it("treats an answer that does not describe the brief as a failure, never as an empty brief", () => {
    const bad: unknown[] = [
      null,
      {},
      brief({ account: "" }),
      brief({ generated_at: "not a time" }),
      brief({ coverage: null }),
      brief({ attention: "none" }),
      brief({ attention: [attention({ kind: "urgent" })] }),
      brief({ attention: [attention({ action: { kind: "draft_reply", source_id: "18c2f0a9b3", draft: null } })] }),
      brief({ attention: [attention({ evidence: [] })] }),
      brief({ attention: [attention({ evidence: [evidence({ on: "yesterday" })] })] }),
      brief({ attention: [attention({ evidence: [evidence({ direction: "forwarded" })] })] }),
      brief({ attention: [attention({ due: { date: "21 Nov", role: "promised", label: "x" } })] }),
      brief({ updates: [update({ action: { kind: "send", source_id: id("x"), draft: null } })] }),
      brief({ updates: [update({ kind: "rumour" })] }),
    ];
    for (const body of bad) {
      expect(() => parseMailBrief(body)).toThrow(MailOverviewError);
    }
  });

  it("shows one item once, however many times the server repeats it", () => {
    const parsed = parseMailBrief(brief({ attention: [attention(), attention()], updates: [update(), update()] }));
    expect(parsed.attention).toHaveLength(1);
    expect(parsed.updates).toHaveLength(1);
  });

  it("reads confirmed sends, and never an item without an openable message id", () => {
    const item = {
      id: "done_1",
      title: "Pricing sheet sent to Priya",
      line: "Attached: pricing.pdf",
      sent_at: "2026-11-22T09:38:00+00:00",
      to: "Priya Nair",
      source_id: id("sent"),
    };
    expect(parseMailCompleted({ account: "a", items: [item] }).items[0]).toMatchObject({
      title: "Pricing sheet sent to Priya",
      line: "Attached: pricing.pdf",
      sourceId: id("sent"),
    });
    for (const broken of [{ ...item, source_id: "g-real" }, { ...item, sent_at: "" }, { ...item, title: "" }]) {
      expect(() => parseMailCompleted({ account: "a", items: [broken] })).toThrow(MailOverviewError);
    }
  });
});

describe("a scan that is not finished", () => {
  it("reads a pause that saved its place, and how far the scan has got", () => {
    const parsed = parseMailBrief({
      ...brief(),
      scan: { checked: 300, total: 900, complete: false, paused: true },
    });
    expect(parsed.scanInProgress).toBe(true);
    expect(parsed.scanPaused).toBe(true);
    expect(parsed.scanProgress).toEqual({ checked: 300, total: 900 });
    const done = parseMailBrief({ ...brief(), scan: { checked: 900, total: 900, complete: true, paused: false } });
    expect(done.scanInProgress).toBeUndefined();
    expect(done.scanPaused).toBeUndefined();
    expect(done.scanProgress).toBeUndefined();
  });
});

describe("how failures read", () => {
  it.each([
    ["BRIEF_UNAVAILABLE", 503, "brief_unavailable"],
    ["BRIEF_TIMEOUT", 504, "brief_unavailable"],
    ["BRIEF_INVALID", 502, "brief_unavailable"],
    ["BRIEF_BUSY", 429, "brief_busy"],
    ["ACCOUNT_CHANGED", 409, "account_changed"],
    ["RECONNECT_REQUIRED", 409, "reconnect_required"],
    ["MAIL_READS_UNAVAILABLE", 403, "unavailable"],
  ])("%s becomes %s", async (code, status, reason) => {
    expect(mailOverviewReason(Number(status), code)).toBe(reason);
    respond({ detail: { code, message: "Authored." } }, Number(status));
    await expect(fetchMailBrief({ vaultOwnerToken: "t" })).rejects.toMatchObject({ reason });
  });

  it("tells a dropped connection from a refusal", async () => {
    vi.mocked(ApiService.apiFetch).mockImplementationOnce(() => Promise.reject(new Error("offline")));
    const failure = await fetchMailBrief({ vaultOwnerToken: "t" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MailOverviewError);
    expect((failure as MailOverviewError).reason).toBe("network");
  });
});

const reminder = (over: Record<string, unknown> = {}) => ({
  id: "rem_1",
  kind: "expiry",
  title: "Passport expires",
  reason: "Your passport expires on this date.",
  person: "Passport Office",
  event_date: "2027-03-14",
  date_text: "14 March 2027",
  remind_on: "2026-12-14",
  evidence: [evidence({ quote: "Your passport expires on 14 March 2027" })],
  ...over,
});

describe("reminders", () => {
  it("reads a reminder with the words its date came from", () => {
    const parsed = parseMailBrief({ ...brief(), reminders: [reminder()] });
    expect(parsed.reminders).toEqual([
      {
        id: "rem_1",
        kind: "expiry",
        title: "Passport expires",
        reason: "Your passport expires on this date.",
        person: "Passport Office",
        eventDate: "2027-03-14",
        dateText: "14 March 2027",
        remindOn: "2026-12-14",
        evidence: [expect.objectContaining({ quote: "Your passport expires on 14 March 2027" })],
      },
    ]);
  });

  it("is empty for a brief from a source that offers none", () => {
    expect(parseMailBrief(brief()).reminders).toEqual([]);
  });

  it("leaves out a reminder it cannot fully read, and never a whole brief for one", () => {
    const parsed = parseMailBrief({
      ...brief(),
      reminders: [
        reminder({ id: "rem_ok" }),
        reminder({ id: "rem_nodate", event_date: "next spring" }),
        reminder({ id: "rem_nokind", kind: "birthday" }),
        reminder({ id: "rem_noquote", evidence: [] }),
        reminder({ id: "rem_badquote", evidence: [{ source_id: "nope" }] }),
        "not a reminder",
        null,
      ],
    });
    expect(parsed.reminders.map((row) => row.id)).toEqual(["rem_ok"]);
  });

  it("shows a reminder once, however many times it is repeated", () => {
    expect(parseMailBrief({ ...brief(), reminders: [reminder(), reminder()] }).reminders).toHaveLength(1);
  });
});

describe("marks from the owner's mailbox", () => {
  it("reads a star, an important mark and a reaction as plain hints", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ signals: { starred: true, important: true, reaction: { emoji: "👍", by: "Maya Rao" } } })],
    });
    expect(parsed.attention[0]!.signals).toEqual({ starred: true, important: true, reaction: { emoji: "👍", by: "Maya Rao" } });
  });

  it("leaves out anything that is not exactly a mark, and shows no mark rather than an error", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ signals: { starred: "yes", important: 1, reaction: { emoji: "", by: "Maya" } } })],
      updates: [update({ signals: "starred" })],
    });
    expect(parsed.attention[0]!.signals).toBeUndefined();
    expect(parsed.updates[0]!.signals).toBeUndefined();
  });
});

describe("the same ask arriving more than once", () => {
  it("reads how many times it came, only when it is more than once", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ repeat_count: 3 }), attention({ id: "att_2", repeat_count: 1 }), attention({ id: "att_3" })],
    });
    expect(parsed.attention.map((item) => item.repeatCount)).toEqual([3, undefined, undefined]);
  });

  it("leaves out a count that is not a plain whole number, and shows none rather than an error", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: ["3", 2.5, -4, 500, null, true].map((bad, index) => attention({ id: `att_${index}`, repeat_count: bad })),
    });
    expect(parsed.attention.every((item) => item.repeatCount === undefined)).toBe(true);
  });
});

describe("what finishes a card", () => {
  it("reads the one-line summary and the owner's part, on the card and on each request", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [
        attention({
          summary: "Asked by Acme Billing · Rs. 8,400 · Due 15 December",
          asked_role: "direct",
          obligations: [
            {
              id: "obl_1",
              kind: "reply",
              title: "Pay invoice INV-TEST-101",
              reason: "Acme asked you to pay.",
              summary: "Asked by Acme Billing · Rs. 8,400",
              due: null,
              term: null,
              status: "open",
              evidence: [evidence()],
              resolution: null,
            },
          ],
        }),
      ],
    });
    expect(parsed.attention[0]?.summary).toBe("Asked by Acme Billing · Rs. 8,400 · Due 15 December");
    expect(parsed.attention[0]?.askedRole).toBe("direct");
    expect(parsed.attention[0]?.obligations[0]?.summary).toBe("Asked by Acme Billing · Rs. 8,400");
  });

  it("leaves both out for a finding saved before they existed, and for a value that is not one", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention(), attention({ id: "att_2", summary: 7, asked_role: "owner" }), attention({ id: "att_3", summary: "x".repeat(300) })],
    });
    expect(parsed.attention.map((item) => item.summary)).toEqual([undefined, undefined, undefined]);
    expect(parsed.attention.map((item) => item.askedRole)).toEqual([undefined, undefined, undefined]);
  });

  it("reads how many times the same notice came, only when it is more than once", () => {
    const parsed = parseMailBrief({
      ...brief(),
      updates: [update({ repeat_count: 5 }), update({ id: "upd_2", repeat_count: 1 }), update({ id: "upd_3" })],
    });
    expect(parsed.updates.map((item) => item.repeatCount)).toEqual([5, undefined, undefined]);
  });
});

describe("what an update is about", () => {
  it("reads an order, a delivery or a payment, and leaves out anything else", () => {
    const parsed = parseMailBrief({
      ...brief(),
      updates: [update({ topic: "order" }), update({ id: "upd_2", topic: "weather" }), update({ id: "upd_3" })],
    });
    expect(parsed.updates.map((item) => item.topic)).toEqual(["order", undefined, undefined]);
  });
});

describe("how much each item matters", () => {
  it("reads the level the product gave, with its reason", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ priority: { level: "urgent", why: "A payment is due tomorrow." } })],
      updates: [update({ priority: { level: "important", why: "A change to the meeting time." } })],
    });
    expect(parsed.attention[0]!.priority).toEqual({ level: "urgent", why: "A payment is due tomorrow." });
    expect(parsed.updates[0]!.priority).toEqual({ level: "important", why: "A change to the meeting time." });
  });

  it("does not believe a level above routine that comes without its reason", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ priority: { level: "urgent", why: "  " } }), attention({ id: "att_2", priority: { level: "important" } })],
    });
    expect(parsed.attention.map((item) => item.priority)).toEqual([undefined, undefined]);
  });

  it("keeps a routine or low level without a reason, and ignores a level it does not know", () => {
    const parsed = parseMailBrief({
      ...brief(),
      attention: [attention({ priority: { level: "low", why: "ignored" } }), attention({ id: "att_2", priority: { level: "critical", why: "x" } })],
    });
    expect(parsed.attention[0]!.priority).toEqual({ level: "low", why: null });
    expect(parsed.attention[1]!.priority).toBeUndefined();
  });

  it("reads whether unchecked updates are being checked again, and nothing from a malformed value", () => {
    expect(parseMailBrief({ ...brief(), verification: { threads: 2, recovering: true } }).verification).toEqual({ threads: 2, recovering: true });
    expect(parseMailBrief({ ...brief(), verification: { threads: -1, recovering: true } }).verification).toBeUndefined();
    expect(parseMailBrief({ ...brief(), verification: { threads: 1, recovering: "yes" } }).verification).toBeUndefined();
  });
});

describe("how far back a mailbox is read", () => {
  it("is read from the coverage, never from a window question an older hub still sends", () => {
    const parsed = parseMailBrief({ ...brief(), window: { days: null, needed: true, choices: [1, 7, 30, 90] } });
    expect(parsed.coverage.windowDays).toBe(parseMailBrief(brief()).coverage.windowDays);
    expect(parsed).not.toHaveProperty("window");
  });
});

describe("what a later email changed in an earlier finding", () => {
  const reminder = (over: Record<string, unknown> = {}) => ({
    id: "rem_1",
    kind: "delivery",
    title: "Delivery of the shelving order",
    reason: "The supplier said when it arrives.",
    person: "Northwind",
    event_date: "2026-12-21",
    date_text: "21 Dec 2026",
    remind_on: "2026-12-21",
    evidence: [evidence({ role: "original" }), evidence({ source_id: id("moved"), on: "2026-12-05", role: "update" })],
    revised: { from: "2026-12-16", from_text: "16 Dec 2026" },
    ...over,
  });

  it("keeps the original and the later email as sources, and says where the date moved from", () => {
    const parsed = parseMailBrief(brief({ reminders: [reminder()] }));
    const [row] = parsed.reminders;
    expect(row?.revised).toEqual({ from: "2026-12-16", fromText: "16 Dec 2026" });
    expect(row?.evidence.map((item) => item.role)).toEqual(["original", "update"]);
  });

  it("ignores a role or a revision it does not know, and never fails on one", () => {
    const parsed = parseMailBrief(
      brief({
        reminders: [reminder({ revised: { from: "soon" }, evidence: [evidence({ role: "banana" })] })],
      }),
    );
    const [row] = parsed.reminders;
    expect(row?.revised).toBeUndefined();
    expect(row?.evidence[0]?.role).toBeUndefined();
  });

  it("reads a request a later email closed, with how it was closed, and a due date it moved", () => {
    const closed = {
      id: "obl_1",
      kind: "reply",
      title: "Send the signed agreement",
      reason: "Dana asked for it.",
      due: null,
      term: null,
      status: "resolved",
      evidence: [evidence()],
      resolution: evidence({ source_id: id("signed"), role: "update" }),
      closed_by: { outcome: "cancelled", elsewhere: true },
    };
    const moved = { ...closed, id: "obl_2", status: "open", resolution: null, closed_by: undefined, due: { date: "2026-12-12", role: "needed_by", label: "Needed by 12 December", revised_from: "2026-12-04" } };
    const parsed = parseMailBrief(brief({ attention: [attention({ obligations: [closed, moved] })] }));
    const [first, second] = parsed.attention[0]!.obligations;
    expect(first?.closedBy).toEqual({ outcome: "cancelled" });
    expect(first?.resolution?.role).toBe("update");
    expect(second?.closedBy).toBeUndefined();
    expect(second?.due?.revisedFrom).toBe("2026-12-04");
  });

  it("reads the reminders the frame says a later email closed, and drops what it cannot read", () => {
    const parsed = parseMailBrief(
      brief({ closed: [{ id: "rem_1", outcome: "completed" }, { id: "rem_2", outcome: "maybe" }, { outcome: "completed" }, null] }),
    );
    expect(parsed.closedReminders).toEqual([{ id: "rem_1", outcome: "completed" }]);
    expect(parseMailBrief(brief()).closedReminders).toBeUndefined();
  });
});
