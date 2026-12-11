import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiService } from "@/lib/services/api-service";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { privateCalendarEvents, privateMailTasks } from "@/lib/services/private-google-task-sources";
import { disconnectPrivateGoogle } from "@/lib/services/private-google-connections";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn() } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: "owner", getIdToken: async () => "fixture-owner-token" }) } }));
const pod = vi.mocked(ApiService.ownerPodRequest);

describe("bounded private Google task reads", () => {
  beforeEach(() => vi.clearAllMocks());
  it("keeps Mail connected while an independently admitted send is unresolved", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(Response.json({ revoked: true, cancelled: false, pending_sends: 1 }));
    await expect(disconnectPrivateGoogle('gmail')).rejects.toThrow('still sending');
    expect(pod).not.toHaveBeenCalled();
  });
  it("withdraws witness authority before disconnecting private Mail custody", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(Response.json({ revoked: true, cancelled: true, pending_sends: 0 }));
    pod.mockResolvedValueOnce(Response.json({ disconnected: true }));
    await disconnectPrivateGoogle('gmail');
    expect(ApiService.apiFetch).toHaveBeenCalledExactlyOnceWith('/api/one/referrals/private-mail/cancel-pending', expect.objectContaining({ method: 'POST' }));
    expect(pod).toHaveBeenCalledExactlyOnceWith('connectors/gmail', { method: 'DELETE' });
    expect(vi.mocked(ApiService.apiFetch).mock.invocationCallOrder[0]).toBeLessThan(pod.mock.invocationCallOrder[0]);
  });
  it("recovers a transient private recent-mail read on the same grant", async () => {
    vi.useFakeTimers();
    try {
      pod.mockResolvedValueOnce(Response.json({detail: {code: "MAIL_FOLLOWUP_UNAVAILABLE"}}, {status: 503}))
        .mockResolvedValueOnce(Response.json({items: []}));
      const signal = new AbortController().signal;
      const result = MailFollowupsService.recent({account: "slot", connection: "grant", address: "a@example.test"}, signal);
      await vi.advanceTimersByTimeAsync(1200);
      await expect(result).resolves.toEqual({items: []});
      expect(pod).toHaveBeenCalledTimes(2);
      for (const [path, init] of pod.mock.calls) {
        expect(path).toBe("gmail/followups/recent");
        expect(JSON.parse(String(init?.body))).toEqual({account: "slot", connection: "grant"});
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([undefined, 1] as const)("confirms the exact private Calendar review with contract %s", async reviewContract => {
    const proposalId = `gcal_${"a".repeat(24)}`;
    pod.mockResolvedValue(Response.json({ proposalId, kind: "calendar", result: { action: "create", event: {} } }));
    await GoogleCalendarService.executeProposal({
      vaultOwnerToken: "fixture-vault", userId: "owner", proposalId,
      ...(reviewContract === 1 ? { reviewContract } : {}),
    });
    expect(pod).toHaveBeenCalledExactlyOnceWith(`actions/${proposalId}/confirm`, reviewContract === 1 ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review_contract: 1 }),
    } : { method: "POST" });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
  it("routes Calendar content only to the owner's pod without sending a hub/vault token", async () => {
    pod.mockResolvedValue(Response.json({ events: [], time_zone: "Asia/Kolkata", truncated: false }));
    const input = { vaultOwnerToken: "fixture-vault", startAt: "2026-11-03T00:00:00Z", endAt: "2026-11-10T00:00:00Z" };
    expect(await GoogleCalendarService.listEvents(input)).toMatchObject({ events: [], truncated: false });
    expect(pod).toHaveBeenCalledWith("calendar/events", expect.objectContaining({ method: "POST", cache: "no-store" }));
    const sent = String(pod.mock.calls[0]![1]!.body);
    expect(JSON.parse(sent)).toEqual({ start_at: input.startAt, end_at: input.endAt });
    expect(sent).not.toContain(input.vaultOwnerToken);
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
  it("preserves typed Calendar reconnect recovery and never falls back to the hub", async () => {
    pod.mockResolvedValue(Response.json({ detail: { reason_code: "calendar_reauthorization_required" } }, { status: 401 }));
    await expect(privateCalendarEvents({ startAt: "start", endAt: "end" })).rejects.toMatchObject({ recovery: "reconnect" });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
  it("rejects unexpected private provider fields instead of releasing them to the page", async () => {
    pod.mockResolvedValue(Response.json({ items: [{ key: "a".repeat(64), title: "Reply to Saru", message_body: "must not escape" }], complete: true, scope: "recent_threads" }));
    await expect(privateMailTasks({ isCurrent: () => true })).rejects.toThrow();
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
  it("withholds a delayed mail response after the owner/session changes", async () => {
    let current = true;
    let finish!: (response: Response) => void;
    pod.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const result = privateMailTasks({ isCurrent: () => current });
    current = false;
    finish(Response.json({ items: [{ key: "a".repeat(64), title: "Reply to Saru" }], complete: false, scope: "recent_threads" }));
    await expect(result).rejects.toThrow("Session changed");
  });
});

it.each([false, true])("publishes a verified six-message prefix before stream completion (%s)", async complete => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({start(value) { controller = value; }});
  pod.mockResolvedValueOnce(new Response(body, {headers: {"content-type": "text/event-stream"}}));
  const partial = vi.fn();
  const result = MailFollowupsService.brief({account: "slot", connection: "grant", address: "owner@example.test"},
    new AbortController().signal, partial);
  const frame = { account: "slot", generated_at: new Date().toISOString(), attention: [], updates: [],
    coverage: {messages: 6, window_days: 21, may_be_partial: true}, scan: {checked: 6, total: 24, complete: false} };
  const encoder = new TextEncoder();
  controller.enqueue(encoder.encode("event: bri"));
  controller.enqueue(encoder.encode("ef\ndata: " + JSON.stringify(frame) + "\n\n"));
  await vi.waitFor(() => expect(partial).toHaveBeenCalledWith(frame, true));
  if (complete) {
    const final = {...frame, scan: {checked: 24, total: 24, complete: true},
      coverage: {...frame.coverage, messages: 24}};
    controller.enqueue(encoder.encode("event: brief\ndata: " + JSON.stringify(final) + "\n\n"));
    await expect(result).resolves.toMatchObject({coverage: {messages: 24}});
    expect(partial).toHaveBeenLastCalledWith(final, false);
  } else {
    controller.close();
    await expect(result).rejects.toThrow("before it finished");
  }
});

it("retries a refused draft using the same mailbox and source, without a mailbox change", async () => {
  vi.useFakeTimers();
  try {
    const draft = {to: "lab@example.test", subject: "Re: Kit", body: "Thanks for the reference."};
    pod.mockReset().mockResolvedValueOnce(Response.json({detail: {code: "MAIL_DRAFT_MODEL_ACCESS_UNAVAILABLE"}}, {status: 503}))
      .mockResolvedValueOnce(Response.json(draft));
    const result = MailFollowupsService.draft({account: "c", connection: "slot-c", address: "c@example.test"},
      "ms1.synthetic-received-message", "Acknowledge the reply", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1200);
    await expect(result).resolves.toEqual(draft);
    expect(pod.mock.calls.map(([path, init]) => [path, init?.body])).toEqual(Array(2).fill([
      "gmail/followups/draft", JSON.stringify({account: "c", connection: "slot-c", source: "ms1.synthetic-received-message", expectation: "Acknowledge the reply", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone}),
    ]));
  } finally { vi.useRealTimers(); }
});

it("asks for a draft with the owner's time zone and what One already worked out, and hands back only the draft", async () => {
  const notes = vi.fn();
  pod.mockReset().mockResolvedValueOnce(Response.json({
    to: "lab@example.test", from: "me@example.test", subject: "Re: Kit", body: "Thanks.", missing: ["Which date should we offer?"],
  }));
  const obligations = [{title: "Send the signed NDA", reason: "Maya asked.", due: "Needed by 24 November", status: "open" as const}];
  const result = await MailFollowupsService.draft({account: "c", connection: "slot-c", address: "me@example.test"},
    "ms1.synthetic-received-message", "Reply covering these open requests: Send the signed NDA", new AbortController().signal,
    {obligations, onNotes: notes});
  expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).toMatchObject({
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, obligations,
  });
  // The stored draft carries no notes: they are heard once, beside the draft, and never saved.
  expect(result).toEqual({to: "lab@example.test", subject: "Re: Kit", body: "Thanks."});
  expect(notes).toHaveBeenCalledWith({missing: ["Which date should we offer?"], replyAllCc: [], suggestions: []});
});
