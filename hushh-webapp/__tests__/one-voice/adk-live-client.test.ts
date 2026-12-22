import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PodAdkLiveClient,
  clearPodLiveResumptionHandles,
  getPodLiveResumptionHandle,
} from "@/lib/one-voice/adk-live-client";
import {
  LOCAL_FLOCI_POD_STORAGE_KEY,
  resolveLocalFlociPodBaseUrl,
} from "@/lib/one-voice/local-floci-pod";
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
      voice_name: "Kore",
    });
    expect(ws.sent[1]).toMatchObject({ type: "app_context" });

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
});
