import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentBubble } from "@/components/agent/agent-chat-workspace";
import {
  ChatOnboardingNotificationCard,
  ChatOnboardingTurns,
} from "@/components/agent/chat-onboarding/chat-onboarding-transcript";
import { AgentSuggestionList } from "@/components/agent/agent-follow-up-suggestions";
import { getWelcomePrompts } from "@/lib/agent/agent-welcome-prompts";
import {
  useChatOnboarding,
  useChatOnboardingSession,
  runChatOnboardingEvent,
} from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { clearConnectorStatus, useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";

vi.mock("@/lib/services/gmail-receipts-service", () => ({
  GmailReceiptsService: {
    getStatus: vi.fn(async () => ({
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "",
      auto_sync_enabled: false,
      revoked: false,
    })),
  },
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
        gmailConnected={Boolean(
          gmail.status?.connected && !gmail.status.revoked && !gmail.status.needs_reauth,
        )}
        completion={
          !messages.length ? (
            <div>
              <ChatOnboardingNotificationCard userId={userId} />
              <AgentSuggestionList
                suggestions={[...getWelcomePrompts(0)]}
                layout="starter-grid"
                label="Start a conversation"
                onSelect={onStarter}
              />
            </div>
          ) : undefined
        }
      />
      <ChatOnboardingTurns
        controller={controller}
        slot={{ kind: "end", visibleMessageIds: messages.map((message) => message.id) }}
        renderBubble={(message) => <AgentBubble message={message} />}
        onConnect={onConnect}
        gmailConnected={Boolean(
          gmail.status?.connected && !gmail.status.revoked && !gmail.status.needs_reauth,
        )}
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
  window.localStorage.clear();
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

describe("first onboarding message & generative reveal", () => {
  it("progressively reveals the plain welcome and mounts the Beat 1 A2UI name card", async () => {
    setReducedMotion(false);
    render(<Harness />);

    const bubble = await waitFor(() => {
      const [first] = assistantBubbles();
      expect(first).toBeTruthy();
      return first!;
    });
    expect(screen.queryByTestId("post-setup-welcome-card")).toBeNull();
    expect(screen.queryByRole("button", { name: "Like response" })).toBeNull();

    await waitFor(() =>
      expect(bubble.textContent).toContain(
        "Hi Kushal, I'm One. I do your daily work for you, with a team of agents: mail, meetings, money, files.",
      ),
    );
    await waitFor(() => expect(bubble.getAttribute("data-message-status")).toBe("done"));
    const welcomeStatuses = bubbleCalls
      .filter((call) => call.id === "onboarding-1")
      .map((c) => c.status);
    expect(welcomeStatuses[0]).toBe("streaming");
    expect(welcomeStatuses.at(-1)).toBe("done");

    await waitFor(() => expect(screen.getByTestId("chat-onboarding-name-card")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "One" })).toBeNull();
    expect(screen.getByRole("button", { name: "Jack" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Max" })).toBeInTheDocument();
    // A conversation, not a survey: no step counter and no skip explanation.
    expect(screen.queryByText(/Step \d of \d/)).toBeNull();
    expect(screen.queryByText(/rename your private agent anytime/i)).toBeNull();
  });

  it("shows full text and Beat 1 card immediately under reduced motion", async () => {
    setReducedMotion(true);
    render(<Harness />);
    const bubble = await waitFor(() => {
      const [first] = assistantBubbles();
      expect(first).toBeTruthy();
      return first!;
    });
    expect(bubble.getAttribute("data-message-status")).toBe("done");
    expect(
      bubbleCalls.filter((call) => call.id === "onboarding-1").map((c) => c.status),
    ).not.toContain("streaming");
    expect(screen.getByTestId("chat-onboarding-name-card")).toHaveTextContent(
      "What would you like to call me?",
    );
  });
});

describe("2-beat A2UI onboarding conversation", () => {
  it("recovers a failed progress read on reconnect without assuming onboarding is complete", async () => {
    vi.mocked(PreVaultUserStateService.bootstrapState).mockRejectedValueOnce(
      new Error("Temporary bootstrap failure"),
    );
    render(<Harness startSignal={false} />);
    await waitFor(() => expect(PreVaultUserStateService.bootstrapState).toHaveBeenCalledOnce());
    expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true"));
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("completes in 2 beats when skipped and reveals the calibrated curiosity starter deck", async () => {
    setReducedMotion(true);
    render(<Harness />);

    for (let step = 0; step < 2; step += 1) {
      expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("false");
      await screen.findByTestId(step === 0 ? "chat-onboarding-name-card" : "chat-onboarding-tone-card");
      expect(screen.queryByRole("group", { name: "Start a conversation" })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
    }

    await waitFor(() => expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true"));
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
    await screen.findByText("All set. I remember as we go, and you can edit anything in Memory.");
    fireEvent.click(
      await screen.findByRole("button", {
        name: "How does the world subscribe to me with PCHP?",
      }),
    );
    expect(onStarter).toHaveBeenCalledWith("How does the world subscribe to me with PCHP?");
    expect(onCompletionShown).toHaveBeenCalledOnce();
  });

  it("auto-saves Beat 2 style immediately with 1-line previews and zero manual Save confirmation", async () => {
    setReducedMotion(true);
    render(<Harness />);

    // Beat 1: skip name
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));

    // Beat 2: rich style card with preview subtitles, NO 9-domain focus wall!
    expect(screen.queryByRole("button", { name: "Location" })).toBeNull();
    const toneCard = await screen.findByTestId("chat-onboarding-tone-card");
    expect(toneCard).toHaveTextContent("Bottom line first, crisp bullets, zero fluff.");
    expect(toneCard).toHaveTextContent("Natural, conversational, and easy to scan.");
    expect(toneCard).toHaveTextContent("Clear headings, tables, and thorough reasoning.");

    // Selecting a style auto-saves immediately and finishes without showing "Save to memory?"
    fireEvent.click(screen.getByRole("button", { name: /Warm and balanced/i }));
    expect(screen.queryByRole("button", { name: "Save to memory" })).toBeNull();

    await waitFor(() => expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledTimes(1));
    await screen.findByText("All set. I remember as we go, and you can edit anything in Memory.");
    expect(screen.getByTestId("onboarding-resolved")).toHaveTextContent("true");

    expect(
      vi.mocked(PreVaultUserStateService.syncOneChatOnboarding).mock.calls.at(-1)?.[1],
    ).toMatchObject({
      status: "completed",
      answered: ["tone"],
      skipped: ["name"],
    });
  });

  it("enforces the 16-char custom name cap with a live {length}/16 counter", async () => {
    setReducedMotion(true);
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: /Custom name/i }));
    const field = await screen.findByRole("textbox", { name: "Name for your private agent" });
    expect(field).toHaveAttribute("maxLength", "16");
    expect(screen.getByTestId("chat-onboarding-name-counter")).toHaveTextContent("0/16");

    fireEvent.change(field, { target: { value: "Jarvis" } });
    expect(screen.getByTestId("chat-onboarding-name-counter")).toHaveTextContent("6/16");
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));

    await screen.findByText("You can call me Jarvis. How should I talk with you?");
    expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledWith(
      expect.objectContaining({
        confirmation: { confirmedByUser: true, surface: "chat", source: "one_agent_display_name" },
      }),
    );
  });

  it("shows a gentle dismissible inline notification card in the closing beat only while permission is default", async () => {
    setReducedMotion(true);
    const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: { permission: "default", requestPermission },
    });

    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));

    const card = await screen.findByTestId("chat-onboarding-notification-card");
    expect(card).toHaveTextContent("Stay in the loop when you step away");
    expect(card).toHaveTextContent(
      "Get a quiet heads-up when background work finishes or someone knocks via PCHP.",
    );
    expect(requestPermission).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Allow notifications" }));
    await waitFor(() => expect(requestPermission).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.queryByTestId("chat-onboarding-notification-card")).toBeNull(),
    );
  });

  it("moves between Beat 1 controls with arrow keys", async () => {
    setReducedMotion(true);
    render(<Harness />);
    const first = await screen.findByRole("button", { name: "Jack" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Max" }));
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
