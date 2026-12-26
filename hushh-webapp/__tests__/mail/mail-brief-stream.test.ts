/**
 * The shared brief can be read over the hub's stream so the wait is narrated. The answer is the same
 * verified brief; a hub without the stream is read plainly; a stream that breaks is a failure and
 * never a second model run; a failure frame is the same typed failure the plain read would have raised.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const hub = vi.hoisted(() => ({ post: vi.fn(), stream: vi.fn() }));
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  overviewPost: hub.post,
}));
vi.mock("@/lib/services/native-sse-fetch", () => ({ nativeStreamFetch: hub.stream }));

import { fetchMailBrief, type BriefStage } from "@/lib/mail/mail-brief-client";
import { MailOverviewError } from "@/lib/mail/mail-overview-client";

const brief = { account: "acct-1", generated_at: "2026-12-10T09:00:00Z", coverage: { messages: 3, window_days: 7, may_be_partial: false }, window: { days: 7, needed: false }, attention: [], updates: [] };
const auth = { vaultOwnerToken: "HCT:t", expectedAccount: "acct-1" };

const frame = (event: string, payload: Record<string, unknown> = {}) => `event: ${event}\ndata: ${JSON.stringify({ event, ...payload })}\n\n`;

function streamOf(chunks: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" }, ...init },
  );
}

afterEach(() => {
  hub.post.mockReset();
  hub.stream.mockReset();
});

describe("the brief over the stream", () => {
  it("reports each step and answers with the same verified brief", async () => {
    hub.stream.mockResolvedValue(streamOf([frame("stage", { stage: "connecting" }), frame("stage", { stage: "reading" }), frame("stage", { stage: "assessing", messages: 42 }), frame("result", { brief })]));
    const steps: BriefStage[] = [];

    const answer = await fetchMailBrief({ ...auth, onStage: (step) => steps.push(step) });

    expect(steps).toEqual([
      { stage: "connecting", messages: null },
      { stage: "reading", messages: null },
      { stage: "assessing", messages: 42 },
    ]);
    expect(answer.account).toBe("acct-1");
    expect(hub.post).not.toHaveBeenCalled();
    const [path, init] = hub.stream.mock.calls[0] as [string, { method: string; body: string; headers: Record<string, string> }];
    expect(path).toBe("/api/one/mail/overview/brief/stream");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ expected_account: "acct-1" });
    expect(JSON.stringify(init.headers)).toContain("HCT:t");
  });

  it("reassembles frames that arrive split across chunks, and ignores heartbeats and unknown steps", async () => {
    const whole = frame("stage", { stage: "reading" }) + ": keepalive\n\n" + frame("heartbeat") + frame("stage", { stage: "something_new" }) + frame("result", { brief });
    hub.stream.mockResolvedValue(streamOf([whole.slice(0, 30), whole.slice(30, 120), whole.slice(120)]));
    const steps: BriefStage[] = [];

    await fetchMailBrief({ ...auth, onStage: (step) => steps.push(step) });

    expect(steps).toEqual([{ stage: "reading", messages: null }]);
  });

  it("never lets a stage carry anything but its name and a whole-number count", async () => {
    hub.stream.mockResolvedValue(streamOf([frame("stage", { stage: "assessing", messages: -4, subject: "Payroll for secret-sender@example.com" }), frame("stage", { stage: "assessing", messages: 3.5 }), frame("result", { brief })]));
    const steps: BriefStage[] = [];

    await fetchMailBrief({ ...auth, onStage: (step) => steps.push(step) });

    expect(steps).toEqual([{ stage: "assessing", messages: null }, { stage: "assessing", messages: null }]);
    expect(JSON.stringify(steps)).not.toContain("secret-sender");
  });


  it("retries a streamed legacy gate for the same account before returning a brief", async () => {
    const pending = { ...brief, window: { days: null, needed: true } };
    hub.stream.mockResolvedValueOnce(streamOf([frame("result", { brief: pending })]))
      .mockResolvedValueOnce(streamOf([frame("result", { brief })]));

    expect((await fetchMailBrief({ ...auth, onStage: vi.fn() })).coverage.windowDays).toBe(7);
    expect(hub.stream.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
      { expected_account: "acct-1" },
      { expected_account: "acct-1", scan_window_days: 7 },
    ]);
    expect(hub.post).not.toHaveBeenCalled();
  });

  it("does not stream when nobody asked for the steps", async () => {
    hub.post.mockResolvedValue(brief);

    await fetchMailBrief(auth);

    expect(hub.stream).not.toHaveBeenCalled();
    expect(hub.post).toHaveBeenCalledWith("/brief", { expected_account: "acct-1" }, expect.anything());
  });
});

describe("when the stream is not there or breaks", () => {
  it.each([404, 405])("reads the brief plainly from a hub that answers %i", async (status) => {
    hub.stream.mockResolvedValue(new Response("{}", { status }));
    hub.post.mockResolvedValue(brief);

    const answer = await fetchMailBrief({ ...auth, onStage: vi.fn() });

    expect(answer.account).toBe("acct-1");
    expect(hub.post).toHaveBeenCalledTimes(1);
  });

  it("reads plainly when a proxy answers something that is not a stream", async () => {
    hub.stream.mockResolvedValue(new Response(JSON.stringify(brief), { status: 200, headers: { "content-type": "application/json" } }));
    hub.post.mockResolvedValue(brief);

    await fetchMailBrief({ ...auth, onStage: vi.fn() });

    expect(hub.post).toHaveBeenCalledTimes(1);
  });

  it("is a failure, never a second model run, when the stream ends without an answer", async () => {
    hub.stream.mockResolvedValue(streamOf([frame("stage", { stage: "reading" })]));

    await expect(fetchMailBrief({ ...auth, onStage: vi.fn() })).rejects.toMatchObject({ name: "MailOverviewError", reason: "network" });
    expect(hub.post).not.toHaveBeenCalled();
  });

  it.each([
    ["CONNECT_REQUIRED", 409, "connect_required"],
    ["ACCOUNT_CHANGED", 409, "account_changed"],
    ["BRIEF_UNAVAILABLE", 503, "brief_unavailable"],
    ["BRIEF_BUSY", 429, "brief_busy"],
  ])("raises the typed failure of a %s frame as the plain read would", async (code, status, reason) => {
    hub.stream.mockResolvedValue(streamOf([frame("stage", { stage: "reading" }), frame("error", { status, code, message: "Authored message." })]));

    const error = await fetchMailBrief({ ...auth, onStage: vi.fn() }).catch((raw: unknown) => raw);

    expect(error).toBeInstanceOf(MailOverviewError);
    expect(error).toMatchObject({ reason, code, status, serverMessage: "Authored message." });
    expect(hub.post).not.toHaveBeenCalled();
  });

  it("raises the typed failure of a refusal before the stream began, without falling back", async () => {
    hub.stream.mockResolvedValue(new Response(JSON.stringify({ detail: { code: "RECONNECT_REQUIRED", message: "Reconnect." } }), { status: 401 }));

    await expect(fetchMailBrief({ ...auth, onStage: vi.fn() })).rejects.toMatchObject({ reason: "reconnect_required", status: 401 });
    expect(hub.post).not.toHaveBeenCalled();
  });

  it("says aborted, not failed, when the owner leaves while it reads", async () => {
    const controller = new AbortController();
    hub.stream.mockImplementation(async () => {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    });

    await expect(fetchMailBrief({ ...auth, signal: controller.signal, onStage: vi.fn() })).rejects.toMatchObject({ reason: "aborted" });
  });

  it("gives up when the stream keeps going but never answers, as the plain read does", async () => {
    vi.useFakeTimers();
    try {
      hub.stream.mockImplementation(async (_path: string, init: { signal: AbortSignal }) => {
        const body = new ReadableStream({
          start(controller) {
            init.signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      });
      const settled = fetchMailBrief({ ...auth, onStage: vi.fn() }).catch((raw: unknown) => raw);
      await vi.advanceTimersByTimeAsync(60_001);

      expect(await settled).toMatchObject({ name: "MailOverviewError", reason: "network" });
      expect(hub.post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("needs a vault token before it asks the hub anything", async () => {
    await expect(fetchMailBrief({ vaultOwnerToken: "  ", onStage: vi.fn() })).rejects.toMatchObject({ reason: "auth_missing" });
    expect(hub.stream).not.toHaveBeenCalled();
  });
});
