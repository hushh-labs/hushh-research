import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ownerToken: "owner-capability" as string | null,
  link: { state: "live", device: { id: "device-1", name: "MacBook Pro" } } as { state: string; device: { id: string; name?: string } } | null,
  streamPuppyPodTurn: vi.fn(),
  getPuppyRelayStatus: vi.fn(),
  getPersonalAgentStatus: vi.fn(),
  pendingRevocations: vi.fn(),
  refreshPuppyLink: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ useAuth: () => ({ user: { uid: "owner-1" }, userId: "owner-1" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: mocks.ownerToken }),
}));
vi.mock("@/lib/hermes/use-puppy-link", () => ({
  usePuppyLink: () => mocks.link,
}));
vi.mock("@/lib/services/puppy-one-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/puppy-one-service")>(),
  refreshPuppyLink: mocks.refreshPuppyLink,
  fetchPuppyResources: async () => null,
  fetchPuppyJobs: async () => null,
}));
vi.mock("@/lib/services/api-service", () => ({
  PUPPY_TURN_DEADLINE_MS: 205_000,
  PUPPY_INFERENCE_DEADLINE_MS: 170_000,
  ApiService: {
    streamPuppyPodTurn: mocks.streamPuppyPodTurn,
    getPuppyRelayStatus: mocks.getPuppyRelayStatus,
    getPersonalAgentStatus: mocks.getPersonalAgentStatus,
    getPodMemoryStatus: async () => null,
  },
}));
vi.mock("@/lib/services/owner-pod-endpoint", () => ({
  pendingRevocations: mocks.pendingRevocations,
}));
vi.mock("@/components/agent/pod-memory-consent-row", () => ({
  PodMemoryConsentRow: () => <span data-testid="memory-consent">Provider memory</span>,
}));
vi.mock("@/components/agent/puppy-remote-model-picker", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/agent/puppy-remote-model-picker")>(),
  PuppyRemoteModelPicker: ({chatModel}: {chatModel?: string}) => <span data-testid="model-slot">{chatModel}</span>,
}));

import { PrivatePuppyInferencePanel } from "@/components/agent/private-puppy-inference-panel";
import { createPuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface, RetainedAgentBar } from "@/components/agent/agent-bar-surface";
import { useNativeDockPorts } from "@/components/agent/native-dock-port";
import type { DockEvent } from "@/lib/capacitor/native-dock";

beforeEach(() => {
  // Reset only transport stubs. Resetting the whole window erases matchMedia.
  for (const mock of Object.values(mocks)) if (vi.isMockFunction(mock)) mock.mockReset();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  mocks.ownerToken = "owner-capability";
  mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
  mocks.pendingRevocations.mockResolvedValue([]);
  mocks.refreshPuppyLink.mockResolvedValue({ state: "live", device: { id: "device-1" } });
  mocks.getPersonalAgentStatus.mockResolvedValue({
    hostingMode: "byoc",
    state: "active",
    hushhId: "owner-pod-1",
  });
  mocks.streamPuppyPodTurn.mockImplementation(async ({ onToken, onDispatch }: { onToken: (text: string) => void; onDispatch: () => void }) => {
    onDispatch();
    onToken("Puppy ");
    onToken("answered");
    return {
    model: "local-model",
    modelReported: true,
    provider: "puppy",
    runtimeMode: "device-relay",
    };
  });
});

async function ask(question = "A synthetic question") {
  fireEvent.change(screen.getByRole("textbox", { name: "Message Puppy One" }), {
    target: { value: question },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
}

describe("private Puppy relay", () => {
  it("keeps consent outside the inline picker until the owner opens machine settings", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const view = render(<PrivatePuppyInferencePanel active pickerHost={host} />);
    try {
      const trigger = await screen.findByRole("button", { name: "This machine" });
      expect(host).toContainElement(trigger);
      expect(screen.queryByTestId("memory-consent")).toBeNull();
      fireEvent.click(trigger);
      expect(await screen.findByRole("dialog")).toContainElement(screen.getByTestId("memory-consent"));
      expect(host).not.toContainElement(screen.getByTestId("memory-consent"));
    } finally {
      view.unmount();
      host.remove();
    }
  });

  it("keeps revocation reachable through machine settings without a linked computer", async () => {
    mocks.link = { state: "unlinked", device: null };
    render(<PrivatePuppyInferencePanel active />);
    const trigger = await screen.findByRole("button", { name: "Machine settings" });
    expect(screen.queryByTestId("memory-consent")).toBeNull();
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog")).toContainElement(screen.getByTestId("memory-consent"));
  });

  it("keeps the remote Puppy draft in the shared dock across mode switches", async () => {
    let native: ReturnType<typeof useNativeDockPorts> = null;
    function DockObserver() {
      const ports = useNativeDockPorts();
      useLayoutEffect(() => { native = ports; });
      return null;
    }
    function Shell({ active }: { active: boolean }) {
      return <AgentDockProvider>
        <DockObserver />
        <PrivatePuppyInferencePanel sharedDock active={active} composerDisabled={!active} />
        <AgentDockVoiceBoundary><RetainedAgentBar><AgentBarSurface><button>Talk to One</button></AgentBarSurface></RetainedAgentBar></AgentDockVoiceBoundary>
      </AgentDockProvider>;
    }
    const view = render(<Shell active />);
    const input = screen.getByRole("textbox", { name: "Message Puppy One" }) as HTMLTextAreaElement;
    expect(native!.get("text")?.projection).toMatchObject({ editorLabel: "Message Puppy", editable: true, micEnabled: false });
    expect(input.closest("[data-agent-dock-composer]")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Talk to One" })).toBeNull();
    fireEvent.change(input, { target: { value: "Retained Puppy draft" } });
    input.setSelectionRange(2, 7);
    view.rerender(<Shell active={false} />);
    expect(native!.get("text")).toBeUndefined();
    expect(screen.queryByRole("textbox", { name: "Message Puppy One" })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
    view.rerender(<Shell active />);
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBe(input);
    expect(input).toHaveValue("Retained Puppy draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    mocks.link = { state: "quiet", device: { id: "device-1" } };
    view.rerender(<Shell active />);
    expect(native!.get("text")?.projection).toMatchObject({
      placeholder: "Puppy One is offline — viewing saved chats", editable: false, sendEnabled: false,
    });
    expect(input).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => { await native!.get("text")!.onAction({ action: "send", text: "Offline draft" } as DockEvent); });
    expect(mocks.refreshPuppyLink).not.toHaveBeenCalled();
    mocks.link = { state: "live", device: { id: "device-1" } };
    view.rerender(<Shell active />);
    expect(input).toBeEnabled();
    expect(input).toHaveValue("Retained Puppy draft");
    await act(async () => { await native!.get("text")!.onAction({ action: "send", text: "Committed native draft" } as DockEvent); });
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(mocks.streamPuppyPodTurn).toHaveBeenCalledWith(expect.objectContaining({ message: "Committed native draft" }));
    expect(mocks.streamPuppyPodTurn).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch an unfinished IME composition as a Puppy turn", async () => {
    render(<PrivatePuppyInferencePanel />);
    const input = screen.getByRole("textbox", { name: "Message Puppy One" });
    fireEvent.change(input, { target: { value: "A composed synthetic question" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
    expect(input).toHaveValue("A composed synthetic question");
    fireEvent.keyDown(input, { key: "Enter", isComposing: false });
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(mocks.streamPuppyPodTurn).toHaveBeenCalledTimes(1);
  });

  it("fences new input behind History without discarding the draft", async () => {
    const { rerender } = render(<PrivatePuppyInferencePanel />);
    const input = screen.getByRole("textbox", { name: "Message Puppy One" });
    fireEvent.change(input, { target: { value: "Retain this draft" } });

    rerender(<PrivatePuppyInferencePanel composerDisabled />);
    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send to Puppy One" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Draft a short thank-you note" }));
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
    expect(input).toHaveValue("Retain this draft");

    rerender(<PrivatePuppyInferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(mocks.streamPuppyPodTurn).toHaveBeenCalledTimes(1);
  });

  it("confirms a live device through the owner pod before the initial poll resolves", async () => {
    mocks.link = null; // The background device poll has not resolved yet.
    render(<PrivatePuppyInferencePanel />);
    await ask();

    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(mocks.getPuppyRelayStatus).not.toHaveBeenCalled();
    expect(mocks.streamPuppyPodTurn).toHaveBeenCalledWith(expect.objectContaining({
      hushhId: "owner-pod-1",
      vaultOwnerToken: "owner-capability",
      puppyDeviceId: "device-1",
      signal: expect.any(AbortSignal),
    }));
  });

  it("refuses dispatch when a live device goes quiet during the send check", async () => {
    mocks.refreshPuppyLink.mockResolvedValue({ state: "quiet", device: { id: "device-1" } });
    render(<PrivatePuppyInferencePanel />);
    await ask();
    expect(await screen.findByText(/Puppy isn't answering on your Mac/)).toBeInTheDocument();
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
  });

  it("refuses a turn without the owner's unlock capability", async () => {
    mocks.ownerToken = null;
    render(<PrivatePuppyInferencePanel />);
    await ask();

    await waitFor(() => expect(screen.getByText("Unlock Agent One to chat with Puppy.")).toBeInTheDocument());
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
  });

  it("cancels an in-flight owner-pod turn", async () => {
    mocks.streamPuppyPodTurn.mockImplementation(({ signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    );
    const { rerender } = render(<PrivatePuppyInferencePanel />);
    await ask();

    await waitFor(() => expect(mocks.streamPuppyPodTurn).toHaveBeenCalledTimes(1));
    rerender(<PrivatePuppyInferencePanel composerDisabled />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Stopped.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("ends an unanswered turn with a useful timeout instead of spinning forever", async () => {
    vi.useFakeTimers();
    try {
      mocks.streamPuppyPodTurn.mockImplementation(({ signal, onDispatch }: { signal: AbortSignal; onDispatch: () => void }) => {
        onDispatch();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      render(<PrivatePuppyInferencePanel />);
      await act(async () => { await ask(); });
      expect(mocks.streamPuppyPodTurn).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(170_000); });
      expect(screen.getByText("Your Mac took too long to answer. Check that it's awake, then try again.")).toBeInTheDocument();
      expect(screen.queryByTestId("puppy-turn-status")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps cold connection time separate from the dispatched inference budget", async () => {
    vi.useFakeTimers();
    try {
      mocks.streamPuppyPodTurn.mockImplementation(({ signal, onDispatch, onToken }: {
        signal: AbortSignal; onDispatch: () => void; onToken: (text: string) => void;
      }) => new Promise((resolve, reject) => {
        let completion: ReturnType<typeof setTimeout>;
        const dispatch = setTimeout(() => {
          onDispatch();
          completion = setTimeout(() => {
            onToken("Puppy answered");
            resolve({ model: "local-model", modelReported: true });
          }, 40_000);
        }, 172_000);
        signal.addEventListener("abort", () => {
          clearTimeout(dispatch);
          clearTimeout(completion);
          reject(signal.reason);
        }, { once: true });
      }));
      render(<PrivatePuppyInferencePanel />);
      await act(async () => { await ask(); });
      expect(screen.getByText("Connecting…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(172_000); });
      expect(screen.getByText("Reading your message…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
      expect(screen.getByText("Puppy answered")).toBeInTheDocument();
      expect(screen.queryByText(/did not answer in time/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a stalled link check and never starts a turn after its deadline", async () => {
    vi.useFakeTimers();
    try {
      let finishLink!: (value: { state: string; device: { id: string } }) => void;
      mocks.refreshPuppyLink.mockReturnValue(new Promise((resolve) => { finishLink = resolve; }));
      render(<PrivatePuppyInferencePanel />);
      await act(async () => { await ask(); });
      expect(mocks.refreshPuppyLink).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(205_000); });
      // Still confirming the agent and device: the Mac never had the question.
      expect(screen.getByText("Hussh took too long to check Agent One. Try again in a moment.")).toBeInTheDocument();
      expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();

      await act(async () => { finishLink({ state: "live", device: { id: "device-1" } }); });
      expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("names each phase in plain words and swaps to the answer on the first token", async () => {
    vi.useFakeTimers();
    try {
      const control: { dispatch?: () => void; token?: (text: string) => void; finish?: () => void } = {};
      mocks.streamPuppyPodTurn.mockImplementation(({ onDispatch, onToken }: { onDispatch: () => void; onToken: (text: string) => void }) =>
        new Promise((resolve) => {
          control.dispatch = onDispatch;
          control.token = onToken;
          control.finish = () => resolve({ model: "google/gemma-4-12b", modelReported: true });
        }));
      render(<PrivatePuppyInferencePanel />);
      await act(async () => { await ask(); });
      expect(screen.getByText("Connecting…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(screen.getByText("Waking your agent and your Mac…")).toBeInTheDocument();

      await act(async () => { control.dispatch?.(); });
      expect(screen.getByText("Reading your message…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(screen.getByText("5s")).toBeInTheDocument();

      await act(async () => { control.token?.("Hello"); await vi.advanceTimersByTimeAsync(20); });
      expect(screen.getByText("Hello")).toBeInTheDocument();
      expect(screen.queryByTestId("puppy-turn-status")).not.toBeInTheDocument();
      await act(async () => { control.token?.(" there"); await vi.advanceTimersByTimeAsync(20); });
      expect(screen.getByText("Hello there")).toBeInTheDocument();

      await act(async () => { control.finish?.(); });
      expect(screen.getByTestId("puppy-target")).toHaveTextContent("google/gemma-4-12b on your Mac");
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams the model's own reasoning as a trail that folds when the answer starts", async () => {
    vi.useFakeTimers();
    try {
      const control: { thinking?: (text: string) => void; token?: (text: string) => void; finish?: () => void } = {};
      mocks.streamPuppyPodTurn.mockImplementation(({ onDispatch, onToken, onThinking }: {
        onDispatch: () => void; onToken: (text: string) => void; onThinking: (text: string) => void;
      }) => new Promise((resolve) => {
        onDispatch();
        control.thinking = onThinking;
        control.token = onToken;
        control.finish = () => resolve({ model: "m", modelReported: false });
      }));
      render(<PrivatePuppyInferencePanel />);
      await act(async () => { await ask(); });
      await act(async () => { control.thinking?.("The user wants a sum."); await vi.advanceTimersByTimeAsync(3_000); });
      const trail = screen.getByTestId("puppy-thinking-trail");
      expect(trail).toHaveAttribute("data-live", "true");
      expect(screen.getByRole("button", { name: /Thinking…/ })).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("The user wants a sum.")).toBeInTheDocument();

      await act(async () => { control.token?.("It is 391."); await vi.advanceTimersByTimeAsync(20); });
      expect(screen.getByRole("button", { name: /Thought for 3s/ })).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("The user wants a sum.")).not.toBeInTheDocument();
      expect(screen.getByText("It is 391.")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Thought for 3s/ }));
      expect(screen.getByText("The user wants a sum.")).toBeInTheDocument();
      await act(async () => { control.finish?.(); });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no trail at all when the model sent no reasoning", async () => {
    render(<PrivatePuppyInferencePanel />);
    await ask();
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(screen.queryByTestId("puppy-thinking-trail")).not.toBeInTheDocument();
  });

  it("keeps a failed question in place and retries it once, without a duplicate", async () => {
    mocks.streamPuppyPodTurn.mockRejectedValueOnce(new Error("PUPPY_BUSY"));
    const view = render(<PrivatePuppyInferencePanel />);
    await ask();
    expect(await screen.findByText("Your Mac is still on another answer. Try again in a moment.")).toBeInTheDocument();

    mocks.link = { state: "quiet", device: { id: "device-1", name: "MacBook Pro" } };
    view.rerender(<PrivatePuppyInferencePanel />);
    expect(screen.getByText("A synthetic question")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    mocks.link = { state: "live", device: { id: "device-1", name: "MacBook Pro" } };
    view.rerender(<PrivatePuppyInferencePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(screen.getAllByText("A synthetic question")).toHaveLength(1);
    expect(screen.queryByText(/still on another answer/)).not.toBeInTheDocument();
    // The question is the message itself; history holds only complete exchanges.
    expect(mocks.streamPuppyPodTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "A synthetic question",
      history: [],
    }));
  });

  it.each([
    ["unavailable", "Couldn't check your Puppy link right now. Try again in a moment.", true],
    ["revoked", "This computer's access was removed. Link it again to keep chatting.", false],
  ])("does not call the Mac offline when the link is %s", async (state, message, retryable) => {
    mocks.refreshPuppyLink.mockResolvedValue({ state, device: null });
    render(<PrivatePuppyInferencePanel />);
    await ask();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(Boolean(screen.queryByRole("button", { name: "Try again" }))).toBe(retryable);
    expect(mocks.streamPuppyPodTurn).not.toHaveBeenCalled();
  });

  it("opens on a friendly greeting whose suggestions send straight away", async () => {
    render(<PrivatePuppyInferencePanel />);
    expect(screen.getByText("Hi, I'm Puppy One")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "What do you remember about me?" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(screen.queryByTestId("puppy-greeting")).not.toBeInTheDocument();
  });

  it("sends the model only complete exchanges, never an answer without its question", async () => {
    mocks.streamPuppyPodTurn
      .mockImplementationOnce(async ({ onDispatch, onToken }: { onDispatch: () => void; onToken: (text: string) => void }) => {
        onDispatch();
        onToken("First answer");
        return { model: "m", modelReported: false };
      })
      .mockImplementationOnce(async ({ onDispatch, onToken }: { onDispatch: () => void; onToken: (text: string) => void }) => {
        onDispatch();
        onToken("A partial");
        throw new Error("PUPPY_STREAM_INTERRUPTED");
      });
    render(<PrivatePuppyInferencePanel />);
    await ask("First question");
    expect(await screen.findByText("First answer")).toBeInTheDocument();
    await ask("Second question");
    expect(await screen.findByText(/connection to Agent One dropped/)).toBeInTheDocument();
    expect(screen.getByText("A partial")).toBeInTheDocument();

    await ask("Third question");
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    expect(mocks.streamPuppyPodTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      message: "Third question",
      history: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
      ],
    }));
  });

  it("offers Try again only on the newest question, so later messages are never wiped", async () => {
    mocks.streamPuppyPodTurn
      .mockRejectedValueOnce(new Error("PUPPY_BUSY"))
      .mockImplementationOnce(async ({ onDispatch, onToken }: { onDispatch: () => void; onToken: (text: string) => void }) => {
        onDispatch();
        onToken("Second answer");
        return { model: "m", modelReported: false };
      })
      .mockRejectedValueOnce(new Error("PUPPY_BUSY"));
    render(<PrivatePuppyInferencePanel />);
    await ask("First question");
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    await ask("Second question");
    expect(await screen.findByText("Second answer")).toBeInTheDocument();
    // The older failure keeps its note but no longer offers a retry.
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    await ask("Third question");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Puppy answered")).toBeInTheDocument();
    for (const kept of ["First question", "Second question", "Second answer", "Third question"])
      expect(screen.getByText(kept)).toBeInTheDocument();
    expect(screen.getAllByText("Third question")).toHaveLength(1);
  });

  it("names the private agent when the agent, not the Mac, failed", async () => {
    mocks.streamPuppyPodTurn.mockRejectedValueOnce(new Error("POD_DIRECT_UNAVAILABLE:unknown"));
    render(<PrivatePuppyInferencePanel />);
    await ask();
    expect(await screen.findByText("Agent One couldn't take this message. Try again in a moment.")).toBeInTheDocument();
    expect(screen.queryByText(/Your Mac/)).not.toBeInTheDocument();
  });

  it("says your computer when the linked device has no name", async () => {
    mocks.link = { state: "live", device: { id: "device-1" } };
    render(<PrivatePuppyInferencePanel />);
    expect(screen.getByText(/I answer with the model on your computer/)).toBeInTheDocument();
  });

  it("reveals a question once and leaves scrolling to the owner throughout streaming", async () => {
    const control: { token?: (text: string) => void; finish?: () => void } = {};
    mocks.streamPuppyPodTurn.mockImplementation(({ onDispatch, onToken }: { onDispatch: () => void; onToken: (text: string) => void }) =>
      new Promise((resolve) => {
        onDispatch();
        control.token = onToken;
        control.finish = () => resolve({ model: "m", modelReported: false });
      }));
    render(<PrivatePuppyInferencePanel />);
    const transcript = screen.getByTestId("puppy-transcript");
    let top = 0;
    Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => 1_000 });
    Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    await ask();
    await waitFor(() => expect(control.token).toBeDefined());
    expect(transcript.scrollTo).toHaveBeenCalledTimes(1);
    expect(transcript.scrollTo).toHaveBeenCalledWith({ top: expect.any(Number), behavior: "smooth" });

    vi.spyOn(transcript, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 200 } as DOMRect);
    const reply = transcript.querySelector<HTMLElement>('[data-message-role="assistant"]')!;
    vi.spyOn(reply, "getBoundingClientRect").mockImplementation(() => ({ top: 500 - top, bottom: 984 - top } as DOMRect));
    // The owner scrolls up to reread. Streamed words leave them there.
    top = 100;
    fireEvent.scroll(transcript);
    await act(async () => { control.token?.("Hello"); await new Promise((resolve) => setTimeout(resolve, 40)); });
    await waitFor(() => expect(screen.getByText("Hello")).toBeInTheDocument());
    expect(top).toBe(100);

    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(transcript.scrollTo).toHaveBeenLastCalledWith({ top: 800, behavior: "smooth" });
    // Reaching the end never gives a token permission to move the viewport.
    top = 800;
    fireEvent.scroll(transcript);
    await act(async () => { control.token?.(" there"); await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(top).toBe(800);
    expect(transcript.scrollTo).toHaveBeenCalledTimes(2);
    await act(async () => { control.finish?.(); });
  });
});

it("hydrates the selected thread and its single header model together before the next send", async () => {
  const { SavedPuppyPanel } = await import("@/components/agent/saved-puppy-panel");
  const service = await import("@/lib/services/puppy-history");
  const storage = await import("@/lib/storage/encrypted-owner-ui-cache");
  const { snapshotVaultSessionEpoch } = await import("@/lib/vault/session-epoch");
  const owner = { ownerId: "owner-1", vaultKey: "a".repeat(64), epoch: snapshotVaultSessionEpoch() };
  const row = { id: crypto.randomUUID(), title: "Test", revision: 1, message_count: 2,
    model: "prior", catalogVersion: "a".repeat(64), status: "active" };
  const cache = vi.spyOn(storage, "readEncryptedOwnerUiRecord").mockResolvedValue({
    value: { conversation: row, before: null, turns: [{id:"a",role:"assistant",text:"Old message"}] },
    updatedAt: Date.now(),
  });
  let resolve!: (page: unknown) => void;
  const read = vi.spyOn(service, "puppyHistoryRequest").mockImplementation(() => new Promise(done => { resolve = done; }));
  const header = document.createElement("div");
  const modelMenu = createPuppyModelMenu();
  document.body.append(header);
  const saved = vi.fn();
  try {
    mocks.link = { state: "quiet", device: { id: "device-1" } };
    const refresh = vi.fn();
    const panel = () => <SavedPuppyPanel active conversationId={row.id} row={row} owner={owner}
      pickerHost={header} modelMenu={modelMenu} onSaved={saved} refresh={refresh} />;
    const view = render(panel());
    await screen.findByText("Old message");
    expect(modelMenu.get().offer?.selected).toBe("prior");
    expect(view.container.querySelector('[data-testid="model-slot"]')).toBeNull();
    expect(screen.getByRole("textbox", {name:"Message Puppy One"})).toBeDisabled();
    const conversation = { ...row, revision: 2, model:"qwen" };
    act(() => resolve({ conversation, before:null, turns:[{ id:"b", role:"assistant", text:"Latest reply" }] }));
    await screen.findByText("Latest reply");
    expect(screen.queryByText("Old message")).toBeNull();
    expect(modelMenu.get().offer).toMatchObject({ selected: "qwen", locked: true });
    expect(screen.getByPlaceholderText("Puppy One is offline — viewing saved chats")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send to Puppy One" })).toBeDisabled();
    mocks.link = { state: "live", device: { id: "device-1" } };
    view.rerender(panel());
    expect(screen.getByRole("textbox", { name: "Message Puppy One" })).toBeEnabled();
    mocks.streamPuppyPodTurn.mockImplementationOnce(async ({onToken}) => {
      onToken("Done");
      return { model:"qwen", modelReported:true, conversation:{...conversation, revision:3} };
    });
    await ask("Continue");
    await waitFor(() => expect(saved).toHaveBeenCalledWith(expect.objectContaining({revision:3})));
    expect(mocks.streamPuppyPodTurn.mock.calls[0][0]).toMatchObject({
      puppyModel:"qwen", saved:{revision:2}, history:[],
    });
    view.unmount();
  } finally {
    header.remove();
    read.mockRestore();
    cache.mockRestore();
  }
});
