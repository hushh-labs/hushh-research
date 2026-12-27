import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest } }));

import type { AgentChatStreamHandlers } from "@/lib/services/agent-chat-client";
import { NATIVE_REJOIN_DELAYS_MS, NATIVE_REJOIN_IDLE_MS } from "@/lib/services/native-chat-rejoin";
import { streamNativeCloudChat } from "@/lib/services/native-cloud-chat";

const CONVERSATION = "conversation-1";
const REPLAY_PATH = `agent-chat/runs/${CONVERSATION}/stream`;
const start = (turnId: string | null = "turn-a") =>
  `event: start\ndata: ${JSON.stringify({ sessionId: CONVERSATION, ...(turnId ? { turnId } : {}) })}\n\n`;
const partial = (text: string) =>
  `data: ${JSON.stringify({ author: "one", partial: true, content: { parts: [{ text }] } })}\n\n`;
const settled = (id: string, text: string) =>
  `data: ${JSON.stringify({ id, author: "one", partial: false, content: { parts: [{ text }] } })}\n\n`;
const step = (phase: "start" | "result", callId = "call-1") =>
  `event: activity\ndata: ${JSON.stringify({ label: "calendar", phase, callId, tool: "calendar_free_slots" })}\n\n`;
const thought = (summary: string) =>
  `event: activity\ndata: ${JSON.stringify({ label: "reasoning", phase: "thought", summary })}\n\n`;
const directive =
  `event: client_directive\ndata: ${JSON.stringify({ id: "dir-1", kind: "action",
    payload: { type: "calendar.execute_proposal", proposalId: "p1", summary: "Schedule review" } })}\n\n`;
const DONE = "event: done\ndata: {}\n\n";

type Ending = "close" | "network" | "silent";
function stream(frames: string[], ending: Ending = "close"): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const frame = frames[index++];
      if (frame !== undefined) return controller.enqueue(encoder.encode(frame));
      if (ending === "close") return controller.close();
      if (ending === "network") return controller.error(new TypeError("network error"));
      return new Promise<void>(() => undefined);
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function script(...replies: Array<() => Response | Promise<Response>>) {
  let next = 0;
  ownerPodRequest.mockImplementation(async (_path: string, _init: RequestInit, _stream: boolean, onPod?: (pod: string) => void) => {
    onPod?.("pod-1");
    const reply = replies[Math.min(next++, replies.length - 1)]!;
    return reply();
  });
}

function run(handlers: AgentChatStreamHandlers = {}, signal?: AbortSignal) {
  const texts: string[] = [];
  const turn = streamNativeCloudChat({
    request: { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: "{}", signal },
    conversationId: CONVERSATION, ownerId: "owner-1", isCurrent: () => true,
    handlers: { ...handlers, onNativeOutput: (output) => { texts.push(output.settledText + output.partialText); } },
  });
  turn.catch(() => undefined);
  return { turn, texts };
}
const sends = () => ownerPodRequest.mock.calls.filter(([path]) => path === "agent-chat").length;
const rejoins = () => ownerPodRequest.mock.calls.filter(([path]) => path === REPLAY_PATH).length;
const neverShrinks = (texts: string[]) => texts.every((text, i) => i === 0 || text.length >= texts[i - 1]!.length);

describe("a dropped connection rejoins the running turn", () => {
  beforeEach(() => { vi.useFakeTimers(); ownerPodRequest.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["network", "close"] as const)("continues the answer in place after the connection ends (%s)", async (ending) => {
    script(
      () => stream([start(), partial("Hello "), partial("there")], ending),
      () => stream([": ping\n\n", start(), partial("Hello "), partial("there"), partial(", Kai"), settled("m1", "Hello there, Kai"), DONE]),
    );
    const { turn, texts } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await turn).settledText).toBe("Hello there, Kai");
    expect(neverShrinks(texts)).toBe(true);
    expect([sends(), rejoins()]).toEqual([1, 1]);
    const [, init] = ownerPodRequest.mock.calls[1]!;
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("rejoins a silent connection after three missed pings", async () => {
    script(
      () => stream([start(), partial("Working")], "silent"),
      () => stream([start(), partial("Working"), settled("m1", "Working. Done."), DONE]),
    );
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(NATIVE_REJOIN_IDLE_MS - 1_000);
    expect(rejoins()).toBe(0);
    await vi.advanceTimersByTimeAsync(7_000);
    expect((await turn).settledText).toBe("Working. Done.");
    expect(sends()).toBe(1);
  });

  it("does not take the words before an unfinished step for the answer", async () => {
    script(
      () => stream([start(), settled("m1", "Let me check your calendar."), step("start")]),
      () => stream([start(), settled("m1", "Let me check your calendar."), step("start"), step("result"), settled("m2", "You are free at 3."), DONE]),
    );
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await turn).settledText).toContain("You are free at 3.");
  });

  it("reports the turn as lost, not finished, when an unfinished step cannot be rejoined", async () => {
    script(
      () => stream([start(), settled("m1", "Let me check your calendar."), step("start")]),
      () => new Response(null, { status: 204 }),
    );
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(turn).rejects.toThrow("AGENT_STREAM_INCOMPLETE");
    expect([sends(), rejoins()]).toEqual([1, 1]);
  });

  it("keeps a settled answer when only the closing frame was lost", async () => {
    script(() => stream([start(), settled("m1", "All set.")]), () => new Response(null, { status: 204 }));
    const { turn, texts } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await turn).toMatchObject({ status: "complete", settledText: "All set." });
    expect(texts.at(-1)).toBe("All set.");
  });

  it("does not repeat steps, thoughts or review cards from the replay", async () => {
    const before = [start(), thought("Checking."), step("start"), step("result"), directive, partial("Here")];
    script(() => stream(before, "network"), () => stream([...before, settled("m1", "Here it is."), DONE]));
    const onToolStart = vi.fn(); const onToolResult = vi.fn(); const onThinkingSummary = vi.fn();
    const onSpecialistDirective = vi.fn(); const onStart = vi.fn();
    const { turn } = run({ onToolStart, onToolResult, onThinkingSummary, onSpecialistDirective, onStart });
    await vi.advanceTimersByTimeAsync(1_000);
    await turn;
    for (const handler of [onToolStart, onToolResult, onThinkingSummary, onSpecialistDirective, onStart]) {
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("never shows another turn that is running in the same conversation", async () => {
    script(
      () => stream([start("turn-a"), partial("Mine")], "network"),
      () => stream([start("turn-b"), directive, partial("Somebody else's turn"), DONE]),
    );
    const onSpecialistDirective = vi.fn();
    const { turn, texts } = run({ onSpecialistDirective });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(turn).rejects.toThrow("AGENT_STREAM_INCOMPLETE");
    expect(texts.at(-1)).toBe("Mine");
    expect(onSpecialistDirective).not.toHaveBeenCalled();
  });

  it("keeps trying through a short outage, then stops", async () => {
    script(() => stream([start(), partial("Hi")], "network"), () => { throw new TypeError("Failed to fetch"); });
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(NATIVE_REJOIN_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) + 1_000);
    await expect(turn).rejects.toThrow("AGENT_STREAM_INCOMPLETE");
    expect([sends(), rejoins()]).toEqual([1, NATIVE_REJOIN_DELAYS_MS.length]);
  });

  it("does not try to rejoin an agent that does not name its turns", async () => {
    script(() => stream([start(null), partial("Hi")], "network"));
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(turn).rejects.toThrow("AGENT_STREAM_INCOMPLETE");
    expect([sends(), rejoins()]).toEqual([1, 0]);
  });

  it("does not settle on a replay that leaves a private account answer out", async () => {
    const ask = `event: receipt_context\ndata: ${JSON.stringify({ requestId: "a".repeat(48), tool: "read_account_context", request: {} })}\n\n`;
    script(
      () => stream([start(), partial("Checking")], "network"),
      () => stream([start(), partial("Checking"), ask, DONE]),
    );
    const { turn } = run();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(turn).rejects.toThrow("AGENT_STREAM_INCOMPLETE");
  });

  it("stops rejoining when the person stops the turn", async () => {
    const stop = new AbortController();
    script(() => stream([start(), partial("Hi")], "network"), () => { throw new TypeError("Failed to fetch"); });
    const { turn } = run({}, stop.signal);
    await vi.advanceTimersByTimeAsync(1_500);
    const tried = rejoins();
    stop.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    expect(rejoins()).toBe(tried);
  });
});
