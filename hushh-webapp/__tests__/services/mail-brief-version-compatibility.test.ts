import { afterEach, describe, expect, it, vi } from "vitest";

const pod = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: pod } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/owner-connector-wake", () => ({
  readOwnerConnectorWithWake: async (request: () => Promise<Response>) => request(),
}));

import { MailFollowupsService } from "@/lib/services/mail-followups-service";

const mailbox = { account: "acct-1", connection: "grant-1", address: "owner@example.test" };
const selected = { account: mailbox.account, connection: mailbox.connection };
const signal = () => new AbortController().signal;
const wire = (days: number, complete = true) => ({
  account: mailbox.account,
  generated_at: "2026-12-10T09:00:00Z",
  coverage: { messages: 0, window_days: days, may_be_partial: !complete },
  scan: { complete, paused: false },
  attention: [],
  updates: [],
});
const legacyGate = { ...wire(21, false), window: { needed: true, days: null, choices: [1, 7, 30, 90] } };
const stream = (value: unknown) => new Response("event: brief\ndata: " + JSON.stringify(value) + "\n\n", {
  headers: { "content-type": "text/event-stream" },
});
const requests = () => pod.mock.calls.map(([, init]) => JSON.parse(init.body));

afterEach(() => pod.mockReset());

describe("Mail Brief across pod releases", () => {
  it.each([stream, Response.json])("retries an older pod's unscanned mailbox only once with seven days (%#)", async (respond) => {
    const scanned = wire(7);
    const verified = vi.fn();
    pod.mockResolvedValueOnce(respond(legacyGate)).mockResolvedValueOnce(respond(scanned));

    const brief = await MailFollowupsService.brief(mailbox, signal(), verified);

    expect(brief.coverage.windowDays).toBe(7);
    expect(requests()).toEqual([selected, { ...selected, scan_window_days: 7 }]);
    expect(verified.mock.calls).toEqual([[scanned, false]]);
  });

  it.each([["old", 1], ["old", 30], ["old", 90], ["new", 7], ["new", 1], ["new", 30], ["new", 90]] as const)(
    "reads a %s pod's %i-day response without resetting the mailbox",
    async (version, days) => {
      const scanned = { ...wire(days), ...(version === "old" && { window: { needed: false, days } }) };
      pod.mockResolvedValueOnce(stream(scanned));

      const brief = await MailFollowupsService.brief(mailbox, signal());

      expect(brief.coverage.windowDays).toBe(days);
      expect(requests()).toEqual([selected]);
    },
  );

  it("does not retry a legacy gate from a different mailbox", async () => {
    pod.mockResolvedValueOnce(stream({ ...legacyGate, account: "another-account" }));
    await expect(MailFollowupsService.brief(mailbox, signal())).rejects.toThrow("Mailbox changed.");
    expect(requests()).toEqual([selected]);
  });

  it("never publishes a legacy gate even when the older pod repeats it", async () => {
    pod.mockResolvedValueOnce(stream(legacyGate)).mockResolvedValueOnce(stream(legacyGate));
    const verified = vi.fn();

    await expect(MailFollowupsService.brief(mailbox, signal(), verified)).rejects.toThrow("could not start");
    expect(verified).not.toHaveBeenCalled();
    expect(requests()).toEqual([selected, { ...selected, scan_window_days: 7 }]);
  });

  it("accepts an actual plain brief from a pre-window pod without replaying its scan", async () => {
    const { scan: _scan, ...scanned } = wire(21);
    pod.mockResolvedValueOnce(Response.json(scanned));

    const brief = await MailFollowupsService.brief(mailbox, signal());

    expect(brief.coverage.windowDays).toBe(21);
    expect(requests()).toEqual([selected]);
  });
});

it("says when the AI key has no credit left, after passing on what was already found", async () => {
  const found = wire(7, false);
  pod.mockResolvedValueOnce(new Response(`event: brief\ndata: ${JSON.stringify(found)}\n\nevent: error\ndata: {"code":"AI_CREDIT_EXHAUSTED"}\n\n`,
    { headers: { "content-type": "text/event-stream" } }));
  const verified = vi.fn();
  await expect(MailFollowupsService.brief(mailbox, signal(), verified)).rejects.toMatchObject({ reason: "no_credit" });
  expect(verified.mock.calls).toEqual([[found, true]]);
});

it("uses a non-streaming summary and sends the older boundary only on an explicit request", async () => {
  const coverage = {
    ...wire(7).coverage, initial_bootstrap_completed: true, covered_since: 800, extending_since: 200,
    may_be_partial: true, uncovered_gaps: [{ from: 820, to: 840 }],
  };
  const snapshot = { ...wire(7), overviewBanner: { needsInput: 3 }, last_synced_at: 900, coverage };
  pod.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(stream(snapshot));
  expect(await MailFollowupsService.overviewBanner(mailbox, signal())).toEqual({
    needsInput: 3, initialBootstrapCompleted: true, coveredSince: 800, lastSyncedAt: 900,
  });
  const result = await MailFollowupsService.brief(mailbox, signal(), undefined, 200);
  expect(result.coverage).toMatchObject({
    initialBootstrapCompleted: true, coveredSince: 800, extendingSince: 200,
    uncoveredGaps: [{ from: 820, to: 840 }], mayBePartial: true,
  });
  expect(requests()).toEqual([{ ...selected, summary_only: true }, { ...selected, extend_since: 200 }]);
  expect(pod.mock.calls[0]![1].headers.Accept).toBeUndefined();
  pod.mockResolvedValueOnce(Response.json({ ...snapshot, account: "other" }));
  await expect(MailFollowupsService.overviewBanner(mailbox, signal())).rejects.toThrow();
});

it("keeps explicit preference changes separate from one-time backfill and legacy setup", async () => {
  const coverage = { ...wire(30).coverage, sync_complete: true, may_be_partial: true };
  const message = { ...wire(30), coverage, incomplete: ["attention"] };
  pod.mockImplementation(async () => stream(message));
  const brief = await MailFollowupsService.brief(mailbox, signal(), undefined, { days: 30 });
  expect(brief.coverage).toMatchObject({ syncComplete: true, mayBePartial: true });
  await MailFollowupsService.brief(mailbox, signal(), undefined, { since: 200 });
  await MailFollowupsService.brief(mailbox, signal());
  expect(requests()).toEqual([{ ...selected, history_days: 30 }, { ...selected, history_since: 200 }, selected]);
});

it("keeps only lifetime drafts on older pods and accepts scoped Inbox counts without changing the account request", async () => {
  const scoped = { inbox: 7, drafts: 2, inbox_after: 1700000000, inbox_days: 30 };
  pod.mockResolvedValueOnce(Response.json({ ...selected, counts: { inbox: 987, drafts: 2 } }))
    .mockResolvedValueOnce(Response.json({ ...selected, counts: scoped }));
  expect(await MailFollowupsService.folderCounts(mailbox, signal())).toEqual({ inbox: null, drafts: 2 });
  expect(await MailFollowupsService.folderCounts(mailbox, signal())).toEqual(scoped);
  expect(requests()).toEqual(Array(2).fill({ ...selected, folder_counts: true }));
});

describe("Brief selection rejected before a scan", () => {
  const refused = (code = "INVALID_MAIL_REQUEST") => Response.json({ detail: { code } }, { status: 422 });

  it("omits only an unavailable summary without falling back to a scan", async () => {
    pod.mockResolvedValueOnce(refused()).mockResolvedValueOnce(refused("OTHER"));
    await expect(MailFollowupsService.overviewBanner(mailbox, signal())).resolves.toBeNull();
    await expect(MailFollowupsService.overviewBanner(mailbox, signal())).rejects.toThrow("load this email");
    expect(requests()).toEqual(Array(2).fill({ ...selected, summary_only: true }));
  });

  it.each([
    [200, undefined, { extend_since: 200 }],
    [{ days: 30 }, undefined, { history_days: 30 }],
    [{ since: 200 }, undefined, { history_since: 200 }],
    [undefined, { background: true }, { background: true }],
    [undefined, { readNow: true }, { read_now: true }],
  ] as const)("never drops a rejected option (%#)", async (history, options, fields) => {
    const verified = vi.fn();
    pod.mockResolvedValueOnce(refused());
    await expect(MailFollowupsService.brief(mailbox, signal(), verified, history, options))
      .rejects.toThrow("mail options");
    expect(verified).not.toHaveBeenCalled();
    expect(requests()).toEqual([{ ...selected, ...fields }]);
  });

  it("does not treat an invalid base request as unsupported options", async () => {
    pod.mockResolvedValueOnce(refused());
    await expect(MailFollowupsService.brief(mailbox, signal())).rejects.toThrow("load this email");
    expect(requests()).toEqual([selected]);
  });

  it("never chooses a scan window for a background check", async () => {
    pod.mockResolvedValueOnce(stream(legacyGate));
    await expect(MailFollowupsService.brief(mailbox, signal(), undefined, undefined, { background: true }))
      .rejects.toThrow("could not start");
    expect(requests()).toEqual([{ ...selected, background: true }]);
  });
});

it("asks for Today with the owner's time zone", async () => {
  pod.mockResolvedValueOnce(stream({ ...wire(1), coverage: { ...wire(1).coverage, history_zone: "Asia/Kolkata", history_choices: [1, 3, 7] } }));
  const brief = await MailFollowupsService.brief(mailbox, signal(), undefined, { days: 1 });
  expect(brief.coverage).toMatchObject({ windowDays: 1, historyZone: "Asia/Kolkata", historyChoices: [1, 3, 7] });
  expect(requests()).toEqual([{ ...selected, history_days: 1, history_zone: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
});

it("ends a check whose connection went silent instead of waiting for ever", async () => {
  vi.useFakeTimers();
  try {
    const found = `event: brief\ndata: ${JSON.stringify(wire(7, false))}\n\n`;
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    pod.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start: controller => { feed = controller; } }), { headers: { "content-type": "text/event-stream" } }));
    const ended = vi.fn();
    const check = MailFollowupsService.brief(mailbox, signal()).catch(ended);
    // As long as something arrives it goes on, however long it takes.
    for (let n = 0; n < 4; n += 1) {
      feed.enqueue(new TextEncoder().encode(found));
      await vi.advanceTimersByTimeAsync(4 * 60_000);
    }
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await check;
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ reason: "retryable" }));
  } finally {
    vi.useRealTimers();
  }
});
