import { Capacitor } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PACING_MAX_LEAD_MS,
  PodAdkLiveClient,
  SpeechOnsetDetector,
  clearPodLiveResumptionHandles,
  getPodLiveResumptionHandle,
} from "@/lib/one-voice/adk-live-client";
import {
  LOCAL_FLOCI_POD_STORAGE_KEY,
  resolveLocalFlociPodBaseUrl,
} from "@/lib/one-voice/local-floci-pod";
import { floatToPcm16 } from "@/lib/one-voice/audio/pcm";
import type { LiveSocket } from "@/lib/one-voice/live-client";
import type { ServerFrame } from "@/lib/one-voice/protocol";
import { VoiceUnavailableError } from "@/lib/one-voice/ticket";
import { ApiService } from "@/lib/services/api-service";

class FakeSocket implements LiveSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  emitOpen(): void {
    this.onopen?.(new Event("open"));
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

describe("PodAdkLiveClient", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    clearPodLiveResumptionHandles();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearPodLiveResumptionHandles();
  });

  it("connects directly to the pod WS, sends runtime_bootstrap, streams audio/transcripts, and seals resumption in memory", async () => {
    const frames: ServerFrame[] = [];
    const onClose = vi.fn();

    const client = new PodAdkLiveClient({
      podBaseUrl: "http://127.0.0.1:8090/u/ha1_owner_1",
      localFlociPod: true,
      userId: "uid-1",
      model: "gemini-3.8-live",
      mintPodSession: async () => ({
        ticket: "single-use-ticket-1",
        session_id: "voice_abc123",
        expires_at: 9999999999,
        model: "gemini-3.8-live",
        ws_path: "/api/one/pod/live/ws",
      }),
      options: {
        ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
        auth: () => ({
          vaultOwnerToken: "vault-tok",
          conversationId: "conv-1",
          client: "web",
        }),
        onFrame: (f) => frames.push(f),
        onClose,
        WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
      },
    });

    // Queue onset audio before setupComplete.
    expect(client.sendAudio(new Uint8Array([1, 2, 3, 4]))).toBe(true);

    const connectPromise = client.connect();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const ws = FakeSocket.instances[0]!;
    expect(ws.url).toBe(
      "ws://127.0.0.1:8090/u/ha1_owner_1/api/one/pod/live/ws?ticket=single-use-ticket-1",
    );

    ws.emitOpen();
    expect(ws.sent[0]).toMatchObject({
      type: "runtime_bootstrap",
      runtime_credential_mode: "hushh_managed_vertex",
      voice_name: "Leda",
    });
    expect(ws.sent[1]).toEqual({
      type: "client_capabilities",
      interim_transcripts: true,
    });
    expect(ws.sent[2]).toMatchObject({ type: "app_context" });

    ws.emitMessage({ setupComplete: {} });
    await connectPromise;
    expect(client.isReady).toBe(true);
    expect(frames[0]).toMatchObject({
      type: "session.ready",
      model: "gemini-3.8-live",
      session_id: "voice_abc123",
      resumed: false,
    });
    // Onset audio was flushed right after setupComplete.
    expect(ws.sent.some((m) => "realtimeInput" in m)).toBe(true);

    // Typed text emits local transcript echo and sends user_text frame.
    expect(client.sendText("Hello One", "req-1")).toBe(true);
    expect(ws.sent[ws.sent.length - 1]).toEqual({
      type: "user_text",
      text: "Hello One",
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "transcript.input",
        text: "Hello One",
        request_id: "req-1",
      }),
    );

    // Inbound audio, output transcription, sealed resumption ref, and turnComplete.
    ws.emitMessage({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } },
          ],
        },
      },
    });
    ws.emitMessage({ outputTranscription: { text: "Hello there." } });
    ws.emitMessage({ sessionResumption: { handle: "v1.opaqueSealedRef" } });
    ws.emitMessage({ serverContent: { turnComplete: true } });

    expect(frames).toContainEqual(
      expect.objectContaining({ type: "audio", data: "AAAA" }),
    );
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "transcript.output",
        text: "Hello there.",
      }),
    );
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "turn", state: "model_end" }),
    );
    expect(
      getPodLiveResumptionHandle("uid-1", "http://127.0.0.1:8090/u/ha1_owner_1"),
    ).toBe("v1.opaqueSealedRef");

    // Reconnect sends the opaque sealed handle and clears on vault lock.
    client.close("done");
    expect(onClose).toHaveBeenCalledOnce();
    clearPodLiveResumptionHandles();
    expect(
      getPodLiveResumptionHandle("uid-1", "http://127.0.0.1:8090/u/ha1_owner_1"),
    ).toBeNull();
  });

  it("maps POD_LIVE_CONSENT_REAPPROVAL_REQUIRED into consent_reapproval_required VoiceUnavailableError", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockRejectedValue(
      Object.assign(
        new Error(
          "POD_CHAT_AUTHORITY_UNAVAILABLE:403:POD_LIVE_CONSENT_REAPPROVAL_REQUIRED",
        ),
        {
          code: "POD_CHAT_AUTHORITY_UNAVAILABLE:403:POD_LIVE_CONSENT_REAPPROVAL_REQUIRED",
        },
      ),
    );

    const client = new PodAdkLiveClient({
      podBaseUrl: "https://pod.example/u/ha1_owner_1",
      localFlociPod: false,
      userId: "uid-1",
      options: {
        ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
        auth: () => ({
          vaultOwnerToken: "vault-tok",
          conversationId: "conv-1",
          client: "web",
        }),
        onFrame: vi.fn(),
        onClose: vi.fn(),
        WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
      },
    });

    await expect(client.connect()).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof VoiceUnavailableError &&
        error.reason === "consent_reapproval_required" &&
        error.code === "consent_reapproval_required" &&
        error.status === 403 &&
        !error.message.includes("POD_LIVE_")
      );
    });
  });

  it("maps raw POD_LIVE_GRANTS_UNAVAILABLE transport throws into plain-English provider_unavailable", async () => {
    vi.spyOn(ApiService, "ownerPodRequest").mockRejectedValue(
      new Error("POD_LIVE_GRANTS_UNAVAILABLE"),
    );

    const client = new PodAdkLiveClient({
      podBaseUrl: "https://pod.example/u/ha1_owner_1",
      localFlociPod: false,
      userId: "uid-1",
      options: {
        ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
        auth: () => ({
          vaultOwnerToken: "vault-tok",
          conversationId: "conv-1",
          client: "web",
        }),
        onFrame: vi.fn(),
        onClose: vi.fn(),
        WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
      },
    });

    await expect(client.connect()).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof VoiceUnavailableError &&
        error.reason === "provider_unavailable" &&
        !error.message.includes("POD_LIVE_GRANTS_UNAVAILABLE")
      );
    });
  });

  it("allows a cold-waking pod past 15s to mint a voice session ticket and connect", async () => {
    vi.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      vi.spyOn(ApiService, "ownerPodRequest").mockImplementationOnce(
        (_url, options) =>
          new Promise<Response>((resolve) => {
            observedSignal = options?.signal;
            setTimeout(() => {
              resolve(
                new Response(
                  JSON.stringify({
                    ticket: "cold-wake-ticket",
                    session_id: "voice_cold_wake",
                    expires_at: 9999999999,
                    model: "gemini-3.8-live",
                    ws_path: "/api/one/pod/live/ws",
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }, 35_000);
          }),
      );

      const client = new PodAdkLiveClient({
        podBaseUrl: "https://pod.example/u/ha1_owner_1",
        localFlociPod: false,
        userId: "uid-1",
        model: "gemini-3.8-live",
        options: {
          ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
          auth: () => ({
            vaultOwnerToken: "vault-tok",
            conversationId: "conv-cold-wake",
            client: "web",
          }),
          onFrame: vi.fn(),
          onClose: vi.fn(),
          WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
        },
      });

      const connectPromise = client.connect();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(observedSignal?.aborted).toBe(false);
      expect(FakeSocket.instances).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(FakeSocket.instances).toHaveLength(1);
      const ws = FakeSocket.instances[0]!;
      expect(ws.url).toContain("ticket=cold-wake-ticket");

      ws.emitOpen();
      ws.emitMessage({ setupComplete: {} });
      await connectPromise;
      expect(client.isReady).toBe(true);
      client.close("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("F3: forwards toolTrace and actionDirective frames and wires confirm, cancel, and uiSettled over pod WS", async () => {
    const frames: ServerFrame[] = [];
    const client = new PodAdkLiveClient({
      podBaseUrl: "http://127.0.0.1:8090/u/ha1_owner_1",
      localFlociPod: true,
      userId: "uid-1",
      model: "gemini-3.8-live",
      mintPodSession: async () => ({
        ticket: "ticket-f3",
        session_id: "voice_f3",
        expires_at: 9999999999,
        model: "gemini-3.8-live",
        ws_path: "/api/one/pod/live/ws",
      }),
      options: {
        ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
        auth: () => ({
          vaultOwnerToken: "vault-tok",
          conversationId: "conv-f3",
          client: "web",
        }),
        onFrame: (f) => frames.push(f),
        onClose: vi.fn(),
        WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
      },
    });

    const connectPromise = client.connect();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const ws = FakeSocket.instances[0]!;
    ws.emitOpen();
    ws.emitMessage({ setupComplete: {} });
    await connectPromise;

    // 1. toolTrace -> tool.result for OneVoicePanel
    ws.emitMessage({
      toolTrace: {
        kind: "circles_list",
        payload: {
          heading: "Your circles",
          items: [{ id: "c-1", name: "Family", detail: "3 members · Owner" }],
        },
      },
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "tool.result",
        tool: "list_circles",
        ok: true,
        result_public: expect.objectContaining({
          spoken_facts: ["Your circles"],
          circles: [expect.objectContaining({ name: "Family", member_count: 3, is_owner: true })],
        }),
      }),
    );

    // 2. actionDirective needing confirmation -> pending_action -> confirm() -> actionConfirmationAccepted -> action_settled + pending_action.resolved
    ws.emitMessage({
      actionDirective: {
        kind: "action",
        payload: {
          directiveId: "dir-share-1",
          actionId: "location.share_selected",
          contextRevision: "rev-1",
          needsConfirmation: true,
          summary: "Share live location with Priya for 1 hour",
          slots: { recipient: "Priya", durationHours: 1 },
        },
      },
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "pending_action",
        pending_action_id: "dir-share-1",
        tool: "share_with",
        gateway_action_id: "location.share_selected",
        summary: "Share live location with Priya for 1 hour",
      }),
    );
    expect(client.pendingShown("dir-share-1")).toBe(true);
    expect(client.confirm("dir-share-1", { receiptToken: "rt-1" })).toBe(true);
    expect(ws.sent[ws.sent.length - 1]).toMatchObject({
      type: "action_confirm",
      actionConfirmation: {
        directiveId: "dir-share-1",
        actionId: "location.share_selected",
        contextRevision: "rev-1",
      },
    });

    ws.emitMessage({
      actionConfirmationAccepted: {
        directiveId: "dir-share-1",
        receipt: "rcpt-999",
        expiresAt: "2090-01-01T00:00:00Z",
      },
    });
    expect(ws.sent[ws.sent.length - 1]).toMatchObject({
      type: "action_settled",
      actionSettlement: {
        directiveId: "dir-share-1",
        actionId: "location.share_selected",
        contextRevision: "rev-1",
        status: "succeeded",
        receipt: "rcpt-999",
      },
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "pending_action.resolved",
        pending_action_id: "dir-share-1",
        status: "executed",
      }),
    );

    // 3. cancel pending_action sends action_settled blocked/cancelled + resolves card
    ws.emitMessage({
      clientDirective: {
        kind: "action",
        payload: {
          directiveId: "dir-stop-2",
          actionId: "location.stop_share",
          contextRevision: "rev-2",
          needsConfirmation: true,
          summary: "Stop sharing with Priya",
        },
      },
    });
    expect(client.cancel({ pendingActionId: "dir-stop-2", scope: "pending_action" })).toBe(true);
    expect(ws.sent[ws.sent.length - 1]).toMatchObject({
      type: "action_settled",
      actionSettlement: {
        directiveId: "dir-stop-2",
        actionId: "location.stop_share",
        contextRevision: "rev-2",
        status: "blocked",
        reason: "cancelled",
      },
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "pending_action.resolved",
        pending_action_id: "dir-stop-2",
        status: "cancelled",
      }),
    );

    // An email draft names no action, and is still passed on.
    ws.emitMessage({ clientDirective: { kind: "prompt", payload: { kind: "gmail_email_draft", instruction: "Draft an email about lunch" } } });
    expect(frames).toContainEqual(expect.objectContaining({
      type: "client_step.request", kind: "continue_mail_draft_in_chat", payload: { request: "Draft an email about lunch" },
    }));

    // 4. non-confirm navigation directive -> ui_directive -> uiSettled -> action_settled
    ws.emitMessage({
      clientDirective: {
        kind: "action",
        payload: {
          directiveId: "dir-nav-3",
          actionId: "route.location",
          contextRevision: "rev-3",
          needsConfirmation: false,
        },
      },
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "ui_directive",
        directive_id: "dir-nav-3",
        kind: "navigate",
        payload: expect.objectContaining({ gateway_action_id: "route.location" }),
      }),
    );
    expect(client.uiSettled("dir-nav-3", "opened")).toBe(true);
    expect(ws.sent[ws.sent.length - 1]).toMatchObject({
      type: "action_settled",
      actionSettlement: {
        directiveId: "dir-nav-3",
        actionId: "route.location",
        contextRevision: "rev-3",
        status: "succeeded",
      },
    });
  });
});

describe("resolveLocalFlociPodBaseUrl guardrails", () => {
  afterEach(() => {
    window.sessionStorage.clear();
  });

  it("resolves loopback Floci URL on localhost and refuses non-loopback overrides", () => {
    // jsdom runs on localhost by default.
    expect(resolveLocalFlociPodBaseUrl("ha1_test")).toBe(
      "http://127.0.0.1:8090/u/ha1_test",
    );

    window.sessionStorage.setItem(
      LOCAL_FLOCI_POD_STORAGE_KEY,
      "https://evil.example.com",
    );
    expect(resolveLocalFlociPodBaseUrl("ha1_test")).toBeNull();

    window.sessionStorage.setItem(LOCAL_FLOCI_POD_STORAGE_KEY, "off");
    expect(resolveLocalFlociPodBaseUrl("ha1_test")).toBeNull();
  });

  it("never looks for a pod on the phone itself", () => {
    // Native shells are served from localhost, so the host alone cannot tell.
    const native = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    try {
      expect(resolveLocalFlociPodBaseUrl("ha1_test")).toBeNull();
    } finally {
      native.mockRestore();
    }
  });
});

describe("PodAdkLiveClient full duplex", () => {
  const POD = "http://127.0.0.1:8090/u/ha1_owner_1";
  const loud = floatToPcm16(new Float32Array(320).fill(0.2));
  const quiet = floatToPcm16(new Float32Array(320).fill(0.001));
  let clock = 0;
  let mints = 0;

  beforeEach(() => {
    FakeSocket.instances = [];
    clearPodLiveResumptionHandles();
    clock = 10_000;
    mints = 0;
  });
  afterEach(() => clearPodLiveResumptionHandles());

  function make(
    over: {
      resume?: boolean;
      voiceName?: string;
      expiresAt?: number;
      mint?: () => Promise<never>;
      setup?: Record<string, unknown>;
    } = {},
  ) {
    const frames: ServerFrame[] = [];
    const onClose = vi.fn();
    const client = new PodAdkLiveClient({
      podBaseUrl: POD,
      localFlociPod: true,
      userId: "uid-1",
      voiceName: over.voiceName,
      mintPodSession:
        over.mint ??
        (async () => ({
          ticket: `ticket-${++mints}`,
          session_id: "voice_abc123",
          expires_at: over.expiresAt ?? 9_999_999_999,
          model: "gemini-3.8-live",
          ws_path: "/api/one/pod/live/ws",
        })),
      options: {
        ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
        auth: () => ({
          vaultOwnerToken: "vault-tok",
          conversationId: "conv-1",
          client: "web",
        }),
        onFrame: (frame) => frames.push(frame),
        onClose,
        resume: over.resume,
        now: () => clock,
        WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
      },
    });
    return { client, frames, onClose };
  }

  async function open(over: Parameters<typeof make>[0] = {}) {
    const made = make(over);
    const count = FakeSocket.instances.length;
    const connecting = made.client.connect();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(count + 1));
    const ws = FakeSocket.instances.at(-1)!;
    ws.emitOpen();
    ws.emitMessage({ setupComplete: over.setup ?? { voiceActivityHint: true } });
    await connecting;
    return { ...made, ws };
  }

  const speak = (client: PodAdkLiveClient, frame: Uint8Array, count: number) => {
    for (let i = 0; i < count; i += 1) {
      client.sendAudio(frame);
      clock += 20;
    }
  };
  /** Lets a minted ticket reach the place a reconnect looks for it. */
  const stored = () => new Promise((resolve) => setTimeout(resolve, 0));
  const onsets = (ws: FakeSocket) =>
    ws.sent.filter((m) => m.type === "voice_activity_start").length;
  const audio = (ws: FakeSocket) =>
    ws.sent.filter((m) => "realtimeInput" in m).length;

  it("reports speech once, ahead of the frame that proved it", async () => {
    const { client, ws } = await open();
    speak(client, quiet, 10);
    expect(onsets(ws)).toBe(0);
    speak(client, loud, 2);
    expect(onsets(ws)).toBe(0);
    speak(client, loud, 20);
    expect(onsets(ws)).toBe(1);
    const at = ws.sent.findIndex((m) => m.type === "voice_activity_start");
    // Every frame before the third loud one is already on the wire.
    expect(ws.sent.slice(0, at).filter((m) => "realtimeInput" in m)).toHaveLength(12);
  });

  it("tells an agent about speech only when that agent treats it as a hint", async () => {
    // Older agents cancel an open card on this message, so a cough would undo it.
    const { client, ws } = await open({ setup: {} });
    speak(client, loud, 60);
    expect(onsets(ws)).toBe(0);
    expect(audio(ws)).toBe(60);
  });

  it("gives every turn its own id, starting with the one after the greeting", async () => {
    const { frames, ws } = await open();
    for (const text of ["Hello", "Fifty six", "Here it is"]) {
      ws.emitMessage({ outputTranscription: { text, final: true } });
      ws.emitMessage({ serverContent: { turnComplete: true } });
    }
    const started = frames.flatMap((frame) =>
      frame.type === "turn" && frame.state === "model_start" ? [frame.turn_id] : [],
    );
    expect(started).toHaveLength(3);
    expect(new Set(started).size).toBe(3);
  });

  it("reports again after a new turn and after a long pause, never on a breath", async () => {
    const { client, ws } = await open();
    speak(client, loud, 60);
    speak(client, quiet, 5);
    speak(client, loud, 60);
    expect(onsets(ws)).toBe(1);
    speak(client, quiet, 30);
    speak(client, loud, 5);
    expect(onsets(ws)).toBe(2);
    // Talking straight over One: no pause, but the turn has changed.
    speak(client, loud, 60);
    ws.emitMessage({ serverContent: { interrupted: true } });
    speak(client, loud, 5);
    expect(onsets(ws)).toBe(3);
  });

  it("announces speech heard before the call was ready, then sends it whole", async () => {
    const { client, ws } = await (async () => {
      const made = make();
      speak(made.client, loud, 30);
      const connecting = made.client.connect();
      await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
      const socket = FakeSocket.instances[0]!;
      socket.emitOpen();
      socket.emitMessage({ setupComplete: { voiceActivityHint: true } });
      await connecting;
      return { ...made, ws: socket };
    })();
    expect(audio(ws)).toBe(30);
    const first = ws.sent.findIndex((m) => "realtimeInput" in m);
    expect(ws.sent[first - 1]).toEqual({ type: "voice_activity_start" });
    // The saved words do not count against live pacing.
    expect(client.sendAudio(loud)).toBe(true);
  });

  it("keeps a burst of speech but drops a stall's backlog", async () => {
    const { client, ws } = await open();
    // A busy main thread hands over 400 ms at once: all of it is speech.
    for (let i = 0; i < 20; i += 1) expect(client.sendAudio(loud)).toBe(true);
    for (let i = 0; i < 40; i += 1) client.sendAudio(loud);
    expect(audio(ws) * 20).toBe(PACING_MAX_LEAD_MS);
    clock += 200;
    expect(client.sendAudio(loud)).toBe(true);
  });

  it("sends known timings and refuses nonsense", async () => {
    const { client, ws } = await open();
    expect(client.sendPerf("audio_receive_to_audible", 84, "pod_turn_3")).toBe(true);
    expect(ws.sent.at(-1)).toEqual({
      type: "perf",
      metric: "audio_receive_to_audible",
      duration_ms: 84,
      turn_id: "pod_turn_3",
    });
    expect(client.sendPerf("endpointing_client", 120, "someone@example.com")).toBe(true);
    expect(ws.sent.at(-1)).not.toHaveProperty("turn_id");
    for (const bad of [-1, 1.5, Number.NaN, 120_001])
      expect(client.sendPerf("endpointing_client", bad)).toBe(false);
    client.close("done");
    expect(client.sendPerf("endpointing_client", 5)).toBe(false);
  });

  it("keeps the call open on goAway and has the next ticket ready", async () => {
    const { ws, frames, onClose } = await open();
    ws.emitMessage({ goAway: { timeLeft: "10s" } });
    await vi.waitFor(() => expect(mints).toBe(2));
    await stored();
    expect(ws.readyState).toBe(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(frames.some((f) => f.type === "session.reconnect_required")).toBe(false);

    ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    expect(frames).toContainEqual({
      type: "session.reconnect_required",
      reason: "go_away",
    });

    const next = await open({ resume: true });
    expect(mints).toBe(2);
    expect(next.ws.url).toContain("ticket=ticket-2");
  });

  it("never spends an expired or unrequested prepared ticket", async () => {
    const soon = Math.floor(Date.now() / 1000) + 2;
    const first = await open({ expiresAt: soon });
    first.ws.emitMessage({ goAway: {} });
    await vi.waitFor(() => expect(mints).toBe(2));
    await stored();
    expect((await open({ resume: true })).ws.url).toContain("ticket=ticket-3");

    const second = await open();
    second.ws.emitMessage({ goAway: {} });
    await vi.waitFor(() => expect(mints).toBe(5));
    await stored();
    // A call the person starts afresh is not a resumption.
    expect((await open()).ws.url).toContain("ticket=ticket-6");
  });

  it("does not blame an old goAway for a later close", async () => {
    const { ws, frames } = await open();
    ws.emitMessage({ goAway: {} });
    clock += 91_000;
    ws.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    expect(frames.some((f) => f.type === "session.reconnect_required")).toBe(false);
  });

  it("revises one line while words arrive and settles it once", async () => {
    const { ws, frames } = await open();
    const lines = () =>
      frames.filter((f) => f.type === "transcript.output") as Array<
        Extract<ServerFrame, { type: "transcript.output" }>
      >;
    ws.emitMessage({ outputTranscription: { text: "Good ", final: false } });
    ws.emitMessage({ outputTranscription: { text: "morning", final: false } });
    ws.emitMessage({ outputTranscription: { text: "Good morning.", final: true } });
    expect(lines().map((l) => [l.text, l.final, l.kind, l.seq])).toEqual([
      ["Good ", false, "partial", 1],
      ["morning", false, "partial", 2],
      ["Good morning.", true, "final", 3],
    ]);
    expect(new Set(lines().map((l) => l.segment_id)).size).toBe(1);

    ws.emitMessage({ serverContent: { turnComplete: true } });
    ws.emitMessage({ outputTranscription: { text: "Next", final: false } });
    expect(lines().at(-1)!.segment_id).not.toBe(lines()[0]!.segment_id);
  });

  it("treats a line with no final flag as finished, as older agents send it", async () => {
    const { ws, frames } = await open();
    ws.emitMessage({ inputTranscription: { text: "What is next?" } });
    ws.emitMessage({ inputTranscription: { text: "And then?" } });
    const lines = frames.filter((f) => f.type === "transcript.input");
    expect(lines.map((l) => (l as { final?: boolean }).final)).toEqual([true, true]);
    expect(new Set(lines.map((l) => (l as { segment_id?: string }).segment_id)).size).toBe(2);
  });

  it("closes an open line with its late final instead of repeating it", async () => {
    const { ws, frames } = await open();
    ws.emitMessage({ inputTranscription: { text: "Book it", final: false } });
    ws.emitMessage({ serverContent: { interrupted: true } });
    ws.emitMessage({ inputTranscription: { text: "Book it.", final: true } });
    const ids = frames
      .filter((f) => f.type === "transcript.input")
      .map((f) => (f as { segment_id?: string }).segment_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });

  it("asks for the configured voice", async () => {
    const { ws } = await open({ voiceName: "Puck" });
    expect(ws.sent[0]).toMatchObject({ voice_name: "Puck" });
  });
});

describe("SpeechOnsetDetector", () => {
  const run = (detector: SpeechOnsetDetector, level: number, ms: number, from = 0) => {
    let hits = 0;
    for (let at = from; at < from + ms; at += 20)
      if (detector.observe(level, 20, at)) hits += 1;
    return hits;
  };

  it("learns a noisy room and still hears a person over it", () => {
    const detector = new SpeechOnsetDetector();
    expect(run(detector, 0.015, 4000)).toBe(0);
    // 0.03 would be speech in a quiet room; here it is the room.
    expect(run(detector, 0.03, 1000, 4000)).toBe(0);
    expect(run(detector, 0.15, 200, 5000)).toBe(1);
  });

  it("ignores a click shorter than 60 ms", () => {
    const detector = new SpeechOnsetDetector();
    expect(run(detector, 0.4, 40)).toBe(0);
    expect(run(detector, 0, 100, 40)).toBe(0);
  });

  it("treats a muted gap as the end of an utterance, within the cooldown", () => {
    const detector = new SpeechOnsetDetector();
    expect(run(detector, 0.2, 200)).toBe(1);
    expect(run(detector, 0.2, 200, 500)).toBe(0);
    expect(run(detector, 0.2, 200, 1500)).toBe(1);
  });
});
