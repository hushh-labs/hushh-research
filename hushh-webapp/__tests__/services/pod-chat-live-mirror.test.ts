import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiService } from "@/lib/services/api-service";
import {
  attachPodChatLiveStream,
  busyRetryDelayMs,
  findRemoteQuestion,
  holdMirrorUpdates,
  POD_EVENTS_SILENT_MS,
  stopMirroredPodTurn,
  subscribePodChatRunEvents,
  type PodChatRunEvent,
} from "@/lib/services/pod-chat-live-mirror";

function sseResponse(
  chunks: string[],
  headers: Record<string, string> = {},
  status = 200,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: {
      "Content-Type": "text/event-stream",
      ...headers,
    },
  });
}

describe("pod-chat-live-mirror", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers lifecycle and title invalidation events and exits cleanly on 404", async () => {
    const events: PodChatRunEvent[] = [];
    const abort = new AbortController();
    const spy = vi
      .spyOn(ApiService, "ownerPodRequest")
      .mockResolvedValueOnce(
        sseResponse([
          'event: snapshot\ndata: {"active":[{"conversationId":"conv-1","transport":"native-adk-v1","startedAt":123}]}\n\n',
          'event: run_started\ndata: {"conversationId":"conv-2","transport":"ag-ui","startedAt":456}\n\n',
          'event: run_finished\ndata: {"conversationId":"conv-2","transport":"ag-ui"}\n\n',
          'event: conversation_title_changed\ndata: {"conversationId":"conv-2","title":"ignored"}\n\n',
          'event: conversation_title_changed\ndata: {"conversationId":""}\n\n',
        ]),
      )
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    await subscribePodChatRunEvents({
      vaultOwnerToken: "tok",
      isCurrent: () => true,
      signal: abort.signal,
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === "run_finished") {
          // Let loop exit on the 404 fallback rather than waiting on backoff.
        }
      },
    });

    expect(spy).toHaveBeenCalled();
    expect(events).toEqual([
      {
        type: "snapshot",
        active: [{ conversationId: "conv-1", transport: "native-adk-v1", startedAt: 123 }],
        resumed: false,
      },
      { type: "run_started", conversationId: "conv-2", transport: "ag-ui", startedAt: 456 },
      { type: "run_finished", conversationId: "conv-2", transport: "ag-ui" },
      { type: "conversation_title_changed", conversationId: "conv-2" },
    ]);
  });

  function openStream(): Response {
    const snapshot = new TextEncoder().encode('event: snapshot\ndata: {"active":[]}\n\n');
    return new Response(
      new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(snapshot) }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  }

  it.each([
    ["goes silent, as after a sleep", async () => vi.advanceTimersByTimeAsync(POD_EVENTS_SILENT_MS + 5_000)],
    ["is on a network that changed", async () => void window.dispatchEvent(new Event("online"))],
  ])("reconnects a stream that %s, and says that turns may have been missed", async (_name, happen) => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const resumed: boolean[] = [];
      const spy = vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async () => openStream());
      const running = subscribePodChatRunEvents({
        vaultOwnerToken: "tok",
        isCurrent: () => true,
        signal: abort.signal,
        onEvent: (event) => { if (event.type === "snapshot") resumed.push(event.resumed); },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resumed).toEqual([false]);

      await happen();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(resumed).toEqual([false, true]);

      abort.abort();
      await vi.advanceTimersByTimeAsync(0);
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches to an active native-adk-v1 turn and mirrors tool activity and text", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      sseResponse(
        [
          'event: start\ndata: {"sessionId":"conv-live"}\n\n',
          'event: activity\ndata: {"phase":"start","callId":"c1","tool":"gmail_search_mail"}\n\n',
          'event: activity\ndata: {"phase":"result","callId":"c1","tool":"gmail_search_mail"}\n\n',
          'event: message\ndata: {"author":"one","partial":true,"content":{"parts":[{"text":"Checked "}]}}\n\n',
          'event: message\ndata: {"author":"one","partial":false,"id":"msg-1","content":{"parts":[{"text":"Checked 3 threads."}]}}\n\n',
          'event: done\ndata: {}\n\n',
        ],
      ),
    );

    const texts: string[] = [];
    const startedTools: string[] = [];
    const finishedTools: string[] = [];
    const onComplete = vi.fn();

    const outcome = await attachPodChatLiveStream({
      conversationId: "conv-live",
      transport: "native-adk-v1",
      vaultOwnerToken: "tok",
      isCurrent: () => true,
      signal: new AbortController().signal,
      handlers: {
        onText: (t) => texts.push(t),
        onToolStart: (ev) => startedTools.push(String(ev.raw?.toolName ?? "")),
        onToolResult: (ev) => finishedTools.push(String(ev.raw?.toolName ?? "")),
        onComplete,
      },
    });

    expect(outcome).toEqual({ attached: true, completed: true });
    expect(startedTools).toEqual(["gmail_search_mail"]);
    expect(finishedTools).toEqual(["gmail_search_mail"]);
    expect(texts[texts.length - 1]).toBe("Checked 3 threads.");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("attaches to an active ag-ui turn and mirrors text deltas and tool calls", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      sseResponse(
        [
          'data: {"type":"TOOL_CALL_START","toolCallId":"tc-1","toolCallName":"gmail_search_mail"}\n\n',
          'data: {"type":"TOOL_CALL_RESULT","toolCallId":"tc-1"}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"Hello "}\n\n',
          'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"from iPhone"}\n\n',
          'data: {"type":"TEXT_MESSAGE_END"}\n\n',
          'data: {"type":"RUN_FINISHED"}\n\n',
        ],
      ),
    );

    const texts: string[] = [];
    const startedTools: string[] = [];
    const finishedTools: string[] = [];
    const onComplete = vi.fn();
    const onTextEnd = vi.fn();

    const outcome = await attachPodChatLiveStream({
      conversationId: "conv-agui",
      transport: "ag-ui",
      vaultOwnerToken: "tok",
      isCurrent: () => true,
      signal: new AbortController().signal,
      handlers: {
        onText: (t) => texts.push(t),
        onToolStart: (ev) => startedTools.push(String(ev.raw?.toolName ?? "")),
        onToolResult: (ev) => finishedTools.push(String(ev.raw?.toolName ?? "")),
        onTextEnd,
        onComplete,
      },
    });

    expect(outcome).toEqual({ attached: true, completed: true });
    expect(startedTools).toEqual(["gmail_search_mail"]);
    expect(finishedTools).toEqual(["gmail_search_mail"]);
    expect(texts).toEqual(["Hello ", "Hello from iPhone"]);
    expect(onTextEnd).toHaveBeenCalledBefore(onComplete);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("returns attached=false gracefully on 204 when no turn is active", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      new Response(null, { status: 204 }),
    );
    const outcome = await attachPodChatLiveStream({
      conversationId: "conv-done",
      transport: "native-adk-v1",
      vaultOwnerToken: "tok",
      isCurrent: () => true,
      signal: new AbortController().signal,
      handlers: { onText: vi.fn() },
    });
    expect(outcome).toEqual({ attached: false, completed: false });
  });

  it("forwards locationChatProposal on native-adk-v1 mirrored turns when locationChatReview is enabled", async () => {
    const proposalId = "123e4567-e89b-12d3-a456-426614174000";
    vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValueOnce(
      sseResponse(
        [
          'event: start\ndata: {"sessionId":"conv-loc"}\n\n',
          `event: message\ndata: {"author":"one","partial":false,"id":"msg-loc","content":{"parts":[{"functionResponse":{"name":"propose_location_action","response":{"type":"location.chat_action","status":"proposal_ready","id":"${proposalId}","action":"share_live","people":["Neelesh"],"durationHours":0.25,"conversation":true}}}]}}\n\n`,
          'event: done\ndata: {}\n\n',
        ],
      ),
    );

    const onLocationProposal = vi.fn();
    const onComplete = vi.fn();

    const outcome = await attachPodChatLiveStream({
      conversationId: "conv-loc",
      transport: "native-adk-v1",
      vaultOwnerToken: "tok",
      isCurrent: () => true,
      signal: new AbortController().signal,
      locationChatReview: true,
      handlers: {
        onText: vi.fn(),
        onLocationProposal,
        onComplete,
      },
    });

    expect(outcome).toEqual({ attached: true, completed: true });
    expect(onLocationProposal).toHaveBeenCalledTimes(1);
    expect(onLocationProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        id: proposalId,
        action: "share_live",
        people: ["Neelesh"],
        durationHours: 0.25,
        conversation: true,
      }),
    );
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("repeats Stop while the gateway is busy", async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .spyOn(ApiService, "ownerPodRequest")
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ stopped: true }));
      const stopped = stopMirroredPodTurn({ conversationId: "conv-1", vaultOwnerToken: "tok" });
      await vi.runAllTimersAsync();
      expect(await stopped).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports that Stop failed when the gateway stays busy", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(
        async () => new Response(null, { status: 503 }),
      );
      const stopped = stopMirroredPodTurn({ conversationId: "conv-1", vaultOwnerToken: "tok" });
      await vi.runAllTimersAsync();
      expect(await stopped).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report missed turns when the server ends a healthy stream", async () => {
    vi.useFakeTimers();
    try {
      const abort = new AbortController();
      const resumed: boolean[] = [];
      vi.spyOn(ApiService, "ownerPodRequest")
        .mockResolvedValueOnce(sseResponse(['event: snapshot\ndata: {"active":[]}\n\n']))
        .mockImplementation(async () => openStream());
      const running = subscribePodChatRunEvents({
        vaultOwnerToken: "tok",
        isCurrent: () => true,
        signal: abort.signal,
        onEvent: (event) => { if (event.type === "snapshot") resumed.push(event.resumed); },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(resumed).toEqual([false, false]);
      abort.abort();
      await vi.advanceTimersByTimeAsync(0);
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it("slows down while the gateway stays busy", () => {
    expect([0, 1, 2, 9].map(busyRetryDelayMs)).toEqual([1_500, 3_000, 6_000, 6_000]);
  });

  it("keeps trying to follow a turn while the gateway is busy", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(ApiService, "ownerPodRequest")
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(sseResponse([
          'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"Hi"}\n\n',
          'data: {"type":"RUN_FINISHED"}\n\n',
        ]));
      const onText = vi.fn();
      const following = attachPodChatLiveStream({
        conversationId: "conv-1",
        transport: "ag-ui",
        vaultOwnerToken: "tok",
        isCurrent: () => true,
        signal: new AbortController().signal,
        handlers: { onText },
      });
      await vi.runAllTimersAsync();
      expect(await following).toEqual({ attached: true, completed: true });
      expect(onText).toHaveBeenCalledWith("Hi");
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes this device's own question for the saved one, but not the next equal one", () => {
    const ask = (id: string, text: string) => ({ id, role: "user", text });
    const answer = { id: "a1", role: "assistant", text: "ok" };
    const shown = [ask("local", "yes"), answer];
    expect(findRemoteQuestion([ask("m1", "yes"), answer], shown)).toBeUndefined();
    expect(findRemoteQuestion([ask("m1", "yes"), answer, ask("m3", "yes")], shown)?.id).toBe("m3");
    expect(findRemoteQuestion([ask("m1", "yes"), answer, ask("m3", "no")], shown)?.id).toBe("m3");
    expect(findRemoteQuestion([ask("m1", "yes")], [])?.id).toBe("m1");
  });

  it.each([true, false])("keeps updates back, then passes them on in order: %s", async (wanted) => {
    const seen: string[] = [];
    const onStart = vi.fn();
    let release!: (wanted: boolean) => void;
    const updates = holdMirrorUpdates(
      { onStart: () => seen.push("start"), onText: (text) => seen.push(text) },
      new Promise((resolve) => { release = resolve; }),
      onStart,
    );
    updates.onStart?.();
    updates.onText("Half");
    expect(onStart).toHaveBeenCalledOnce();
    expect(seen).toEqual([]);
    release(wanted);
    await Promise.resolve();
    expect(seen).toEqual(wanted ? ["start", "Half"] : []);
  });
});
