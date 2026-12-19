/**
 * Live Voice while the private agent sleeps (UAT, 19 Dec): the voice tap wakes the agent before
 * the session ticket, and a refused socket reports the close reason, not a generic network error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PodAdkLiveClient } from "@/lib/one-voice/adk-live-client";
import type { LiveSocket } from "@/lib/one-voice/live-client";
import { VoiceUnavailableError } from "@/lib/one-voice/ticket";
import { ApiService } from "@/lib/services/api-service";

class FakeSocket implements LiveSocket {
  static instances: FakeSocket[] = [];
  readonly url: string;
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: Event) => unknown) | null = null;
  onmessage: ((event: MessageEvent) => unknown) | null = null;
  onclose: ((event: CloseEvent) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(): void {}
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

const waking = () =>
  new Response("<html>starting</html>", {
    status: 503,
    headers: { "content-type": "text/html", "x-hussh-pod-state": "waking" },
  });
const ticket = () =>
  new Response(
    JSON.stringify({ ticket: "single-use", session_id: "voice_1", model: "m", ws_path: "/api/one/pod/live/ws" }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

function client(mint?: () => Promise<{ ticket: string; session_id: string; expires_at: number; model: string; ws_path: string }>) {
  return new PodAdkLiveClient({
    podBaseUrl: "https://pod.example/u/ha1_owner_1",
    localFlociPod: false,
    userId: "uid-1",
    ...(mint ? { mintPodSession: mint } : {}),
    options: {
      ticket: async () => ({ ticket: "unused", wsPath: "/unused" }),
      auth: () => ({ vaultOwnerToken: "vault-tok", conversationId: "conv-1", client: "web" }),
      onFrame: vi.fn(),
      onClose: vi.fn(),
      WebSocketImpl: FakeSocket as unknown as new (url: string) => LiveSocket,
    },
  });
}
const minted = async () => ({ ticket: "t", session_id: "s", expires_at: 0, model: "m", ws_path: "/api/one/pod/live/ws" });
const reasonOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error instanceof VoiceUnavailableError ? error.reason : String(error);
  }
  return "resolved";
};

describe("Live Voice and a sleeping agent", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("wakes the agent on the voice tap, then opens the socket with the ticket", async () => {
    vi.useFakeTimers();
    const request = vi
      .spyOn(ApiService, "ownerPodRequest")
      .mockResolvedValueOnce(waking())
      .mockResolvedValueOnce(ticket());
    const voice = client();
    void voice.connect().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    expect(request).toHaveBeenCalledTimes(2);
    expect(FakeSocket.instances[0]!.url).toContain("ticket=single-use");
    voice.close();
  });

  it("stops waiting for the agent when voice is closed first", async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(ApiService, "ownerPodRequest").mockResolvedValue(waking());
    const voice = client();
    const opening = reasonOf(voice.connect());
    await vi.advanceTimersByTimeAsync(0);
    voice.close();
    await vi.advanceTimersByTimeAsync(30_000);
    await opening;
    expect(request).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("reports a refused socket as unauthorized, from the close code after the error", async () => {
    const voice = client(minted);
    const opening = reasonOf(voice.connect());
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const ws = FakeSocket.instances[0]!;
    ws.onerror?.(new Event("error"));
    ws.close(1008, "Private voice unavailable.");
    expect(await opening).toBe("unauthorized");
  });

  it("still says network when the socket never reached the agent", async () => {
    const voice = client(minted);
    const opening = reasonOf(voice.connect());
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const ws = FakeSocket.instances[0]!;
    ws.onerror?.(new Event("error"));
    ws.close(1006);
    expect(await opening).toBe("network");
  });

  it("says network on an error with no close event", async () => {
    const voice = client(minted);
    const opening = reasonOf(voice.connect());
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    FakeSocket.instances[0]!.onerror?.(new Event("error"));
    expect(await opening).toBe("network");
    voice.close();
  });
});
