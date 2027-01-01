import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import connectorCard from "../fixtures/connector-card-from-server.json";
import stackedCards from "../fixtures/stacked-cards-from-server.json";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import {
  beginVaultTokenRenewalForActiveTurn,
  clearActiveAgentTurnSession,
  renewActiveAgentTurnSession,
} from "@/lib/agent/active-agent-turn-session";
import { clearAgentChatHistoryCache, peekAgentChatConversationMessages } from "@/lib/agent/agent-chat-history-cache";
import { forgetChatCardLedger, isChatCardAnswered, reviewRow } from "@/lib/agent/chat-card-ledger";
import * as memoryShare from "@/lib/agent/memory-share";
import * as keptDraft from "@/lib/chat/kept-email-draft";
import * as approvals from "@/lib/agent/approval-policy";
import { setAlwaysAllow } from "@/lib/agent/confirmation-tap-policy";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { DirectMessagesService } from "@/lib/services/direct-messages-service";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import { notifyPrivateGoogleConnectorChanged } from "@/lib/services/private-google-connections";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import * as storage from "@/lib/storage/encrypted-owner-ui-cache";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const google = vi.hoisted(() => ({ accounts: vi.fn(), connect: vi.fn() }));
vi.mock("@/lib/one/google-native-connect", async original => ({
  ...await original<object>(), connectGoogleConnector: google.connect,
}));
vi.mock("@/lib/services/private-google-connections", async original => ({
  ...await original<object>(), privateGoogleAccounts: google.accounts,
}));

/**
 * One said "Review the steps on the card to save it" three times with no card on screen.
 * These open the real chat over a scripted private Pod, then renew, lock, reload and drop
 * the connection the way a phone does.
 */
type Card = { id: string; tool: string; payload: unknown };
type Step = { label: string; prompt: string; kind: string };
type Turn = { say: string; frames?: string[]; card?: Card; cards?: Card[]; steps?: Step[]; drops?: true; renews?: true; locks?: true; file?: true;
  metadata?: unknown;
  /** The reply stays open after its cards until this settles, then ends as usual. */
  until?: Promise<void>;
  /** The Pod reports an error after the cards. */
  fails?: true;
  /** The whole answer arrives, then the connection closes before the Pod says it is done. */
  closesEarly?: true;
  /** When the Pod's history says the reply was made, in epoch seconds. */
  at?: number };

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

let ownerToken = "test-owner-token";

/** A fresh token for the same unlocked owner, handed over the way the vault does it. */
function renewToken() {
  const previousEpoch = snapshotVaultSessionEpoch();
  const finish = beginVaultTokenRenewalForActiveTurn("owner", previousEpoch);
  advanceVaultSessionEpoch({ renewal: true });
  renewActiveAgentTurnSession({ userId: "owner", previousEpoch });
  finish?.();
  ownerToken = "renewed-owner-token";
}

/** Which cards the Pod was told are answered. An older Pod refuses to be told. */
let answered: string[] = [];
let podKeepsAnswers = true;
let podCapabilities: Record<string, number> = {};
/** How the Pod answers a delete. By default it is an older one, which names nothing. */
let deletes: (id: string) => Response | Promise<Response>;
/** Exchanges the Pod no longer has, by their place in the script. */
let removedTurns = new Set<number>();

/** The private Pod: it answers each message with the next turn, and keeps what it answered. */
function pod(script: Turn[]) {
  const asked: string[] = [];
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: asked.length ? [{ id: JSON.parse(asked[0]!).threadId, title: "Goals", is_main_chat: true,
      last_message_at: new Date().toISOString(), created_at: new Date().toISOString() }] : [],
  }));
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1, ...podCapabilities });
    if (/^agent-chat\/runs\/[^/]+\/stop$/.test(path)) {
      return Response.json({ stopped: true, returned: [], reason: "cancelled" });
    }
    if (init?.method === "DELETE" && path.includes("/messages/")) return deletes(path.split("/").at(-1)!);
    // The dropped turn is over on the server too, so there is nothing to rejoin.
    if (path.startsWith("agent-chat/runs/")) return Response.json({}, { status: 404 });
    const card = /^agent-chat\/conversations\/[^/]+\/answered-cards\/(.+)$/.exec(path)?.[1];
    if (card && !podKeepsAnswers) return Response.json({}, { status: 404 });
    if (card) answered.push(card);
    if (path !== "agent-chat") return Response.json({});
    const body = JSON.parse(String(init?.body));
    const turn = script[asked.length] ?? { say: `Reply ${asked.length + 1}` };
    asked.push(JSON.stringify(body));
    if (turn.renews) renewToken();
    if (turn.locks) advanceVaultSessionEpoch();
    const opening = [frame("start", { sessionId: body.threadId, turnId: crypto.randomUUID() }), ...(turn.frames ?? [])];
    const ending = turn.drops ? [] : turn.fails ? [frame("error", { code: "MODEL_UNAVAILABLE" })] : [
      frame("message", { id: `a${asked.length - 1}`, author: "one", content: { role: "model", parts: [{ text: turn.say }] } }),
      ...(turn.steps ? [toolFrame({ id: `steps-${asked.length}`, tool: "suggest_follow_ups",
        payload: { status: "shown", suggestions: turn.steps.map(({ label }) => label), nextActions: turn.steps } })] : []),
      ...(turn.closesEarly ? [] : [frame("done", {})]),
    ];
    const headers = { "Content-Type": "text/event-stream" };
    if (!turn.until) return new Response([...opening, ...ending].join(""), { headers });
    const { until } = turn;
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (frames: string[]) => controller.enqueue(new TextEncoder().encode(frames.join("")));
        send(opening);
        await until;
        // The reader may be gone by now, as after Stop.
        try { send(ending); controller.close(); } catch { /* closed by the reader */ }
      },
    }), { headers });
  });
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => Response.json({
    conversation_id: conversationId,
    ...(podKeepsAnswers ? { answeredCards: answered } : {}),
    messages: asked.flatMap((_, index) => {
      if (removedTurns.has(index)) return [];
      const turn = script[index] ?? { say: `Reply ${index + 1}` };
      const row = { conversation_id: conversationId, status: "complete" };
      return [{ ...row, id: `u${index}`, role: "user", content: `Question ${index + 1}` },
        { ...row, id: `a${index}`, role: "assistant", content: turn.say, ...(turn.at ? { created_at: turn.at } : {}),
          // The server returns every goal draft, and any other card for the newest reply only.
          metadata: turn.cards && index === asked.length - 1 ? { actionCards: turn.cards }
            : turn.card && (turn.card.tool === "propose_goal_plan" || index === asked.length - 1)
            ? { actionCards: [turn.card] } : turn.file ? { fileOffered: true }
              : turn.steps && index === asked.length - 1 ? { nextActions: turn.steps } : turn.metadata ?? null }];
    }),
  }));
  return asked;
}

/** The older chat connection, for a Pod that does not offer the native one. */
function olderPod(turn: { say: string; card: Card; closesEarly?: true }) {
  pod([]);
  vi.mocked(ApiService.ownerPodRequest).mockImplementation(async () => Response.json({}));
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async (_path, init) => {
    const { threadId, runId } = JSON.parse(String(init?.body));
    const call = { toolCallId: turn.card.id };
    return new Response([
      { type: "RUN_STARTED", threadId, runId },
      { type: "TOOL_CALL_START", ...call, toolCallName: turn.card.tool },
      { type: "TOOL_CALL_ARGS", ...call, delta: "{}" },
      { type: "TOOL_CALL_END", ...call },
      { type: "TOOL_CALL_RESULT", ...call, messageId: "r1", role: "tool", content: JSON.stringify(turn.card.payload) },
      { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a1", delta: turn.say },
      { type: "TEXT_MESSAGE_END", messageId: "a1" },
      ...(turn.closesEarly ? [] : [{ type: "RUN_FINISHED", threadId, runId, outcome: { type: "success" } }]),
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  return stream;
}

const quiet = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 60)));
/** Types in the composer and sends it. A message card has a "Send message" button of its own. */
async function type(text: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
  fireEvent.click(screen.getAllByRole("button", { name: "Send message" })
    .find(button => button.dataset.testid !== "specialist-directive-confirm")!);
}
async function ask(text: string, reply: string | RegExp) {
  await type(text);
  await screen.findByText(reply);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
  await quiet();
}
const tap = (button: HTMLElement) => act(async () => { fireEvent.click(button); });
const DELETE_OR_MENU = '[data-testid="agent-message-open-actions"], button[aria-label="Delete"]';
/** The newest reply shows its Delete; every other message keeps it in its own menu. */
const deleteMessage = async (say: string) => {
  let row: HTMLElement | null = screen.getByText(say);
  while (row && !row.querySelector(DELETE_OR_MENU)) row = row.parentElement;
  const button = row!.querySelector<HTMLElement>(DELETE_OR_MENU)!;
  await tap(button);
  if (button.dataset.testid === "agent-message-open-actions") {
    await tap(within(await screen.findByTestId("one-message-long-press-sheet")).getByRole("button", { name: /^Delete/ }));
  }
  const dialog = await screen.findByRole("alertdialog");
  await tap(within(dialog).getByRole("button", { name: /^(Delete|Remove)$/ }));
};
/** Closes the app: nothing this page kept in memory survives. */
async function reload(view: ReturnType<typeof render>) {
  view.unmount();
  clearActiveAgentTurnSession("owner", { abort: true });
  clearAgentChatHistoryCache();
  const next = render(ui());
  await quiet();
  return next;
}
/** The same owner opens the chat with nothing left on this device, as after a new install. */
const freshDevice = () => { window.localStorage.clear(); forgetChatCardLedger("owner"); };
const saves = () => screen.queryAllByRole<HTMLButtonElement>("button", { name: "Save goal" }).filter(button => !button.disabled);

beforeEach(() => {
  window.localStorage.clear();
  forgetChatCardLedger("owner");
  answered = [];
  podKeepsAnswers = true;
  podCapabilities = {};
  deletes = () => Response.json({ deleted: true });
  removedTurns = new Set();
  google.accounts.mockReset().mockResolvedValue([]);
  google.connect.mockReset();
  fixture.milestone.mockClear();
  resetCalendarChatFixture();
  ownerToken = "test-owner-token";
  fixture.vault.getVaultOwnerToken = () => ownerToken;
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("test-id-token");
  vi.spyOn(GoalsPkmService, "findSavedDraft").mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  setAlwaysAllow("owner", "connect_requests", false);
  setAlwaysAllow("owner", "direct_messages", false);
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

  it("holds an older draft while another card waits, and gives it back after", async () => {
    pod([goalTurn(1, "Finish my project"), connectTurn()]);
    render(ui());
    await ask("finish my project", /Drafted Finish my project/);
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    expect(saves()).toHaveLength(0);
    await act(async () => { fireEvent.click(await screen.findByTestId("connect-person-decline")); });
    await waitFor(() => expect(saves()).toHaveLength(1));
  });

  it("lets an older draft open its editor", async () => {
    pod([goalTurn(1, "Finish my project"), { say: "Paris." }]);
    render(ui());
    await ask("finish my project", /Drafted Finish my project/);
    await ask("capital of France", "Paris.");
    fireEvent.click(screen.getByRole("button", { name: "Edit details" }));
    expect(await screen.findByDisplayValue("Finish my project")).toBeVisible();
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

  it.each(["app_action", "mail_draft"])("offers it again at once when the Pod could not make the %s card", async (tool) => {
    const missing = { id: "missing-1", tool, payload: null };
    const asked = pod([{ say: "She is on Hussh, but her card isn't open.", card: missing, frames: [toolFrame(missing)] }]);
    render(ui());
    await ask("connect with Menasri", /her card isn't open/);
    fireEvent.click(await screen.findByRole("button", { name: "Show it again" }));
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

describe("an email draft that a reload reopens", { timeout: 20000 }, () => {
  /** A chat keeps each open email in its own place. Only the first holds one here. */
  const firstPlace = (kept: () => object | null) =>
    async ({ conversationId }: { conversationId: string }) => (conversationId.includes("/") ? null : kept()) as never;

  it("is the card itself, and does not come back once it is dismissed", async () => {
    let kept: object | null = { draft: { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" },
      instruction: "Email Maya", options: {} };
    vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(firstPlace(() => kept));
    pod([{ say: "Review the draft on the card.", card: { id: "mail-1", tool: "mail_draft", payload: null } }]);
    const view = render(ui());
    await ask("email maya", "Review the draft on the card.");
    const next = await reload(view);
    await screen.findByTestId("one-email-draft-message");
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    kept = null;
    fireEvent.click(screen.getByRole("button", { name: "Dismiss draft" }));
    await waitFor(() => expect(screen.queryByTestId("one-email-draft-message")).toBeNull());
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    await reload(next);
    await screen.findByText("Review the draft on the card.");
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
  });

  it.each([true, undefined])("offers the way back to Mail only when it came from Mail (%s)", async (fromMail) => {
    vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(firstPlace(() => ({ instruction: "Email Maya", options: {}, fromMail,
      draft: { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" } })));
    pod([{ say: "Review the draft on the card.", card: { id: "mail-1", tool: "mail_draft", payload: null } }]);
    const view = render(ui());
    await ask("email maya", "Review the draft on the card.");
    await reload(view);
    await screen.findByTestId("one-email-draft-message");
    expect(screen.queryAllByRole("button", { name: "Back to Mail" })).toHaveLength(fromMail ? 1 : 0);
  });

  it("leaves a newer draft open when it is scheduled", async () => {
    const read = vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(firstPlace(() => ({ instruction: "Email Maya", cardId: "mail-1",
      draft: { to: "maya@example.test", cc: "", bcc: "", subject: "Lunch", body: "Kept words" },
      options: { primaryAction: "schedule", scheduledSendAt: "2099-12-05T03:30:00Z" } })));
    vi.spyOn(EmailDeliveryService, "scheduleSend").mockRejectedValue(new TypeError("network"));
    const status = vi.spyOn(EmailDeliveryService, "sendStatus").mockRejectedValue(new TypeError("network"));
    const opened = { id: "mail-2", tool: "mail_draft", payload: { status: "draft_opened", gmail_send: "ready",
      envelope: { to: "sam@example.test", cc: "", bcc: "" },
      draft: { to: "sam@example.test", cc: "", bcc: "", subject: "Hi", body: "Newer words", instruction: "Email Sam" } } };
    pod([{ say: "Review the draft on the card.", card: { id: "mail-1", tool: "mail_draft", payload: null } },
      { say: "Another draft is ready.", card: { ...opened, payload: null }, frames: [toolFrame(opened, "open_gmail_email_draft")] }]);
    const view = render(ui());
    await ask("email maya", "Review the draft on the card.");
    await reload(view);
    fireEvent.click(await screen.findByTestId("one-email-draft-schedule-confirm"));
    const check = await screen.findByRole("button", { name: "Check again" });
    // It may be scheduled already, so its exchange cannot be deleted until somebody knows.
    await deleteMessage("Review the draft on the card.");
    await quiet();
    expect(screen.getByText("Review the draft on the card.")).toBeVisible();
    expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Kept words");
    await ask("email sam", "Another draft is ready.");
    read.mockResolvedValue(null);
    status.mockResolvedValue({ state: "scheduled" } as never);
    fireEvent.click(check);
    const scheduled = await screen.findByTestId("one-email-draft-scheduled-card");
    expect(screen.getAllByTestId("one-email-draft-card")).toHaveLength(2);
    fireEvent.click(within(scheduled.closest<HTMLElement>("[data-testid=one-email-draft-card]")!)
      .getByRole("button", { name: "Dismiss draft" }));
    await waitFor(() => expect(screen.getAllByTestId("one-email-draft-card")).toHaveLength(1));
    expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Newer words");
    expect(isChatCardAnswered("owner", "mail-1")).toBe(true);
    expect(isChatCardAnswered("owner", "mail-2")).toBe(false);
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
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
    expect(screen.getAllByText("Connection request sent to Menasri Vale.")).toHaveLength(1);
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

  /** Two chats side by side: the one being tested, and Errands. */
  async function twoChats(turn: Turn) {
    const asked = pod([turn]);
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
    return async (title: RegExp) => {
      fireEvent.click(await screen.findByRole("button", { name: "Open chat history" }));
      fireEvent.click(await screen.findByRole("button", { name: title }));
      await quiet();
    };
  }

  it("belongs to its own chat: another chat never shows it, and coming back does", async () => {
    const open = await twoChats(connectTurn());
    await open(/^Errands/);
    await screen.findByText("Milk and bread.");
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    await open(/^Goals/);
    await screen.findByTestId("connect-person-card");
    expect(requests()).toHaveLength(0);
  });

  it.each(["send", "decline"])("keeps a sent row through reload and resumes after %s", async decision => {
    const other = { ...PERSON, name: "Pema Holt", personRef: `cp1.${"p".repeat(80)}` };
    const turns = pod([connectTurn({ slots: { person: "Menasri Vale and Pema Holt",
      people: [PERSON, other], resume: true, otherQuestion: false } })]);
    let retry = false;
    vi.mocked(ApiService.apiFetch).mockImplementation(async (path, init) => {
      if (!String(path).endsWith("/connections/requests")) return Response.json({});
      const ref = JSON.parse(String(init?.body)).person_ref;
      if (ref === other.personRef && !retry) return Response.json({}, { status: 500 });
      return Response.json({ request: { id: ref === PERSON.personRef ? "first" : "second" } });
    });
    const view = render(ui());
    await ask("Connect with both and plan", "Menasri Vale is on Hussh.");
    fireEvent.click(await screen.findByTestId("connect-person-send"));
    await waitFor(() => expect(screen.getAllByTestId("connect-person-card-row")
      .map(row => row.dataset.status)).toEqual(["sent", "failed"]));
    retry = true;
    await reload(view);
    fireEvent.click(await screen.findByRole("button", {
      name: decision === "send" ? "Send request to Pema Holt" : "No thanks, do not connect with Pema Holt",
    }));
    await screen.findByText("Reply 2");
    expect(JSON.parse(turns[1]!).forwardedProps.connectorContinuation).toEqual({
      provider: "connections", hidden: true, ...(decision === "decline" ? { declined: [other.personRef] } : {}),
    });
    expect(requests().map(([, init]) => JSON.parse(String(init?.body)).person_ref))
      .toEqual([PERSON.personRef, other.personRef, ...(decision === "send" ? [other.personRef] : [])]);
    expect(screen.getAllByText(/^Connection request sent to .*Menasri Vale/)).toHaveLength(1);
    expect(screen.queryAllByText(/^Connection request sent to .*Pema Holt/)).toHaveLength(decision === "send" ? 1 : 0);
  });

  it("does not resume with a decline after a fresh tap sent that person a request", async () => {
    const other = { ...PERSON, name: "Pema Holt", personRef: `cp1.${"p".repeat(80)}` };
    const fresh = `cp1.${"f".repeat(80)}`;
    const turns = pod([connectTurn({ slots: { person: "Menasri Vale and Pema Holt",
      people: [PERSON, other], resume: true, otherQuestion: false } })]);
    vi.mocked(ApiService.apiFetch).mockImplementation(async path =>
      Response.json(String(path).includes("/connections/directory?")
        ? { review: { ...PERSON, personRef: fresh } } : { request: { id: "r1" } }));
    render(ui());
    await ask("Connect with both and plan", "Menasri Vale is on Hussh.");
    fireEvent.click(await screen.findByRole("button", { name: "Skip Menasri Vale" }));
    fireEvent.click(await screen.findByRole("button", { name: "Review again for Menasri Vale" }));
    const send = await screen.findByRole("button", { name: "Send request to Menasri Vale" });
    expect(requests()).toHaveLength(0);
    fireEvent.click(send);
    await screen.findByText("Connection request sent to Menasri Vale.");
    fireEvent.click(screen.getByRole("button", { name: "No thanks, do not connect with Pema Holt" }));
    await screen.findByText("Reply 2");
    expect(JSON.parse(turns[1]!).forwardedProps.connectorContinuation).toEqual({
      provider: "connections", hidden: true, declined: [other.personRef],
    });
    expect(requests().map(([, init]) => JSON.parse(String(init?.body)).person_ref)).toEqual([fresh]);
    expect(screen.getAllByText("Connection request sent to Menasri Vale.")).toHaveLength(1);
  });

  it.each(["v1.declined", "v2.unrecognized"])("keeps %s inert on a fresh device", async saved => {
    const other = { ...PERSON, name: "Pema Holt", personRef: `cp1.${"p".repeat(80)}` };
    const turns = pod([connectTurn({ slots: { person: "Menasri Vale and Pema Holt",
      people: [PERSON, other], resume: true, otherQuestion: false } })]);
    const view = render(ui());
    await ask("Connect with both and plan", "Menasri Vale is on Hussh.");
    answered.push(`${reviewRow(JSON.parse(turns[0]!).threadId, "people-1", 0)}.${saved}`);
    freshDevice();
    await reload(view);
    const send = await screen.findByRole("button", { name: "Send request to Pema Holt" });
    if (saved === "v2.unrecognized") {
      expect(screen.getByText("Review unavailable")).toBeVisible();
      expect(screen.queryByRole("button", { name: /Review again/ })).toBeNull();
    }
    fireEvent.click(send);
    await screen.findByText("Reply 2");
    expect(JSON.parse(turns[1]!).forwardedProps.connectorContinuation).toEqual({
      provider: "connections", hidden: true, ...(saved === "v1.declined" ? { declined: [PERSON.personRef] } : {}),
    });
    expect(requests().map(([, init]) => JSON.parse(String(init?.body)).person_ref)).toEqual([other.personRef]);
  });

  it("keeps half-given answers with the card when the owner leaves the chat", async () => {
    const pema = { ...PERSON, name: "Pema Holt", personRef: `cp1.${"p".repeat(80)}` };
    const open = await twoChats(connectTurn({ slots: { person: "Menasri Vale and Pema Holt", people: [PERSON, pema],
      resume: false, otherQuestion: false } }));
    fireEvent.click(screen.getByRole("button", { name: "Skip Pema Holt" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Skip Pema Holt" })).toBeNull());
    await open(/^Errands/);
    await open(/^Goals/);
    expect(await screen.findByRole("button", { name: "Review again for Pema Holt" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Skip Pema Holt" })).toBeNull();
    expect(screen.getByTestId("connect-person-send")).toBeVisible();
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

describe("a Gmail card built by the server", { timeout: 20000 }, () => {
  const [row] = connectorCard.messages;
  const turn: Turn = { say: row!.content, frames: [`event: message\n${connectorCard.live}`], metadata: row!.metadata };
  const linked = { accountId: "first", email: "first@example.test", displayName: null, isDefault: true, status: "connected",
    grantedScopes: [], capabilities: { read: true, manage: true }, updatedAt: null };

  it("has one id live and after a reload, so Connected stays Connected on any device", async () => {
    pod([turn]);
    let view = render(ui());
    await ask("connect my gmail", row!.content);
    await screen.findByRole("button", { name: "Connect Gmail" });
    google.accounts.mockResolvedValue([linked]);
    await act(async () => { notifyPrivateGoogleConnectorChanged("gmail", "changed"); });
    await screen.findByText("Connected");
    await waitFor(() => expect(answered).toHaveLength(1));
    // The id is the server's own, in the live stream and in the saved chat.
    expect(connectorCard.live).toContain(answered[0]);
    expect(JSON.stringify(row!.metadata)).toContain(answered[0]);

    view = await reload(view);
    await screen.findByText("Connected");
    freshDevice();
    await reload(view);
    await screen.findByText("Connected");
    expect(screen.queryByText("Access unverified")).toBeNull();
    // Nothing kept on the device says which account it was, or which card.
    const kept = Object.entries({ ...window.localStorage }).filter(([key]) => key.includes("chat-cards-answered"));
    expect(JSON.stringify(kept)).not.toMatch(/gmail|calendar|example\.test/i);
    expect(JSON.stringify(kept)).not.toContain(answered[0]);
  });
});

describe("a Drive offer under an email answer", { timeout: 20000 }, () => {
  // The server's own card for a missing account, for Drive instead of Gmail.
  const forDrive = <T,>(value: T): T => JSON.parse(JSON.stringify(value)
    .replaceAll("Connect Gmail", "Connect Google Drive").replaceAll("gmail", "drive"));
  const steps = ["Reply to Neelam", "Show my other mail"].map(label => ({ label, prompt: label, kind: "reply" }));
  const offer: Turn = { say: "Connect Drive and I'll summarize it here.", steps,
    frames: [forDrive(`event: message\n${connectorCard.live}`)], metadata: forDrive(connectorCard.messages[0]!.metadata) };
  const linked = { accountId: "first", email: "first@example.test", displayName: null, isDefault: true, status: "connected",
    grantedScopes: [], capabilities: { read: true, manage: true }, updatedAt: null };

  it("keeps the steps beside the card, then reads on in the same chat once connected", async () => {
    google.connect.mockImplementation(async () => {
      google.accounts.mockResolvedValue([linked]);
      notifyPrivateGoogleConnectorChanged("drive", "changed");
      return { ok: true };
    });
    const asked = pod([offer, { say: "The launch moves to 27 December." }]);
    const view = render(ui());
    await ask("what does neelam's email say", offer.say);
    const connect = await screen.findByRole("button", { name: "Connect Google Drive" });
    for (const { label } of steps) expect(screen.getByRole("button", { name: label })).toBeTruthy();
    expect(asked).toHaveLength(1);

    fireEvent.click(connect);
    await screen.findByText("The launch moves to 27 December.");
    await quiet();
    const [first, second] = asked.map(body => JSON.parse(body));
    expect(asked).toHaveLength(2);
    expect(second.threadId).toBe(first.threadId);
    expect(second.forwardedProps.connectorContinuation).toMatchObject({ provider: "drive", hidden: true });
    // The app's own message to One is not something the person said.
    expect(screen.queryByText(/access is now updated/i)).toBeNull();
    await screen.findByText("Connected");

    await reload(view);
    await screen.findByText("Connected");
    expect(screen.queryByRole("button", { name: "Connect Google Drive" })).toBeNull();
    expect(asked).toHaveLength(2);
  });

  it("retries the saved account after an unconfirmed Google receipt and resumes only once", async () => {
    const saved = { ...linked, accountId: "a".repeat(32), credentialId: "11111111-1111-4111-8111-111111111111",
      connectorId: "drive", custody: "pod" };
    google.connect.mockImplementationOnce(async () => {
      google.accounts.mockResolvedValue([saved]);
      notifyPrivateGoogleConnectorChanged("drive", "recheck");
      return { ok: true, status: "connected", legacyCleanup: "unconfirmed" };
    }).mockResolvedValueOnce({ ok: false, code: "SIGN_IN_CANCELLED" })
      .mockImplementationOnce(async () => {
        notifyPrivateGoogleConnectorChanged("drive", "signed_in");
        return { ok: true, status: "connected", accountId: saved.accountId };
      });
    const asked = pod([offer, { say: "The launch moves to 27 December." }]);
    render(ui());
    await ask("what does neelam's email say", offer.say);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Drive" }));
    await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(1));
    await quiet();
    expect(asked).toHaveLength(1);
    expect(screen.queryByText("Connected")).toBeNull();
    const reconnect = () => screen.getByRole("button", { name: "Reconnect Google Drive" });
    fireEvent.click(reconnect());
    await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(2));
    expect(google.connect).toHaveBeenLastCalledWith("drive", expect.objectContaining({
      requireSignIn: true,
      mailAccount: { mode: "reconnect", accountId: saved.accountId, credentialId: saved.credentialId },
    }));
    await quiet();
    expect(asked).toHaveLength(1);
    fireEvent.click(reconnect());
    await screen.findByText("The launch moves to 27 December.");
    await quiet();
    const [first, second] = asked.map(body => JSON.parse(body));
    expect(asked).toHaveLength(2);
    expect(second.threadId).toBe(first.threadId);
    expect(second.forwardedProps.connectorContinuation).toMatchObject({ provider: "drive", hidden: true });
    await screen.findByText("Connected");
  });

  it("sends nothing when the person closes Google's window", async () => {
    google.connect.mockResolvedValue({ ok: false, code: "SIGN_IN_CANCELLED" });
    const asked = pod([offer]);
    render(ui());
    await ask("what does neelam's email say", offer.say);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Drive" }));
    await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(1));
    await quiet();
    expect(asked).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeTruthy();
  });
});

const task = (id: string, title: string) => ({ id, title, type: "manual", date: null, time: null, status: "pending",
  sourceAgent: null, sourceId: null, link: null, notes: null, revision: 1, createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z", completedAt: null, deletedAt: null });

describe("a task One may finish by itself", { timeout: 20000 }, () => {
  const card = { id: uuid(30), tool: "review_saved_goal_workspace", payload: { status: "workspace_requested",
    type: "goals.workspace", workspace: { target: "task", intent: "complete", query: "Draft agenda", runs_now: true } } };
  const SAY = "I found it in your saved tasks.";
  const oneMatch = { goals: [], tasks: [task("t1", "Draft agenda")] } as never;
  let setStatus: ReturnType<typeof vi.spyOn>;
  let load: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    setStatus = vi.spyOn(TodoListPkmService, "setStatus").mockResolvedValue({ success: true } as never);
    load = vi.spyOn(GoalsPkmService, "loadWorkspace").mockResolvedValue(oneMatch);
  });
  /** Closes the chat and opens it again from what this device kept. The Pod cannot be read. */
  async function reopenFromDevice(view: ReturnType<typeof render>) {
    vi.mocked(ApiService.getAgentChatHistory).mockRejectedValue(new Error("offline"));
    view.unmount();
    clearActiveAgentTurnSession("owner", { abort: true });
    const next = render(ui());
    await quiet();
    return next;
  }

  it("finishes it once when the reply ends, and never again", async () => {
    pod([{ say: SAY, card, frames: [toolFrame(card)] }]);
    const view = render(ui());
    await ask("I finished the agenda", SAY);
    await waitFor(() => expect(setStatus).toHaveBeenCalledOnce());
    expect(setStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "done", task: expect.objectContaining({ id: "t1" }) }));
    await reload(await reopenFromDevice(view));
    expect(setStatus).toHaveBeenCalledOnce();
  });

  it.each(["before the reply ends", "and the end still arrives"])("writes nothing after Stop, %s", async (when) => {
    let end = () => {};
    pod([{ say: SAY, card, frames: [toolFrame(card)], until: new Promise<void>(resolve => { end = resolve; }) }]);
    const view = render(ui());
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "I finished the agenda" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await quiet();
    fireEvent.click(await screen.findByRole("button", { name: "Stop One" }));
    if (when === "and the end still arrives") end();
    // The card stays, so the owner can still finish the task with a tap.
    const tap = await screen.findByRole("button", { name: "Mark task complete" });
    await waitFor(() => expect(tap).toBeEnabled());
    await quiet();
    end();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();

    await reopenFromDevice(view);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it.each(["fails", "drops"] as const)("writes nothing when the reply %s after its card", async (how) => {
    pod([{ say: SAY, card, frames: [toolFrame(card)], [how]: true }]);
    render(ui());
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "I finished the agenda" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(load).toHaveBeenCalled(), { timeout: 8000 });
    await quiet();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("writes nothing when the whole answer arrived but the Pod never said it was done", async () => {
    pod([{ say: SAY, card, frames: [toolFrame(card)], closesEarly: true }]);
    render(ui());
    await ask("I finished the agenda", SAY);
    // The answer is there and so is the card, to tap.
    expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it.each([[true, 0], [undefined, 1]] as const)(
    "on the older connection, closing early %s writes %i times", async (closesEarly, writes) => {
      vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "0");
      const stream = olderPod({ say: SAY, card, closesEarly });
      render(ui());
      await ask("I finished the agenda", SAY);
      expect(stream).toHaveBeenCalledOnce();
      if (closesEarly) expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      else await screen.findByText("Task marked complete.");
      await quiet();
      expect(setStatus).toHaveBeenCalledTimes(writes);
    });

  it("asks when the only task on the list has a different title", async () => {
    load.mockResolvedValue({ goals: [], tasks: [task("t9", "Redraft agendas for school")] } as never);
    pod([{ say: SAY, card, frames: [toolFrame(card)] }]);
    render(ui());
    await ask("I finished the agenda", SAY);
    expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("writes nothing when a newer message is deleted and its card is the newest again", async () => {
    load.mockReturnValue(new Promise(() => {}) as never);
    pod([{ say: SAY, card, frames: [toolFrame(card)] }, { say: "It is sunny." }]);
    render(ui());
    await ask("I finished the agenda", SAY);
    await ask("what is the weather", "It is sunny.");
    load.mockResolvedValue(oneMatch);
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" }).at(-1)!);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^(Delete|Remove)$/ }));
    await waitFor(() => {
      expect(screen.queryByText("It is sunny.")).toBeNull();
      expect(screen.queryByText("what is the weather")).toBeNull();
    });
    expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("writes nothing when the chat was closed before the tasks loaded", async () => {
    load.mockReturnValue(new Promise(() => {}) as never);
    pod([{ say: SAY, card, frames: [toolFrame(card)] }]);
    const view = render(ui());
    await ask("I finished the agenda", SAY);
    load.mockResolvedValue(oneMatch);
    await reopenFromDevice(view);
    expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("asks when two tasks match, and still asks when only one is left", async () => {
    load.mockResolvedValue({ goals: [], tasks: [task("t1", "Draft agenda"), task("t2", "Draft agenda again")] } as never);
    pod([{ say: SAY, card, frames: [toolFrame(card)] }]);
    const view = render(ui());
    await ask("I finished the agenda", SAY);
    await screen.findByRole("group", { name: "Matching items" });
    load.mockResolvedValue(oneMatch);
    await reopenFromDevice(view);
    expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
    await quiet();
    expect(setStatus).not.toHaveBeenCalled();
  });
});

describe("an older saved-goals card", { timeout: 20000 }, () => {
  it("stays asleep when a later reply offers a goal draft, and never finishes a task", async () => {
    const setStatus = vi.spyOn(TodoListPkmService, "setStatus").mockResolvedValue({ success: true } as never);
    // Two tasks match at first, so One asks. Later only one does, which is what an old card must not act on.
    const load = vi.spyOn(GoalsPkmService, "loadWorkspace").mockResolvedValue(
      { goals: [], tasks: [task("t1", "Draft agenda"), task("t2", "Draft agenda again")] } as never);
    const card = { id: uuid(20), tool: "review_saved_goal_workspace", payload: { status: "workspace_requested",
      type: "goals.workspace", workspace: { target: "task", intent: "complete", query: "Draft agenda", runs_now: true } } };
    pod([{ say: "Which one did you finish?", card, frames: [toolFrame(card)] }, goalTurn(1, "Finish my project")]);
    render(ui());
    await ask("I finished the agenda", "Which one did you finish?");
    await screen.findByRole("region", { name: "Saved tasks" });
    load.mockResolvedValue({ goals: [], tasks: [task("t1", "Draft agenda")] } as never);

    await ask("a goal for my project", /Drafted Finish my project/);
    expect(saves()).toHaveLength(1);
    await quiet();
    expect(screen.queryByRole("region", { name: "Saved tasks" })).toBeNull();
    expect(setStatus).not.toHaveBeenCalled();
  });
});

describe("a token that renews while One is working", { timeout: 20000 }, () => {
  const kept = (asked: string[]) =>
    JSON.stringify(peekAgentChatConversationMessages("owner", JSON.parse(asked[0]!).threadId) ?? []);

  it("still saves the finished reply to the chat list", async () => {
    const asked = pod([{ ...goalTurn(1, "Finish my project"), renews: true }]);
    // Nothing else can fill the list in: the reply has to be saved by the turn itself.
    vi.mocked(ApiService.getAgentChatHistory).mockRejectedValue(new Error("offline"));
    render(ui());
    await ask("finish my project today", /Drafted Finish my project/);
    expect(kept(asked)).toContain("Drafted Finish my project");
  });

  it("saves nothing once the owner locks", async () => {
    const asked = pod([{ ...goalTurn(1, "Finish my project"), locks: true }]);
    render(ui());
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "finish it" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(asked).toHaveLength(1));
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 400)));
    expect(kept(asked)).not.toContain("Drafted Finish my project");
  });

  const directSave = () => {
    const card = goalTurn(1, "Finish my project").card!;
    return { ...card, payload: { ...card.payload as object, status: "save_requested", type: "goals.direct_save",
      draft_id: uuid(1) } };
  };

  it("does not save a typed goal when the Pod never said the reply was done", async () => {
    const save = vi.spyOn(GoalsPkmService, "saveChatGoal");
    pod([{ say: "Saving it.", frames: [toolFrame(directSave())], closesEarly: true }]);
    render(ui());
    await ask("save a goal to finish my project", "Saving it.");
    expect(save).not.toHaveBeenCalled();
  });

  async function savedByTyping() {
    const direct = directSave();
    vi.spyOn(GoalsPkmService, "saveChatGoal").mockResolvedValue(
      { id: "goal_1", title: "Finish my project", targetDate: null } as never);
    const undo = vi.spyOn(GoalsPkmService, "undoChatGoal").mockResolvedValue(undefined as never);
    const toast = vi.spyOn(morphyToast, "success");
    pod([{ say: "Saving it.", frames: [toolFrame(direct)] }]);
    render(ui());
    await ask("save a goal to finish my project", /Saved “Finish my project”/);
    const options = toast.mock.calls.find(([text]) => text === "Private goal saved")![1] as never as
      { action: { onClick: () => void } };
    return { undo, press: () => act(async () => { options.action.onClick(); }) };
  }

  it("undoes a saved goal with the new token", async () => {
    const { undo, press } = await savedByTyping();
    act(() => renewToken());
    await press();
    expect(undo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ vaultOwnerToken: "renewed-owner-token" }));
    await screen.findByText("Goal save undone.");
  });

  it("undoes nothing after a lock", async () => {
    const { undo, press } = await savedByTyping();
    act(() => advanceVaultSessionEpoch());
    await press();
    expect(undo).not.toHaveBeenCalled();
  });
});

describe("a card the owner declined", { timeout: 20000 }, () => {
  const blockStorage = () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    }
  };

  it.each(["new", "older", "unverified", "cancelled"])("fresh review on a %s pod requires a new tap", async mode => {
    const fresh = `cp1.${"f".repeat(80)}`;
    const api = vi.spyOn(ApiService, "apiFetch").mockImplementation(async path => {
      if (String(path).includes("/connections/directory?")) {
        return Response.json(mode === "older" ? { items: [PERSON] } : { review: { ...PERSON, personRef: fresh } });
      }
      return Response.json({ request: mode === "unverified" ? {} : {
        id: "r1", status: mode === "cancelled" ? "cancelled" : "pending",
      } });
    });
    const sends = () => api.mock.calls.filter(([path]) => String(path).endsWith("/connections/requests"));
    pod([connectTurn()]);
    render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    fireEvent.click(await screen.findByTestId("connect-person-decline"));
    setAlwaysAllow("owner", "connect_requests", true);
    fireEvent.click(await screen.findByRole("button", { name: "Review again for Menasri Vale" }));
    if (mode === "older") {
      await screen.findByText(/Couldn’t verify/);
      expect(screen.queryByTestId("connect-person-send")).toBeNull();
      expect(sends()).toHaveLength(0);
      return;
    }
    const send = await screen.findByTestId("connect-person-send");
    expect(sends()).toHaveLength(0);
    fireEvent.click(send);
    await screen.findByText(mode === "new" ? /Connection request sent to Menasri/ : /Couldn’t verify/);
    expect(sends()).toHaveLength(1);
    expect(JSON.parse(String(sends()[0]![1]!.body)).person_ref).toBe(fresh);
    expect(screen.queryAllByText(/Connection request sent/)).toHaveLength(mode === "new" ? 1 : 0);
  });

  it("stays declined when the device cannot store anything, here and after a reload", async () => {
    blockStorage();
    pod([connectTurn()]);
    let view = render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    await act(async () => { fireEvent.click(await screen.findByTestId("connect-person-decline")); });
    await quiet();
    const gone = () => {
      expect(screen.getByRole("button", { name: "Review again for Menasri Vale" })).toBeVisible();
      expect(screen.queryByTestId("connect-person-card")).toBeNull();
      expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    };
    gone();
    expect(answered).toContain("people-1");
    view = await reload(view);
    await screen.findByText("Menasri Vale is on Hussh.");
    gone();
    // The page itself forgot too. Only the encrypted chat still knows.
    forgetChatCardLedger("owner");
    await reload(view);
    await screen.findByText("Menasri Vale is on Hussh.");
    gone();
  });

  it("does not come back in the open chat when the Pod is too old to remember either", async () => {
    blockStorage();
    podKeepsAnswers = false;
    pod([connectTurn()]);
    render(ui());
    await ask("connect with Menasri", "Menasri Vale is on Hussh.");
    await act(async () => { fireEvent.click(await screen.findByTestId("connect-person-decline")); });
    await quiet();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    await ask("thanks", "Reply 2");
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });
});

describe("an Always allow message", { timeout: 20000 }, () => {
  const directive = { id: "direct-2", kind: "action", payload: { actionId: "messages.send_direct",
    slots: { recipientPersonRef: PERSON.personRef, recipientName: "Asha", body: "On my way", clientMessageId: uuid(30) },
    needsConfirmation: true, trustedActivationRequired: false, alwaysAllowed: true } };
  const turn: Turn = { say: "I will let Asha know.", frames: [frame("client_directive", directive)],
    card: { id: directive.id, tool: "app_action", payload: null } };
  const send = async () => {
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "tell Asha" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  };
  beforeEach(() => setAlwaysAllow("owner", "direct_messages", true));

  it("never auto-sends a memory, even under standing permission, and sends only the reviewed subset", async () => {
    const sent = vi.spyOn(DirectMessagesService, "sendMessage").mockResolvedValue({} as never);
    const check = vi.spyOn(memoryShare, "stillSaved").mockResolvedValue(true);
    fixture.vault.vaultKey = "a".repeat(64);
    const offer = { ...directive, payload: { actionId: "messages.send_direct", recipientPersonRef: PERSON.personRef,
      recipientName: "Asha", clientMessageId: uuid(30), memoryItems: ["Plays chess", "Private address"],
      needsConfirmation: false, trustedActivationRequired: false, alwaysAllowed: true } };
    pod([{ ...turn, frames: [frame("client_directive", offer)] }]);
    render(ui());
    await send();
    const card = within(await screen.findByRole("region", { name: "Share memories" }));
    expect(sent).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole("checkbox", { name: "Private address" }));
    fireEvent.click(card.getByRole("button", { name: "Preview" }));
    fireEvent.click(card.getByRole("button", { name: "Edit" }));
    fireEvent.click(card.getByRole("checkbox", { name: "Private address" }));
    fireEvent.click(card.getByRole("checkbox", { name: "Plays chess" }));
    fireEvent.click(card.getByRole("button", { name: "Preview" }));
    expect(card.queryByText("Private address")).toBeNull();
    expect(card.getByLabelText("Message preview").textContent).toBe("Plays chess");
    expect(sent).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ items: ["Plays chess"] }), expect.objectContaining({ userId: "owner" }));
    expect(sent.mock.calls[0]![0]).toMatchObject({ content: "Plays chess", recipientPersonRef: PERSON.personRef, clientMessageId: uuid(30) });
  });

  it("is answered only once it was really sent", async () => {
    let finish!: () => void;
    const sent = vi.spyOn(DirectMessagesService, "sendMessage").mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    pod([turn]);
    render(ui());
    await send();
    await waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(answered).toEqual([]);
    await act(async () => { finish(); });
    await screen.findByText(/Sent your direct message to Asha/);
    expect(answered).toEqual([directive.id]);
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
  });

  it("offers a way back when the connection drops before it could run", async () => {
    const sent = vi.spyOn(DirectMessagesService, "sendMessage").mockResolvedValue({} as never);
    pod([{ ...turn, drops: true }]);
    const view = render(ui());
    await send();
    await screen.findByRole("button", { name: "Show it again" }, { timeout: 15000 });
    expect(sent).not.toHaveBeenCalled();
    expect(answered).toEqual([]);
    await reload(view);
    await screen.findByRole("button", { name: "Show it again" });
    expect(sent).not.toHaveBeenCalled();
  });

  it("stays unanswered when sending failed", async () => {
    vi.spyOn(DirectMessagesService, "sendMessage").mockRejectedValue(new Error("Could not send that right now."));
    pod([turn]);
    const view = render(ui());
    await send();
    await screen.findByText("Could not send that right now.");
    expect(answered).toEqual([]);
    await reload(view);
    await screen.findByRole("button", { name: "Show it again" });
  });
});

describe("a file schedule One offers without words", { timeout: 20000 }, () => {
  it("points at the card instead of saying it could not answer", async () => {
    const card = { id: uuid(40), tool: "propose_file_schedule", payload: { status: "proposal_ready",
      type: "files.schedule_organization", run_at: "2030-01-02T09:30:00+00:00" } };
    pod([{ say: "", card, frames: [toolFrame(card)] }]);
    render(ui());
    await ask("tidy that file later", "Review this scheduled run.");
    expect(screen.queryByText(/couldn't generate a response/)).toBeNull();
  });
});

describe("a goal that was already saved", { timeout: 20000 }, () => {
  it("celebrates the save, and not the reload", async () => {
    pod([goalTurn(1, "Finish my project")]);
    const view = render(ui());
    await ask("finish my project", /Drafted Finish my project/);
    vi.spyOn(GoalsPkmService, "create").mockResolvedValue({ goalId: "goal_1", result: { success: true } } as never);
    fireEvent.click(saves()[0]!);
    await screen.findByText("Goal saved");
    expect(fixture.milestone).toHaveBeenCalledOnce();
    vi.mocked(GoalsPkmService.findSavedDraft).mockResolvedValue({ id: "goal_1", status: "active" } as never);
    await reload(view);
    await screen.findByText("Goal saved");
    expect(fixture.milestone).toHaveBeenCalledOnce();
  });
});

describe("next steps under a reply", { timeout: 20000 }, () => {
  const step = (label: string, prompt = label, kind = "reply"): Step => ({ label, prompt, kind });
  const group = () => screen.queryByRole("group", { name: "Suggested follow-ups" });
  const labels = () => [...(group()?.querySelectorAll("button") ?? [])].map(button => button.textContent);
  const times = [step("Today, 4:00 to 4:30 PM IST with Asha", undefined, "time"),
    step("Ask Asha for free times", "Ask Asha for free times, 30 minutes this week", "ask")];

  it("sends the step as the person's own message, then goes away", async () => {
    const asked = pod([{ say: "Asha's calendar is private.", steps: times }, { say: "Your request is ready." }]);
    render(ui());
    await ask("find time with asha", "Asha's calendar is private.");
    expect(labels()).toEqual(times.map(({ label }) => label));

    fireEvent.click(screen.getByRole("button", { name: "Ask Asha for free times" }));
    await screen.findByText("Your request is ready.");
    await quiet();

    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("Ask Asha for free times, 30 minutes this week");
    expect(group()).toBeNull();
  });

  it("comes back after a reload for the newest reply only", async () => {
    pod([{ say: "Two times are open.", steps: times }]);
    const view = render(ui());
    await ask("find time with asha", "Two times are open.");
    await reload(view);
    await waitFor(() => expect(labels()).toEqual(times.map(({ label }) => label)));

    await ask("never mind", "Reply 2");
    expect(group()).toBeNull();
  });

  it("sits under a draft without touching the draft's own buttons", async () => {
    const drafted = goalTurn(1, "Finish my project");
    const asked = pod([{ ...drafted, steps: [step("Make it two weeks"), step("Leave it for now")] }, { say: "Left it." }]);
    render(ui());
    await ask("finish my project", /Drafted Finish my project/);
    expect(saves()).toHaveLength(1);
    expect(labels()).toEqual(["Make it two weeks", "Leave it for now"]);
    // Below the draft: never between the reply and the card it talks about.
    expect(saves()[0]!.compareDocumentPosition(group()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Leave it for now" }));
    await screen.findByText("Left it.");
    expect(asked).toHaveLength(2);
    expect(screen.queryByText("Goal saved")).toBeNull();
  });

  it("never stands in for a connection card's own tap", async () => {
    pod([{ ...connectTurn(), steps: [step("Yes"), step("Find someone else"), step("Tell me about Menasri")] }]);
    render(ui());
    await ask("find menasri", "Menasri Vale is on Hussh.");
    expect(labels()).not.toContain("Yes");
  });

  it("keeps older cards tap-only after another reply", async () => {
    const asked = pod([connectTurn(), { say: "Which one?", steps: [step("seri, pannunga"), step("Look again")] }, { say: "Done." }]);
    render(ui());
    await ask("find menasri", "Menasri Vale is on Hussh.");
    await ask("tell me about her", "Which one?");
    expect(group()).toBeNull();
    await ask("seri, pannunga", "Done.");
    expect(JSON.parse(asked[2]!).forwardedProps.screenContext.waiting_card).toBeUndefined();
  });
});

/**
 * One reply that prepared several cards. The frames and the history rows are the server's own
 * bytes: consent-protocol/tests/test_stacked_card_frames.py fails when they drift.
 */
describe("several cards in one reply", { timeout: 20000 }, () => {
  const reply = (name: keyof typeof stackedCards): Turn => {
    const { live, say, cards } = stackedCards[name];
    return { say, cards: cards as Card[], frames: [live.startsWith("data:") ? `event: message\n${live}` : live] };
  };
  const sent = () => vi.spyOn(DirectMessagesService, "sendMessage").mockResolvedValue({} as never);
  const cards = () => screen.queryAllByTestId("specialist-directive-card");
  const cardFor = (name: string) => {
    const card = cards().find(item => item.textContent?.includes(name));
    if (!card) throw new Error(`No card for ${name}`);
    return within(card);
  };
  const emails = () => screen.queryAllByTestId<HTMLInputElement>("one-email-draft-to").map(field => field.value);
  const email = (to: string) => within(screen.getAllByTestId("one-email-draft-card").find(card =>
    within(card).getByTestId<HTMLInputElement>("one-email-draft-to").value === to)!);

  it("keeps both messages, and each button sends only its own", async () => {
    const send = sent();
    pod([reply("twoMessages")]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    expect(screen.queryByText(/review one action at a time/i)).toBeNull();
    expect(cards()).toHaveLength(2);
    expect(cards()[0]).toHaveTextContent("Priya Nair");
    expect(cards()[1]).toHaveTextContent("Asha Rao");

    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(cards()).toHaveLength(1));
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recipientPersonRef: "pref-asha", content: "Running late" }));
    expect(cards()[0]).toHaveTextContent("See you at 5");

    await tap(cardFor("Priya Nair").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(cards()).toHaveLength(0));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ recipientPersonRef: "pref-priya", content: "See you at 5" }));
    expect([...answered].sort()).toEqual(stackedCards.twoMessages.cards.map(({ id }) => id).sort());
  });

  it("keeps a connection request and a message side by side", async () => {
    const send = sent();
    pod([reply("connectAndMessage")]);
    render(ui());
    await ask("connect with Neelesh and tell Asha", stackedCards.connectAndMessage.say);
    await screen.findByTestId("connect-person-card");
    expect(cardFor("Asha Rao").getByTestId("specialist-directive-confirm")).toBeEnabled();

    await tap(screen.getByTestId("connect-person-decline"));
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(cards()).toHaveLength(0));
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps both email drafts, and closing one leaves the words in the other", async () => {
    pod([reply("twoEmails")]);
    render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    expect(emails()).toEqual(["maya@example.test", "sam@example.test"]);
    fireEvent.change(email("maya@example.test").getByTestId("one-email-draft-subject"), { target: { value: "Late lunch" } });

    await tap(email("sam@example.test").getByRole("button", { name: "Dismiss draft" }));
    expect(emails()).toEqual(["maya@example.test"]);
    expect(email("maya@example.test").getByTestId("one-email-draft-subject")).toHaveValue("Late lunch");
    expect(answered).toEqual(["call-sam"]);
  });

  it("keeps an email draft and a message in one reply", async () => {
    podCapabilities = { pendingEmailDraftVersion: 1, severalEmailDraftsVersion: 1 };
    const asked = pod([reply("emailAndMessage"), { say: "Tap Send on the one you mean." }]);
    render(ui());
    await ask("email Maya and tell Asha", stackedCards.emailAndMessage.say);
    expect(emails()).toEqual(["maya@example.test"]);
    expect(cardFor("Asha Rao").getByTestId("specialist-directive-confirm")).toBeVisible();
    // "Send it" could mean either, so One hears that this email is not the only card.
    await ask("send it", "Tap Send on the one you mean.");
    expect(draftTold(asked[1]!)).toMatchObject({ to: "maya@example.test", besideOtherCard: true });
  });

  const ANSWER = "More than one card is waiting. Tap the button on the one you mean.";
  const draftTold = (body: string) => JSON.parse(body).forwardedProps.pendingEmailDraft;

  it("brings both messages back after a reload, waiting for their own tap", async () => {
    const send = sent();
    // Always allow lets a live reply send. A card from history never may.
    pod([reply("twoMessages")]);
    let view = render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    setAlwaysAllow("owner", "direct_messages", true);
    view = await reload(view);
    await waitFor(() => expect(cards()).toHaveLength(2));
    expect(send).not.toHaveBeenCalled();

    await tap(cardFor("Priya Nair").getByTestId("specialist-directive-cancel"));
    await waitFor(() => expect(cards()).toHaveLength(1));
    view = await reload(view);
    await waitFor(() => expect(cards()).toHaveLength(1));
    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(cards()).toHaveLength(0));
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: "Running late", clientMessageId: "00000000-0000-4000-8000-000000000004" }));

    await reload(view);
    await screen.findByText(stackedCards.twoMessages.say);
    await quiet();
    expect(cards()).toHaveLength(0);
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["yes", "cancel"])("does nothing on a typed %s that fits two cards", async (word) => {
    const send = sent();
    const asked = pod([reply("twoMessages")]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    await type(word);
    await screen.findByText(ANSWER);
    expect(cards()).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
    expect(asked).toHaveLength(1);
    expect(answered).toEqual([]);
  });

  it("cancels only the card it is on, and never brings a circle message back ready to send", async () => {
    const send = sent();
    pod([reply("messageAndCircle")]);
    const view = render(ui());
    await ask("tell Asha and my family", stackedCards.messageAndCircle.say);
    expect(cards()).toHaveLength(2);
    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-cancel"));
    await waitFor(() => expect(cards()).toHaveLength(1));
    // Sent twice it would be two posts, so it stays exactly as it was until it is tapped.
    expect(cardFor("Family").getByTestId("specialist-directive-confirm")).toBeEnabled();
    await screen.findByText(/Cancelled the message to Asha Rao/);

    await reload(view);
    await screen.findByRole("button", { name: "Show it again" });
    expect(cards()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("gives a corrected message its card's place, and leaves the other one waiting", async () => {
    const asha = structuredClone(stackedCards.twoMessages.cards[1]!);
    asha.id = asha.payload.id = "event-corrected";
    Object.assign(asha.payload.payload, { body: "Ten minutes late", clientMessageId: uuid(41) });
    pod([reply("twoMessages"), { say: "Changed it.", card: asha, frames: [frame("client_directive", asha.payload)] }]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    await ask("make it ten minutes for Asha", "Changed it.");
    expect(cards()).toHaveLength(2);
    expect(cardFor("Priya Nair").getByTestId("specialist-directive-confirm")).toBeEnabled();
    expect(screen.queryByText("Running late")).toBeNull();
    expect(cards().some(card => card.textContent?.includes("Ten minutes late"))).toBe(true);
  });

  it("skips a tap still in line when the vault locks", async () => {
    let finish!: () => void;
    const send = vi.spyOn(DirectMessagesService, "sendMessage").mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    pod([reply("twoMessages")]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    await tap(cardFor("Priya Nair").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-confirm"));
    await act(async () => { advanceVaultSessionEpoch(); });
    await act(async () => { finish(); });
    await quiet();
    expect(send).toHaveBeenCalledOnce();
  });

  it("puts an email One moved to someone else in place of the open one, and one more beside it", async () => {
    pod([reply("twoEmails"), reply("movedEmail"), reply("oneMoreEmail")]);
    render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await ask("send that one to Priya instead", stackedCards.movedEmail.say);
    expect(emails()).toEqual(["maya@example.test", "priya@example.test"]);
    await ask("write Maya another one about dinner", stackedCards.oneMoreEmail.say);
    expect(emails()).toEqual(["maya@example.test", "priya@example.test", "maya@example.test"]);
  });

  it("holds eight open emails, and turns the ninth away without losing one", async () => {
    const people = Array.from({ length: 9 }, (_, index) => `person${index}@example.test`);
    const drafts = people.map((to, index) => ({ functionResponse: { id: `call-${index}`, name: "open_gmail_email_draft",
      response: { status: "draft_opened", gmail_send: "ready", envelope: { to, cc: "", bcc: "" },
        draft: { to, cc: "", bcc: "", subject: "Hi", body: `Hello ${index}`, instruction: "Email everyone" } } } }));
    pod([{ say: "Nine drafts.", frames: [frame("message", { id: "nine", author: "one", content: { role: "user", parts: drafts } })] }]);
    render(ui());
    await ask("email everyone", "Nine drafts.");
    expect(emails()).toEqual(people.slice(0, 8));
  });

  it("brings both emails back after a reload with what was typed", async () => {
    fixture.vault.vaultKey = "a".repeat(64);
    pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    fireEvent.change(email("maya@example.test").getByTestId("one-email-draft-subject"), { target: { value: "Late lunch" } });
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 600)));
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test"]));
    expect(email("maya@example.test").getByTestId("one-email-draft-subject")).toHaveValue("Late lunch");
    expect(screen.queryByTestId("chat-card-recovery")).toBeNull();
  });

  it.each([[1, true], [undefined, false]])("offers no email to a typed send when two are open (%s)", async (version, told) => {
    podCapabilities = { pendingEmailDraftVersion: 1, ...(version ? { severalEmailDraftsVersion: version } : {}) };
    const asked = pod([reply("twoEmails"), { say: "Tap Send on the one you mean." }]);
    render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await type("yes");
    await screen.findByText(ANSWER);
    expect(asked).toHaveLength(1);
    await ask("send it", "Tap Send on the one you mean.");
    const draft = draftTold(asked[1]!);
    if (told) expect(draft).toMatchObject({ to: "sam@example.test", others: [{ to: "maya@example.test" }] });
    // An older agent would send the one it hears of.
    else expect(draft).toBeUndefined();
    expect(emails()).toHaveLength(2);
  });

  const REPLY = "u0 a0";
  /** The Pod's receipt: every message it removed, and the turn they belonged to. */
  const removes = (index: number) => () => {
    removedTurns.add(index);
    return Response.json({ deleted: true, deleted_message_ids: REPLY.split(" ").map(id => id.replace("0", String(index))),
      deleted_invocation_ids: [`turn-${index}`] });
  };
  const kept = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 600)));
  const held = () => {
    let answer!: (response: Response) => void;
    deletes = () => new Promise<Response>(resolve => { answer = resolve; });
    return (response: Response) => act(async () => { answer(response); });
  };
  /** What this device still holds of the first email of a chat. */
  const storedFirst = (asked: string[]) => keptDraft.readKeptEmailDraft({ ownerId: "owner", vaultKey: "a".repeat(64),
    conversationId: JSON.parse(asked[0]!).threadId });
  const typeIn = (to: string, subject: string) =>
    fireEvent.change(email(to).getByTestId("one-email-draft-subject"), { target: { value: subject } });
  const twoAndOne = async () => {
    fixture.vault.vaultKey = "a".repeat(64);
    podCapabilities = { pendingEmailDraftVersion: 1, severalEmailDraftsVersion: 1 };
    const asked = pod([reply("twoEmails"), reply("oneMoreEmail"), { say: "Nothing else is open." }]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await ask("another one for Maya", stackedCards.oneMoreEmail.say);
    expect(emails()).toEqual(["maya@example.test", "sam@example.test", "maya@example.test"]);
    await kept();
    return { asked, view };
  };

  it("deletes the emails of a deleted exchange at the tap, here and in what One hears, and no others", async () => {
    const { asked, view } = await twoAndOne();
    const answer = held();
    await deleteMessage(stackedCards.twoEmails.say);
    expect(emails()).toEqual(["maya@example.test"]);
    // The agent has not answered yet. One still hears nothing of them.
    await ask("what is open?", "Nothing else is open.");
    expect(asked[2]).not.toContain("sam@example.test");
    expect(draftTold(asked[2]!)).toMatchObject({ to: "maya@example.test", body: "And dinner on Sunday?" });
    expect(draftTold(asked[2]!).others).toBeUndefined();

    expect((await storedFirst(asked))?.draft.body).toBe("Friday at one?");
    await answer(removes(0)());
    await kept();
    expect(emails()).toEqual(["maya@example.test"]);
    // Its words are off this device as well.
    expect(await storedFirst(asked)).toBeNull();
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["maya@example.test"]));
    await quiet();
    expect(emails()).toEqual(["maya@example.test"]);
    expect(screen.getByTestId("one-email-draft-card")).toHaveTextContent("And dinner on Sunday?");
  });

  it("puts every email back as it was typed when the agent cannot delete", async () => {
    const { asked, view } = await twoAndOne();
    typeIn("sam@example.test", "Typed just now");
    const answer = held();
    await deleteMessage(stackedCards.twoEmails.say);
    expect(emails()).toEqual(["maya@example.test"]);
    await answer(Response.json({ detail: "Busy" }, { status: 503 }));
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test", "maya@example.test"]));
    expect(email("sam@example.test").getByTestId("one-email-draft-subject")).toHaveValue("Typed just now");
    await kept();
    // Nothing says it is being deleted any more.
    const stored = await storedFirst(asked);
    expect(stored?.draft.to).toBe("maya@example.test");
    expect(stored?.leaving).toBeUndefined();
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test", "maya@example.test"]));
    expect(email("sam@example.test").getByTestId("one-email-draft-subject")).toHaveValue("Typed just now");
  });

  it.each([[true, 0], [false, 2]])("follows the exchange when the app closes before the agent answers (%s)", async (removed, left) => {
    fixture.vault.vaultKey = "a".repeat(64);
    pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    // With a newer reply below it, only its own id says whose emails these are.
    await ask("hello", "Reply 2");
    await kept();
    held();
    await deleteMessage(stackedCards.twoEmails.say);
    await quiet();
    if (removed) removedTurns.add(0);
    await reload(view);
    await waitFor(() => expect(emails()).toHaveLength(left));
    await quiet();
    expect(emails()).toHaveLength(left);
  });

  it.each([
    ["names the reply", () => removes(0)(), 0],
    ["only noted it", () => Response.json({ deleted: true, deleted_message_ids: ["u0"], deleted_invocation_ids: [] }), 0],
    ["says it was not theirs", () => Response.json({ deleted: true, deleted_message_ids: ["u0"], deleted_invocation_ids: ["turn-9"] }), 2],
    ["refuses", () => Response.json({}, { status: 503 }), 2],
  ])("deleting a saved question takes the emails of its answer with it, and the agent %s", async (_name, receipt, left) => {
    fixture.vault.vaultKey = "a".repeat(64);
    pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await kept();
    await reload(view);
    await waitFor(() => expect(emails()).toHaveLength(2));
    const answer = held();
    await deleteMessage("Question 1");
    // Only the agent knows whose answer it is, so the emails wait off screen.
    expect(emails()).toHaveLength(0);
    await answer(receipt());
    await kept();
    expect(emails()).toHaveLength(left);
  });

  it.each([[true, 0], [false, 2]])("lets a read under way bring an email back only if its exchange stays (%s)", async (removed, left) => {
    fixture.vault.vaultKey = "a".repeat(64);
    const asked = pod([reply("twoEmails")]);
    let view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await kept();
    const read = keptDraft.readKeptEmailDraft;
    const late: (() => void)[] = [];
    const reads = vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(async (chat) => {
      const found = await read(chat);
      await new Promise<void>(resolve => { late.push(resolve); });
      return found;
    });
    view = await reload(view);
    await screen.findByText(stackedCards.twoEmails.say);
    await waitFor(() => expect(late.length).toBeGreaterThanOrEqual(8));
    expect(emails()).toEqual([]);
    const answer = held();
    await deleteMessage(stackedCards.twoEmails.say);
    await act(async () => { late.forEach(finish => finish()); });
    await quiet();
    expect(emails()).toEqual([]);
    reads.mockRestore();
    await answer(removed ? removes(0)() : Response.json({}, { status: 503 }));
    await waitFor(() => expect(emails()).toHaveLength(left));
    await kept();
    expect((await storedFirst(asked))?.leaving).toBeUndefined();
    await reload(view);
    await quiet();
    await waitFor(() => expect(emails()).toHaveLength(left));
  });

  it.each([[true, 0], [false, 2]])("takes both message cards off a deleted exchange, and gives them back only if it stays (%s)", async (removed, left) => {
    const send = sent();
    pod([reply("twoMessages")]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    const answer = held();
    await deleteMessage(stackedCards.twoMessages.say);
    expect(cards()).toHaveLength(0);
    await answer(removed ? removes(0)() : Response.json({}, { status: 503 }));
    await waitFor(() => expect(cards()).toHaveLength(left));
    await quiet();
    expect(cards()).toHaveLength(left);
    expect(answered).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a second email One calls another one, even to one person under one subject", async () => {
    pod([reply("twoForMaya")]);
    render(ui());
    await ask("write Maya two emails", stackedCards.twoForMaya.say);
    const [first, second] = screen.getAllByTestId("one-email-draft-card");
    expect(first).toHaveTextContent("Friday at one?");
    expect(second).toHaveTextContent("And dinner on Sunday?");
  });

  it("keeps two replies to one person under one subject apart, and rewrites only the email it answers", async () => {
    fixture.vault.vaultKey = "a".repeat(64);
    pod([reply("twoReplies"), reply("shorterReply")]);
    const view = render(ui());
    await ask("answer both of Maya's emails", stackedCards.twoReplies.say);
    const bodies = () => screen.queryAllByTestId("one-email-draft-card").map(card =>
      ["Friday works.", "Sunday works too.", "Friday."].find(words => card.textContent?.includes(words)));
    expect(bodies()).toEqual(["Friday works.", "Sunday works too."]);
    await ask("make the first one shorter", stackedCards.shorterReply.say);
    expect(bodies()).toEqual(["Sunday works too.", "Friday."]);
    // The one it just wrote stays last, also after a reload.
    await kept();
    await reload(view);
    await waitFor(() => expect(bodies()).toEqual(["Sunday works too.", "Friday."]));
  });

  it("never sends a message still in line once its exchange is deleted, and does not offer a sent one again", async () => {
    let finish!: () => void;
    const send = vi.spyOn(DirectMessagesService, "sendMessage").mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve({} as never); }));
    pod([reply("twoMessages")]);
    render(ui());
    await ask("tell Priya and Asha", stackedCards.twoMessages.say);
    await tap(cardFor("Priya Nair").getByTestId("specialist-directive-confirm"));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    await tap(cardFor("Asha Rao").getByTestId("specialist-directive-confirm"));
    const answer = held();
    await deleteMessage(stackedCards.twoMessages.say);
    await act(async () => { finish(); });
    await quiet();
    expect(send).toHaveBeenCalledOnce();
    // It stays after all. Only the message that never went comes back, waiting for a new tap.
    await answer(Response.json({}, { status: 503 }));
    await waitFor(() => expect(cards()).toHaveLength(1));
    await quiet();
    expect(cards()[0]).toHaveTextContent("Asha Rao");
    expect(cards()).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds the place of an email whose exchange is being deleted", async () => {
    // On a device that cannot store them, nothing else holds their places.
    vi.spyOn(storage, "writeEncryptedOwnerUiRecord").mockResolvedValue(false);
    pod([reply("twoEmails"), reply("oneMoreEmail")]);
    render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await kept();
    const answer = held();
    await deleteMessage(stackedCards.twoEmails.say);
    await ask("another one for Maya", stackedCards.oneMoreEmail.say);
    expect(emails()).toEqual(["maya@example.test"]);
    await answer(Response.json({}, { status: 503 }));
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test", "maya@example.test"]));
  });

  it.each([[() => removes(0)(), 0], [() => Response.json({}, { status: 503 }), 1]])(
    "takes the restored cards of a saved question's answer off, and gives them back only if it stays", async (receipt, left) => {
      pod([reply("messageAndCircle")]);
      const view = render(ui());
      await ask("tell Asha and my family", stackedCards.messageAndCircle.say);
      await reload(view);
      // The message comes back ready. The post to a circle has to be asked for again.
      const again = () => screen.queryAllByRole("button", { name: "Show it again" });
      await waitFor(() => expect([cards(), again()].map(({ length }) => length)).toEqual([1, 1]));
      const answer = held();
      await deleteMessage("Question 1");
      await quiet();
      expect([cards(), again()].map(({ length }) => length)).toEqual([0, 0]);
      await answer(receipt());
      await waitFor(() => expect([cards(), again()].map(({ length }) => length)).toEqual([left, left]));
      await quiet();
      expect([cards(), again()].map(({ length }) => length)).toEqual([left, left]);
    });

  it("takes an email that failed to send off with its deleted exchange", async () => {
    vi.spyOn(EmailDeliveryService, "prepare").mockRejectedValue(new Error("offline"));
    pod([reply("twoEmails")]);
    render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await tap(email("maya@example.test").getByTestId("one-email-draft-send"));
    await screen.findByRole("button", { name: /try again|edit/i });
    expect(emails()).toEqual(["sam@example.test"]);
    deletes = removes(0);
    await deleteMessage(stackedCards.twoEmails.say);
    await quiet();
    expect(emails()).toEqual([]);
    expect(screen.queryByRole("button", { name: /try again|edit/i })).toBeNull();
  });

  it("shows the other card when one message card cannot be drawn", async () => {
    pod([reply("connectAndMessage")]);
    render(ui());
    await ask("connect with Neelesh and tell Asha", stackedCards.connectAndMessage.say);
    const kind = approvals.alwaysAllowCategory;
    vi.spyOn(approvals, "alwaysAllowCategory").mockImplementation((action) => {
      if (action === "messages.send_direct") throw new Error("unreadable");
      return kind(action);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Anything that draws the chat again.
    await ask("hello", "Reply 2");
    expect(screen.getByTestId("structured-experience-error-fallback")).toBeVisible();
    expect(screen.getByTestId("connect-person-card")).toBeVisible();
    expect(screen.getByText(stackedCards.connectAndMessage.say)).toBeVisible();
  });

  it.each([7, "call-maya"])("deletes a kept email whose saved card id is %s", async (cardId) => {
    fixture.vault.vaultKey = "a".repeat(64);
    const asked = pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await kept();
    const record = { ownerId: "owner", vaultKey: "a".repeat(64), namespace: `chat-email-draft:v1:${JSON.parse(asked[0]!).threadId}` };
    const saved = await storage.readEncryptedOwnerUiRecord<object>(record);
    expect(await storage.writeEncryptedOwnerUiRecord({ ...record, value: { ...saved!.value, cardId } })).toBe(true);
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test"]));
    deletes = removes(0);
    await deleteMessage(stackedCards.twoEmails.say);
    expect(emails()).toEqual([]);
    await kept();
    expect(emails()).toEqual([]);
    expect(await storedFirst(asked)).toBeNull();
  });

  it("shows the other emails when one kept email cannot be drawn", async () => {
    fixture.vault.vaultKey = "a".repeat(64);
    pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    await kept();
    const read = keptDraft.readKeptEmailDraft;
    vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(async (chat) => {
      const found = await read(chat);
      return found?.draft.to === "maya@example.test" ? { ...found, options: undefined as never } : found;
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["sam@example.test"]));
    expect(screen.getByTestId("structured-experience-error-fallback")).toBeVisible();
    expect(screen.getByText(stackedCards.twoEmails.say)).toBeVisible();
  });

  it("brings emails opened in the same moment back in one order, whichever is read first", async () => {
    fixture.vault.vaultKey = "a".repeat(64);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    pod([reply("twoEmails")]);
    const view = render(ui());
    await ask("email Maya and Sam", stackedCards.twoEmails.say);
    now.mockRestore();
    await kept();
    const read = keptDraft.readKeptEmailDraft;
    vi.spyOn(keptDraft, "readKeptEmailDraft").mockImplementation(async (chat) => {
      const found = await read(chat);
      // The first one is read last.
      if (found?.draft.to === "maya@example.test") await new Promise(resolve => setTimeout(resolve, 80));
      return found;
    });
    await reload(view);
    await waitFor(() => expect(emails()).toEqual(["maya@example.test", "sam@example.test"]));
  });
});

/** One offers a secure login card, as the Pod streams it live and as its history restores it. */
function loginCardTurn(n: number, offer: string, at = Math.floor(Date.now() / 1000), share = false): Turn {
  const structured = share
    ? { type: "one.vault_login_share.v1", offerId: offer.repeat(32), person: "Maya", website: "lenr.com", minutes: 10 }
    : { type: "one.vault_login_save.v1", offerId: offer.repeat(32), website: "lenr.com" };
  const callId = uuid(n);
  const tool = share ? "show_share_login_card" : "show_save_login_card";
  const response = { status: "card_offered", structured };
  return {
    say: `Fill in your login for lenr.com in the secure card below (${n}).`,
    frames: [frame("message", { id: `ev${n}`, author: "one", content: { role: "user", parts: [
      { functionResponse: { id: callId, name: tool, response } }] } })],
    at,
    // The Pod's history re-validates the card and marks it historical; the app decides from when it was offered.
    metadata: { structuredExperiences: [{ id: `ev${n}:${callId}`, activityType: structured.type,
      content: { ...structured, historical: true } }] },
  };
}
const loginCards = () => screen.queryAllByTestId("vault-login-save-card");
const shareCards = () => screen.queryAllByTestId("vault-login-share-card");
const earlierLoginCards = () => screen.queryAllByText("This card is from an earlier chat. Ask One again to save a login.");

describe("One's Save a login card in chat", { timeout: 20000 }, () => {
  it("stays usable after each reply and a reload, and every request gets its own card", async () => {
    pod([loginCardTurn(31, "a"), loginCardTurn(32, "b")]);
    const view = render(ui());
    await ask("Can you help me with lenr.com?", /secure card below \(31\)/);
    await waitFor(() => expect(loginCards()).toHaveLength(1));
    expect(earlierLoginCards()).toHaveLength(0);
    await ask("One more for lenr.com please", /secure card below \(32\)/);
    await waitFor(() => expect(loginCards()).toHaveLength(2));
    expect(earlierLoginCards()).toHaveLength(0);
    await reload(view);
    await screen.findByText(/secure card below \(32\)/);
    await waitFor(() => expect(loginCards()).toHaveLength(2));
    expect(earlierLoginCards()).toHaveLength(0);
  });

  it("reads as from an earlier chat when the offer is days old", async () => {
    pod([loginCardTurn(33, "c", Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60)]);
    const view = render(ui());
    await ask("Can you help me with lenr.com?", /secure card below \(33\)/);
    await reload(view);
    await screen.findByText(/secure card below \(33\)/);
    await waitFor(() => expect(earlierLoginCards()).toHaveLength(1));
  });

  it("shows One's Send a login card under the reply, still usable after a reload", async () => {
    pod([loginCardTurn(34, "e", undefined, true)]);
    const view = render(ui());
    await ask("Can you give Maya my lenr.com login?", /secure card below \(34\)/);
    await waitFor(() => expect(shareCards()).toHaveLength(1));
    await reload(view);
    await screen.findByText(/secure card below \(34\)/);
    await waitFor(() => expect(shareCards()).toHaveLength(1));
    expect(screen.queryByText("This card is from an earlier chat. Ask One again to send a login.")).toBeNull();
  });

  it("keeps a typed password off the chat: nothing reaches One and the secure card opens", async () => {
    const asked = pod([]);
    render(ui());
    const secret = ["Fake", "-pass-", "42"].join("");
    await type(`Hi I want to store my password for lenr.com as ${secret}`);
    await screen.findByText(/Please don't type passwords in chat/);
    await quiet();
    expect(asked).toHaveLength(0);
    await waitFor(() => expect(loginCards()).toHaveLength(1));
    expect(document.body.textContent ?? "").not.toContain(secret);
  });
});

