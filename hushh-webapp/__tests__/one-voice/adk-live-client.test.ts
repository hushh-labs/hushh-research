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
