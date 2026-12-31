/**
 * The real Chat workspace consuming a draft that Mail's Overview opened.
 *
 * Opening, editing, declining and leaving a Mail draft must send nothing, save
 * no Gmail draft, run no model turn and write nothing to Memory; the reply must
 * keep the exact original email and its recipient; and ordinary Chat, with no
 * Mail handoff, must show none of it. The card, the reply bindings and the
 * renewal are covered one by one elsewhere; this is the whole workspace.
 */
import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { useOneConversationSession, type MailComposeHandoff } from "@/lib/agent/one-conversation-session";
import { ApiService } from "@/lib/services/api-service";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";
import * as keptDraft from "@/lib/chat/kept-email-draft";
import * as chatMemory from "@/lib/agent/use-chat-memory";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

const SOURCE_REF = `rs1.${"a".repeat(32)}`;
const SOURCE_ID = `ms1.${"b".repeat(32)}`;

beforeEach(() => {
  resetCalendarChatFixture();
  vi.spyOn(EmailDeliveryService, "prepare").mockRejectedValue(new Error("a Mail draft must not prepare a send"));
  vi.spyOn(EmailDeliveryService, "send").mockRejectedValue(new Error("a Mail draft must not send"));
  vi.spyOn(EmailDeliveryService, "saveGmailDraft").mockRejectedValue(new Error("a Mail draft must not be saved to Gmail"));
  vi.spyOn(EmailDeliveryService, "draft").mockRejectedValue(new Error("a Mail draft must not ask the model to write"));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  publishValidatedAuthSessionPrincipal(null);
});

function workspace() {
  return render(
    <AgentDockProvider>
      <AgentDockVoiceBoundary>
        <AgentBarSurface />
      </AgentDockVoiceBoundary>
      <AgentChatWorkspace />
    </AgentDockProvider>,
  );
}

function openFromMail(compose: Partial<MailComposeHandoff> & Pick<MailComposeHandoff, "intent">) {
  useOneConversationSession.getState().createHandoff({
    reason: "user_requested",
    mailCompose: {
      ownerId: "owner",
      accountKey: "google-sub-1",
      accountEmail: "owner@example.com",
      expectedAccount: "google-sub-1",
      ...compose,
    },
  });
}

const reply = {
  intent: "reply" as const,
  reply: {
    to: "maya@example.com",
    subject: "Re: Signed document",
    sourceMailRef: SOURCE_REF,
    recipientLabel: "Maya",
    sourceId: SOURCE_ID,
    expiresInSeconds: 900,
    issuedAtMs: Date.now(),
    body: "Could you send the signed document when you can?",
  },
};

function expectNothingSentSavedOrRemembered() {
  expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
  expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  expect(EmailDeliveryService.saveGmailDraft).not.toHaveBeenCalled();
  expect(EmailDeliveryService.draft).not.toHaveBeenCalled();
  // No model turn ran, and nothing was written to Memory. The workspace's own one-time KYC
  // connector setup is the only write it makes on mounting, with or without Mail; nothing else is.
  expect(ApiService.agentChatRequest).not.toHaveBeenCalled();
  const memoryWrites = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls
    .map(([write]) => write.domain)
    .filter((domain) => domain !== "kyc_connector");
  expect(memoryWrites).toEqual([]);
}

describe("a Mail draft opened in the real Chat workspace", { timeout: 30000 }, () => {
  it("opens on the exact original, can be edited and declined, and sends, saves and remembers nothing", async () => {
    openFromMail(reply);
    workspace();

    // The reviewed card, on that very email: recipient and subject come from it, read-only.
    const editor = await screen.findByTestId("one-email-draft-message");
    expect(editor).toHaveTextContent("Could you send the signed document when you can?");
    expect(screen.getByTestId("one-email-draft-source-bound-to")).toHaveValue("maya@example.com");
    expect(screen.getByTestId("one-email-draft-source-bound-subject")).toHaveValue("Re: Signed document");
    expect(screen.getByRole("button", { name: "Back to Mail" })).toBeVisible();
    // The handoff was consumed once: nothing opens it a second time.
    expect(useOneConversationSession.getState().pendingHandoff).toBeNull();

    // Editing is the person's own text, kept in the card and nowhere else.
    editor.innerHTML = "<p>Thanks Maya, I will send it today.</p>";
    fireEvent.input(editor);
    expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Thanks Maya, I will send it today.");
    expect(screen.getByTestId("one-email-draft-source-bound-to")).toHaveValue("maya@example.com");

    // Declining closes it and the Mail way back goes with it.
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(screen.queryByTestId("one-email-draft-message")).toBeNull());
    expect(screen.queryByRole("button", { name: "Back to Mail" })).toBeNull();
    expectNothingSentSavedOrRemembered();
  });

  it("opens an empty card for Compose and goes straight back to Mail when nothing was written", async () => {
    openFromMail({ intent: "compose" });
    workspace();

    // The card opens with nothing written, so there is nothing to lose and no question to ask.
    expect(await screen.findByTestId("one-email-draft-message")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to Mail" }));
    expect(fixture.router.push).toHaveBeenCalledWith("/one/gmail");
    expect(screen.queryByText("Leave this reply?")).toBeNull();
    expectNothingSentSavedOrRemembered();
  });

  it("goes straight back to Mail from a reply whose starting text was not changed", async () => {
    openFromMail(reply);
    workspace();

    expect(await screen.findByTestId("one-email-draft-message")).toHaveTextContent("Could you send the signed document when you can?");
    fireEvent.click(screen.getByRole("button", { name: "Back to Mail" }));
    expect(fixture.router.push).toHaveBeenCalledWith("/one/gmail");
    expect(screen.queryByText("Leave this reply?")).toBeNull();
    expectNothingSentSavedOrRemembered();
  });

  it("asks before leaving words that were written, keeps them on Keep writing, and leaves to Mail on Leave", async () => {
    openFromMail(reply);
    workspace();

    const editor = await screen.findByTestId("one-email-draft-message");
    editor.innerHTML = "<p>Thanks Maya, I will send it today.</p>";
    fireEvent.input(editor);

    fireEvent.click(screen.getByRole("button", { name: "Back to Mail" }));
    expect(await screen.findByText("Leave this reply?")).toBeVisible();
    expect(fixture.router.push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep writing" }));
    await waitFor(() => expect(screen.queryByText("Leave this reply?")).toBeNull());
    expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Thanks Maya, I will send it today.");
    expect(screen.getByTestId("one-email-draft-source-bound-to")).toHaveValue("maya@example.com");
    expect(fixture.router.push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to Mail" }));
    fireEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(fixture.router.push).toHaveBeenCalledWith("/one/gmail");
    expectNothingSentSavedOrRemembered();
  });

  it("never opens a draft that was made for another owner", async () => {
    openFromMail({ ...reply, ownerId: "someone-else" });
    workspace();

    await waitFor(() => expect(useOneConversationSession.getState().pendingHandoff).toBeNull());
    expect(screen.queryByTestId("one-email-draft-message")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to Mail" })).toBeNull();
    expectNothingSentSavedOrRemembered();
  });

  it("drops a reply whose source is malformed instead of turning it into a new message", async () => {
    openFromMail({ intent: "reply", reply: { ...reply.reply, sourceMailRef: "not-a-reply-reference" } });
    workspace();

    await waitFor(() => expect(useOneConversationSession.getState().pendingHandoff).toBeNull());
    expect(screen.queryByTestId("one-email-draft-message")).toBeNull();
    expectNothingSentSavedOrRemembered();
  });
});

describe("ordinary Chat with no Mail handoff", { timeout: 30000 }, () => {
  it("shows no Mail draft and no way back to Mail", async () => {
    workspace();

    expect(await screen.findByRole("textbox", { name: "Message One" })).toBeVisible();
    expect(screen.queryByTestId("one-email-draft-message")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to Mail" })).toBeNull();
    expect(fixture.router.push).not.toHaveBeenCalled();
    expectNothingSentSavedOrRemembered();
  });
});

describe("a draft the owner sends by typing", { timeout: 30000 }, () => {
  const DRAFT_ID = `gmod_${"d".repeat(32)}`;
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const toolResult = (name: string, response: unknown) => `data: ${JSON.stringify({
    id: `evt-${name}`, author: "one", partial: false,
    content: { parts: [{ functionResponse: { id: `call-${name}`, name, response } }] },
  })}\n\n`;
  const draftOpened = toolResult("open_gmail_email_draft", {
    status: "draft_opened",
    envelope: { to: "maya@example.com", cc: "", bcc: "" },
    draft: {
      instruction: "Email Maya", to: "maya@example.com", cc: "", bcc: "",
      subject: "Dinner", body: "Friday at 7?", proposalId: DRAFT_ID,
    },
    gmail_send: "ready",
  });

  it("keeps the way back to Mail when a draft from Mail is corrected", async () => {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    const kept = vi.spyOn(keptDraft, "keepEmailDraft");
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
      if (path !== "agent-chat") return Response.json({});
      const { threadId } = JSON.parse(String(init?.body));
      return new Response(frame("start", { sessionId: threadId }) + draftOpened + frame("done", {}),
        { headers: { "Content-Type": "text/event-stream" } });
    });
    openFromMail({ intent: "compose" });
    workspace();
    await screen.findByTestId("one-email-draft-message");
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Make it about dinner" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent("Friday at 7?"));
    expect(screen.getAllByTestId("one-email-draft-card")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Back to Mail" })).toBeVisible();

    await waitFor(() => expect(kept.mock.lastCall?.[1].draft.body).toContain("Friday at 7?"));
    // Kept with the draft, so a reload offers it again.
    expect(kept.mock.lastCall![1].fromMail).toBe(true);
  });

  it.each([true, false])("offers the way back to Mail for a draft only when it was asked for there (%s)", async (fromMail) => {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
      if (path !== "agent-chat") return Response.json({});
      const { threadId } = JSON.parse(String(init?.body));
      return new Response(frame("start", { sessionId: threadId }) + draftOpened + frame("done", {}),
        { headers: { "Content-Type": "text/event-stream" } });
    });
    useOneConversationSession.getState().createHandoff({ reason: "user_requested", transcript: "Email Maya about dinner", fromMail });
    workspace();

    expect(await screen.findByTestId("one-email-draft-message")).toHaveTextContent("Friday at 7?");
    expect(screen.queryAllByRole("button", { name: "Back to Mail" })).toHaveLength(fromMail ? 1 : 0);
  });

  it("shows a question asked in Mail, then its answer", async () => {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(3_000);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    let answer = () => {};
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
      if (path !== "agent-chat") return Response.json({});
      const { threadId } = JSON.parse(String(init?.body));
      await answered;
      return new Response(frame("start", { sessionId: threadId }) + draftOpened + frame("done", {}),
        { headers: { "Content-Type": "text/event-stream" } });
    });
    workspace();
    const chat = await screen.findByRole("region", { name: "Agent conversation history" });
    const scrolled = vi.fn();
    chat.scrollTo = scrolled as typeof chat.scrollTo;
    // Tests have no layout, so say how far down each part is.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this === chat || !chat.contains(this) ? 0 : 2_500, 400, 100);
    });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", transcript: "Email Maya about dinner", fromMail: true }); });
    await waitFor(() => expect(scrolled).toHaveBeenCalled());

    // Rows above take their real height, so the browser moves the list up a little. Nobody touched it.
    for (const top of [1_000, 960]) { chat.scrollTop = top; fireEvent.scroll(chat); }
    scrolled.mockClear();
    let deliver: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target === chat) deliver = () => this.notify([], this);
      }
      unobserve() {}
      disconnect() {}
    });
    answer();
    expect(await screen.findByTestId("one-email-draft-message")).toBeInTheDocument();
    await waitFor(() => expect(deliver).toBeDefined());
    act(() => deliver?.());
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
  });

  async function openThenType(result: unknown) {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    const answers = [draftOpened, toolResult("gmail_manage_drafts", result)];
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
      if (path !== "agent-chat") return Response.json({});
      const { threadId } = JSON.parse(String(init?.body));
      return new Response(
        frame("start", { sessionId: threadId }) + answers.shift() + frame("done", {}),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    workspace();
    const say = async (text: string) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    await say("Email Maya about dinner");
    expect(await screen.findByTestId("one-email-draft-send")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    await say("Confirm and send");
  }
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["sent", "one-email-history-sent", "Mail sent"],
    ["already_sent", "one-email-history-sent", "Mail sent"],
    ["outcome_unknown", "one-email-history-outcome_unknown", "Check Sent Mail before sending again."],
    ["draft_saved", "one-email-history-saved", "Saved in Gmail Drafts. Not sent."],
  ])("closes the card on %s and leaves one record of it", async (status, testId, words) => {
    const remembered = vi.spyOn(chatMemory, "useChatMemory");
    await openThenType({ status, proposal_id: DRAFT_ID });
    await waitFor(() => expect(screen.queryByTestId("one-email-draft-send")).toBeNull());
    const record = await screen.findByTestId(testId);
    expect(record).toHaveTextContent(words);
    expect(record).not.toHaveTextContent(/gmod_/);
    // Only an email that went out counts as done in chat memory.
    await waitFor(() => expect(remembered.mock.lastCall![0].messages.some(message =>
      message.actionReceipt === "completed" && message.actionArea === "email")).toBe(words === "Mail sent"));
  });

  it("keeps the card when another draft was the one sent", async () => {
    await openThenType({ status: "sent", proposal_id: `gmod_${"e".repeat(32)}` });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    expect(screen.getByTestId("one-email-draft-send")).toBeVisible();
  });
});
