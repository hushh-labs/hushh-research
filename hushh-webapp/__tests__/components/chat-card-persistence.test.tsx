import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import {
  beginVaultTokenRenewalForActiveTurn,
  clearActiveAgentTurnSession,
  renewActiveAgentTurnSession,
} from "@/lib/agent/active-agent-turn-session";
import { clearAgentChatHistoryCache } from "@/lib/agent/agent-chat-history-cache";
import { setAlwaysAllow } from "@/lib/agent/confirmation-tap-policy";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * One said "Review the steps on the card to save it" three times with no card on screen.
 * These open the real chat over a scripted private Pod, then renew, lock, reload and drop
 * the connection the way a phone does.
 */
type Card = { id: string; tool: string; payload: unknown };
type Turn = { say: string; frames?: string[]; card?: Card; drops?: true; renews?: true; locks?: true; file?: true };

const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const toolFrame = (card: Card, name = card.tool) => frame("message", { author: "one", content: { role: "user", parts: [
  { functionResponse: { id: card.id, name, response: card.payload ?? { status: "card_unavailable" } } }] } });
const uuid = (n: number) => `0d5c2c4e-8f1b-5a57-9f0d-${String(n).padStart(12, "0")}`;

function goalTurn(n: number, title: string): Turn {
  const card = { id: uuid(n), tool: "propose_goal_plan", payload: { status: "proposal_ready", type: "goals.plan", title,
    outcome: `Outcome for ${title}`, category: "Work", steps: ["Step one", "Step two"], target_date: "2027-03-23" } };
  return { say: `Drafted ${title}. Review the steps on the card to save it.`, card, frames: [toolFrame(card)] };
}

const PERSON = { name: "Menasri Vale", personRef: `cp1.${"m".repeat(80)}`, relationship: "none", role: "Product designer" };
function connectTurn(extra: Record<string, unknown> = {}): Turn {
  const directive = { id: "people-1", kind: "action", payload: { actionId: "connect.send_request",
    slots: { person: PERSON.name, people: [PERSON], resume: false, otherQuestion: false },
    needsConfirmation: true, trustedActivationRequired: false, ...extra } };
  return { say: "Menasri Vale is on Hussh.", frames: [frame("client_directive", directive)],
    card: { id: directive.id, tool: "app_action", payload: directive } };
}

const ui = () => <AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary>
  <AgentChatWorkspace /></AgentDockProvider>;

/** A fresh token for the same unlocked owner, handed over the way the vault does it. */
function renewToken() {
  const previousEpoch = snapshotVaultSessionEpoch();
  const finish = beginVaultTokenRenewalForActiveTurn("owner", previousEpoch);
  advanceVaultSessionEpoch({ renewal: true });
  renewActiveAgentTurnSession({ userId: "owner", previousEpoch });
  finish?.();
}

/** The private Pod: it answers each message with the next turn, and keeps what it answered. */
function pod(script: Turn[]) {
  const asked: string[] = [];
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: asked.length ? [{ id: JSON.parse(asked[0]!).threadId, title: "Goals", is_main_chat: true,
      last_message_at: new Date().toISOString(), created_at: new Date().toISOString() }] : [],
  }));
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    // The dropped turn is over on the server too, so there is nothing to rejoin.
    if (path.startsWith("agent-chat/runs/")) return Response.json({}, { status: 404 });
    if (path !== "agent-chat") return Response.json({});
    const body = JSON.parse(String(init?.body));
    const turn = script[asked.length] ?? { say: `Reply ${asked.length + 1}` };
    asked.push(JSON.stringify(body));
    if (turn.renews) renewToken();
    if (turn.locks) advanceVaultSessionEpoch();
    return new Response([
      frame("start", { sessionId: body.threadId, turnId: crypto.randomUUID() }),
      ...(turn.frames ?? []),
      ...(turn.drops ? [] : [
        frame("message", { id: `a${asked.length}`, author: "one", content: { role: "model", parts: [{ text: turn.say }] } }),
        frame("done", {}),
      ]),
    ].join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => Response.json({
    conversation_id: conversationId,
    messages: asked.flatMap((_, index) => {
      const turn = script[index] ?? { say: `Reply ${index + 1}` };
      const row = { conversation_id: conversationId, status: "complete" };
      return [{ ...row, id: `u${index}`, role: "user", content: `Question ${index + 1}` },
        { ...row, id: `a${index}`, role: "assistant", content: turn.say,
          // The server returns every goal draft, and any other card for the newest reply only.
          metadata: turn.card && (turn.card.tool === "propose_goal_plan" || index === asked.length - 1)
            ? { actionCards: [turn.card] } : turn.file ? { fileOffered: true } : null }];
    }),
  }));
  return asked;
}

const quiet = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 60)));
async function ask(text: string, reply: string | RegExp) {
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText(reply);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
  await quiet();
}
/** Closes the app: nothing this page kept in memory survives. */
async function reload(view: ReturnType<typeof render>) {
  view.unmount();
  clearActiveAgentTurnSession("owner", { abort: true });
  clearAgentChatHistoryCache();
  const next = render(ui());
  await quiet();
  return next;
}
const saves = () => screen.queryAllByRole<HTMLButtonElement>("button", { name: "Save goal" }).filter(button => !button.disabled);

beforeEach(() => {
  window.localStorage.clear();
  resetCalendarChatFixture();
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("test-id-token");
  vi.spyOn(GoalsPkmService, "findSavedDraft").mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  setAlwaysAllow("owner", "connect_requests", false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  publishValidatedAuthSessionPrincipal(null);
});

describe("goal drafts in chat", { timeout: 20000 }, () => {
  const script = () => [goalTurn(1, "Finish my project"), goalTurn(2, "Create user guide"), goalTurn(3, "Buy an iPhone")];
  async function threeGoals() {
    const asked = pod(script());
    const view = render(ui());
    await ask("finish my project today", /Drafted Finish my project/);
    await ask("a user guide in two days", /Drafted Create user guide/);
    await ask("an iphone in three months", /Drafted Buy an iPhone/);
    return { asked, view };
  }

  it("keeps Save on all three, through a silent renewal and a reload", async () => {
    const { view } = await threeGoals();
    expect(saves()).toHaveLength(3);

    act(() => advanceVaultSessionEpoch({ renewal: true }));
    view.rerender(ui());
    await quiet();
    expect(saves()).toHaveLength(3);

    await reload(view);
    await waitFor(() => expect(saves()).toHaveLength(3));
    const create = vi.spyOn(GoalsPkmService, "create").mockResolvedValue({ goalId: "goal_1", result: { success: true } } as never);
    fireEvent.click(saves()[0]!);
    await screen.findByText("Goal saved");
    // The same id every time, so the card can never make a second goal.
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Finish my project" }),
      expect.objectContaining({ draftId: uuid(1), confirmedByUser: true }));
    expect(saves()).toHaveLength(2);
  });

  it("does not offer Save again for a goal that was saved before the reload", async () => {
    const { view } = await threeGoals();
    vi.mocked(GoalsPkmService.findSavedDraft).mockImplementation(async ({ draftId }) =>
      draftId === uuid(2) ? { id: "goal_2", status: "active", title: "Create user guide" } as never : null);
    await reload(view);
    await screen.findByText("Goal saved");
    expect(saves()).toHaveLength(2);
  });

  it("clears every card when the owner locks", async () => {
    const { view } = await threeGoals();
    fixture.vault.isVaultUnlocked = false;
    act(() => advanceVaultSessionEpoch());
    view.rerender(ui());
    await quiet();
    expect(screen.queryByRole("button", { name: "Save goal" })).toBeNull();
  });

  it("keeps the card when the connection drops before the last words", async () => {
    pod([{ ...goalTurn(1, "Finish my project"), drops: true }]);
    render(ui());
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "finish my project" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(saves()).toHaveLength(1), { timeout: 15000 });
  });

  it("takes in a card while the token renews halfway through the answer", async () => {
    pod([{ ...goalTurn(1, "Finish my project"), renews: true }]);
    render(ui());
    await ask("finish my project today", /Drafted Finish my project/);
    expect(saves()).toHaveLength(1);
  });

  it("takes in nothing more once the owner locks halfway through the answer", async () => {
    const asked = pod([{ ...goalTurn(1, "Finish my project"), locks: true }]);
    render(ui());
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "finish my project" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(asked).toHaveLength(1));
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 400)));
    expect(screen.queryByText(/Drafted Finish my project/)).toBeNull();
    expect(saves()).toHaveLength(0);
  });

  it("offers a replaced draft once, on the reply that updated it", async () => {
    pod([goalTurn(1, "Buy an iPhone"), goalTurn(2, "buy an  iphone")]);
    render(ui());
    await ask("an iphone", /Drafted Buy an iPhone/);
    await ask("make it two months", /Drafted buy an iphone/);
    expect(saves()).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Earlier goal draft" })).toBeInTheDocument();
  });
});

describe("a card One mentions but cannot show", { timeout: 20000 }, () => {
  const broken = { id: uuid(9), tool: "propose_goal_plan", payload: null };

  it("reads the chat again first, and asks One only when that did not help", async () => {
    const healthy = goalTurn(1, "Finish my project");
    const script = [{ ...healthy, frames: [toolFrame(broken)] }];
    const asked = pod(script);
    render(ui());
    await ask("finish my project", /Drafted Finish my project/);
    expect(saves()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Show it again" }));
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(asked).toHaveLength(1);
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
  });

  it("asks One for it when the saved copy cannot be read either", async () => {
    const asked = pod([{ say: "Review the steps on the card.", card: broken, frames: [toolFrame(broken)] }]);
    const view = render(ui());
    await ask("finish my project", "Review the steps on the card.");
    await reload(view);
    fireEvent.click(await screen.findByRole("button", { name: "Show it again" }));
    await screen.findByText("Show me that card again.");
    await waitFor(() => expect(asked).toHaveLength(2));
  });

  it("stays out of the way when nothing was offered", async () => {
    pod([{ say: "Paris is the capital of France." }]);
    render(ui());
    await ask("capital of France", "Paris is the capital of France.");
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
  });

  it("never shows a message's words again after a reload, only the way back to it", async () => {
    const id = "direct-1";
    const directive = { id, kind: "action", payload: { actionId: "messages.send_direct",
      slots: { recipientUserId: "u-2", recipientName: "Asha", body: "private words" },
      needsConfirmation: true, trustedActivationRequired: false } };
    const asked = pod([{ say: "Ready to send.", frames: [frame("client_directive", directive)],
      card: { id, tool: "app_action", payload: null } }]);
    const view = render(ui());
    await ask("tell Asha", "Ready to send.");
    await reload(view);
    await screen.findByRole("button", { name: "Show it again" });
    expect(document.body.textContent).not.toContain("private words");
    expect(asked).toHaveLength(1);
  });
});

describe("a connection card after a reload", { timeout: 20000 }, () => {
  const requests = () => vi.mocked(ApiService.apiFetch).mock.calls
    .filter(([path]) => String(path).endsWith("/connections/requests"));
  beforeEach(() => {
    vi.spyOn(ApiService, "apiFetch").mockImplementation(async () => Response.json({ request: { id: "r1" } }));
  });

  it("comes back waiting for a tap, sends once, and does not return", async () => {
    pod([connectTurn()]);
    let view = render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    await screen.findByTestId("connect-person-card");
    view = await reload(view);
    const send = await screen.findByTestId("connect-person-send");
    expect(requests()).toHaveLength(0);
    await act(async () => { fireEvent.click(send); });
    await screen.findByText("Connection request sent to Menasri Vale.");
    expect(requests()).toHaveLength(1);
    await reload(view);
    await screen.findByText("Menasri Vale is on Hussh.");
    await quiet();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    expect(requests()).toHaveLength(1);
  });

  it("never sends from history, even with Always allow on", async () => {
    pod([connectTurn({ alwaysAllowed: true })]);
    const view = render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    await screen.findByTestId("connect-person-card");
    setAlwaysAllow("owner", "connect_requests", true);
    await reload(view);
    await screen.findByTestId("connect-person-card");
    await quiet();
    expect(requests()).toHaveLength(0);
  });

  it("belongs to its own chat: another chat never shows it, and coming back does", async () => {
    const asked = pod([connectTurn()]);
    const history = vi.mocked(ApiService.getAgentChatHistory).getMockImplementation()!;
    vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async input => input.conversationId === "errands"
      ? Response.json({ conversation_id: "errands", messages: [{ id: "e1", conversation_id: "errands", role: "assistant",
          status: "complete", content: "Milk and bread.", metadata: null }] })
      : history(input));
    vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
      conversations: [...(asked.length ? [["Goals", JSON.parse(asked[0]!).threadId]] : []), ["Errands", "errands"]]
        .map(([title, id]) => ({ id, title, is_main_chat: false,
          last_message_at: new Date().toISOString(), created_at: new Date().toISOString() })),
    }));
    render(ui());
    await quiet();
    fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
    await quiet();
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    await screen.findByTestId("connect-person-card");
    const open = async (title: RegExp) => {
      fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
      fireEvent.click(await screen.findByRole("button", { name: title }));
      await quiet();
    };
    await open(/^Errands/);
    await screen.findByText("Milk and bread.");
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    await open(/^Goals/);
    await screen.findByTestId("connect-person-card");
    expect(requests()).toHaveLength(0);
  });

  it("stays through a silent renewal and a change of subject, and leaves once it is answered", async () => {
    pod([connectTurn()]);
    const view = render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    view.rerender(ui());
    await screen.findByTestId("connect-person-card");
    await ask("what time is it", "Reply 2");
    expect(requests()).toHaveLength(0);
    await act(async () => { fireEvent.click(screen.getByTestId("connect-person-send")); });
    await screen.findByText("Connection request sent to Menasri Vale.");
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    expect(requests()).toHaveLength(1);
  });
});

describe("a file One was asked for", { timeout: 20000 }, () => {
  const LIST = "- Rent\n- Groceries\n- Travel";
  const offer = frame("message", { author: "one", content: { role: "user", parts: [
    { functionResponse: { name: "offer_file_download", response: { status: "shown" } } }] } });

  it("keeps its download buttons after a reload, and an ordinary list never gets any", async () => {
    pod([{ say: LIST, frames: [offer], file: true }]);
    const view = render(ui());
    await ask("give me that as a spreadsheet", "Groceries");
    expect(screen.getByRole("button", { name: "Download CSV sheet" })).toBeVisible();
    await reload(view);
    expect(await screen.findByRole("button", { name: "Download CSV sheet" })).toBeVisible();

    cleanup();
    clearActiveAgentTurnSession("owner", { abort: true });
    clearAgentChatHistoryCache();
    pod([{ say: LIST }]);
    render(ui());
    await ask("how can you help me today", "Groceries");
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();
  });
});
