import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sound = vi.hoisted(() => ({ hear: (_frame: Uint8Array) => {} }));
vi.mock("@/lib/one-voice/audio/capture", () => ({
  MicCaptureError: class extends Error {},
  LiveAudioCapture: class {
    async start({ onFrame }: { onFrame: (frame: Uint8Array) => void }) {
      sound.hear = onFrame;
    }
    stop() {}
    setMuted() {}
  },
}));

import { LocalConversation } from "@/components/local-one/local-conversation";
import type { LocalConversationHandle } from "@/components/local-one/local-conversation";
import type { LocalAgentBridge, LocalChatMessage } from "@/lib/desktop/agent";

const message = (id: string, role: "user" | "assistant", text: string): LocalChatMessage => ({
  id, chatId: "chat:1", role, text, createdAt: "2026-12-31T10:00:00.000Z", status: role === "user" ? "done" : "running", cards: [],
});
const agent = {
  listDrafts: async () => [],
  saveDraft: async () => {},
  send: vi.fn(async (text: string) => [message("q1", "user", text), message("a1", "assistant", "")]),
  onMessage: () => () => {},
};
const chat = createRef<LocalConversationHandle>();

/** Half a second of speech, then a pause. */
function speak() {
  const frame = (level: number) => new Uint8Array(new Int16Array(1_600).fill(level).buffer);
  for (let at = 0; at < 5; at += 1) sound.hear(frame(8_000));
  for (let at = 0; at < 10; at += 1) sound.hear(frame(0));
}

async function talk() {
  render(
    <LocalConversation
      agent={agent as unknown as LocalAgentBridge}
      active
      ref={chat}
      onChat={() => {}}
      onChanged={async () => {}}
      onVoiceSetUp={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Talk to One" }));
  await screen.findByRole("group", { name: "Voice" });
  await act(async () => speak());
  await waitFor(() => expect(agent.send).toHaveBeenCalled());
}

describe("a spoken conversation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("__HUSHH_DESKTOP__", {
      voice: {
        getStatus: async () => ({ state: "ready" }),
        prepare: async () => {},
        transcribe: async () => "Hello One",
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("ends when the message can't be sent", async () => {
    agent.send.mockRejectedValueOnce(new Error("AGENT_FAILED"));
    await talk();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Voice" })).toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("wasn't sent");
  });

  it("goes on in the chat it started, and ends with another one", async () => {
    await talk();
    await screen.findByText("Hello One");
    expect(screen.getByRole("group", { name: "Voice" })).toBeTruthy();
    act(() => chat.current!.newChat());
    expect(screen.queryByRole("group", { name: "Voice" })).toBeNull();
  });
});
