/**
 * What a draft costs and what it carries: the owner's own name goes with the request, a draft written a
 * moment ago is reused without another model call, an older pod that does not know a new field is still
 * answered, and recording a card's follow-up can be done without a model.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KnownPromise } from "@/lib/services/mail-followups-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn() } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/owner-connector-wake", () => ({ readOwnerConnectorWithWake: async (request: () => Promise<Response>) => request() }));

/** A fresh copy of the client for each test: it remembers which pod revision answered, so it must not carry over. */
let pod: ReturnType<typeof vi.fn>;
let MailFollowupsService: (typeof import("@/lib/services/mail-followups-service"))["MailFollowupsService"];
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
let n = 0;
const fresh = () => ({ account: "a".repeat(32), connection: `11111111-1111-4111-8111-${String(++n).padStart(12, "0")}`, address: "me@example.test" });
const signal = () => new AbortController().signal;
const written = (body = "Thank you for the proof.") =>
  Response.json({ to: "print@example.test", subject: "Re: Proof", body, suggestions: [{ label: "Approve", body: "Approved." }], reply_all_cc: [] });
const known: KnownPromise = { kind: "reply", title: "Approve the print proof", reason: "A decision is needed.", quote: "Please approve it", due_date: "2026-12-05" };
const KEY = "c".repeat(64);
const followup = (box: ReturnType<typeof fresh>) => Response.json({
  account: box.account, connection: box.connection, source_kind: "mail_thread", key: KEY, thread: sid("thread"), source: sid("proof"),
  title: "Approve the print proof", reason: "A decision is needed.", participant: "Print Desk", debtor: box.address, waiting_on: "owner",
  fulfilment: "Approve the print proof", quote: "Please approve it", promised_wording: null, document: null,
});

beforeEach(async () => {
  vi.resetModules();
  const api = await import("@/lib/services/api-service");
  pod = vi.mocked(api.ApiService.ownerPodRequest) as unknown as ReturnType<typeof vi.fn>;
  ({ MailFollowupsService } = await import("@/lib/services/mail-followups-service"));
});

describe("who signs the draft", () => {
  it("sends the owner's own account name with the request, and nothing when there is none", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written());
    await MailFollowupsService.draft(box, sid("a"), "Reply", signal(), { signer: "  Sharukhan " });
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).signer).toBe("Sharukhan");
    pod.mockClear();
    await MailFollowupsService.draft(box, sid("b"), "Reply", signal(), {});
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).not.toHaveProperty("signer");
  });

  it("asks an older pod the way it always asked, with no signer or other new field", async () => {
    const box = fresh();
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "INVALID_MAIL_REQUEST" } }, { status: 422 })).mockResolvedValueOnce(written());
    const result = await MailFollowupsService.draft(box, sid("c"), "Reply", signal(), { signer: "Sharukhan", obligations: [{ title: "x" }] as never });
    expect(result.body).toBe("Thank you for the proof.");
    expect(Object.keys(JSON.parse(String(pod.mock.calls[1]![1]!.body))).sort()).toEqual(["account", "connection", "expectation", "source"]);
  });
});

describe("a draft where the owner takes over", () => {
  it("is marked as a hand-over, with the person waiting as its recipient, so it is sent the same way", async () => {
    const box = fresh();
    pod.mockImplementation(async () => Response.json({ to: "frieda@example.test", subject: "Re: Update", body: "Hi Frieda,\n\nI'll reschedule.", cc: ["dee@example.test"], reply_all_cc: [], hand_over: true }));
    const draft = await MailFollowupsService.draft(box, sid("h"), "Reply", signal());
    expect(draft).toMatchObject({ to: "frieda@example.test", cc: ["dee@example.test"], handOver: true });
    expect(draft).not.toHaveProperty("replyAll");
  });
});

describe("the reply window", () => {
  it("opens with the email's own recipient and subject, and no words", async () => {
    const box = fresh();
    pod.mockResolvedValueOnce(Response.json({ to: "desk@example.test", from: box.address, subject: "Re: Venue", body: "", cc: [], reply_all_cc: ["lee@example.test"] }));
    await expect(MailFollowupsService.blankReply(box, sid("w"), signal())).resolves.toEqual({ to: "desk@example.test", subject: "Re: Venue", replyAllCc: ["lee@example.test"] });
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toMatchObject({ source: sid("w"), blank: true });
  });

  it("carries everyone else an email of the owner's own went to", async () => {
    pod.mockImplementation(async () => Response.json({ to: "desk@example.test", subject: "Re: Venue", body: "Hi", cc: ["kay@example.test"], reply_all_cc: ["kay@example.test"] }));
    await expect(MailFollowupsService.blankReply(fresh(), sid("w"), signal())).resolves.toMatchObject({ cc: ["kay@example.test"] });
    const draft = await MailFollowupsService.draft(fresh(), sid("w"), "Reply", signal());
    expect(draft).toMatchObject({ to: "desk@example.test", cc: ["kay@example.test"] });
    expect(draft).not.toHaveProperty("replyAll");
  });

  it("asks for recent people, and takes an older agent for one that cannot say", async () => {
    pod.mockResolvedValueOnce(Response.json({ people: [{ name: "Kay", address: "kay@example.test" }] }));
    await expect(MailFollowupsService.recentPeople(fresh(), signal())).resolves.toEqual([{ name: "Kay", address: "kay@example.test" }]);
    expect(pod.mock.calls[0]![0]).toBe("gmail/followups/people");
    pod.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await expect(MailFollowupsService.recentPeople(fresh(), signal())).resolves.toBeNull();
    pod.mockResolvedValue(Response.json({}, { status: 503 }));
    await expect(MailFollowupsService.recentPeople(fresh(), signal())).rejects.toThrow();
  });

  it("never asks an older pod for a draft in place of the empty window", async () => {
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "INVALID_MAIL_REQUEST" } }, { status: 422 }));
    await expect(MailFollowupsService.blankReply(fresh(), sid("w"), signal())).rejects.toThrow();
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("passes on why an email cannot be answered", async () => {
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "REPLY_TARGET_IS_OWNER" } }, { status: 422 }));
    await expect(MailFollowupsService.blankReply(fresh(), sid("w"), signal())).rejects.toThrow("This email is from you. Write a new email instead.");
  });

  it("asks for a draft that stays with the person being answered", async () => {
    pod.mockResolvedValueOnce(written());
    await MailFollowupsService.draft(fresh(), sid("w"), "Reply", signal(), { direct: true, fresh: true });
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toMatchObject({ direct: true, fresh: true });
  });
});

describe("a draft for the person who must act", () => {
  it("is marked as a message to that person, with the address the pod found, and is not a reply", async () => {
    const box = fresh();
    pod.mockImplementation(async () => Response.json({
      to: "raj@example.test", subject: "Missed call", body: "Hi Raj,\n\nCould you share times with Frieda?", cc: [], reply_all_cc: [],
      delegate: { name: "Raj", found: true },
    }));
    const draft = await MailFollowupsService.draft(box, sid("d1"), "Reply", signal(), { replyAll: true });
    expect(draft).toMatchObject({ to: "raj@example.test", delegate: true, cc: [] });
    expect(draft).not.toHaveProperty("replyAll");
  });

  it("has no address when none was found, says so in its notes, and is still shown", async () => {
    const box = fresh();
    pod.mockImplementation(async () => Response.json({
      to: "", subject: "Missed call", body: "Hi Raj,\n\nCould you share times with Frieda?", cc: [], reply_all_cc: [],
      delegate: { name: "Raj", found: false }, missing: ["I could not find Raj's email address in this conversation or your mailbox."],
    }));
    let notes: { missing: string[]; missingPeople?: object[] } | undefined;
    const draft = await MailFollowupsService.draft(box, sid("d2"), "Reply", signal(), { onNotes: (n) => { notes = n; } });
    expect(draft).toMatchObject({ to: "", delegate: true });
    expect(notes?.missing[0]).toMatch(/could not find Raj's email address/);
    expect(notes?.missingPeople).toEqual([{ field: "to", name: "Raj", question: notes?.missing[0] }]);
  });

  it("asks the pod for a new one only when the owner chose to write a new draft", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written());
    await MailFollowupsService.draft(box, sid("d3"), "Reply", signal(), {});
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).not.toHaveProperty("fresh");
    await MailFollowupsService.draft(box, sid("d3"), "Reply", signal(), { fresh: true });
    expect(JSON.parse(String(pod.mock.calls[1]![1]!.body)).fresh).toBe(true);
  });
});

describe("a draft started when the owner reaches for Draft", () => {
  const later = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("is waited for by the click, which then makes no second request", async () => {
    const box = fresh();
    let release: (response: Response) => void = () => undefined;
    pod.mockImplementation(() => new Promise<Response>((resolve) => (release = resolve)));
    MailFollowupsService.draftAhead(box, sid("p1"), "Reply", { signer: "Sharukhan" });
    const notes = vi.fn();
    const click = MailFollowupsService.draft(box, sid("p1"), "Reply", signal(), { signer: "Sharukhan", onNotes: notes });
    await later();
    expect(pod).toHaveBeenCalledTimes(1);
    release(written("Ready before the click."));
    await expect(click).resolves.toMatchObject({ body: "Ready before the click." });
    expect(notes).toHaveBeenCalledTimes(1);
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("costs nothing when the click comes later: the written draft is reused", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written("Written early."));
    MailFollowupsService.draftAhead(box, sid("p2"), "Reply", {});
    await later();
    await later();
    await expect(MailFollowupsService.draft(box, sid("p2"), "Reply", signal())).resolves.toMatchObject({ body: "Written early." });
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("never asks twice for the same email and ask, and never more than two at once", async () => {
    const box = fresh();
    pod.mockImplementation(() => new Promise<Response>(() => undefined));
    MailFollowupsService.draftAhead(box, sid("p3"), "Reply", {});
    MailFollowupsService.draftAhead(box, sid("p3"), "Reply", {});
    MailFollowupsService.draftAhead(box, sid("p4"), "Reply", {});
    MailFollowupsService.draftAhead(box, sid("p5"), "Reply", {});
    await later();
    expect(pod).toHaveBeenCalledTimes(2);
  });

  it("fails silently, and the click then asks as it always did", async () => {
    const box = fresh();
    pod.mockRejectedValueOnce(new Error("offline")).mockImplementation(async () => written("Second try."));
    MailFollowupsService.draftAhead(box, sid("p6"), "Reply", {});
    await later();
    await later();
    await expect(MailFollowupsService.draft(box, sid("p6"), "Reply", signal())).resolves.toMatchObject({ body: "Second try." });
    expect(pod).toHaveBeenCalledTimes(2);
  });

  it("is never taken by a click that asks for a fresh one, and cancelling a click leaves it running", async () => {
    const box = fresh();
    let release: (response: Response) => void = () => undefined;
    pod.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve))).mockImplementation(async () => written("Fresh."));
    MailFollowupsService.draftAhead(box, sid("p7"), "Reply", {});
    const controller = new AbortController();
    const waiting = MailFollowupsService.draft(box, sid("p7"), "Reply", controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(MailFollowupsService.draft(box, sid("p7"), "Reply", signal(), { fresh: true })).resolves.toMatchObject({ body: "Fresh." });
    release(written("Early one."));
    await later();
    await expect(MailFollowupsService.draft(box, sid("p7"), "Reply", signal())).resolves.toMatchObject({ body: "Early one." });
  });
});

/** A pod that streams: each frame is one network chunk, so the test also covers frames split across chunks. */
function streamed(frames: Array<[string, unknown]>, options: { split?: boolean; gate?: Promise<void> } = {}) {
  const encoder = new TextEncoder();
  const text = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  const chunks = options.split ? text.match(/[\s\S]{1,23}/g)! : [text];
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (options.gate) await options.gate;
      const next = chunks.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(encoder.encode(next));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
const answer = { to: "print@example.test", subject: "Re: Proof", body: "Hi Sharu,\n\nThank you.\n\nThanks,\nSharu", suggestions: [], reply_all_cc: [] };

describe("a draft that streams while it is written", () => {
  it("asks for a stream, tells the real stages and the words so far, and returns the same draft a plain answer would", async () => {
    const box = fresh();
    pod.mockImplementation(async () => streamed([
      ["stage", { stage: "reading" }],
      ["stage", { stage: "writing", again: false }],
      ["text", { text: "Hi Sharu," }],
      ["text", { text: "Hi Sharu,\n\nThank you." }],
      ["stage", { stage: "reviewing" }],
      ["stage", { stage: "ready", ms: { reading: 800, firstWords: 4100, total: 5200 } }],
      ["draft", answer],
    ], { split: true }));
    const seen: Array<[string, string]> = [];
    const result = await MailFollowupsService.draft(box, sid("s"), "Reply", signal(), { onProgress: (p) => seen.push([p.stage, p.text]) });
    expect(pod.mock.calls[0]![1]!.headers).toMatchObject({ Accept: "text/event-stream" });
    expect(result).toMatchObject({ to: "print@example.test", body: answer.body });
    expect(seen).toEqual([
      ["reading", ""], ["writing", ""], ["writing", "Hi Sharu,"], ["writing", "Hi Sharu,\n\nThank you."], ["reviewing", "Hi Sharu,\n\nThank you."], ["ready", "Hi Sharu,\n\nThank you."],
    ]);
  });

  it("carries the pod's own timings to the screen, and marks a repair as writing again", async () => {
    const box = fresh();
    pod.mockImplementation(async () => streamed([
      ["stage", { stage: "writing", again: true }],
      ["stage", { stage: "ready", ms: { reading: 900, firstWords: 3000, total: 4000 } }],
      ["draft", answer],
    ]));
    const seen: Array<{ stage: string; again: boolean; ms?: unknown }> = [];
    await MailFollowupsService.draft(box, sid("t"), "Reply", signal(), { onProgress: (p) => seen.push({ stage: p.stage, again: p.again, ms: p.ms }) });
    expect(seen[0]).toMatchObject({ stage: "writing", again: true });
    expect(seen.at(-1)).toMatchObject({ stage: "ready", ms: { reading: 900, firstWords: 3000, total: 4000 } });
  });

  it("is a failed draft with the usual message when the pod ends the stream with an error, and never shows words as a draft", async () => {
    const box = fresh();
    pod.mockImplementation(async () => streamed([["stage", { stage: "writing", again: false }], ["text", { text: "Hi" }], ["error", { code: "MAIL_FOLLOWUP_UNAVAILABLE" }]]));
    await expect(MailFollowupsService.draft(box, sid("u"), "Reply", signal())).rejects.toThrow("Couldn’t prepare this draft. Try again.");
    // A stream that stops without an answer is a failure too.
    pod.mockImplementation(async () => streamed([["stage", { stage: "writing", again: false }], ["text", { text: "Hi" }]]));
    await expect(MailFollowupsService.draft(box, sid("v"), "Reply", signal())).rejects.toThrow("Couldn’t prepare this draft. Try again.");
  });

  it("stops reading when the owner leaves, and a plain answer from an older pod still works", async () => {
    const box = fresh();
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    pod.mockImplementation(async () => streamed([["stage", { stage: "writing", again: false }], ["draft", answer]], { gate }));
    const pending = MailFollowupsService.draft(box, sid("w"), "Reply", controller.signal);
    controller.abort();
    release();
    await expect(pending).rejects.toThrow();
    pod.mockImplementation(async () => written());
    const seen: string[] = [];
    const plain = await MailFollowupsService.draft(box, sid("x"), "Reply", signal(), { onProgress: (p) => seen.push(p.stage) });
    expect(plain.body).toBe("Thank you for the proof.");
    expect(seen).toEqual([]);
  });

  it("lets a click that lands while the writer is already working see the words from where they are", async () => {
    const box = fresh();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    pod.mockImplementation(async () => streamed([
      ["stage", { stage: "writing", again: false }], ["text", { text: "Hi Sharu," }], ["draft", answer],
    ], { gate }));
    MailFollowupsService.draftAhead(box, sid("y"), "Reply");
    await vi.waitFor(() => expect(pod).toHaveBeenCalledTimes(1));
    const seen: string[] = [];
    const click = MailFollowupsService.draft(box, sid("y"), "Reply", signal(), { onProgress: (p) => seen.push(`${p.stage}:${p.text}`) });
    release();
    const result = await click;
    expect(pod).toHaveBeenCalledTimes(1);
    expect(result.body).toBe(answer.body);
    expect(seen.at(-1)).toBe("writing:Hi Sharu,");
  });
});

describe("a draft written a moment ago", () => {
  it("is reused for the same email and ask, with its notes, and costs no second model call", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written());
    const notes = vi.fn();
    const first = await MailFollowupsService.draft(box, sid("d"), "Reply", signal(), { onNotes: notes });
    const again = await MailFollowupsService.draft(box, sid("d"), "Reply", signal(), { onNotes: notes });
    expect(again).toEqual(first);
    expect(pod).toHaveBeenCalledTimes(1);
    expect(notes).toHaveBeenCalledTimes(2);
    expect(notes.mock.calls[1]![0].suggestions).toEqual([{ label: "Approve", body: "Approved." }]);
  });

  it("is written again when asked for fresh, for a different ask, for another mailbox, and after a send", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written());
    await MailFollowupsService.draft(box, sid("e"), "Reply", signal());
    await MailFollowupsService.draft(box, sid("e"), "Reply", signal(), { fresh: true });
    await MailFollowupsService.draft(box, sid("e"), "Thank them", signal());
    await MailFollowupsService.draft(fresh(), sid("e"), "Reply", signal());
    expect(pod).toHaveBeenCalledTimes(4);
    MailFollowupsService.forgetDrafts(sid("e"));
    await MailFollowupsService.draft(box, sid("e"), "Reply", signal());
    expect(pod).toHaveBeenCalledTimes(5);
  });

  it("is never kept for ever", async () => {
    const box = fresh();
    pod.mockImplementation(async () => written());
    vi.useFakeTimers();
    try {
      await MailFollowupsService.draft(box, sid("f"), "Reply", signal());
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await MailFollowupsService.draft(box, sid("f"), "Reply", signal());
    } finally {
      vi.useRealTimers();
    }
    expect(pod).toHaveBeenCalledTimes(2);
  });
});

describe("recording a card's follow-up", () => {
  it("carries the card's own finding, so the pod needs no model for it", async () => {
    const box = fresh();
    pod.mockResolvedValueOnce(followup(box));
    await MailFollowupsService.track(box, sid("proof"), "Reply", signal(), [], known);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).known).toEqual(known);
  });

  it("falls back to reading the email on a pod that does not know the field, and remembers that", async () => {
    const box = fresh();
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "INVALID_MAIL_REQUEST" } }, { status: 422 })).mockImplementation(async () => followup(box));
    await MailFollowupsService.track(box, sid("proof"), "Reply", signal(), [], known);
    expect(JSON.parse(String(pod.mock.calls[1]![1]!.body))).not.toHaveProperty("known");
    pod.mockClear();
    await MailFollowupsService.track(box, sid("proof"), "Reply", signal(), [], known);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).not.toHaveProperty("known");
  });
});

describe("guided drafts", () => {
  it("keeps tone, purpose and writing instructions distinct from the verified source", async () => {
    const box = fresh(), source = sid("guided");
    const writing = { tone: "Firm", purpose: "follow_up" } as const;
    const directions = ["Get a date for the print proof", "Check what is blocking the print proof"];
    pod.mockResolvedValueOnce(Response.json({ directions })).mockResolvedValueOnce(written("Thanks for the proof."));
    await expect(MailFollowupsService.directions(box, source, "Print proof", writing, signal())).resolves.toEqual(directions);
    expect(JSON.parse(String(pod.mock.calls[0]![1].body))).toMatchObject({
      ...writing, account: box.account, connection: box.connection, source, guidance: true,
    });
    await MailFollowupsService.draft(box, source, "Print proof", signal(), { writing: { ...writing, note: directions[0] } });
    expect(JSON.parse(String(pod.mock.calls[1]![1].body))).toMatchObject({ ...writing, source, owner_note: directions[0] });
  });

  it("refuses duplicate directions and never drops the owner's selected tone on an older pod", async () => {
    const box = fresh(), source = sid("older");
    const writing = { tone: "Brief", purpose: "reply" } as const;
    pod.mockResolvedValueOnce(Response.json({ directions: ["Same proof", "same proof"] }))
      .mockResolvedValueOnce(Response.json({ detail: { code: "INVALID_MAIL_REQUEST" } }, { status: 422 }));
    await expect(MailFollowupsService.directions(box, source, "Proof", writing, signal())).rejects.toThrow();
    await expect(MailFollowupsService.draft(box, source, "Proof", signal(), { writing })).rejects.toThrow();
    expect(pod).toHaveBeenCalledTimes(2);
  });
});
