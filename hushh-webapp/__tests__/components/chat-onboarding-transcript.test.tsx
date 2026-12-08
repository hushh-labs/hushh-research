import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentBubble } from "@/components/agent/agent-chat-workspace";
import { ChatOnboardingTurns } from "@/components/agent/chat-onboarding/chat-onboarding-transcript";
import { AgentSuggestionList } from "@/components/agent/agent-follow-up-suggestions";
import {
  useChatOnboarding,
  useChatOnboardingSession,
  runChatOnboardingEvent,
} from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { clearConnectorStatus, primeConnectorStatus, useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
vi.mock("@/lib/services/gmail-receipts-service", () => ({
  GmailReceiptsService: { getStatus: vi.fn(async () => ({
    configured: true, connected: false, status: "disconnected", scope_csv: "",
    auto_sync_enabled: false, revoked: false,
  })) },
}));

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: { saveMergedDomain: vi.fn() },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    bootstrapState: vi.fn(),
    syncOneChatOnboarding: vi.fn(),
  },
}));

const onConnect = vi.fn();
const onStarter = vi.fn();
const onCompletionShown = vi.fn();
/** Every (turn id, status) the transcript hands to the real assistant bubble. */
const bubbleCalls: { id: string; status: string; role: string }[] = [];

function Harness({ messages = [] as { id: string }[], startSignal = true, userId = "u1" }) {
  const gmail = useGmailConnectorStatus({ userId: "u1", enabled: false });
  const controller = useChatOnboarding({
    userId,
    displayName: "Kushal",
    vaultKey: "vault-key",
    vaultOwnerToken: "owner-token",
    isVaultUnlocked: true,
    startSignal,
    messages,
    conversationId: null,
    visiblePrompts: [],
  });
  return (
    <>
      <ChatOnboardingTurns
        controller={controller}
        slot={{ kind: "top" }}
        onCompletionShown={onCompletionShown}
        renderBubble={(message) => {
          bubbleCalls.push({ id: message.id, status: message.status, role: message.role });
          return <AgentBubble message={message} />;
        }}
        onConnect={onConnect}
        gmailConnected={Boolean(gmail.status?.connected && !gmail.status.revoked && !gmail.status.needs_reauth)}
        completion={!messages.length ? <AgentSuggestionList suggestions={["What's on my calendar this week?", "Which emails need a reply?", "What do you remember about me?"]}
          layout="starter-grid" label="Start a conversation" onSelect={onStarter} /> : undefined}
      />
      <ChatOnboardingTurns
        controller={controller}
        slot={{ kind: "end", visibleMessageIds: messages.map((message) => message.id) }}
        renderBubble={(message) => <AgentBubble message={message} />}
        onConnect={onConnect}
        gmailConnected={Boolean(gmail.status?.connected && !gmail.status.revoked && !gmail.status.needs_reauth)}
      />
      <output data-testid="onboarding-resolved">{String(controller.resolved)}</output>
    </>
  );
}

function setReducedMotion(reduce: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: reduce && query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
}

function assistantBubbles() {
  return Array.from(document.querySelectorAll('[data-message-role="assistant"]'));
}

beforeEach(() => {
  clearConnectorStatus("u1");
  useChatOnboardingSession.getState().reset(null);
  vi.mocked(PreVaultUserStateService.bootstrapState).mockResolvedValue(
    { oneChatOnboarding: null } as Awaited<ReturnType<typeof PreVaultUserStateService.bootstrapState>>,
  );
  vi.mocked(PreVaultUserStateService.syncOneChatOnboarding).mockResolvedValue(
    {} as Awaited<ReturnType<typeof PreVaultUserStateService.syncOneChatOnboarding>>,
  );
  vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockReset().mockResolvedValue({
    saveState: "saved",
    success: true,
    fullBlob: {},
  });
  onConnect.mockReset();
  onStarter.mockReset();
  onCompletionShown.mockReset();
  bubbleCalls.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("first onboarding message", () => {
  it("types out through the ordinary assistant bubble, not a welcome card", async () => {
    setReducedMotion(false);
    render(<Harness />);

    const bubble = await waitFor(() => {
      const [first] = assistantBubbles();
      expect(first).toBeTruthy();
      return first!;
    });
    // Negative control: the retired card and its tiles are gone.
    expect(screen.queryByTestId("post-setup-welcome-card")).toBeNull();
    expect(screen.queryByTestId("agent-first-run-actions")).toBeNull();
    // A scripted turn is not a model answer: no rating controls on it.
    expect(screen.queryByRole("button", { name: "Like response" })).toBeNull();

    await waitFor(() =>
      expect(bubble.textContent).toContain("Welcome, Kushal. I'm Agent One on Hussh."),
    );
    await waitFor(() => expect(bubble.getAttribute("data-message-status")).toBe("done"));
    // Typed out: the welcome mounted streaming (the bubble's own typing hook
    // starts from empty) and then settled.
    const welcomeStatuses = bubbleCalls.filter((call) => call.id === "onboarding-1").map((c) => c.status);
    expect(welcomeStatuses[0]).toBe("streaming");
    expect(welcomeStatuses.at(-1)).toBe("done");
    // Chips appear once the text has typed out.
    await waitFor(() => expect(screen.getByRole("button", { name: "Jack" })).toBeTruthy());
  });

  it("shows the whole text at once under reduced motion", async () => {
    setReducedMotion(true);
    render(<Harness />);
    const bubble = await waitFor(() => {
      const [first] = assistantBubbles();
      expect(first).toBeTruthy();
      return first!;
    });
    expect(bubble.getAttribute("data-message-status")).toBe("done");
    expect(bubbleCalls.filter((call) => call.id === "onboarding-1").map((c) => c.status)).not.toContain(
      "streaming",
    );
    expect(bubble.textContent).toContain("What would you like to call me?");
    expect(screen.getByRole("button", { name: "Jack" })).toBeTruthy();
  });
});

describe("onboarding conversation", () => {
  it("recovers a failed progress read on reconnect without assuming onboarding is complete", async () => {
    vi.mocked(PreVaultUserStateService.bootstrapState).mockRejectedValueOnce(new Error("Temporary bootstrap failure"));
    render(<Harness startSignal={false} />);
    await waitFor(() => expect(PreVaultUserStateService.bootstrapState).toHaveBeenCalledOnce());
    expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true"));
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });
  it("holds profile discovery through questions, confirmation, saving and failure, then releases after success", async () => {
    setReducedMotion(true);
    let finishSave!: (value: { saveState: string; success: boolean; fullBlob: object }) => void;
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    render(<Harness messages={[{ id: "ordinary-question" }]} />);
    const resolved = () => screen.getByTestId("onboarding-resolved").textContent;
    expect(resolved()).toBe("false");
    expect(screen.queryByRole("group", { name: "Start a conversation" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Skip this question" }));
    expect(resolved()).toBe("false");
    fireEvent.click(await screen.findByRole("button", { name: "Mail" }));
    expect(resolved()).toBe("false");
    expect(screen.queryByRole("button", { name: "Short and direct" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Continue in chat" }));
    expect(screen.queryByTestId("chat-onboarding-connect")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Short and direct" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save to memory" }));
    await waitFor(() => expect(finishSave).toBeTypeOf("function"));
    expect(resolved()).toBe("false");
    expect(screen.queryByRole("group", { name: "Start a conversation" })).toBeNull();
    await act(async () => finishSave({ saveState: "failed", success: false, fullBlob: {} }));
    await screen.findByRole("button", { name: "Try again" });
    expect(resolved()).toBe("false");
    expect(screen.queryByRole("group", { name: "Start a conversation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(resolved()).toBe("true"));
  });
  it("releases profile discovery only after the whole optional conversation is skipped", async () => {
    setReducedMotion(true);
    render(<Harness />);
    for (let question = 0; question < 3; question++) {
      expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
      await screen.findByText(`Question ${question + 1} of 3`);
      expect(screen.queryByRole("group", { name: "Start a conversation" })).toBeNull();
      expect(onCompletionShown).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "Skip this question" }));
    }
    await waitFor(() => expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true"));
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "What do you remember about me?" }));
    expect(onStarter).toHaveBeenCalledWith("What do you remember about me?");
    expect(onCompletionShown).toHaveBeenCalledOnce();
  });
  it("waits for owner progress and does not inherit another owner's completed onboarding", async () => {
    let finishLoad!: (value: Awaited<ReturnType<typeof PreVaultUserStateService.bootstrapState>>) => void;
    vi.mocked(PreVaultUserStateService.bootstrapState).mockImplementationOnce(() => new Promise(resolve => { finishLoad = resolve; }));
    const root = render(<Harness startSignal={false} />);
    expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
    await act(async () => finishLoad({ oneChatOnboarding: null } as Awaited<ReturnType<typeof PreVaultUserStateService.bootstrapState>>));
    await waitFor(() => expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true"));
    root.rerender(<Harness userId="new-owner" startSignal />);
    expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
  });
  it("asks each question in turn, connects read-first, and saves only on confirmation", async () => {
    setReducedMotion(true);
    render(<Harness />);

    fireEvent.click(await screen.findByRole("button", { name: "Skip this question" }));
    fireEvent.click(await screen.findByRole("button", { name: "Mail" }));

    const connect = await screen.findByTestId("chat-onboarding-connect");
    expect(connect.textContent).toContain("Connect Gmail");
    fireEvent.click(connect);
    expect(onConnect).toHaveBeenCalledWith(
      { kind: "connector", provider: "gmail", label: "Connect Gmail" },
      connect,
    );

    // The shared OAuth result changes the transcript without a reload or
    // advancing onboarding/Memory merely because the connection succeeded.
    act(() => primeConnectorStatus({ userId: "u1", source: "oauth_return", status: {
      configured: true, connected: true, status: "connected", scope_csv: "gmail.readonly",
      auto_sync_enabled: false, revoked: false,
    } }));
    expect(await screen.findByText("Gmail connected")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Gmail" })).toBeNull();
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();

    act(() => primeConnectorStatus({ userId: "u1", source: "status", status: {
      configured: true, connected: false, status: "disconnected", scope_csv: "",
      auto_sync_enabled: false, revoked: true,
    } }));
    expect(await screen.findByRole("button", { name: "Connect Gmail" })).toBeInTheDocument();
    expect(screen.queryByText("Gmail connected")).toBeNull();

    expect(screen.queryByRole("button", { name: "Short and direct" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Continue in chat" }));
    expect(screen.queryByTestId("chat-onboarding-connect")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Short and direct" }));
    await screen.findByRole("button", { name: "Save to memory" });
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to memory" }));
    });
    await waitFor(() => expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1));
    await screen.findByText(/Saved\. You can change it anytime in Memory\./);
    fireEvent.click(await screen.findByRole("button", { name: "What's on my calendar this week?" }));
    expect(onStarter).toHaveBeenCalledWith("What's on my calendar this week?");

    // The durable record never carries an answer value.
    for (const [, record] of vi.mocked(PreVaultUserStateService.syncOneChatOnboarding).mock.calls) {
      expect(JSON.stringify(record)).not.toMatch(/Kushal|short/i);
    }
    expect(vi.mocked(PreVaultUserStateService.syncOneChatOnboarding).mock.calls.at(-1)?.[1]).toMatchObject({
      status: "completed",
      answered: ["focus", "tone"],
    });
  });

  it("uses a dedicated field for a custom name and advances after a save", async () => {
    setReducedMotion(true);
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose another name" }));
    const field = await screen.findByRole("textbox", { name: "Name for your private agent" });
    fireEvent.change(field, { target: { value: "Atlas" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await screen.findByText("You can call me Atlas. What should I help with first?");
    expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledWith(expect.objectContaining({
      confirmation: { confirmedByUser: true, surface: "chat", source: "one_agent_display_name" },
    }));
  });

  it("moves between chips with the arrow keys", async () => {
    setReducedMotion(true);
    render(<Harness />);
    const first = await screen.findByRole("button", { name: "Jack" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Max" }));
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Skip this question" }));
  });
});

it("invalidates a queued name write after the vault session changes", async () => {
  useChatOnboardingSession.getState().reset("u1");
  const host = {
    anchor: () => null,
    vault: () => ({ vaultKey: "key", vaultOwnerToken: "token" }),
    isCurrent: () => true,
  };
  runChatOnboardingEvent({ type: "start", displayName: "Owner", anchor: null }, host);
  runChatOnboardingEvent({ type: "chip", chipId: "name_jack", anchor: null, today: "2026-10-16" }, host);
  const [write] = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls[0]!;
  advanceVaultSessionEpoch();
  expect(write.mayPublish?.()).toBe(false);
  await expect(write.beforeEffect?.()).rejects.toMatchObject({ name: "AbortError" });
});
