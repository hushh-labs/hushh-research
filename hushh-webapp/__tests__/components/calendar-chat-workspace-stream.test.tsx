import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import { clearAgentChatHistoryCache } from "@/lib/agent/agent-chat-history-cache";
import * as chatNavigation from "@/lib/agent/chat-navigation";
import * as historyCache from "@/lib/agent/agent-chat-history-cache";
import { requestOpenAgentConversation } from "@/lib/agent/agent-chat-turn-watch";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { useVoiceSessionStore } from "@/lib/one-voice/session-store";
import * as connections from "@/lib/connections/google-connect-in-place";
import { reviewRow } from "@/lib/agent/chat-card-ledger";
import * as watchdog from "@/lib/agent/chat-finalization-watchdog";
import result from "../../../consent-protocol/tests/fixtures/calendar/chat_proposal_result.json";
import { ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { calendarChatStream as sse } from "../fixtures/calendar-chat-stream";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarInvitationChat } from "@/components/calendar/calendar-invitation-chat";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { ChatEnrollmentRefusal } from "@/lib/agent/owner-pod-turn-errors";
import { OwnerPodEnrollmentError } from "@/lib/services/owner-pod-crypto";
import { ApiService } from "@/lib/services/api-service";
import { GoogleCalendarService, GoogleCalendarError } from "@/lib/services/google-calendar-service";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { OneKycClientZkService } from "@/lib/services/one-kyc-client-zk-service";
import { PersonProfileService } from "@/lib/services/person-profile-service";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { ChatMemoryMessage } from "@/lib/agent/chat-memory-runtime";
import { WAKE_LINE_FIRST } from "@/lib/agent/use-rotating-wake-line";
import { AGENT_WAKE_MESSAGES } from "@/lib/boot/boot-sequence";
import { ConnectionsService } from "@/lib/services/connections-service";
import * as voicePreferences from "@/lib/agent/voice-preferences";
import { readAlwaysAllow, setAlwaysAllow } from "@/lib/agent/confirmation-tap-policy";
import { calendarDaySearchRequest } from "@/lib/calendar/calendar-day-search-request";

beforeEach(() => resetCalendarChatFixture());
afterEach(() => { cleanup(); vi.restoreAllMocks(); publishValidatedAuthSessionPrincipal(null); });

function workspace() {
  return render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
}

async function chatMemoryPorts() {
  const [markdown, durable, rewrites] = await Promise.all([
    import("@/lib/pkm/markdown-memory"),
    import("@/lib/services/secure-durable-resource-service"),
    import("@/lib/agent/chat-memory-rewrite"),
  ]);
  // Saves wait until the hosting is known; these cases cover the classic own-cloud document.
  vi.spyOn(ApiService, "getPersonalAgentStatusForRouting").mockResolvedValue({
    hostingMode: "byoc", deploymentTarget: "cloud_run", state: "active",
  } as never);
  let revision = 0;
  let pending: { messages: ChatMemoryMessage[] } | null = null;
  let memory = {
    userId: "owner", vaultEpoch: snapshotVaultSessionEpoch(), markdown: "- Existing owner fact\n",
    updatedAt: null, persisted: true,
    chatMemoryCheckpoint: { version: 1 as const, editGeneration: 0,
      conversations: {} as Record<string, string[]>, requests: [] as string[] },
  };
  vi.spyOn(markdown, "loadMarkdownMemory").mockImplementation(async () => {
    if (fixture.memoryReadFails) throw new Error("read failed");
    return structuredClone(memory);
  });
  const replace = vi.spyOn(markdown, "replaceChatMarkdownMemory").mockImplementation(async params => {
    await params.beforeEffect?.();
    memory = { ...memory, markdown: params.markdown, chatMemoryCheckpoint: structuredClone(params.checkpoint) };
    return { success: true };
  });
  vi.spyOn(durable.SecureDurableResourceService, "read").mockResolvedValue(null);
  vi.spyOn(durable.SecureDurableResourceService, "version").mockImplementation(async () => ({ generation: 0, revision }));
  vi.spyOn(durable.SecureDurableResourceService, "write").mockImplementation(async params => {
    if (!params.isCurrent?.()) throw new DOMException("Memory session changed.", "AbortError");
    pending = structuredClone(params.value) as { messages: ChatMemoryMessage[] };
    return { generation: 0, revision: ++revision };
  });
  const rewrite = vi.spyOn(rewrites, "rewriteChatMemory").mockResolvedValue({ markdown: "- Updated owner fact\n" });
  return { rewrite, replace, pendingMessages: () => pending?.messages ?? [] };
}

it.each(["Create new chat", "Start new chat"])("allows %s to reset a locked-vault draft without reading saved history", async entry => {
  fixture.vault.isVaultUnlocked = false;
  Object.assign(fixture.vault, { vaultKey: null, vaultOwnerToken: null });
  vi.spyOn(fixture.vault, "getVaultOwnerToken").mockReturnValue(null);
  try {
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "A fresh question 👋" } });
    fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
    const create = await screen.findByRole("button", { name: entry });
    expect(create).toBeEnabled();
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close chat history" })).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("");
    expect(ApiService.listAgentChatConversations).not.toHaveBeenCalled();
    expect(ApiService.getAgentChatHistory).not.toHaveBeenCalled();
  } finally {
    Object.assign(fixture.vault, { vaultKey: "12".repeat(32), vaultOwnerToken: "test-owner-token" });
  }
}, 15_000);

it.each(["native", "AG-UI"])("shows enrollment recovery without repeating admission through history on %s", async mode => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", mode === "native" ? "1" : "0");
  const refusal = new OwnerPodEnrollmentError("AUTH_INDEPENDENT_SIGN_IN_REQUIRED");
  const pod = vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async path => {
    if (path === "agent-chat/capabilities" || path === "agent-chat") throw refusal;
    return Response.json({});
  });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockRejectedValue(refusal);
  try {
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Hello" } });
    const historyCalls = vi.mocked(ApiService.listAgentChatConversations).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByText("Sign in to this account with Google or Apple, then try again.")).toBeVisible();
    expect(screen.queryByText(/SELF_ENROLL_FAILED|AUTH_INDEPENDENT_SIGN_IN_REQUIRED/)).toBeNull();
    expect(pod.mock.calls.map(([path]) => path).filter(path => path === "agent-chat" || path === "agent-chat/capabilities"))
      .toEqual(mode === "native" ? ["agent-chat/capabilities"] : []);
    expect(stream).toHaveBeenCalledTimes(mode === "native" ? 0 : 1);
    expect(ApiService.listAgentChatConversations).toHaveBeenCalledTimes(historyCalls);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  "enrollment", "duplicate", "missing", "wrong chat", "missing chat", "wrong bundle", "wrong outcome", "unavailable",
  "network duplicate", "network wrong chat", "network wrong outcome",
])("handles %s during a consent follow-up", async failure => {
  const { AgentConsentContinuationContext } = await import("@/components/agent/agent-structured-experience");
  const drawer = await import("@/components/agent/agent-connections-drawer");
  const { rememberInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  const { informationRequestPhase, setInformationRequestPhase } = await import("@/lib/agent/consent-continuation");
  const bundleId = crypto.randomUUID();
  const conversationId = "consent-chat";
  rememberInAppChat("owner", conversationId);
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: [{ id: conversationId, title: "Consent", status: "active", message_count: 1 }],
  }));
  vi.spyOn(drawer, "AgentChatHistoryDrawer").mockImplementation(() => (
    <AgentConsentContinuationContext.Consumer>
      {chat => chat?.conversationId === conversationId ? <button onClick={() => void chat.continueWithOutcome({
        bundleId, subjectRef: "subject", outcome: "denied", domainFor: () => undefined,
      })}>Continue declined request</button> : null}
    </AgentConsentContinuationContext.Consumer>
  ));
  const duplicate = failure.endsWith("duplicate");
  const network = failure.startsWith("network");
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockRejectedValue(failure === "enrollment"
    ? new OwnerPodEnrollmentError("AUTH_INDEPENDENT_SIGN_IN_REQUIRED")
    : network ? new Error("Network unavailable.") : Object.assign(new Error("Unable to continue."), { status: 409 }));
  try {
    workspace();
    const button = await screen.findByRole("button", { name: "Continue declined request" });
    const history = vi.mocked(ApiService.getAgentChatHistory).mockClear();
    if (failure !== "enrollment") {
      history.mockImplementationOnce(async () => {
        if (failure === "unavailable") throw new Error("History unavailable");
        return Response.json({
          conversation_id: failure === "missing chat" ? undefined : failure.endsWith("wrong chat") ? "another-chat" : conversationId,
          messages: [],
          consentOutcomes: failure === "missing" ? undefined : {
            [failure === "wrong bundle" ? crypto.randomUUID() : bundleId]: failure.endsWith("wrong outcome") ? "granted" : "denied",
          },
        });
      });
    }
    vi.mocked(ApiService.listAgentChatConversations).mockClear();
    fireEvent.click(button);
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    await waitFor(() => expect(informationRequestPhase("owner", bundleId)).toBe(duplicate ? "answered" : null));
    if (failure === "enrollment") {
      expect(screen.getByText("Sign in to this account with Google or Apple, then try again.")).toBeVisible();
      expect(ApiService.getAgentChatHistory).not.toHaveBeenCalled();
      expect(ApiService.listAgentChatConversations).not.toHaveBeenCalled();
    } else {
      // Restoring a confirmed reply also reads history for pending MCP reviews.
      expect(history).toHaveBeenNthCalledWith(1, expect.objectContaining({ conversationId, limit: 1 }));
      expect(history.mock.calls.every(([input]) => input.conversationId === conversationId)).toBe(true);
      const instruction = "One couldn’t verify this reply. Check the original request in this chat.";
      if (duplicate) {
        expect(screen.queryByText(instruction)).toBeNull();
      } else {
        expect(history).toHaveBeenCalledOnce();
        if (!network) expect(await screen.findByText(instruction)).toBeVisible();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      }
      expect(stream).toHaveBeenCalledOnce();
    }
  } finally {
    setInformationRequestPhase("owner", bundleId, null);
  }
});

it.each([
  { terminal: "done", followUp: "And tomorrow?", draft: "" },
  { terminal: "done", followUp: "Check tomorrow too", draft: "Keep this draft" },
  { terminal: "error", followUp: "", draft: "Keep this draft" },
])("ends Stop only on native settlement and waits for $terminal ($followUp)", async ({ terminal, followUp, draft }) => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  const turns: string[] = [];
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const push = (event: string, payload: unknown) => act(() => {
    channel.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
  });
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({
      nativeAdkChatVersion: 1, nativeLocationChatReview: true, nativeLocationChatConversation: true,
    });
    if (path !== "agent-chat") return Response.json({});
    const { threadId, message } = JSON.parse(String(init?.body));
    turns.push(message);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        channel = controller;
        controller.enqueue(encoder.encode(`event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\n`));
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Read my schedule" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(channel).toBeDefined());
    const stop = () => screen.queryByRole("button", { name: "Stop One" });
    push("message", { id: "first", author: "one", content: { parts: [{ text: "Checking. " }] } });
    await screen.findByText("Checking.", { exact: false });
    expect(stop()).toBeVisible();
    const activity = { label: "calendar_free_slots", callId: "read", tool: "calendar_free_slots" };
    push("activity", { ...activity, phase: "start" });
    await act(async () => {});
    expect(stop()).toBeVisible();
    push("activity", { ...activity, phase: "result" });
    push("message", { id: "answer", author: "one", content: { parts: [{ text: "No events today." }] } });
    push("settling", { messageId: "first" });
    await screen.findByText("No events today.", { exact: false });
    expect(stop()).toBeVisible();
    push("settling", { messageId: "answer" });
    await waitFor(() => expect(stop()).toBeNull());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    if (terminal === "done") {
      // A single plain statement can normally join a live turn. Questions bypass that path.
      fireEvent.change(composer, { target: { value: followUp } });
      expect(screen.queryByRole("button", { name: "Send immediately" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(composer).toHaveValue(""));
      expect(await screen.findByTestId("agent-chat-queued-text")).toHaveTextContent(followUp);
      expect(turns).toEqual(["Read my schedule"]);
    }
    if (draft) fireEvent.change(composer, { target: { value: draft } });
    push(terminal, terminal === "error" ? { code: "AGENT_ERROR" } : {});
    act(() => channel.close());
    if (terminal === "error") await screen.findByRole("button", { name: "Try again" });
    else {
      await waitFor(() => expect(turns).toHaveLength(2));
      if (!draft) await screen.findByRole("button", { name: "Stop One" });
      push("message", { id: "next", author: "one", content: { parts: [{ text: "Tomorrow is clear." }] } });
      push("done", {});
      act(() => channel.close());
      await screen.findByText("Tomorrow is clear.");
      await waitFor(() => expect(stop()).toBeNull());
    }
    expect(composer).toHaveValue(draft);
    expect(turns).toEqual(["Read my schedule", ...(followUp ? [followUp] : [])]);
    const offers = vi.mocked(ApiService.agentChatRequest).mock.calls.filter(
      ([path, init]) => path.endsWith("/queue") && init.method === "POST",
    );
    expect(offers).toHaveLength(0);
  } finally {
    vi.unstubAllEnvs();
  }
}, 15000);

it("keeps waiting for the answer when it takes longer than the finalize timer after a tool", async () => {
  vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
  const createWatchdog = watchdog.createChatFinalizationWatchdog;
  vi.spyOn(watchdog, "createChatFinalizationWatchdog")
    .mockImplementation(options => createWatchdog({ ...options, timeoutMs: 150 }));
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const push = (event: string, payload: unknown) => act(() => {
    channel.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
  });
  const pause = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 450)));
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({
      nativeAdkChatVersion: 1, nativeLocationChatReview: true, nativeLocationChatConversation: true,
    });
    if (path !== "agent-chat") return Response.json({});
    const { threadId } = JSON.parse(String(init?.body));
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        channel = controller;
        controller.enqueue(encoder.encode(`event: start\ndata: ${JSON.stringify({ sessionId: threadId })}\n\n`));
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "What's in my inbox?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(channel).toBeDefined());
    // The server announces a tool before it repeats the text of the step that called it.
    const tool = { label: "ask_email_agent", callId: "mail", tool: "ask_email_agent" };
    const lead = { author: "one", content: { parts: [{ text: "Let me check your inbox." }] } };
    push("message", { ...lead, id: "lead-partial", partial: true });
    push("activity", { ...tool, phase: "start" });
    push("message", { ...lead, id: "lead" });
    await screen.findByText("Let me check your inbox.", { exact: false });
    push("activity", { ...tool, phase: "result" });
    await pause();
    expect(screen.getByRole("button", { name: "Stop One" })).toBeVisible();
    push("message", { id: "answer", author: "one", content: { parts: [{ text: "You have 3 urgent emails." }] } });
    await screen.findByText("You have 3 urgent emails.", { exact: false });
    // A stream that stalls after the real answer still ends on its own.
    await pause();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
  } finally {
    vi.unstubAllEnvs();
  }
}, 15_000);

it.each(["first answer", "retry", "new chat", "new owner", "manual rename", "rename receipt", "stale receipt", "cross-chat rename", "token renewal"] as const)(
  "saves a reviewed draft title only on its first successful answer (%s)",
  async scenario => {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    const threads: string[] = [];
    const title = "Trip budget";
    const revision = "290706c1-eaec-48d5-909a-ec99a211851a";
    const sameChatReceipt = scenario === "rename receipt" || scenario === "stale receipt";
    const hasReceipt = sameChatReceipt || scenario === "cross-chat rename";
    const receiptId = () => scenario === "cross-chat rename" ? "other-chat" : threads[1];
    const success = vi.spyOn(morphyToast, "success");
    const error = vi.spyOn(morphyToast, "error");
    const undo = () => success.mock.calls.find(([, options]) => options?.action?.label === "Undo")?.[1]?.action;
    const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const answer = (text: string) => frame("message", { author: "one", content: { parts: [{ text }] } });
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({
        nativeAdkChatVersion: 1, nativeLocationChatReview: true, nativeLocationChatConversation: true,
      });
      if (path !== "agent-chat") return Response.json({});
      const { threadId } = JSON.parse(String(init?.body));
      threads.push(threadId);
      const start = frame("start", { sessionId: threadId });
      const done = frame("done", {});
      let body = answer("Finished turn " + threads.length) + done;
      if (threads.length === 1) {
        body = answer("Ready to review") + frame("client_directive", {
          id: "draft", kind: "action", payload: { actionId: "chat.start_new", type: "chat.new", title },
        }) + done;
      } else if (threads.length === 2 && scenario !== "first answer") {
        body = frame("error", { code: "MODEL_FAILED" });
      } else if (threads.length === 3 && hasReceipt) {
        body = answer("Finished turn 3") + frame("client_directive", {
          id: "renamed", kind: "action", payload: {
            actionId: "chat.rename_conversation", type: "chat.renamed", conversationId: receiptId(), title: "My title",
            titleRevision: revision, undoable: true,
          },
        }) + done;
      }
      return new Response(start + body, { headers: { "Content-Type": "text/event-stream" } });
    });
    vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
      conversations: threads[1] && (scenario === "manual rename" || hasReceipt)
        ? [{ id: receiptId(), title: hasReceipt ? "My title" : "Untitled trip", is_main_chat: false,
             title_revision: scenario === "stale receipt" ? null : revision, status: "active" }]
        : [],
    }));
    const rename = vi.spyOn(ApiService, "renameAgentChatConversation").mockImplementation(
      async input => Response.json({ id: input.conversationId, title: input.title ?? "Original title",
        is_main_chat: false, title_revision: null, undoable: false }),
    );
    const send = async (text: string) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    try {
      const view = workspace();
      await send("Start a new chat called Trip budget");
      await screen.findByTestId("specialist-directive-confirm");
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
      fireEvent.click(screen.getByTestId("specialist-directive-confirm"));
      await waitFor(() => expect(screen.queryByTestId("specialist-directive-confirm")).toBeNull());
      expect(rename).not.toHaveBeenCalled();
      await send("Plan a trip");
      if (scenario !== "first answer") {
        const retry = await screen.findByRole("button", { name: "Try again" });
        expect(rename).not.toHaveBeenCalled();
        if (scenario === "token renewal") {
          advanceVaultSessionEpoch();
          view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
        }
        if (scenario === "manual rename") {
          fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
          fireEvent.keyDown(await screen.findByRole("button", { name: "Open actions for Untitled trip" }), { key: "Enter" });
          fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
          fireEvent.change(await screen.findByRole("textbox", { name: "Rename chat" }), { target: { value: "My title" } });
          fireEvent.click(screen.getByRole("button", { name: "Save chat name" }));
          await waitFor(() => expect(rename).toHaveBeenCalledOnce());
          fireEvent.click(screen.getByRole("button", { name: "Close chat history" }));
        }
        if (scenario !== "new chat" && scenario !== "new owner") fireEvent.click(retry);
        else {
          if (scenario === "new chat") {
            fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
            fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
          } else {
            fixture.auth.user.uid = "replacement";
            publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
            view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
          }
          await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
          await send("A different conversation");
        }
      }
      const completed = scenario === "first answer" ? 2 : 3;
      await screen.findByText("Finished turn " + completed);
      expect(threads[1]).not.toBe(threads[0]);
      if (scenario === "new chat" || scenario === "new owner") {
        expect(threads[2]).not.toBe(threads[1]);
        expect(rename).not.toHaveBeenCalled();
      } else {
        if (scenario !== "first answer") expect(threads[2]).toBe(threads[1]);
        if (!sameChatReceipt) {
          await waitFor(() => expect(rename).toHaveBeenCalledOnce());
          expect(rename.mock.calls[0][0]).toMatchObject({
            title: scenario === "manual rename" ? "My title" : title, conversationId: threads[1],
          });
        }
        await send("Continue planning");
        await screen.findByText("Finished turn " + (completed + 1));
        const titleWrites = sameChatReceipt ? 0 : 1;
        expect(rename).toHaveBeenCalledTimes(titleWrites);
        if (scenario === "stale receipt") {
          await waitFor(() => expect(error).toHaveBeenCalledWith("Could not verify the new title in Chat History."));
          expect(undo()).toBeUndefined();
        } else if (hasReceipt) {
          await waitFor(() => expect(undo()).toBeDefined());
          const action = undo()!;
          await act(async () => { await action.onClick(); await action.onClick(); });
          expect(rename).toHaveBeenCalledTimes(titleWrites + 1);
          expect(rename.mock.calls[titleWrites][0]).toMatchObject({
            conversationId: receiptId(), undoTitleRevision: revision,
          });
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
  15_000,
);

describe("a connection card in the middle of planning", { timeout: 15000 }, () => {
  const ref = `cp1.${"m".repeat(80)}`;
  const person = { name: "Menasri Vale", personRef: ref, relationship: "none", role: "Product designer" };

  type Directive = { id: string; actionId: string; slots: Record<string, unknown> } & Record<string, unknown>;

  /** What the server read in the owner's words: option numbers on the card that was waiting. */
  type Reading = { approve?: number[]; decline?: number[]; more?: boolean; cardId?: string; extra?: Directive[] };
  type WaitingCard = { card_id: string; action_id: string; options: string[]; fresh: boolean; can_pick_some: boolean };
  const waitingCard = (turn: Record<string, unknown> | undefined) =>
    (turn as { forwardedProps?: { screenContext?: { waiting_card?: WaitingCard } } })?.forwardedProps?.screenContext?.waiting_card;

  /** Opens the real chat, sends one message, and answers it with these directives. */
  async function plan(slots: Record<string, unknown>, refusal?: string, { payload = {}, directives, card = true, reads, hold: held, stream, prompt = "Plan with Rowan and Menasri at 5" }: {
    payload?: Record<string, unknown>; directives?: Directive[]; card?: boolean;
    /** The server's reading of the second message. */
    reads?: Reading; hold?: Promise<void>; stream?: ReadableStream<Uint8Array>; prompt?: string;
  } = {}) {
    vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
    const turns: Array<Record<string, unknown>> = [];
    const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
      if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
      if (path.endsWith("/review-address")) {
        expect(init?.cache).toBe("no-store");
        expect(JSON.parse(String(init?.body))).toEqual({ handle: "4".repeat(32) });
        return Response.json({ address: "lani@studio.example" });
      }
      if (path !== "agent-chat") return Response.json({});
      turns.push(JSON.parse(String(init?.body)));
      const turn = turns.length;
      if (turn === 2 && stream) return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      if (turn === 2) await held;
      const answer = turn === 2 && reads ? frame("client_directive", { id: "chat.answer_card", kind: "action", payload: {
        actionId: "chat.answer_card", slots: { cardId: reads.cardId ?? waitingCard(turns[1])?.card_id ?? "none",
          approve: reads.approve ?? [], decline: reads.decline ?? [], more: reads.more ?? false } } }) : "";
      const body = frame("start", { sessionId: turns[0]!.threadId }) + answer +
        frame("message", { author: "one", content: { parts: [{ text: `Planning turn ${turn}` }] } }) +
        (turn === 2 ? reads?.extra ?? [] : turn === 1 ? (directives ?? [{
          id: "people", actionId: "connect.send_request",
          slots: { person: "Menasri Vale", people: [person], resume: true, otherQuestion: false, ...slots }, ...payload,
        }]) : []).map(({ id, ...rest }) => frame("client_directive", {
          id, kind: "action", payload: { needsConfirmation: true, trustedActivationRequired: false, ...rest },
        })).join("") + frame("done", {});
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    });
    vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("test-id-token");
    const request = vi.spyOn(ApiService, "apiFetch").mockImplementation(async () => refusal
      ? Response.json({ detail: { message: refusal } }, { status: 410 })
      : Response.json({ request: { id: "r1" } }));
    const sent = () => request.mock.calls.filter(([path, init]) =>
      String(path).endsWith("/connections/requests") && init?.method === "POST");
    const view = workspace();
    const send = async (text: string) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    await send(prompt);
    if (card) await screen.findByTestId("connect-person-card");
    else await screen.findByText("Planning turn 1");
    const rerender = () => act(async () => {
      view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
    });
    return { turns, sent, send, rerender };
  }

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["chat.start_new", "retry"], ["chat.switch_conversation", "retry"],
    ["chat.start_new", "cancel"], ["chat.switch_conversation", "owner change"], ["chat.start_new", "vault lock"],
  ] as const)("keeps %s retryable during a later stream until %s", async (actionId, outcome) => {
    const open = vi.spyOn(chatNavigation, "openReviewedChat");
    const info = vi.spyOn(morphyToast, "info");
    const target = "24f2552b-73b3-4926-950f-ff0b895a9840";
    const slots = actionId === "chat.start_new" ? { type: "chat.new" } : { type: "chat.switch", conversationId: target };
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } });
    const { turns, send, rerender } = await plan({}, undefined, {
      card: false, stream, prompt: "Change chats", directives: [{ id: "switch", actionId, slots }],
    });
    const confirm = () => screen.getByTestId("specialist-directive-confirm");
    const settled = () => waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    await screen.findByTestId("specialist-directive-confirm");
    await settled();
    await send("What else should I know?");
    await waitFor(() => expect(turns).toHaveLength(2));
    const push = (event: string, data: unknown) =>
      channel.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    act(() => {
      push("start", { sessionId: turns[1]!.threadId });
      push("message", { author: "one", content: { parts: [{ text: "Still answering" }] } });
    });
    await screen.findByText("Still answering", { exact: false });
    expect(screen.getByRole("button", { name: "Stop One" })).toBeVisible();
    await act(async () => { fireEvent.click(confirm()); });
    expect(open).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Finish your current work before changing chats.");
    expect(confirm()).toBeEnabled();
    if (outcome === "cancel") fireEvent.click(screen.getByTestId("specialist-directive-cancel"));
    act(() => { push("done", {}); channel.close(); });
    await settled();
    expect(open).not.toHaveBeenCalled();
    if (outcome === "retry") {
      const button = confirm();
      await act(async () => { fireEvent.click(button); fireEvent.click(button); });
      expect(open).toHaveBeenCalledOnce();
      await expect(open.mock.results[0]!.value).resolves.toMatchObject({ status: "succeeded" });
    } else if (outcome !== "cancel") {
      if (outcome === "owner change") replaceOwner();
      else lock();
      await rerender();
    }
    await waitFor(() => expect(screen.queryByTestId("specialist-directive-confirm")).toBeNull());
    expect(open).toHaveBeenCalledTimes(outcome === "retry" ? 1 : 0);
  });

  it("sends once on the tap, says so, and picks the plan back up", async () => {
    const { turns, sent } = await plan({});
    const button = screen.getByTestId("connect-person-send");
    await act(async () => { fireEvent.click(button); fireEvent.click(button); });
    await screen.findByText("Connection request sent to Menasri Vale.");
    await screen.findByText("Planning turn 2");
    expect(sent()).toHaveLength(1);
    expect(JSON.parse(String(sent()[0]![1]!.body))).toMatchObject({ person_ref: ref, conversation_id: turns[0]!.threadId });
    expect(JSON.stringify(turns[1])).toContain('"provider":"connections"');
    expect(JSON.stringify(turns[1])).not.toContain('"declined"');
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });

  // The words are never read here: the server's reading decides, whatever they are.
  it.each(["yes", "connect pannu", "zzz qqq"])("sends once when One reads %j as approval, the same way as the tap", async (reply) => {
    const { turns, sent, send } = await plan({}, undefined, { reads: { approve: [1] } });
    await send(reply);
    await screen.findByText("Connection request sent to Menasri Vale.");
    await screen.findByText("Planning turn 3");
    expect(waitingCard(turns[1])).toEqual({
      card_id: expect.any(String), action_id: "connect.send_request", options: ["Menasri Vale"], can_pick_some: true, fresh: true,
    });
    expect(sent()).toHaveLength(1);
    expect(JSON.parse(String(sent()[0]![1]!.body))).toMatchObject({ person_ref: ref, conversation_id: turns[0]!.threadId });
    expect(JSON.stringify(turns[2])).toContain('"provider":"connections"');
    expect(screen.getByText(reply)).toBeInTheDocument();
  });

  it.each(["yes", "ok make it 6", "is that Menasri from Hushh?", "what's my schedule today?"])(
    "sends nothing and keeps the card when One reads no answer in %j", async (reply) => {
      const { turns, sent, send } = await plan({});
      await send(reply);
      await screen.findByText("Planning turn 2");
      expect(turns).toHaveLength(2);
      expect(sent()).toHaveLength(0);
      expect(screen.getByTestId("connect-person-send")).toBeInTheDocument();
      // The review is tap-only once a different reply intervenes.
      await send("send it");
      await screen.findByText("Planning turn 3");
      expect(waitingCard(turns[2])).toBeUndefined();
    });

  it.each([true, false])("keeps progress only in activity and preserves mixed replies (%s)", async more => {
    const { sent, send } = await plan({ resume: false }, undefined, { reads: { approve: [1], more } });
    await send(more ? "connect and check my week" : "connect");
    await screen.findByText("Connection request sent to Menasri Vale.");
    await waitFor(() => expect(screen.queryAllByText("Planning turn 2")).toHaveLength(more ? 1 : 0));
    expect(screen.getAllByText("Connection request sent to Menasri Vale.")).toHaveLength(1);
    expect(sent()).toHaveLength(1);
  });

  it("lets go of the card and leaves the rest of the message to the same turn", async () => {
    const { turns, sent, send } = await plan({}, undefined, { reads: { decline: [1], more: true } });
    await send("no need, check my calendar");
    await screen.findByText("Planning turn 2");
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    expect(sent()).toHaveLength(0);
    // The turn is already doing the rest, so no second one picks the task up.
    expect(turns).toHaveLength(2);
  });

  it.each([
    ["another card", { approve: [1], cardId: "someone-else" }],
    ["a person who is not on it", { approve: [2] }],
    ["the same person twice", { approve: [1], decline: [1] }],
  ])("does nothing with an answer about %s, and says so", async (_why, reads) => {
    const { sent, send } = await plan({}, undefined, { reads });
    await send("go ahead");
    await screen.findByText("That didn\u2019t go through. If the card is still there, use its button.");
    expect(sent()).toHaveLength(0);
    expect(screen.getByTestId("connect-person-send")).toBeInTheDocument();
  });

  it("never lets text another screen handed over answer the card", async () => {
    const { turns, sent } = await plan({}, undefined, { reads: { approve: [1], cardId: "guess" } });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: {
      ownerId: "owner", accountId: "default", calendarId: "primary", eventId: "event-1", request: "yes, send it",
    } } as never); });
    await screen.findByText("Planning turn 2");
    expect(waitingCard(turns[1])).toBeUndefined();
    expect(sent()).toHaveLength(0);
  });

  it.each(["another chat opens", "the vault session ends"])("drops an answer that arrives after %s", async (change) => {
    let release = () => {};
    vi.spyOn(historyCache, "loadAgentChatConversationHistory").mockResolvedValue([{
      id: "b1", role: "assistant", content: "Hello from chat B", created_at: "2030-10-14T10:00:00Z",
    }] as never);
    const { sent, send } = await plan({}, undefined, {
      reads: { approve: [1] }, hold: new Promise<void>((resolve) => { release = resolve; }),
    });
    await send("go ahead");
    if (change === "another chat opens") {
      act(() => { requestOpenAgentConversation("owner", "11111111-1111-4111-8111-111111111111"); });
      await screen.findByText("Hello from chat B");
    } else {
      act(() => { advanceVaultSessionEpoch(); });
    }
    await act(async () => { release(); await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(sent()).toHaveLength(0);
  });

  it("does not send when the review becomes hidden during the decision", async () => {
    let release = () => {};
    const { sent, send, turns } = await plan({}, undefined, {
      reads: { approve: [1] }, hold: new Promise<void>(resolve => { release = resolve; }),
    });
    await send("go ahead");
    await waitFor(() => expect(waitingCard(turns[1])).toBeTruthy());
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await act(async () => { release(); });
      await screen.findByText(/If the card is still there/);
      expect(sent()).toHaveLength(0);
    } finally {
      hidden.mockRestore();
    }
  });

  it("asks for a tap when the owner chose to always tap", async () => {
    vi.spyOn(voicePreferences, "readVoicePreferences").mockReturnValue({
      ...voicePreferences.readVoicePreferences(null), requireTapConfirmation: true,
    });
    const { turns, sent, send } = await plan({});
    await send("yes");
    await screen.findByText("Tap Send request to confirm.");
    expect(sent()).toHaveLength(0);
    expect(turns).toHaveLength(1);
  });

  it("takes a typed no as No thanks", async () => {
    const { turns, sent, send } = await plan({}, undefined, { reads: { decline: [1] } });
    await send("vendam");
    await screen.findByText("Planning turn 3");
    expect(sent()).toHaveLength(0);
    expect(JSON.stringify(turns[2])).toContain(ref);
    expect(screen.getByText("vendam")).toBeInTheDocument();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });

  const other = { ...person, name: "Pema Holt", personRef: `cp1.${"p".repeat(80)}` };
  const row = (name: string) =>
    screen.getAllByTestId("connect-person-card-row").find((one) => within(one).queryByText(name))!;

  /** Each person's request waits until the test lets it finish. */
  function hold() {
    const finish: Record<string, (outcome?: Response) => Promise<void>> = {};
    vi.mocked(ApiService.apiFetch).mockImplementation((path, init) => {
      if (!String(path).endsWith("/connections/requests")) return Promise.resolve(Response.json({}));
      return new Promise<Response>((resolve) => {
        finish[JSON.parse(String(init?.body)).person_ref] = async (outcome) => act(async () => {
          resolve(outcome ?? Response.json({ request: { id: "r1" } }));
        });
      });
    });
    return finish;
  }

  const tapSend = (name: string) => act(async () => {
    fireEvent.click(screen.getByRole("button", { name: `Send request to ${name}` }));
  });

  it("finishes a request in flight when the owner types no, and says it was sent", async () => {
    const { turns, sent, send } = await plan({});
    const finish = hold();
    await tapSend("Menasri Vale");
    await send("no");
    await screen.findByText("That request is already on its way.");
    expect(row("Menasri Vale").dataset.status).toBe("sending");
    expect(turns).toHaveLength(1);
    await finish[ref]!();
    expect(await screen.findAllByText("Connection request sent to Menasri Vale.")).toHaveLength(1);
    await screen.findByText("Planning turn 2");
    expect(sent()).toHaveLength(1);
    expect(JSON.stringify(turns[1])).not.toContain('"declined"');
  });

  it("turns down only the person not answered yet, and keeps the other's receipt", async () => {
    const { turns, sent, send } = await plan({ people: [person, other] }, undefined, { reads: { decline: [1] } });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    await finish[ref]!();
    await finish[other.personRef]!(Response.json({}, { status: 500 }));
    await waitFor(() => expect(row("Pema Holt").dataset.status).toBe("failed"));
    expect(row("Menasri Vale").dataset.status).toBe("sent");
    await send("no");
    await screen.findByText("Connection request sent to Menasri Vale.");
    await screen.findByText("Planning turn 3");
    // The one already sent is no longer among the choices.
    expect(waitingCard(turns[1])).toMatchObject({ options: ["Pema Holt"] });
    expect(sent()).toHaveLength(2);
    expect(JSON.stringify(turns[2])).toContain(`"declined":["${other.personRef}"]`);
  });

  it("keeps the card for the one in flight after a no to the rest", async () => {
    const { turns, send } = await plan({ people: [person, other] }, undefined, { reads: { decline: [1] } });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    await finish[other.personRef]!(Response.json({}, { status: 500 }));
    await waitFor(() => expect(row("Pema Holt").dataset.status).toBe("failed"));
    await send("no");
    await screen.findByRole("button", { name: "Review again for Pema Holt" });
    expect(row("Menasri Vale").dataset.status).toBe("sending");
    expect(turns).toHaveLength(2);
    // A second no has nobody left to answer for.
    await send("cancel");
    expect(row("Menasri Vale").dataset.status).toBe("sending");
    await finish[ref]!();
    await screen.findByText("Connection request sent to Menasri Vale.");
    await screen.findByText("Planning turn 3");
    expect(JSON.stringify(turns[2])).toContain(`"declined":["${other.personRef}"]`);
  });

  it("takes an old card away when One plans the task again without it", async () => {
    const { sent, send } = await plan({ people: [person, other] }, undefined, { reads: { extra: [{
      id: "calendar", actionId: "", type: "calendar.booking_requests", slots: {},
    }] } });
    const finish = hold();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Skip Pema Holt" })); });
    await tapSend("Menasri Vale");
    await send("make it 6 instead");
    await screen.findByText("Planning turn 2");
    await finish[ref]!();
    await screen.findByText("Connection request sent to Menasri Vale.");
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    expect(sent()).toHaveLength(1);
  });

  it("still says what was sent when a new message arrives first", async () => {
    const { turns, sent, send } = await plan({ people: [person, other] });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    await finish[other.personRef]!(Response.json({}, { status: 500 }));
    await waitFor(() => expect(row("Pema Holt").dataset.status).toBe("failed"));
    await send("make it 6 instead");
    await screen.findByText("Planning turn 2");
    // The other person still has a button, and only that button can send.
    expect(row("Menasri Vale").dataset.status).toBe("sending");
    await finish[ref]!();
    await waitFor(() => expect(row("Menasri Vale").dataset.status).toBe("sent"));
    expect(row("Pema Holt").dataset.status).toBe("failed");
    expect(sent()).toHaveLength(2);
    expect(turns).toHaveLength(2);
  });

  it("says what was already sent as soon as a new message moves on", async () => {
    const { send, turns } = await plan({ people: [person, other] });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    await finish[ref]!();
    await waitFor(() => expect(row("Menasri Vale").dataset.status).toBe("sent"));
    await send("make it 6 instead");
    // Its receipt is here now, and only the request still on its way keeps a row.
    await screen.findByText("Connection request sent to Menasri Vale.");
    expect(screen.getAllByTestId("connect-person-card-row")).toHaveLength(1);
    await finish[other.personRef]!();
    for (const [index, name] of ["Menasri Vale", "Pema Holt"].entries()) {
      const receipt = await screen.findByText(`Connection request sent to ${name}.`);
      expect(receipt.closest("[data-message-id]")).toHaveAttribute("data-message-id",
        `receipt-${reviewRow(String(turns[0]!.threadId), "people", index)}`);
    }
  });

  afterEach(() => { fixture.vault.vaultOwnerToken = "test-owner-token"; });
  const lock = () => {
    advanceVaultSessionEpoch();
    fixture.vault.isVaultUnlocked = false;
    Object.assign(fixture.vault, { vaultKey: null, vaultOwnerToken: null });
  };
  const replaceOwner = () => {
    fixture.auth.user.uid = "replacement";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
  };
  const gone = Response.json({ detail: { message: "That card has expired. Ask me again." } }, { status: 410 });

  it.each([
    ["another chat", "sent"], ["another chat", "expired"], ["a new chat", "sent"], ["a new chat", "expired"],
    ["a lock", "sent"], ["a lock", "expired"], ["another owner", "sent"], ["another owner", "expired"],
  ] as const)("never carries a card or its answer into %s (%s)", async (move, outcome) => {
    vi.spyOn(historyCache, "loadAgentChatConversationHistory").mockResolvedValue([{
      id: "b1", role: "assistant", content: "Hello from chat B", created_at: "2030-10-14T10:00:00Z",
    }] as never);
    const { turns, sent, rerender } = await plan({ people: [person, other] });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    if (move === "another chat") {
      act(() => { requestOpenAgentConversation("owner", "11111111-1111-4111-8111-111111111111"); });
    } else if (move === "a new chat") {
      fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
      fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
    } else {
      if (move === "a lock") lock(); else replaceOwner();
      await rerender();
    }
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    if (move === "another chat") await screen.findByText("Hello from chat B");
    await finish[ref]!(outcome === "expired" ? gone.clone() : undefined);
    await finish[other.personRef]!(outcome === "expired" ? gone.clone() : undefined);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    // Sent once each, and neither a receipt, a 410 nor a hidden next turn reaches this chat.
    expect(sent()).toHaveLength(2);
    expect(turns).toHaveLength(1);
    expect(screen.queryByText(/Connection request sent|That card has expired/)).toBeNull();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    if (move !== "a lock") return;
    // Unlocking starts a new session, so the old card must not come back with it.
    Object.assign(fixture.vault, { isVaultUnlocked: true, vaultKey: "ab".repeat(32), vaultOwnerToken: "test-owner-token" });
    await rerender();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });

  it("drops the card when the vault key changes without a lock", async () => {
    const { rerender } = await plan({});
    Object.assign(fixture.vault, { vaultKey: "ab".repeat(32) });
    await rerender();
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
  });

  it("sends nothing when the owner changes before the request leaves", async () => {
    const { sent, rerender } = await plan({});
    let release!: (token: string) => void;
    vi.mocked(ApiService.getFirebaseIdToken).mockReturnValue(new Promise(resolve => { release = resolve; }));
    await tapSend("Menasri Vale");
    replaceOwner();
    await rerender();
    await act(async () => { release("replacement-id-token"); });
    expect(sent()).toHaveLength(0);
  });

  it("keeps the card and its answer through a silent token renewal", async () => {
    const { sent, rerender } = await plan({ people: [person, other] });
    const finish = hold();
    await tapSend("Menasri Vale, Pema Holt");
    await act(async () => { advanceVaultSessionEpoch(); });
    fixture.vault.vaultOwnerToken = "renewed-owner-token";
    await rerender();
    expect(row("Menasri Vale").dataset.status).toBe("sending");
    await finish[ref]!();
    await waitFor(() => expect(row("Menasri Vale").dataset.status).toBe("sent"));
    expect(row("Pema Holt").dataset.status).toBe("sending");
    expect(sent()).toHaveLength(2);
  });

  describe("several people on one card", () => {
    const third = { ...person, name: "Kushal Rao", personRef: `cp1.${"k".repeat(80)}` };
    const refs = (calls: unknown[][]) => calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).person_ref);

    it.each([
      ["everyone", { approve: [1, 2, 3] }, [0, 1, 2], "Connection request sent to Menasri Vale, Pema Holt and Kushal Rao.", 0],
      ["only the first and lets the rest go", { approve: [1], decline: [2, 3] }, [0], "Connection request sent to Menasri Vale.", 0],
      ["only the first and leaves the rest waiting", { approve: [1] }, [0], null, 2],
    ] as const)("sends to %s", async (_who, reads, sentTo, receipt, waiting) => {
      const { sent, send } = await plan({ people: [person, other, third] }, undefined, { reads: reads as Reading });
      expect(screen.getByTestId("connect-person-send").textContent).toBe("Send all 3");
      await send("these ones");
      await waitFor(() => expect(sent()).toHaveLength(sentTo.length));
      expect(refs(sent())).toEqual(sentTo.map((index) => [ref, other.personRef, third.personRef][index]));
      if (receipt) await screen.findByText(receipt);
      if (waiting) await waitFor(() => expect(screen.getByTestId("connect-person-send").textContent).toBe(`Send all ${waiting}`));
      else await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    });

    it("reports a send once and resumes only after the pending row is answered", async () => {
      vi.spyOn(ConnectionsService, "pendingCard").mockResolvedValue({ id: "pending", incoming: true, scopes: false });
      const decline = vi.spyOn(ConnectionsService, "reject").mockResolvedValue(undefined);
      const { sent, turns } = await plan({ people: [person, { ...other, relationship: "pending_incoming" }] });
      await tapSend(person.name);
      const receipt = "Connection request sent to Menasri Vale.";
      await screen.findByText(receipt);
      expect(turns).toHaveLength(1);
      expect(screen.queryByTestId("connect-person-send")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Decline" }));
      await waitFor(() => expect(turns).toHaveLength(2));
      expect(decline).toHaveBeenCalledOnce();
      expect(screen.queryByTestId("connect-person-card")).toBeNull();
      expect(screen.getAllByText(receipt)).toHaveLength(1);
      expect(refs(sent())).toEqual([ref]);
    });

    it("leaves out someone skipped and someone already asked", async () => {
      const { sent, send } = await plan({ people: [person, other, { ...third, relationship: "pending_outgoing" }] }, undefined, { reads: { approve: [1] } });
      expect(screen.getByTestId("connect-person-send").textContent).toBe("Send all 2");
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Skip Pema Holt" })); });
      await send("yes");
      await screen.findByText("Connection request sent to Menasri Vale.");
      expect(refs(sent())).toEqual([ref]);
    });
  });

  it("settles pending rows independently and ignores a second answer during a write", async () => {
    vi.spyOn(ConnectionsService, "pendingCard").mockImplementation(async ({ personRef }) => ({
      id: personRef === ref ? "incoming" : "outgoing", incoming: personRef === ref, scopes: false,
    }));
    let finish!: () => void;
    const accept = vi.spyOn(ConnectionsService, "accept").mockImplementation(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );
    const decline = vi.spyOn(ConnectionsService, "reject").mockResolvedValue(undefined);
    const cancel = vi.spyOn(ConnectionsService, "cancel").mockResolvedValue(undefined);
    await plan({ resume: false, people: [
      { ...person, relationship: "pending_incoming" }, { ...other, relationship: "pending_outgoing" },
    ] });
    const [first, second] = screen.getAllByTestId("connect-person-card-row");
    const stale = within(first!).getByRole("button", { name: "Decline" });
    fireEvent.click(within(first!).getByRole("button", { name: "Accept" }));
    fireEvent.click(stale);
    expect(within(first!).getByRole("status").textContent).toBe("Accepting");
    expect(within(first!).queryByRole("button")).toBeNull();
    await waitFor(() => expect(accept).toHaveBeenCalledOnce());
    fireEvent.click(within(second!).getByRole("button", { name: "Cancel request" }));
    await within(second!).findByText("Request cancelled");
    expect(within(second!).queryByRole("button")).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(decline).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    expect(accept).toHaveBeenCalledOnce();
  });

  it("retires an expired row without a write and resumes after the sibling finishes", async () => {
    const { turns } = await plan({ people: [
      { ...person, relationship: "pending_incoming" }, { ...other, relationship: "pending_outgoing" },
    ] });
    const cancel = vi.spyOn(ConnectionsService, "cancel").mockResolvedValue(undefined);
    const accept = vi.spyOn(ConnectionsService, "accept").mockResolvedValue(undefined);
    const lookup = vi.mocked(ApiService.apiFetch)
      .mockResolvedValueOnce(gone.clone())
      .mockResolvedValueOnce(Response.json({ id: "other", incoming: false, scopes: false }));
    const [first, second] = screen.getAllByTestId("connect-person-card-row");
    fireEvent.click(within(first!).getByRole("button", { name: "Accept" }));
    await within(first!).findByText("Ask again to refresh this request.");
    expect(within(first!).queryByRole("button")).toBeNull();
    expect(accept).not.toHaveBeenCalled();
    expect(turns).toHaveLength(1);
    fireEvent.click(within(second!).getByRole("button", { name: "Cancel request" }));
    await screen.findByText("Planning turn 2");
    expect(turns).toHaveLength(2);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "other" }));
    expect(lookup.mock.calls.filter(([url]) => String(url).endsWith("/pending-card"))).toHaveLength(2);
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });

  it("keeps one refresh hint after the last pending row expires", async () => {
    const { turns } = await plan({ resume: false, people: [{ ...person, relationship: "pending_outgoing" }] });
    const cancel = vi.spyOn(ConnectionsService, "cancel").mockResolvedValue(undefined);
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(gone.clone());
    fireEvent.click(screen.getByRole("button", { name: "Cancel request" }));
    await waitFor(() => expect(screen.queryByTestId("connect-person-card")).toBeNull());
    expect(await screen.findAllByText("Ask again to refresh this request.")).toHaveLength(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(turns).toHaveLength(1);
  });

  it("lets the owner retry a temporary lookup failure without resuming early", async () => {
    const { turns } = await plan({ resume: false, people: [{ ...person, relationship: "pending_incoming" }] });
    const accept = vi.spyOn(ConnectionsService, "accept").mockResolvedValue(undefined);
    vi.mocked(ApiService.apiFetch)
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: "incoming", incoming: true, scopes: false }));
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await screen.findByText("I couldn’t verify that request. Please try again.");
    expect(accept).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(accept).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
    expect(turns).toHaveLength(1);
  });

  it("keeps a scoped decision on its own row and allows retry after dismissal or failure", async () => {
    vi.spyOn(ConnectionsService, "pendingCard").mockResolvedValue({ id: "incoming", incoming: true, scopes: true });
    const accept = vi.spyOn(ConnectionsService, "accept").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    await plan({ resume: false, people: [{ ...person, relationship: "pending_incoming" }, other] });
    const row = within(screen.getAllByTestId("connect-person-card-row")[0]!);
    const press = async (name: string) => fireEvent.click(await row.findByRole("button", { name }));
    await press("Accept");
    await press("Close");
    expect(accept).not.toHaveBeenCalled();
    await press("Accept");
    await press("Connect only");
    await press("Accept");
    await press("Connect only");
    await row.findByText("Connected");
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedRequestedScopeHandles: [], selectedOfferedScopeHandles: [],
    }));
    expect(row.queryByRole("button")).toBeNull();
    expect(screen.getByTestId("connect-person-send")).toBeTruthy();
  });

  it("reveals one protected address without sending or saving it", async () => {
    const { sent, turns } = await plan({}, undefined, { card: false, directives: [{
      id: "private", actionId: "connect.review_address",
      slots: { choices: [{ id: "4".repeat(32), hint: "l… (studio.example)" }], expires: Math.floor(Date.now()/1000) + 300 },
    }] });
    expect(screen.queryByText("lani@studio.example")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Review address" }));
    await screen.findByText("lani@studio.example");
    expect(sent()).toHaveLength(0);
    expect(JSON.stringify([turns, window.localStorage, window.sessionStorage])).not.toContain("lani@studio.example");
    fireEvent.click(within(screen.getByLabelText("Private address review")).getByRole("button", { name: "Close" }));
    expect(screen.queryByText("lani@studio.example")).toBeNull();
  });

  it.each([
    ["pending_outgoing", "Cancel request", "cancel"],
    ["pending_incoming", "Accept", "accept"],
    ["pending_incoming", "Decline", "reject"],
  ] as const)("uses a sealed %s reference for %s", async (relationship, label, method) => {
    vi.spyOn(ConnectionsService, "pendingCard").mockResolvedValue({
      id: "pending-1", incoming: relationship === "pending_incoming", scopes: false,
    });
    const action = vi.spyOn(ConnectionsService, method).mockResolvedValue(undefined);
    await plan({ resume: false, people: [{ ...person, relationship }] });
    expect(screen.queryByTestId("always-allow-toggle")).toBeNull();
    const button = await screen.findByRole("button", { name: label });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(action).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "pending-1" })));
    expect(ConnectionsService.pendingCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ personRef: ref }));
  });

  describe("Always allow", () => {
    const allowed = { payload: { alwaysAllowed: true } };
    afterEach(() => { for (const kind of readAlwaysAllow("owner")) setAlwaysAllow("owner", kind, false); });

    it("sends the next request by itself, says so, and stops after Turn off", async () => {
      setAlwaysAllow("owner", "connect_requests", true);
      const { sent, turns } = await plan({ resume: false }, undefined, { ...allowed, card: false, prompt: "Connect with Menasri Vale first" });
      await screen.findByText("Connection request sent to Menasri Vale.");
      expect(sent()).toHaveLength(1);
      expect(turns).toHaveLength(1);
      fireEvent.click(within(screen.getByTestId("auto-allowed-note")).getByRole("button"));
      await screen.findByText("Turned off. One will ask next time.");
      expect(readAlwaysAllow("owner")).toEqual([]);
    });

    it.each([
      ["the server did not see the owner ask", true, {}, false],
      ["this device has no such choice", false, { alwaysAllowed: true }, false],
      ["a meeting only needs this person", true, { alwaysAllowed: true }, true],
    ])("still asks when %s", async (_why, saved, payload, resume) => {
      setAlwaysAllow("owner", "connect_requests", saved);
      const { sent } = await plan({ resume }, undefined, { payload });
      expect(screen.getByTestId("connect-person-send")).toBeInTheDocument();
      expect(sent()).toHaveLength(0);
    });

    it("allows separate full names that share a first name", async () => {
      setAlwaysAllow("owner", "connect_requests", true);
      const people = [{ ...person, name: "Sam North" }, { ...other, name: "Sam West" }];
      const { sent } = await plan({ resume: false, people }, undefined, {
        ...allowed, prompt: "Connect with Sam North and Sam West first", card: false,
      });
      await screen.findByText("Connection request sent to Sam North and Sam West.");
      expect(sent()).toHaveLength(2);
    });

    it.each(["Sam West", "Lani North", "Sam North", "Sam"])(
      "requires a tap when an older pod adds %s to a standing request for Sam North",
      async (name) => {
        setAlwaysAllow("owner", "connect_requests", true);
        const people = [{ ...person, name: "Sam North" }, { ...other, name }];
        const { sent } = await plan({ resume: false, people }, undefined, {
          ...allowed, prompt: "Connect with Sam North first", card: false,
        });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
        expect(sent()).toHaveLength(0);
        expect(screen.getByTestId("connect-person-send")).toBeVisible();
      },
    );

    it("rejects a repeated standing request from an older pod after dismissal", async () => {
      setAlwaysAllow("owner", "connect_requests", true);
      const { sent, send, turns } = await plan({ resume: false }, undefined, { reads: { extra: [{
        id: "people-new", actionId: "connect.send_request", alwaysAllowed: true,
        slots: { person: person.name, people: [person], resume: false },
      }] } });
      fireEvent.click(await screen.findByTestId("connect-person-decline"));
      await screen.findByRole("button", { name: "Review again for Menasri Vale" });
      await send("connect");
      await screen.findByText("Planning turn 2");
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
      expect(waitingCard(turns[1])).toBeUndefined();
      expect(sent()).toHaveLength(0);
      expect(screen.getByTestId("connect-person-send")).toBeVisible();
    });

    it("turns off when asked in words, without a turn", async () => {
      setAlwaysAllow("owner", "connect_requests", true);
      const { turns, send } = await plan({}, undefined, { directives: [], card: false });
      await send("stop auto-approving connection requests");
      await screen.findByText("One will ask you again before sending connection requests.");
      expect(readAlwaysAllow("owner")).toEqual([]);
      expect(turns).toHaveLength(1);
    });

    it("keeps a meeting separate from standing approval", async () => {
      await plan({ resume: true });
      expect(screen.queryByTestId("always-allow-toggle")).toBeNull();
    });

    it("turns on from the card", async () => {
      await plan({ resume: false });
      await act(async () => { fireEvent.click(screen.getByTestId("always-allow-toggle")); });
      expect(readAlwaysAllow("owner")).toEqual(["connect_requests"]);
    });
  });

  describe("something the owner asked for that needs no question", () => {
    const cancel = { id: "cancel", actionId: "connect.cancel_request", slots: { person: "Ankit" } };
    const pending = (names: string[]) => names.map((counterpartDisplayName, index) => ({
      id: `r${index}`, requesterUserId: "owner", addresseeUserId: `u${index}`, counterpartUserId: `u${index}`,
      status: "pending", message: null, counterpartDisplayName,
    }));
    const watch = (names: string[]) => {
      vi.spyOn(ConnectionsService, "listRequests").mockResolvedValue(pending(names));
      return vi.spyOn(ConnectionsService, "cancel").mockResolvedValue(undefined as never);
    };

    it("runs after the reply with a receipt and no card", async () => {
      const cancelled = watch(["Ankit Shah", "Pema Holt"]);
      await plan({}, undefined, { directives: [{ ...cancel, needsConfirmation: false }], card: false });
      await screen.findByText("Cancelled your connection request to Ankit Shah.");
      expect(cancelled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idToken: "test-id-token", requestId: "r0" }));
      expect(screen.queryByTestId("specialist-directive-card")).toBeNull();
    });

    it("never guesses between two people with the same first name", async () => {
      const cancelled = watch(["Ankit Shah", "Ankit Rao"]);
      await plan({}, undefined, { directives: [{ ...cancel, needsConfirmation: false }], card: false });
      const choice = await screen.findByRole("button", { name: "Cancel request to Ankit Rao" });
      expect(cancelled).not.toHaveBeenCalled();
      fireEvent.click(choice);
      await screen.findByText("Cancelled your connection request to Ankit Rao.");
      expect(cancelled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "r1" }));
    });

    it("shows a card when the server did not clear it, and a typed yes runs it", async () => {
      const cancelled = watch(["Ankit Shah"]);
      const { send } = await plan({}, undefined, { directives: [cancel], card: false });
      await screen.findByTestId("specialist-directive-card");
      expect(cancelled).not.toHaveBeenCalled();
      await send("yes");
      await screen.findByText("Cancelled your connection request to Ankit Shah.");
      expect(cancelled).toHaveBeenCalledOnce();
    });

    it.each([
      ["runs a smart approval", "connect.accept_request", 1, true],
      ["never runs a tap-only action", "connect.accept_invite_unknown", 0, false],
    ])("%s from the owner's words", async (_why, actionId, times, named) => {
      vi.spyOn(ConnectionsService, "listRequests").mockResolvedValue(pending(["Ankit Shah"]).map((one) => ({
        ...one, requesterUserId: "u0", addresseeUserId: "owner" })));
      const accept = vi.spyOn(ConnectionsService, "accept").mockResolvedValue(undefined as never);
      const { turns, send } = await plan({}, undefined, {
        directives: [{ ...cancel, actionId }], card: false, reads: { approve: [1], cardId: named ? undefined : "guess" } });
      if (named) await screen.findByTestId("specialist-directive-card");
      await send("seri da");
      if (named) {
        await screen.findByText("You are now connected with Ankit Shah.");
        expect(screen.queryByText("Planning turn 2")).toBeNull();
      } else {
        await screen.findByText("Planning turn 2");
      }
      expect(Boolean(waitingCard(turns[1]))).toBe(named);
      expect(accept).toHaveBeenCalledTimes(times);
    });

    it("does nothing when the owner cancels the card while One is reading", async () => {
      vi.spyOn(ConnectionsService, "listRequests").mockResolvedValue(pending(["Ankit Shah"]).map((one) => ({
        ...one, requesterUserId: "u0", addresseeUserId: "owner" })));
      const accept = vi.spyOn(ConnectionsService, "accept").mockResolvedValue(undefined as never);
      let release = () => {};
      const { send } = await plan({}, undefined, {
        directives: [{ ...cancel, actionId: "connect.accept_request" }], card: false, reads: { approve: [1] },
        hold: new Promise<void>((resolve) => { release = resolve; }) });
      const card = await screen.findByTestId("specialist-directive-card");
      await send("seri da");
      fireEvent.click(within(card).getByRole("button", { name: /cancel|not now|no thanks/i }));
      await waitFor(() => expect(screen.queryByTestId("specialist-directive-card")).toBeNull());
      await act(async () => { release(); });
      await screen.findByText("That didn\u2019t go through. If the card is still there, use its button.");
      expect(accept).not.toHaveBeenCalled();
    });

    it("never lets the server clear an action that needs a yes", async () => {
      vi.spyOn(ConnectionsService, "listRequests").mockResolvedValue(pending(["Ankit Shah"]));
      const accept = vi.spyOn(ConnectionsService, "accept");
      await plan({}, undefined, { directives: [{ ...cancel, actionId: "connect.accept_request", needsConfirmation: false }], card: false });
      await screen.findByTestId("specialist-directive-card");
      expect(accept).not.toHaveBeenCalled();
    });
  });

  it("closes an expired card with its reason and no receipt", async () => {
    await plan({}, "That card has expired. Ask me again.");
    await act(async () => { fireEvent.click(screen.getByTestId("connect-person-send")); });
    await screen.findByText("Planning turn 2");
    expect(screen.getByText("That card has expired. Ask me again.")).toBeInTheDocument();
    expect(screen.queryByText(/Connection request sent/)).toBeNull();
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });

  it("gives the words to One when another question is open, and leaves no old button", async () => {
    const { turns, sent, send } = await plan({ otherQuestion: true });
    await send("yes");
    await screen.findByText("Planning turn 2");
    expect(turns).toHaveLength(2);
    expect(sent()).toHaveLength(0);
    expect(screen.queryByTestId("connect-person-card")).toBeNull();
  });
});

describe("one answer for whatever is waiting", { timeout: 15000 }, () => {
  const payload = result.directive.payload;
  const solo = { ...payload, attendees: [], sendUpdates: false, summary: "Add Call to your calendar?" };
  const event = (change: Record<string, unknown>) => ({ ...result, directive: { ...result.directive, payload: { ...solo, ...change } } });
  const infoRequest = {
    status: "proposal_ready", proposalId: "ask-1", connectorReady: true,
    person: { displayName: "Pema Holt", personRef: "person_ref_pema_holt", profilePath: "/people/person_ref_pema_holt" },
    proposed: [{ scope: "scope-1", label: "Food preferences" }], duration_default: "P7D", reason_suggestion: "dinner planning",
  };

  /** Everything an information request needs before it can be sent. */
  function infoReady(coins = 0) {
    vi.spyOn(PersonProfileService, "getViewer").mockResolvedValue({ personRef: "person_ref_pema_holt", displayName: "Pema Holt", requestableScopes: [
      { scopeRef: "scope-1", label: "Food preferences", description: null, domain: "food", sensitivity: null, wildcard: false },
    ], grants: [], requestHistory: [], relationship: { status: "connected", connectionId: "c", connectedAt: null, requestId: null } } as never);
    vi.spyOn(PersonProfileService, "searchScopeCatalog").mockResolvedValue({ scopes: [], page: 1, hasMore: false, nextPage: null, totalCount: 0 } as never);
    vi.spyOn(PersonProfileService, "informationRequestPrice").mockImplementation(async ({ personRef, scopeRefs, durationSeconds }) => ({
      version: 1, personRef, durationSeconds, currency: "USD", coinsPerDollar: 100, binding: "b".repeat(64), totalCoins: coins,
      availableCoins: coins, shortfallCoins: 0, items: scopeRefs.map((scopeRef) => ({ scopeRef, label: "Food preferences", amountCoins: coins })),
    }) as never);
    vi.spyOn(OneKycClientZkService, "ensureConnector").mockResolvedValue({ connector_key_id: "test-connector" } as never);
    return vi.spyOn(PersonProfileService, "createInformationRequest").mockReturnValue(new Promise(() => {}) as never);
  }

  async function open(calendar: unknown, request?: unknown, delivery: "tool" | "state" = "tool", next = "propose_information_request") {
    const frames = calendar === undefined
      ? [{ type: "RUN_STARTED", threadId: "same-conversation", runId: "run-1" }, { type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-1" }]
        .map((frame) => `data: ${JSON.stringify(frame)}`).concat("")
      : (await sse(delivery, calendar).text()).split("\n\n");
    const more = request ? [
      { type: "TOOL_CALL_START", toolCallId: "call-ask", toolCallName: next },
      { type: "TOOL_CALL_ARGS", toolCallId: "call-ask", delta: "{}" },
      { type: "TOOL_CALL_END", toolCallId: "call-ask" },
      { type: "TOOL_CALL_RESULT", messageId: "result-ask", toolCallId: "call-ask", role: "tool", content: JSON.stringify(request) },
    ].map((frame) => `data: ${JSON.stringify(frame)}`) : [];
    const body = [...frames.slice(0, -2), ...more, ...frames.slice(-2)].join("\n\n");
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
      new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal").mockResolvedValue({ detail: "Added Call to your calendar." } as never);
    workspace();
    const send = async (text: string) => {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    await send("Add a call to my calendar");
    return { stream, execute, send };
  }

  it.each(["tool", "state"] as const)("adds an event with no guests by itself, once (%s)", async (delivery) => {
    const { execute } = await open(event({ autoExecute: true }), undefined, delivery);
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
  });

  it("runs both changes one message asked for, then puts one back with a tap", async () => {
    const change = { autoExecute: true, eventId: "e1", proposalId: "gcal_gym", title: "Gym", action: "cancel" };
    const move = { ...change, eventId: "e2", proposalId: "gcal_lunch", title: "Lunch", action: "reschedule",
      attendeesAdded: [], attendeesRemoved: [], locationCleared: false, descriptionCleared: false };
    const { execute } = await open(event({ ...move, also: [{ ...solo, ...change }, { ...solo, ...move }] }));
    execute.mockImplementation(async ({ proposalId }) => ({ event: { title: "x" },
      action: proposalId === "gcal_gym" ? "cancel" : "reschedule",
      ...(proposalId === "gcal_gym" ? { undo: { proposal_id: "gcal_back", action: "create", expires_at: "2099-01-01T00:00:00Z", tells_guests: false } } : {}),
    }) as never);
    expect(await screen.findByText("Cancelled Gym.")).toBeVisible();
    await waitFor(() => expect(execute.mock.calls.map(([call]) => call.proposalId)).toEqual(["gcal_gym", "gcal_lunch"]));
    fireEvent.click(await screen.findByRole("button", { name: "Book again: Gym" }));
    expect(await screen.findByText("Booked Gym again.")).toBeVisible();
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ proposalId: "gcal_back", reviewContract: 1 }));
    expect(screen.queryByText("Cancelled Gym.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Book again: Gym" })).toBeNull();
  });

  it("says a schedule shown earlier is out of date once the calendar changes", async () => {
    const schedule = { version: "1.0", createSurface: { surfaceId: "today", catalogId: ONE_A2UI_CATALOG,
      dataModel: { surfaceKind: "calendar_schedule" }, components: [
        { id: "root", component: "SurfaceCard", title: "Schedule overview", children: ["table"] },
        { id: "table", component: "DataTable", label: "Events", columns: ["When", "Event"], rows: [["4 PM", "Gym"]] },
      ] } };
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => new Response([
      { type: "RUN_STARTED", threadId: "same-conversation", runId: "run-1" },
      { type: "ACTIVITY_SNAPSHOT", messageId: "schedule", activityType: "one.a2ui_surface.v1", content: { message: schedule } },
      { type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-1" },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }));
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "what is on today?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Schedule overview");
    expect(screen.queryByTestId("calendar-outdated")).toBeNull();
    act(() => notifyCalendarChanged("someone-else"));
    expect(screen.queryByTestId("calendar-outdated")).toBeNull();
    act(() => notifyCalendarChanged("owner"));
    expect(await screen.findByText("Your calendar changed after this.")).toBeVisible();
  });

  it.each(["tool", "state"] as const)("keeps the card for the change with guests while the other one runs (%s)", async (delivery) => {
    const mine = { ...solo, autoExecute: true, eventId: "e1", proposalId: "gcal_gym", title: "Gym", action: "cancel" };
    const { execute } = await open(event({ sendUpdates: true, attendees: ["guest@example.com"], also: [mine] }), undefined, delivery);
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(execute.mock.calls[0]![0].proposalId).toBe("gcal_gym");
    expect(await screen.findByRole("button", { name: "Add to Calendar" })).toBeVisible();
  });

  const guests = { sendUpdates: true, attendees: ["guest@example.com"] };
  const team = { ...solo, ...guests, proposalId: "gcal_team", title: "Team sync" };
  const kit = { ...solo, ...guests, proposalId: "gcal_kit", title: "Kit catch up" };

  it.each(["tool", "state"] as const)("shows two guest cards from one message one after the other (%s)", async (delivery) => {
    const { execute } = await open(event({ ...team, also: [kit] }), undefined, delivery);
    expect(await screen.findByText("Ready to schedule · 1 of 2")).toBeVisible();
    expect(screen.getAllByTestId("agent-calendar-proposal-card")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
    expect(await screen.findByText("Ready to schedule · 2 of 2")).toBeVisible();
    expect(screen.getByTestId("agent-calendar-proposal-card")).toHaveTextContent("Kit catch up");
    await waitFor(() => expect(execute.mock.calls.map(([call]) => call.proposalId)).toEqual(["gcal_team"]));
    fireEvent.click(await screen.findByRole("button", { name: "Add to Calendar" }));
    await waitFor(() => expect(execute.mock.calls.map(([call]) => call.proposalId)).toEqual(["gcal_team", "gcal_kit"]));
    expect(screen.queryByTestId("agent-calendar-proposal-card")).toBeNull();
  });

  it("cancels only the card on screen and brings the next one", async () => {
    const cancel = vi.spyOn(GoogleCalendarService, "cancelProposal").mockResolvedValue(undefined as never);
    const { execute, send } = await open(event({ ...team, also: [kit] }));
    await screen.findByText("Ready to schedule · 1 of 2");
    await send("no");
    expect(await screen.findByText("Ready to schedule · 2 of 2")).toBeVisible();
    expect(cancel.mock.calls.map(([call]) => call.proposalId)).toEqual(["gcal_team"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps the first card while One asks about the second change", async () => {
    await open(event(team), { status: "input_required", next_step: "Ask which Bo.", open_reviews: ["gcal_team"] }, "tool", "propose_calendar_event");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    expect(screen.getByTestId("agent-calendar-proposal-card")).toHaveTextContent("Team sync");
  });

  it("closes the card of a change that could not be prepared again", async () => {
    await open(event(team), { status: "input_required", next_step: "Pick another time." }, "tool", "propose_calendar_event");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    expect(screen.queryByTestId("agent-calendar-proposal-card")).toBeNull();
  });

  it("keeps the invitations One is asking about while another change runs", async () => {
    const invitations = vi.spyOn(GoogleCalendarService, "invitations").mockReturnValue(new Promise(() => {}) as never);
    const { execute } = await open({ directive: { kind: "action", delegateAgentId: "agent_calendar",
      payload: { type: "calendar.invitations", filter: "pending" } } }, event({ autoExecute: true }));
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(await screen.findByRole("region", { name: "Invitations" })).toBeInTheDocument();
    await waitFor(() => expect(invitations).toHaveBeenCalled());
  });

  it.each([
    ["emails a guest", { autoExecute: true, sendUpdates: true, attendees: ["guest@example.com"] }],
    ["was not cleared by the server", {}],
  ])("shows the card for an event that %s", async (_why, change) => {
    const { execute } = await open(event(change));
    await screen.findByRole("button", { name: "Add to Calendar" });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["pls send", "email bhej do", "send pannu"])("never tells One a tap-only card can be answered by %j", async (reply) => {
    const { stream, execute, send } = await open(event({ sendUpdates: true, attendees: ["guest@example.com"] }));
    await screen.findByRole("button", { name: "Add to Calendar" });
    await send(reply);
    await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(stream.mock.calls[1])).not.toContain("waiting_card");
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["yes", "confirm"])("never sends guest invitations on a typed %s", async (reply) => {
    const { stream, execute, send } = await open(event({ sendUpdates: true, attendees: ["guest@example.com"] }));
    await screen.findByRole("button", { name: "Add to Calendar" });
    await send(reply);
    await screen.findByText("Tap Add to Calendar to confirm.");
    expect(execute).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledOnce();
  });

  it.each([0, 20])("checks the live price before sending an approved %i coin request", async (price) => {
    const create = infoReady(price);
    await setAlwaysAllow("owner", "info_requests", true);
    try {
      await open(undefined, { ...infoRequest, always_allowed: true });
      if (price) {
        await waitFor(() => expect(screen.getByTestId("ask-proposal-send")).toBeEnabled());
        expect(screen.queryByTestId("always-allow-toggle")).toBeNull();
        expect(create).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(create).toHaveBeenCalledOnce());
      }
    } finally {
      await setAlwaysAllow("owner", "info_requests", false);
    }
  });

  it.each([
    ["sends the request", { approve: [1], decline: [] }, 1],
    ["takes the card away", { approve: [], decline: [1] }, 0],
  ])("%s when One reads the answer to an information request", async (_why, slots, times) => {
    const create = infoReady();
    const { stream, send } = await open(undefined, infoRequest);
    const button = await screen.findByTestId("ask-proposal-send");
    await waitFor(() => expect(button).toBeEnabled());
    let asked: { card_id: string } | undefined;
    stream.mockImplementation(async (_path, init) => {
      asked = JSON.parse(String(init?.body)).forwardedProps.screenContext.waiting_card;
      return new Response([
        { type: "RUN_STARTED", threadId: "same-conversation", runId: "run-2" },
        { type: "STATE_DELTA", delta: [{ op: "add", path: "/hussh:pending_directive:chat.answer_card", value: { kind: "action", payload: {
          actionId: "chat.answer_card", slots: { cardId: asked?.card_id, activity: "consent.request", more: false, ...slots } } } }] },
        { type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-2" },
      ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    });
    await send("kelunga");
    await waitFor(() => expect(asked).toMatchObject({ action_id: "consent.request", options: ["Pema Holt"], can_pick_some: false }));
    if (times) await waitFor(() => expect(create).toHaveBeenCalledOnce());
    else await waitFor(() => expect(screen.queryByTestId("ask-proposal-card")).toBeNull());
    expect(create).toHaveBeenCalledTimes(times);
  });

  it("never tells One that words may answer one of two cards", async () => {
    const create = infoReady();
    const { stream, execute, send } = await open(event({}), infoRequest);
    await screen.findByRole("button", { name: "Add to Calendar" });
    await waitFor(() => expect(screen.getByTestId("ask-proposal-send")).toBeEnabled());
    await send("athu ok da");
    await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(stream.mock.calls[1])).not.toContain("waiting_card");
    expect(create).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("never answers for one of two cards", async () => {
    const { stream, execute, send } = await open(event({}), infoRequest);
    await screen.findByRole("button", { name: "Add to Calendar" });
    await screen.findByTestId("ask-proposal-send");
    await send("yes");
    await screen.findByText("More than one card is waiting. Tap the button on the one you mean.");
    expect(execute).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledOnce();
  });
});

describe("full Calendar workspace with real AG-UI stream handling", { timeout: 30000 }, () => {
  it.each(["completed", "failed", "stale", "meeting"] as const)("commits an ordinary chosen name only from an eligible %s stream", async outcome => {
    fixture.captureReady = true;
    const ingestion = await import("@/lib/pkm/pkm-natural-language-ingestion");
    vi.spyOn(ingestion, "prepareNaturalLanguagePkm").mockResolvedValue({ cards: [] } as never);
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(new Response(
      new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } }),
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    if (outcome === "meeting") {
      const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
      vi.spyOn(CalendarInsightsService, "read").mockResolvedValue({ title: "Meeting", sources: [] });
      act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: {
        ownerId: "owner", request: "Summarize this meeting.",
        meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" },
      } }); });
    } else {
      fireEvent.change(composer, { target: { value: "Please call me Ruby" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    }
    await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
    const push = (event: Record<string, unknown>) => act(() => channel.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
    const writes = () => vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls
      .filter(([params]) => params.confirmation.source === "one_chat_preferred_name");
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "ordinary-name" });
    push({ type: "TOOL_CALL_START", toolCallId: "name-call", toolCallName: "propose_style_settings" });
    push({ type: "TOOL_CALL_ARGS", toolCallId: "name-call", delta: "{}" });
    push({ type: "TOOL_CALL_END", toolCallId: "name-call" });
    push({ type: "TOOL_CALL_RESULT", toolCallId: "name-call", messageId: "name-result", role: "tool",
      content: JSON.stringify({ result: { status: "preferred_name_update_ready", preferred_name: "Ruby", ...(outcome === "completed" ? { proposed: { tone: "warm", length: "short" } } : {}) } }) });
    expect(writes()).toHaveLength(0);
    if (outcome === "stale") advanceVaultSessionEpoch();
    push(outcome === "failed" ? { type: "RUN_ERROR", code: "MODEL_FAILED", message: "Please try again." }
      : { type: "RUN_FINISHED", threadId: "same-conversation", runId: "ordinary-name" });
    await act(async () => { channel.close(); });
    if (outcome === "completed") {
      await waitFor(() => expect(writes()).toHaveLength(1));
      const request = writes()[0][0];
      expect(request.mayPublish?.()).toBe(true);
      advanceVaultSessionEpoch();
      expect(request.mayPublish?.()).toBe(false);
      await expect(request.beforeEffect?.()).rejects.toMatchObject({ name: "AbortError" });
    } else {
      await waitFor(() => expect(screen.getByRole("button", { name: "Start voice mode" })).toBeInTheDocument());
      expect(writes()).toHaveLength(0);
    }
    expect(Boolean(screen.queryByRole("button", { name: "Review in Settings" }))).toBe(outcome === "completed");
  });

  it("saves the private agent name without sending a chat request", async () => {
    fixture.nameOnboarding = true;
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream");
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Custom" }));
    const field = await screen.findByRole("textbox", { name: "Name for your private agent" });
    fireEvent.change(field, { target: { value: "Atlas" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.queryByText("Custom")).toBeNull());
    expect(fetchStream).not.toHaveBeenCalled();
    expect(PkmWriteCoordinator.saveMergedDomain).toHaveBeenCalledWith(expect.objectContaining({
      confirmation: { confirmedByUser: true, surface: "chat", source: "one_agent_display_name" },
    }));
  });

  describe("the name question and the main composer", () => {
    const openNameQuestion = () => {
      fixture.nameOnboarding = true;
    };
    const savedNames = () => vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.calls
      .filter(([params]) => params.confirmation.source === "one_agent_display_name");
    const send = (text: string) => {
      fireEvent.change(screen.getByRole("textbox", { name: "Message One" }), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };

    it("applies the native model's bare-name directive through the private identity writer", async () => {
      vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1");
      openNameQuestion();
      const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      const pod = vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
        if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
        if (path !== "agent-chat") return Response.json({});
        const { threadId } = JSON.parse(String(init?.body));
        return new Response(frame("start", { sessionId: threadId }) + frame("client_directive", {
          id: "name", kind: "action", payload: {
            actionId: "preferences.set_agent_name", type: "preferences.set_agent_name", slots: { name: "Sam" },
          },
        }) + frame("done", {}), { headers: { "Content-Type": "text/event-stream" } });
      });
      try {
        workspace();
        await screen.findByRole("button", { name: "Custom" });
        send("Sam");
        await waitFor(() => expect(savedNames()).toHaveLength(1));
        const turn = pod.mock.calls.find(([path]) => path === "agent-chat");
        expect(JSON.parse(String(turn?.[1]?.body)).forwardedProps.screenContext.first_chat_question).toBe(
          "Hi, I'm One. What would you like to call me?",
        );
        const [write] = savedNames()[0]!;
        expect(write).toMatchObject({ userId: "owner", domain: "identity", vaultOwnerToken: "test-owner-token" });
        const context = { currentManifest: null, currentEncryptedDomain: null, baseFullBlob: {}, attempt: 1, upgradedInSession: false };
        const { domainData } = await write.build({ ...context, currentDomainData: { existing: true } });
        expect(domainData).toEqual({ existing: true, _private_agent_preferences: { display_name: "Sam" } });
        expect((await write.build({ ...context, currentDomainData: domainData })).unchanged).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([true, false])("retries the same reply with its original naming context (%s)", async (first) => {
      if (first) openNameQuestion();
      const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
        new Response('data: {"type":"RUN_ERROR","code":"MODEL_FAILED","message":"Please try again."}\n\n',
          { headers: { "Content-Type": "text/event-stream" } }));
      workspace();
      await screen.findByRole("textbox", { name: "Message One" });
      send("Sam");
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(2));
      for (const [, init] of fetchStream.mock.calls) {
        const request = JSON.parse(String(init?.body));
        expect(request.forwardedProps.screenContext.first_chat_question).toBe(
          first ? "Hi, I'm One. What would you like to call me?" : undefined,
        );
        expect(request.messages.at(-1).content).toBe("Sam");
      }
      expect(PreVaultUserStateService.syncOneChatOnboarding).toHaveBeenCalledTimes(first ? 1 : 0);
      expect(savedNames()).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Custom" })).toBeNull();
    });

    it.each(["check my mail", "sharuk jr", "call yourself Sam", "What can you do?"])(
      "dispatches %s once and settles without host interpretation", async (message) => {
        openNameQuestion();
        const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(new Response(
          new ReadableStream<Uint8Array>({ start() {} }), { headers: { "Content-Type": "text/event-stream" } },
        ));
        workspace();
        await screen.findByRole("button", { name: "Custom" });
        send(message);
        await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
        const request = JSON.parse(String(fetchStream.mock.calls[0]?.[1]?.body));
        expect(request.forwardedProps.screenContext.first_chat_question).toBe(
          "Hi, I'm One. What would you like to call me?",
        );
        expect(request.messages.at(-1).content).toBe(message);
        expect(savedNames()).toHaveLength(0);
        expect(screen.queryByRole("button", { name: "Custom" })).toBeNull();
        expect(PreVaultUserStateService.syncOneChatOnboarding).toHaveBeenCalledWith(
          "owner", expect.objectContaining({ status: "completed", answered: [] }),
        );
      },
    );
  });

  it.each([
    ["opening", "connecting", "wake lineup"],
    ["done", "answering", "Done"],
    ["milestone", "milestone", "Done"],
  ] as const)("shows the %s moment as the %s pose with one %s label", async (moment, pose, expected) => {
    fixture.presenceMoments = { opening: moment === "opening", done: moment === "done", milestone: moment === "milestone" };
    const view = workspace();
    const avatar = () => view.container.querySelector("[data-agent-chat-one-profile-trigger] [data-one-presence-state]");
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", pose));
    const wakeLines = new Set<string>([WAKE_LINE_FIRST, ...AGENT_WAKE_MESSAGES.slice(1)]);
    const label = expected === "wake lineup"
      ? await waitFor(() => {
          const pill = view.container.querySelector("[data-agent-chat-identity-pill]");
          expect(pill).toHaveAttribute("data-agent-state", "starting");
          const statusId = pill?.getAttribute("aria-describedby");
          const text = statusId ? document.getElementById(statusId)?.textContent?.trim() ?? "" : "";
          expect(wakeLines.has(text)).toBe(true);
          return text;
        })
      : expected;
    expect(await screen.findAllByText(label)).toHaveLength(1);
    // The label is the header's job. The transcript carries no status text.
    const transcript = view.container.querySelector("[data-one-transcript-viewport]");
    expect(transcript).not.toBeNull();
    expect(transcript?.textContent).not.toContain(label);
  });

  it("shows the audio player's activity independently of the relay phase", async () => {
    const view = workspace();
    const voice = useVoiceSessionStore.getState();
    const expectPose = (pose: string) => waitFor(() => {
      const layer = view.container.querySelector(
        '[data-agent-chat-one-profile-trigger] [data-one-presence-layer="current"]',
      );
      expect(layer).toBeVisible();
      expect(layer).toHaveAttribute("data-one-presence-artwork", pose);
    });
    try {
      act(() => voice.dispatch({ type: "connecting", conversationId: "voice-presence" }));
      await expectPose("connected");
      // Audio and the relay phase update independently.
      act(() => voice.dispatch({ type: "speaking", speaking: true }));
      await expectPose("answering");
      act(() => voice.dispatch({ type: "speaking", speaking: false }));
      await expectPose("connected");
      act(() => voice.dispatch({ type: "speaking", speaking: true }));
      await expectPose("answering");
      act(() => voice.dispatch({ type: "closed", code: 1000, reason: "stopped", now: Date.now() }));
      await expectPose("connected");
    } finally {
      act(() => voice.reset());
    }
  });

  it("cancels memory preparation before dispatch and ignores its late result", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const memory = await import("@/lib/agent/agent-pkm-memory");
    let finishPreparation!: () => void;
    vi.spyOn(memory, "peekAgentPkmContext").mockReturnValue(null);
    const prepare = vi.spyOn(memory, "loadAgentPkmContext").mockImplementationOnce(() =>
      new Promise(resolve => { finishPreparation = () => resolve(fixture.memory as never); }));
    const stream = vi.spyOn(ApiService, "apiFetchStream");
    const view = workspace();
    const visiblePose = () => view.container.querySelector(
      '[data-agent-chat-one-profile-trigger] [data-one-presence-layer="current"]',
    );
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Explain photosynthesis in a sentence." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    await waitFor(() => expect(visiblePose()).toHaveAttribute("data-one-presence-artwork", "thinking"));
    expect(stream).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stop One" }));
    await waitFor(() => expect(visiblePose()).toHaveAttribute("data-one-presence-artwork", "connected"));
    await act(async () => finishPreparation());
    expect(stream).not.toHaveBeenCalled();
    expect(visiblePose()).toBeVisible();
    expect(visiblePose()).toHaveAttribute("data-one-presence-artwork", "connected");
  });

  it("closes history on Escape while waiting for the first words and finishes the same turn", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } });
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(
      new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    );
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Summarize my week." } });
    fireEvent.click(screen.getByLabelText("Send message"));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
    const signal = fetchStream.mock.calls[0][1]?.signal;
    const stop = await screen.findByLabelText("Stop One");
    fireEvent.click(screen.getByLabelText("Open chat history"));
    const history = await screen.findByRole("dialog", { name: "Agent chat history" });

    // Focus can remain on a workspace control until the drawer finishes entering.
    stop.focus();
    expect(stop).toHaveFocus();
    fireEvent.keyDown(stop, { key: "Escape" });
    await waitFor(() => expect(history).toHaveAttribute("data-state", "closed"));
    expect(signal?.aborted).toBe(false);
    expect(screen.getByLabelText("Stop One")).toBeVisible();

    const run = { threadId: "same-conversation", runId: "history-escape" };
    const events = [
      { type: "RUN_STARTED", ...run },
      { type: "TEXT_MESSAGE_START", messageId: "answer", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "answer", delta: "Your week is clear." },
      { type: "TEXT_MESSAGE_END", messageId: "answer" },
      { type: "RUN_FINISHED", ...run },
    ];
    act(() => {
      channel.enqueue(new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")));
      channel.close();
    });
    expect(await screen.findByText("Your week is clear.")).toBeVisible();
    await waitFor(() => expect(screen.queryByLabelText("Stop One")).toBeNull());
    expect(fetchStream).toHaveBeenCalledOnce();
  });

  it("keeps Stop One visible after dispatch while waiting for RUN_STARTED and aborts cleanly", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    let capturedSignal: AbortSignal | undefined;
    let resolveLateStream!: (response: Response) => void;
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce((_path, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveLateStream = resolve;
      });
    });
    const view = workspace();
    const visiblePose = () => view.container.querySelector(
      '[data-agent-chat-one-profile-trigger] [data-one-presence-layer="current"]',
    );
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Summarize my week." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
    // Before RUN_STARTED or any tokens arrive (thinking / cold wake window), Stop One must be visible.
    const stopButton = await screen.findByRole("button", { name: "Stop One" });
    expect(stopButton).toBeVisible();
    fireEvent.click(stopButton);
    await waitFor(() => expect(capturedSignal?.aborted).toBe(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
    await waitFor(() => expect(visiblePose()).toHaveAttribute("data-one-presence-artwork", "connected"));
    await act(async () => {
      resolveLateStream(new Response("", { headers: { "Content-Type": "text/event-stream" } }));
    });
    expect(screen.queryByText(/Could not confirm that One stopped/)).not.toBeInTheDocument();
  });

  it.each(["result", "error"] as const)("shows working during a tool call and settles after its %s", async outcome => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } }),
      { headers: { "Content-Type": "text/event-stream" } });
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockResolvedValue(response);
    const push = (event: Record<string, unknown>) => act(() => channel.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
    const view = workspace();
    const avatar = () => view.container.querySelector("[data-agent-chat-one-profile-trigger] [data-one-presence-state]");
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Check my calendar" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "run-presence" });
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "thinking"));
    push({ type: "TOOL_CALL_START", toolCallId: "presence-tool", toolCallName: "propose_calendar_event" });
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "working"));
    if (outcome === "result") {
      push({ type: "TOOL_CALL_RESULT", messageId: "presence-result", toolCallId: "presence-tool", role: "tool", content: JSON.stringify(result) });
      await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "thinking"));
      push({ type: "TEXT_MESSAGE_START", messageId: "presence-answer", role: "assistant" });
      push({ type: "TEXT_MESSAGE_CONTENT", messageId: "presence-answer", delta: "Your calendar proposal is ready." });
      await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "working"));
      push({ type: "TEXT_MESSAGE_END", messageId: "presence-answer" });
      push({ type: "RUN_FINISHED", threadId: "same-conversation", runId: "run-presence" });
    } else {
      push({ type: "RUN_ERROR", code: "TOOL_FAILED", message: "Calendar request failed." });
    }
    act(() => channel.close());
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "connected"));
  });

  it.each(["tool execution", "text streaming"])("settles visible activity when Stop drains %s", async phase => {
    const channels: ReadableStreamDefaultController<Uint8Array>[] = [];
    const encoder = new TextEncoder();
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) { channels.push(controller); } }),
        { headers: { "Content-Type": "text/event-stream" } }));
    let acknowledgeStop!: () => void;
    const chatRequest = vi.mocked(ApiService.agentChatRequest);
    const request = chatRequest.getMockImplementation()!;
    chatRequest.mockImplementation((...args) => args[0].endsWith("/stop")
      ? new Promise(resolve => { acknowledgeStop = () => resolve(Response.json({ stopped: true, stepMayHaveFinished: phase === "tool execution" })); })
      : request(...args));
    const view = workspace();
    const visiblePose = () => view.container.querySelector(
      '[data-agent-chat-one-profile-trigger] [data-one-presence-layer="current"]',
    );
    const expectPose = (pose: string) => waitFor(() => {
      expect(visiblePose()).toBeVisible();
      expect(visiblePose()).toHaveAttribute("data-one-presence-artwork", pose);
    });
    const push = (event: Record<string, unknown>) => act(() => channels.at(-1)!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
    const send = async (prompt: string) => {
      const composer = await screen.findByRole("textbox", { name: "Message One" });
      fireEvent.change(composer, { target: { value: prompt } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    await send("Describe a river.");
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(1));
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "stoppable" });
    await expectPose("thinking");
    if (phase === "tool execution") {
      push({ type: "TOOL_CALL_START", toolCallId: "first-tool", toolCallName: "propose_calendar_event" });
    } else {
      push({ type: "TEXT_MESSAGE_START", messageId: "partial", role: "assistant" });
      push({ type: "TEXT_MESSAGE_CONTENT", messageId: "partial", delta: "A river is" });
    }
    await expectPose("working");
    fireEvent.click(screen.getByRole("button", { name: "Stop One" }));
    await waitFor(() => expect(acknowledgeStop).toBeTypeOf("function"));
    await expectPose("connected");
    push({ type: "TOOL_CALL_START", toolCallId: "late-tool", toolCallName: "propose_calendar_event" });
    push({ type: "TEXT_MESSAGE_CONTENT", messageId: "partial", delta: "LATE OUTPUT" });
    await act(async () => {});
    await expectPose("connected");
    expect(screen.queryByText("LATE OUTPUT", { exact: false })).not.toBeInTheDocument();
    await act(async () => acknowledgeStop());
    // A step that already started may have gone through, so Stop says so.
    const uncertain = screen.queryByText("Stopped. The step that was running may have finished.");
    if (phase === "tool execution") expect(uncertain).toBeVisible();
    else expect(uncertain).toBeNull();
    push({ type: "RUN_FINISHED", threadId: "same-conversation", runId: "stoppable" });
    act(() => channels[0].close());

    await send("Describe an ocean.");
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(2));
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "next" });
    await expectPose("thinking");
    push({ type: "RUN_ERROR", code: "MODEL_FAILED", message: "Please try again." });
    act(() => channels[1].close());
    await expectPose("connected");
  });

  it.each([true, false])("says a running step may have finished when the reply is replaced (%s)", async uncertain => {
    const channels: ReadableStreamDefaultController<Uint8Array>[] = [];
    const encoder = new TextEncoder();
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) { channels.push(controller); } }),
        { headers: { "Content-Type": "text/event-stream" } }));
    const chatRequest = vi.mocked(ApiService.agentChatRequest);
    const request = chatRequest.getMockImplementation()!;
    chatRequest.mockImplementation(async (...args) => args[0].endsWith("/stop")
      ? Response.json({ stopped: true, stepMayHaveFinished: uncertain }) : request(...args));
    workspace();
    const push = (event: Record<string, unknown>) => act(() => channels.at(-1)!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Describe a river." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(1));
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "replaced" });
    push({ type: "TOOL_CALL_START", toolCallId: "running-tool", toolCallName: "propose_calendar_event" });
    fireEvent.change(composer, { target: { value: "What is an ocean?" } });
    fireEvent.click(await screen.findByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(2));
    const note = screen.queryByText("Stopped. The step that was running may have finished.");
    if (uncertain) expect(note).toBeVisible();
    else expect(note).toBeNull();
    act(() => channels.forEach(channel => { try { channel.close(); } catch { /* Already closed. */ } }));
  });

  it("shows Working for written output in both avatars and recovers after a failed draft", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const channels: ReadableStreamDefaultController<Uint8Array>[] = [];
    const encoder = new TextEncoder();
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) { channels.push(controller); } }),
        { headers: { "Content-Type": "text/event-stream" } }));
    const push = (event: Record<string, unknown>) => act(() => channels.at(-1)!.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)));
    const view = workspace();
    const avatar = () => view.container.querySelector("[data-agent-chat-one-profile-trigger] [data-one-presence-state]");
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Write a TypeScript greeting function" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "writing" });
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "thinking"));
    fireEvent.click(screen.getByRole("button", { name: "Open One profile" }));
    const profile = await screen.findByRole("dialog", { name: "One" });
    const expectBoth = (state: string) => {
      expect(avatar()).toHaveAttribute("data-one-presence-state", state);
      expect(profile.querySelector("[data-one-presence-state]")).toHaveAttribute("data-one-presence-state", state);
    };
    await waitFor(() => expectBoth("thinking"));
    push({ type: "TEXT_MESSAGE_START", messageId: "written-answer", role: "assistant" });
    push({ type: "TEXT_MESSAGE_CONTENT", messageId: "written-answer", delta: "Here is the function:\n" });
    await waitFor(() => expectBoth("working"));
    push({ type: "TEXT_MESSAGE_CONTENT", messageId: "written-answer", delta: "```ts\nfunction greet() { return 'Hi'; }\n```" });
    await waitFor(() => expect(view.container.textContent).toContain("function greet()"));
    expectBoth("working");
    push({ type: "RUN_ERROR", code: "STREAM_FAILED", message: "The response was interrupted." });
    act(() => channels[0].close());
    await waitFor(() => expectBoth("connected"));
    fireEvent.click(screen.getByRole("button", { name: "Close One profile" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(2));
    push({ type: "RUN_STARTED", threadId: "same-conversation", runId: "writing-retry" });
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "thinking"));
    push({ type: "TEXT_MESSAGE_START", messageId: "retried-answer", role: "assistant" });
    push({ type: "TEXT_MESSAGE_CONTENT", messageId: "retried-answer", delta: "function greet() { return 'Hi'; }" });
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "working"));
    push({ type: "TEXT_MESSAGE_END", messageId: "retried-answer" });
    push({ type: "RUN_FINISHED", threadId: "same-conversation", runId: "writing-retry" });
    act(() => channels[1].close());
    await waitFor(() => expect(avatar()).toHaveAttribute("data-one-presence-state", "connected"));
  });

  it.each(["active slot", "expired slot", "proposal"])("replaces %s context with a generic invitation request in the same conversation", async previous => {
    const start = new Date(Date.now() + 900000).toISOString();
    const proposal = structuredClone(result);
    Object.assign(proposal.directive.payload, { startAt: start, endAt: new Date(Date.parse(start) + 1800000).toISOString(), timeZone: "UTC" });
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", proposal));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    const invitations = vi.spyOn(GoogleCalendarService, "invitations").mockResolvedValue({ events: [], pending_count: 0, unreadable_calendars: [], time_zone: "UTC", start_at: start, end_at: new Date(Date.parse(start) + 86400000).toISOString(), complete: true });
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10), windowStart: start,
      windowEnd: new Date(Date.parse(start) + 1800000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } }); });
    await screen.findByText("Who should join?", {}, { timeout: 10000 });
    if (previous === "proposal") {
      fireEvent.change(composer, { target: { value: "guest@example.com" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await screen.findByRole("button", { name: "Add to Calendar" });
    }
    if (previous === "expired slot") vi.spyOn(Date, "now").mockReturnValue(Date.parse(start) + 1860000);
    stream.mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: { type: "calendar.invitations", filter: "pending" } } }));
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: {
      ownerId: "owner", request: "Show my pending invitations.",
    } }); });
    await waitFor(() => expect(invitations).toHaveBeenCalled());
    const wire = JSON.parse(String(stream.mock.calls.at(-1)?.[1]?.body));
    expect(wire.messages.at(-1).content).toBe("Show my pending invitations.");
    if (previous === "proposal") expect(wire.threadId).toBe(JSON.parse(String(stream.mock.calls[0][1]?.body)).threadId);
    expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
    expect(screen.queryByText("That free window has passed. What time would work for you?")).toBeNull();
    expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.router.push).not.toHaveBeenCalledWith("/one/calendar");
  });

  it("keeps the signed series review inside One and hides floating controls", async () => {
    const startAt = "2030-10-14T00:00:00Z", endAt = "2030-10-15T00:00:00Z";
    const events = ["Standup", "Launch", "Sync", "Huddle"].map((title, index) => ({
      title, id: String(index), recurring_event_id: "series" + index, calendar_id: "primary",
      start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" },
      response_status: "needsAction" as const, can_respond: true, series_available: true, conflicts: [],
      review_ref: String(index).repeat(64), review_revision: "a".repeat(64), conflict_summary: "No conflicts",
      organizer: { email: "host@example.test" }, next_time: "Mon, Oct 14 · 10:00 AM - 10:30 AM UTC",
    }));
    vi.spyOn(GoogleCalendarService, "invitations").mockResolvedValue({
      events, pending_count: 4, unreadable_calendars: [], time_zone: "UTC", start_at: startAt, end_at: endAt, complete: true,
    });
    vi.spyOn(ApiService,"apiFetchStream").mockImplementation(async (_path,init) => {
      const chat = JSON.parse(String(init?.body)).threadId;
      const review = { card:"1893456000."+"c".repeat(24), chat, total:4, rows: events.map((event,i) => ({
        ref:event.review_ref,revision:event.review_revision,proof:"b".repeat(64),decision:i<2?"accepted":"declined",reason:"Schedule reviewed.",
      })) };
      return sse("state", {directive: {kind:"action",delegateAgentId:"agent_calendar",
        payload:{type:"calendar.invitations",filter:"pending",startAt,endAt,timeZone:"UTC",review}}});
    });
    workspace();
    await screen.findByRole("textbox",{name:"Message One"});
    act(()=>{useOneConversationSession.getState().createHandoff({reason:"user_requested",calendarRequest:{
      ownerId:"owner",request:"Review pending Calendar invites",
    }});});
    expect(await screen.findByRole("button",{name:"Apply 4 replies"})).toBeVisible();
    expect(screen.getAllByRole("button",{name:/Open invitation:/})).toHaveLength(4);
    expect(screen.queryByRole("button",{name:/Jump to latest/})).toBeNull();
    expect(screen.queryByText(/Thought process|Used 1 tool|host@example/)).toBeNull();
  });

  it("retains an invitation through cold history failure and resumes the same chat after retry", async () => {
    clearAgentChatHistoryCache("owner");
    vi.mocked(ApiService.listAgentChatConversations).mockRejectedValueOnce(new Error("temporary history failure"));
    vi.spyOn(GoogleCalendarService, "invitations").mockResolvedValue({ events: [{
      id: "invite", calendar_id: "primary", title: "Client Sync", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" },
      response_status: "needsAction", can_respond: true, conflicts: [], attendees: [], organizer: { email: "organizer@example.com" },
    }], pending_count: 1, unreadable_calendars: [], time_zone: "UTC", start_at: "2030-10-14T00:00:00Z", end_at: "2031-01-12T00:00:00Z", complete: true });
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: { type: "calendar.invitations", eventId: "invite", calendarId: "primary", decision: "accepted", filter: "all", startAt: "2030-10-14T00:00:00Z", endAt: "2030-10-15T00:00:00Z" } } }));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: {
      ownerId: "owner", accountEmail: "owner@example.com", eventId: "invite", calendarId: "primary",
      decision: "accepted", request: "Accept this meeting after checking conflicts", startAt: "2030-10-14T00:00:00Z", endAt: "2030-10-15T00:00:00Z",
    } });
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Retry conversation" }));
    await screen.findByRole("button", { name: "Accept", exact: true });
    expect(screen.getByText("Accept this meeting after checking conflicts")).toBeInTheDocument();
    expect(GoogleCalendarService.invitations).toHaveBeenCalledWith(expect.objectContaining({ startAt: "2030-10-14T00:00:00Z", endAt: "2030-10-15T00:00:00Z" }));
    const wire = JSON.parse(String(fetchStream.mock.calls[0][1]?.body));
    const selection = Buffer.from(wire.messages.at(-1).content.find((part: { type: string }) => part.type === "document").source.value, "base64").toString();
    expect(selection).toContain('"eventId":"invite"');
    expect(wire.messages.at(-1).content).toContainEqual({ type: "text", text: "Accept this meeting after checking conflicts" });
    expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.router.push).not.toHaveBeenCalledWith("/one/calendar");
  });

  it.each(["default", "account-b", "account-c"].flatMap(accountId => ["tool", "state"].map(delivery => [accountId, delivery] as const)))("keeps %s invitation controls bound through %s stream, review and confirmation", async (accountId, delivery) => {
    const email = `${accountId}@example.test`;
    let settleStatus!: () => void;
    vi.mocked(GoogleCalendarService.status).mockImplementation(() => new Promise(resolve => {
      settleStatus = () => resolve({ connected: true, google_email: "primary@example.test", access_level: "manage", accounts: [{ account_id: accountId, google_email: email, connected: true, status: "connected", access_level: "manage" }] } as never);
    }));
    const invitation = { id: "invite", calendar_id: "primary", title: "Client Sync", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" }, response_status: "needsAction" as const, can_respond: true, conflicts: [], attendees: [], organizer: { email: "organizer@example.com" } };
    vi.spyOn(GoogleCalendarService, "invitations").mockResolvedValue({ events: [invitation], pending_count: 1, unreadable_calendars: [], time_zone: "UTC", start_at: "2030-10-14T00:00:00Z", end_at: "2031-01-12T00:00:00Z", complete: true, account_email: email });
    const directive = { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: { type: "calendar.invitations", accountId, accountEmail: email, eventId: "invite", calendarId: "primary", filter: "all", decision: "accepted", timeZone: "UTC" } }, message: "Review the invitation." };
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse(delivery, directive));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    const review = vi.spyOn(GoogleCalendarService, "reviewAttendance").mockResolvedValue({ review_id: "review", review_token: "browser-memory-only", title: "Client Sync", response_status: "accepted", conflicts: [], recipient: null, subject: null, message: null, rescheduling_link: null, sender_label: null, expires_at: "2030-10-14T09:00:00Z" });
    const confirm = vi.spyOn(GoogleCalendarService, "confirmAttendance").mockResolvedValue({ calendar: "accepted", email: "not_sent", calendar_error: null, email_error: null });
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Accept tomorrow's client meeting" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(GoogleCalendarService.status).toHaveBeenCalled());
    // A late initial account observation must not replace an interactive review.
    expect(screen.queryByRole("button", { name: "Accept", exact: true })).toBeNull();
    expect(GoogleCalendarService.invitations).not.toHaveBeenCalled();
    await act(async () => settleStatus());
    fireEvent.click(await screen.findByRole("button", { name: "Accept", exact: true }));
    await waitFor(() => expect(review).toHaveBeenCalledWith(expect.objectContaining({ eventId: "invite", calendarId: "primary", accountId, expectedAccountEmail: email, responseStatus: "accepted" })));
    expect(GoogleCalendarService.invitations).toHaveBeenCalledWith(expect.objectContaining({ accountId }));
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Confirm accept" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ accountId }));
    expect(screen.getByText("Accept tomorrow's client meeting")).toBeInTheDocument();
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.router.push).not.toHaveBeenCalledWith("/one/calendar");
  });

  it.each(["raw", "wrapped"])("explains a %s enrollment refusal without retrying history on token renewal", async kind => {
    clearAgentChatHistoryCache("owner");
    const refusal = new OwnerPodEnrollmentError("AUTH_INDEPENDENT_SIGN_IN_REQUIRED");
    const events = vi.spyOn(await import("@/lib/services/pod-chat-live-mirror"), "subscribePodChatRunEvents")
      .mockResolvedValue(undefined);
    const list = vi.mocked(ApiService.listAgentChatConversations)
      .mockRejectedValue(kind === "wrapped" ? new ChatEnrollmentRefusal(refusal) : refusal);
    const message = "Sign in to this account with Google or Apple, then try again.";
    if (kind === "wrapped") {
      const start = new Date(Date.now() + 3600000).toISOString();
      useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
        ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10), windowStart: start,
        windowEnd: new Date(Date.parse(start) + 7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
      } });
    }
    const expected = kind === "wrapped" ? message + " Your Calendar selection is retained." : message;
    const view = workspace();
    expect(await screen.findByText(expected)).toBeVisible();
    expect(screen.queryByText(/Your conversation could not be restored|SELF_ENROLL_FAILED|AUTH_INDEPENDENT_SIGN_IN_REQUIRED/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry conversation" })).toBeNull();
    const previousToken = fixture.vault.vaultOwnerToken;
    try {
      fixture.vault.vaultOwnerToken = "renewed-owner-token";
      await act(async () => {
        view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
      });
      expect(list).toHaveBeenCalledOnce();
      expect(events).toHaveBeenCalledOnce();
      expect(events.mock.calls[0][0].signal.aborted).toBe(true);
      expect(screen.getByText(expected)).toBeVisible();
      if (kind === "wrapped") expect(useOneConversationSession.getState().pendingHandoff?.calendarSlot).toBeDefined();
    } finally {
      fixture.vault.vaultOwnerToken = previousToken;
    }
  });

  it("retains a cold slot through failed history and resumes after explicit retry", async () => {
    clearAgentChatHistoryCache("owner");
    vi.mocked(ApiService.listAgentChatConversations).mockRejectedValueOnce(new Error("temporary history failure"));
    const start = new Date(Date.now() + 3600000).toISOString();
    useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10), windowStart: start,
      windowEnd: new Date(Date.parse(start) + 7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } });
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    workspace();
    fireEvent.click(await screen.findByRole("button", { name: "Retry conversation" }));
    await screen.findByText("Who should join?");
    expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["tool", "state"] as const)("continues the existing conversation through attendee entry, change-time and confirmation (%s)", async delivery => {
    const start = new Date(Date.now() + 3600000).toISOString();
    let proposedStart = start;
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => {
      const proposal = structuredClone(result);
      Object.assign(proposal.directive.payload, { startAt: proposedStart, endAt: new Date(Date.parse(proposedStart) + 1800000).toISOString(), timeZone: "UTC" });
      return sse(delivery, proposal);
    });
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal").mockResolvedValue({ action: "create", event: { id: "event", title: "Call" } });
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Earlier conversation" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Add to Calendar" });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10), windowStart: start,
      windowEnd: new Date(Date.parse(start) + 7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } }); });
    await screen.findByText("Who should join?", {}, { timeout: 10000 });
    expect(screen.getByText("Earlier conversation")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
    expect(fetchStream).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    fireEvent.change(composer, { target: { value: "guest@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Change time" });
    const body = JSON.parse(String(fetchStream.mock.calls[1][1]?.body));
    expect(body.threadId).toBe(JSON.parse(String(fetchStream.mock.calls[0][1]?.body)).threadId);
    const parts = body.messages.at(-1).content;
    expect(parts).toContainEqual({ type: "text", text: "guest@example.com" });
    const context = Buffer.from(parts.find((part: { type: string }) => part.type === "document").source.value, "base64").toString();
    expect(context).toContain('"durationMinutes":30');
    expect(context).toContain('"timeZone":"UTC"');
    expect(context).toContain(start);
    expect(screen.getByTestId("agent-calendar-proposal-card")).toHaveTextContent("guest@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Change time" }));
    expect(screen.getByRole("button", { name: "Add to Calendar" })).toBeDisabled();
    expect(execute).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Choose a start inside your free window" }), { key: "ArrowDown" });
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(7);
    proposedStart = new Date(Date.parse(start) + 900000).toISOString();
    fireEvent.click(options[1]);
    await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(3));
    const confirm = await screen.findByRole("button", { name: "Add to Calendar" });
    const changedBody = JSON.parse(String(fetchStream.mock.calls[2][1]?.body));
    expect(changedBody.threadId).toBe(body.threadId);
    expect(changedBody.messages.at(-1).content).toContain(proposedStart);
    expect(changedBody.messages.at(-1).content).toContain('"guest@example.com"');
    expect(changedBody.messages.at(-1).content).toContain('"Call"');
    fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(fixture.router.push).not.toHaveBeenCalledWith("/one/calendar");
  }, 30000);

  it.each(["tool", "state"] as const)("blocks an out-of-window %s proposal without creating an event", async delivery => {
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse(delivery));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    const start = new Date(Date.now() + 3600000).toISOString();
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0,10), windowStart: start,
      windowEnd: new Date(Date.parse(start) + 7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } }); });
    await screen.findByText("Who should join?", {}, { timeout: 10000 });
    fireEvent.change(composer, { target: { value: "guest@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const confirm = await screen.findByRole("button", { name: "Add to Calendar" });
    expect(confirm).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("does not fit");
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(execute).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
  });

  it.each(["conflict", "account change"])("fails closed after %s during confirmation", async failure => {
    const start = new Date(Date.now() + 3600000).toISOString();
    const proposal = structuredClone(result);
    Object.assign(proposal.directive.payload, { startAt: start, endAt: new Date(Date.parse(start)+1800000).toISOString(), timeZone: "UTC" });
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool", proposal));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal").mockRejectedValue(new GoogleCalendarError("Calendar availability changed; review the proposed time again before confirming", null, 409));
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0,10), windowStart: start,
      windowEnd: new Date(Date.parse(start)+7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } }); });
    await screen.findByText("Who should join?", {}, { timeout: 10000 });
    fireEvent.change(composer, { target: { value: "guest@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    if (failure === "account change") vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, google_email: "different@example.com", access_level: "manage" } as never);
    fireEvent.click(await screen.findByRole("button", { name: "Add to Calendar" }));
    if (failure === "account change") {
      await screen.findByText("The connected Calendar account changed. Ask One to check this meeting again before scheduling.");
      expect(execute).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
      return;
    }
    // The raw server sentence is never shown; the plain cause is (R207-12).
    await screen.findByText("Your Calendar changed after this review, so nothing was added. Ask One to prepare the meeting again.");
    expect(screen.queryByText(/review the proposed time again/)).toBeNull();
    expect(execute).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Find a new time" }));
    await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each(["tool", "state"] as const)("renders %s response and confirms once without reconnecting", async delivery => {
    const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse(delivery));
    let resolveExecution!: (value: never) => void;
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal").mockImplementation(() => new Promise(resolve => { resolveExecution = resolve; }));
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Book a call with guest@example.com at 2pm for 30 minutes" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const confirm = await screen.findByRole("button", { name: "Add to Calendar" }, { timeout: 15000 });
    expect(fetchStream).toHaveBeenCalledOnce();
    expect(screen.getByTestId("agent-calendar-proposal-card")).toHaveTextContent("guest@example.com");
    expect(screen.getByTestId("agent-calendar-proposal-card")).toHaveTextContent("2:00 PM - 2:30 PM IST · 30 min");
    expect(screen.queryByRole("button", { name: "Allow Calendar scheduling" })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(execute).toHaveBeenCalledWith({ vaultOwnerToken: "test-owner-token", userId: "owner", proposalId: "gcal_local_review", accountId: "default" });
    resolveExecution({ action: "create", event: { id: "local-event", title: "Call" } } as never);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull());
    fireEvent.change(screen.getByRole("textbox", { name: "Message One" }), { target: { value: "Book another call with the still-valid Calendar permission" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Add to Calendar" });
    expect(fetchStream).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Allow Calendar scheduling" })).toBeNull();
    expect(execute).toHaveBeenCalledOnce();
  }, 30000);
  it("keeps an included-calendar failure out of authorization and execution", async () => {
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool", {
      status: "failed", reason_code: "calendar_unreadable", message: "Calendar availability could not be checked",
    }));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Book a call" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByRole("textbox", { name: "Message One" }), { target: { value: "Another request" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).not.toBeDisabled());
    expect(screen.queryByTestId("agent-calendar-proposal-card")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow Calendar scheduling" })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
  });

  it("shows the invite and threaded reply together and confirms once", async () => {
    const proposal = structuredClone(result);
    Object.assign(proposal.directive.payload, {
      confirmLabel: "Schedule and send reply",
      gmailReply: { to: ["reply@example.com"], subject: "Re: Planning", body: "I sent the invitation." },
    });
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", proposal));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal").mockResolvedValue({
      action: "create", event: { id: "local-event", title: "Call" }, gmail_reply: { status: "not_sent" },
    });
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Book the meeting and reply to the email." } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const confirm = await screen.findByRole("button", { name: "Schedule and send reply" });
    const card = screen.getByTestId("agent-calendar-proposal-card");
    expect(card).toHaveTextContent("guest@example.com");
    expect(card).toHaveTextContent("reply@example.com");
    expect(card).toHaveTextContent("Re: Planning");
    expect(card).toHaveTextContent("I sent the invitation.");
    expect(execute).not.toHaveBeenCalled();
    fireEvent.click(confirm); fireEvent.click(confirm);
    await waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Schedule and send reply" })).toBeNull());
  });
  it.each(["stored", "refused", "refused before One finished", "refused as the chat closed"])("runs the header while a removal is %s, then says so in One's reply", async outcome => {
    const { emptyMemoryV2 } = await import("@/lib/pkm/memory-v2");
    const { clearStickyMemoryV2 } = await import("@/lib/pkm/memory-format");
    const markdown = await import("@/lib/pkm/markdown-memory");
    const memory = await chatMemoryPorts();
    vi.spyOn(ApiService, "getPersonalAgentStatusForRouting").mockResolvedValue({
      hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active",
    } as never);
    const before = emptyMemoryV2().replace("## Facts", "## Facts\n\n- Address is 12 Example Street\n- Lives in Pune");
    const after = before.replace("- Address is 12 Example Street\n", "");
    await markdown.replaceChatMarkdownMemory({ markdown: before,
      checkpoint: { version: 1, editGeneration: 0, conversations: {}, requests: [] } } as never);
    vi.spyOn(markdown, "peekMarkdownMemory").mockImplementation(() => ({ markdown: memory.replace.mock.lastCall?.[0]?.markdown ?? after, updatedAt: "2026-12-22T10:00:00.000Z" }) as never);
    vi.spyOn(await import("@/lib/services/pod-memory-document-sync"), "syncMemoryDocumentToPod").mockResolvedValue(true);
    let answer!: () => void;
    memory.rewrite.mockImplementation(() => new Promise((resolve, reject) => {
      answer = () => outcome === "stored" ? resolve({ markdown: after }) : reject(new Error("OWNER_AI_QUOTA_EXCEEDED"));
    }));

    const line = (event: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
    const run = { threadId: "", runId: "forget" };
    let reply!: ReadableStreamDefaultController<Uint8Array>;
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        reply = controller;
        run.threadId = JSON.parse(String(init?.body)).threadId;
        controller.enqueue(line({ type: "RUN_STARTED", ...run }));
        controller.enqueue(line({ type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" }));
        controller.enqueue(line({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "I'm removing your address from memory." }));
      },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const finishReply = () => act(async () => {
      for (const event of [
        { type: "TEXT_MESSAGE_END", messageId: "m" },
        { type: "TOOL_CALL_START", toolCallId: "f", toolCallName: "suggest_follow_ups" },
        { type: "TOOL_CALL_END", toolCallId: "f" },
        { type: "TOOL_CALL_RESULT", messageId: "m-f", toolCallId: "f", role: "tool",
          content: JSON.stringify({ status: "shown", suggestions: ["Show my memory", "Forget something else"] }) },
        { type: "RUN_FINISHED", ...run },
      ]) reply.enqueue(line(event));
      reply.close();
    });
    const { toast } = await import("sonner");
    const toasts = [vi.spyOn(toast, "error"), vi.spyOn(toast, "success"), vi.spyOn(toast, "warning")];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const header = () => screen.getByTestId("agent-chat-header-status");
    const memoryIcon = () => header().querySelector('[data-agent-activity-icon="memory"]');

    const view = workspace();
    try {
      fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Drop my address from what you know" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      const said = await screen.findByText("I'm removing your address from memory.");
      await waitFor(() => expect(memory.rewrite).toHaveBeenCalledOnce());
      if (outcome === "stored" || outcome === "refused") {
        await finishReply();
        await waitFor(() => expect(header()).toHaveTextContent("Updating memory…"));
        expect(memoryIcon()).not.toBeNull();
        expect(screen.getByRole("textbox", { name: "Message One" })).toBeEnabled();
        expect(screen.queryByTestId("memory-removal-line")).toBeNull();
        await act(async () => answer());
      } else {
        await act(async () => { answer(); await new Promise(resolve => setTimeout(resolve, 50)); });
        expect(screen.queryByTestId("memory-removal-line")).toBeNull();
        if (outcome === "refused as the chat closed") {
          view.unmount();
          await waitFor(() => expect(toasts[0]).toHaveBeenCalledExactlyOnceWith("One couldn't update your memory.",
            { action: { label: "Open Memory", onClick: expect.any(Function) } }));
          return;
        }
        await finishReply();
      }
      const result = await screen.findByTestId("memory-removal-line");
      expect(result).toHaveAttribute("role", outcome === "stored" ? "status" : "alert");
      expect(result).toHaveTextContent(outcome === "stored" ? "Done, I've removed that from your memory."
        : "I couldn't remove that. Your AI provider says your key is out of quota for now. I'll try again soon, or you can remove it yourself in Memory.");
      // One reply: the words, then the line, then the action icons.
      const bubble = said.closest("[data-message-role]")!;
      expect(bubble).toContainElement(result);
      expect(said.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const icons = within(bubble as HTMLElement).getAllByRole("button", { name: "Copy response", hidden: true });
      for (const icon of icons) expect(result.compareDocumentPosition(icon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const links = within(result).queryAllByRole("link").map(link => [link.textContent, link.getAttribute("href")]);
      expect(links).toEqual(outcome === "stored" ? [] : [["Memory", "/one/files?folder=personal-wiki"]]);
      await waitFor(() => expect(header()).not.toHaveTextContent("Updating memory"));
      expect(memoryIcon()).toBeNull();
      expect(await screen.findByRole("button", { name: "Show my memory" })).toBeEnabled();
      for (const shown of toasts) expect(shown).not.toHaveBeenCalled();
      expect(stream).toHaveBeenCalledOnce();
      expect(memory.rewrite).toHaveBeenCalledOnce();
      if (outcome === "stored") {
        // Without its reply the line stays where it was said, after the owner's question.
        fireEvent.click(within(bubble as HTMLElement).getAllByRole("button", { name: /delete/i, hidden: true })[0]!);
        const dialog = await screen.findByRole("alertdialog");
        fireEvent.click(within(dialog).getByRole("button", { name: /^(Delete|Remove)$/ }));
        await waitFor(() => expect(said).not.toBeInTheDocument());
        const kept = screen.getByTestId("memory-removal-line");
        expect(screen.getByText("Drop my address from what you know").compareDocumentPosition(kept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      } else if (outcome === "refused") {
        // The result of an older request, after a newer message: it says what it is about.
        const { reportMemoryRemoval } = await import("@/lib/agent/memory-removal-receipt");
        await act(() => reportMemoryRemoval("owner", { conversationId: run.threadId, clear: true, request: "Forget my old job",
          removalPages: [], previousMarkdown: before, markdown: null, failure: { code: "MEMORY_NOT_SAVED", retrying: false } }, () => true));
        expect(screen.getAllByTestId("memory-removal-line").map(line => line.textContent)).toEqual([
          expect.stringMatching(/^I couldn't remove that\./), expect.stringMatching(/^I couldn't remove what you asked me to forget\./)]);
        // Written again, the reply keeps both lines.
        fireEvent.click(within(bubble as HTMLElement).getAllByRole("button", { name: "Regenerate response", hidden: true })[0]!);
        // The turn first gives the waiting removal its promised retry.
        await waitFor(() => expect(memory.rewrite).toHaveBeenCalledTimes(2));
        await act(async () => answer());
        await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
        await finishReply();
        await waitFor(() => {
          const again = screen.getByText("I'm removing your address from memory.").closest("[data-message-role]") as HTMLElement;
          expect(within(again).getAllByTestId("memory-removal-line")).toHaveLength(2);
        });
      }
    } finally {
      view.unmount();
      advanceVaultSessionEpoch();
      clearStickyMemoryV2("owner");
    }
  }, 15_000);

  it("keeps the Calendar connect card beside its source across two Mail turns", async () => {
    const mailReply = (messageId: string, text: string) => new Response(
      [
        { type: "RUN_STARTED", threadId: "same-conversation", runId: messageId },
        { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text },
        { type: "TEXT_MESSAGE_END", messageId },
        { type: "TOOL_CALL_START", toolCallId: "follow-up", toolCallName: "suggest_follow_ups" },
        { type: "TOOL_CALL_END", toolCallId: "follow-up" },
        { type: "TOOL_CALL_RESULT", messageId: `${messageId}-follow-ups`, toolCallId: "follow-up", role: "tool",
          content: JSON.stringify({ status: "shown", suggestions: ["Show the previous email", "Read the latest update"] }) },
        { type: "RUN_FINISHED", threadId: "same-conversation", runId: messageId },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
    vi.spyOn(ApiService, "apiFetchStream")
      .mockImplementationOnce(async () => sse("tool", {
        status: "connection_required", directive: { kind: "action", delegateAgentId: "agent_calendar", payload: {
          type: "calendar.connect", accessLevel: "read", summary: "Connect Calendar to read events.", confirmLabel: "Connect Calendar",
        } },
      }))
      .mockImplementationOnce(async () => mailReply("mail-account", "Mail is connected to linked@example.test."))
      .mockImplementationOnce(async () => mailReply("mail-list", "Your latest email is Weekly update."));
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    async function send(question: string) {
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
      fireEvent.change(composer, { target: { value: question } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    }
    await send("What is on my Calendar?");
    const initialCard = await screen.findByRole("button", { name: "Connect Calendar" });
    const calendarQuestion = screen.getByText("What is on my Calendar?");
    expect(calendarQuestion.compareDocumentPosition(initialCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await send("Which account is connected to Mail?");
    await screen.findByText(/Mail is connected to/);
    await send("Show my recent Mail.");
    await screen.findByText("Your latest email is Weekly update.");
    const card = screen.getByRole("button", { name: "Connect Calendar" });
    const mailQuestion = screen.getByText("Which account is connected to Mail?");
    expect(card).toBeEnabled();
    expect(card.compareDocumentPosition(mailQuestion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show the previous email" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    expect(await screen.findByRole("button", { name: "Show the previous email" })).toBeEnabled();
  });

  it.each(["cancelled", "connected", "superseded"] as const)("keeps one Gmail action across repeated Mail reads until %s", async (outcome) => {
    const mailRead = (id: string, answer: string, withReview: boolean) => {
      const events: unknown[] = [{ type: "RUN_STARTED", threadId: "same-conversation", runId: id }];
      for (const call of [`${id}-first`, `${id}-second`]) {
        events.push(
          { type: "TOOL_CALL_START", toolCallId: call, toolCallName: "ask_email_agent" },
          { type: "TOOL_CALL_END", toolCallId: call },
          { type: "TOOL_CALL_RESULT", messageId: `${call}-result`, toolCallId: call, role: "tool",
            content: JSON.stringify({ status: "connect_required", structured: { schema_version: "specialist_read.v1",
              connector: "mail", status: "connect_required", sources: [], truncated: false, metadata_only: true } }) },
        );
      }
      if (withReview) events.push({ type: "STATE_DELTA", delta: [{ op: "add", path: "/hussh:pending_directive:email",
        value: { kind: "action", delegateAgentId: "agent_email", payload: { type: "gmail.connect", purpose: "read",
          summary: "Connect Gmail to check your inbox.", confirmLabel: "Connect Gmail" } } }] });
      events.push(
        { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: answer },
        { type: "TEXT_MESSAGE_END", messageId: id },
        { type: "TOOL_CALL_START", toolCallId: `${id}-follow-up`, toolCallName: "suggest_follow_ups" },
        { type: "TOOL_CALL_END", toolCallId: `${id}-follow-up` },
        { type: "TOOL_CALL_RESULT", messageId: `${id}-follow-up-result`, toolCallId: `${id}-follow-up`, role: "tool",
          content: JSON.stringify({ status: "shown", suggestions: ["How do I check Mail?", "What can One read?"] }) },
        { type: "RUN_FINISHED", threadId: "same-conversation", runId: id },
      );
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    };
    const mailResumed = (id: string, answer: string) => new Response(
      [
        { type: "RUN_STARTED", threadId: "same-conversation", runId: id },
        { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: id, delta: answer },
        { type: "TEXT_MESSAGE_END", messageId: id },
        { type: "TOOL_CALL_START", toolCallId: `${id}-follow-up`, toolCallName: "suggest_follow_ups" },
        { type: "TOOL_CALL_END", toolCallId: `${id}-follow-up` },
        { type: "TOOL_CALL_RESULT", messageId: `${id}-follow-up-result`, toolCallId: `${id}-follow-up`, role: "tool",
          content: JSON.stringify({ status: "shown", suggestions: ["How do I check Mail?", "What can One read?"] }) },
        { type: "RUN_FINISHED", threadId: "same-conversation", runId: id },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );
    let finishConnect!: (outcome: "connected") => void;
    const connection = new Promise<"connected">(resolve => { finishConnect = resolve; });
    const connect = vi.spyOn(connections, "connectGmailInPlace").mockReturnValue({ surface: "window", result: connection });
    const stream = vi.spyOn(ApiService, "apiFetchStream")
      .mockImplementationOnce(async () => mailRead("mail-first", "Connect Gmail to see which emails need a reply.", false))
      .mockImplementationOnce(async () => mailRead("mail-latest", "Connect Gmail in Connections to check for replies.", true))
      .mockImplementationOnce(async () => outcome === "connected"
        ? mailResumed("mail-resumed", "Two emails in your inbox are waiting for a reply.")
        : sse("tool", {
            status: "connection_required", directive: { kind: "action", delegateAgentId: "agent_calendar", payload: {
              type: "calendar.connect", accessLevel: "read", summary: "Connect Calendar to read events.", confirmLabel: "Connect Calendar",
            } },
          }));
    workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    const send = (prompt = "Which emails need a reply?") => {
      fireEvent.change(composer, { target: { value: prompt } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    };
    send();
    await screen.findByRole("button", { name: "Connect Gmail", exact: true });
    expect(screen.queryByRole("button", { name: "Cancel", exact: true })).not.toBeInTheDocument();
    expect(screen.getAllByRole("region", { name: "Mail read details" })).toHaveLength(2);
    send();
    await screen.findByText("Connect Gmail in Connections to check for replies.");
    expect(screen.getByText("Connect Gmail to see which emails need a reply.")).toBeVisible();
    expect(screen.getAllByRole("region", { name: "Mail read details" })).toHaveLength(4);
    const confirm = screen.getByRole("button", { name: "Connect Gmail", exact: true });
    const cancel = screen.getByRole("button", { name: "Cancel", exact: true });
    expect(screen.getByText("Connect Gmail to check your inbox.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "How do I check Mail?" })).not.toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
    if (outcome === "cancelled") {
      fireEvent.click(cancel);
      expect(connect).not.toHaveBeenCalled();
    } else {
      fireEvent.click(confirm);
      expect(connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: "read" }));
      if (outcome === "superseded") {
        send("What is on my Calendar?");
        await screen.findByText("Connect Calendar to read events.");
      }
      await act(async () => { finishConnect("connected"); });
    }
    expect(screen.queryByRole("button", { name: "Connect Gmail", exact: true })).not.toBeInTheDocument();
    const nextAction = outcome === "superseded" ? "Connect Calendar" : "How do I check Mail?";
    expect(await screen.findByRole("button", { name: nextAction, exact: true })).toBeEnabled();
    if (outcome === "connected") {
      expect(await screen.findByText("Two emails in your inbox are waiting for a reply.")).toBeVisible();
    }
    const requests = stream.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    const resumes = requests.filter(request => request.forwardedProps.connectorContinuation);
    if (outcome === "connected") {
      // Only the initiating chat receives the single hidden turn and its reply.
      expect(resumes).toHaveLength(1);
      expect(resumes[0].threadId).toBe(requests[1].threadId);
      expect(resumes[0].forwardedProps.connectorContinuation).toEqual({ provider: "gmail", hidden: true });
      expect(screen.queryByText(resumes[0].messages.at(-1).content)).not.toBeInTheDocument();
      expect(composer).toHaveValue("");
    } else {
      expect(resumes).toHaveLength(0);
    }
  });

  it("denied consent retains one actionable authorization card without continuing or executing", async () => {
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool", {
      status: "connection_required", directive: { kind: "action", delegateAgentId: "agent_calendar", payload: {
        type: "calendar.connect", accessLevel: "manage", summary: "Allow Calendar scheduling", confirmLabel: "Allow Calendar scheduling",
      } },
    }));
    const connect = vi.spyOn(connections, "connectCalendarInPlace").mockReturnValue({ surface: "window", result: Promise.resolve("not_connected") });
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Book a call" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    fireEvent.click(await screen.findByRole("button", { name: "Allow Calendar scheduling" }));
    await waitFor(() => expect(connect).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "Allow Calendar scheduling" })).not.toBeDisabled());
    expect(screen.getAllByRole("button", { name: "Allow Calendar scheduling" })).toHaveLength(1);
    expect(stream).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects an in-flight Calendar confirmation after the owner changes", async () => {
    const start = new Date(Date.now() + 3600000).toISOString();
    const proposal = structuredClone(result);
    Object.assign(proposal.directive.payload, { startAt: start, endAt: new Date(Date.parse(start) + 1800000).toISOString(), timeZone: "UTC" });
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool", proposal));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    const view = workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: {
      ownerId: "owner", accountEmail: "owner@example.com", date: start.slice(0, 10), windowStart: start,
      windowEnd: new Date(Date.parse(start) + 7200000).toISOString(), durationMinutes: 30, timeZone: "UTC",
    } }); });
    await screen.findByText("Who should join?", {}, { timeout: 10000 });
    fireEvent.change(composer, { target: { value: "guest@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    let resolveStatus!: (value: Awaited<ReturnType<typeof GoogleCalendarService.status>>) => void;
    vi.mocked(GoogleCalendarService.status).mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
    fireEvent.click(await screen.findByRole("button", { name: "Add to Calendar" }));
    await waitFor(() => expect(resolveStatus).toBeTypeOf("function"));

    fixture.auth.user.uid = "replacement";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
    view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
    await waitFor(() => expect(screen.queryByTestId("agent-calendar-proposal-card")).toBeNull());
    await act(async () => { resolveStatus({ connected: true, google_email: "owner@example.com", access_level: "manage" } as never); });

    expect(execute).not.toHaveBeenCalled();
    expect(screen.queryByText("The conversation changed before scheduling.")).toBeNull();
  });

  it("account replacement clears the pending preview before it can execute", async () => {
    vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
    const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
    const view = workspace();
    fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Book a call" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByRole("button", { name: "Add to Calendar" });
    fixture.auth.user.uid = "replacement";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
    view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Add to Calendar" })).toBeNull());
    expect(execute).not.toHaveBeenCalled();
  });

});

it("interprets a selected Live request in the same existing chat and preserves proposed terms", async () => {
  const event = { id: "invite", calendar_id: "primary", title: "Client Sync", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" }, response_status: "needsAction" as const, can_respond: true, conflicts: [], attendees: [], organizer: { email: "organizer@example.com" } };
  vi.spyOn(GoogleCalendarService, "invitations").mockResolvedValue({ events: [event], pending_count: 1, unreadable_calendars: [], time_zone: "UTC", start_at: "2030-10-14T00:00:00Z", end_at: "2030-10-15T00:00:00Z", complete: true });
  const directive = { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: { type: "calendar.invitations", calendarId: "primary", eventId: "invite", decision: "offer_times", filter: "all", terms: { date: "2030-10-18", startTime: "15:00", endTime: "18:00", durationMinutes: 45, message: "Could we meet Friday after 3 PM?" } } } };
  const fetchStream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", directive));
  const review = vi.spyOn(GoogleCalendarService, "reviewAttendance");
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Earlier conversation" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByRole("textbox", { name: "Message to organiser" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: { ownerId: "owner", accountEmail: "owner@example.com", calendarId: "primary", eventId: "invite", decision: "offer_times", request: "Ask for next Friday after 3 PM", startAt: "2030-10-14T00:00:00Z", endAt: "2030-10-15T00:00:00Z" } }); });
  await waitFor(() => expect(fetchStream).toHaveBeenCalledTimes(2));
  const first = JSON.parse(String(fetchStream.mock.calls[0][1]?.body)), second = JSON.parse(String(fetchStream.mock.calls[1][1]?.body));
  expect(second.threadId).toBe(first.threadId);
  expect(second.messages.at(-1).content).toContainEqual({ type: "text", text: "Ask for next Friday after 3 PM" });
  expect(await screen.findByLabelText("Alternative date")).toHaveValue("2030-10-18");
  expect(screen.getByLabelText("Alternative start time")).toHaveValue("15:00");
  expect(screen.queryByLabelText("Alternative duration in minutes")).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Message to organiser" })).toHaveValue("Could we meet Friday after 3 PM?");
  expect(screen.getByText("Earlier conversation")).toBeInTheDocument();
  expect(review).not.toHaveBeenCalled();
});

it("rejects a changed Google account even if the model returns the same invitation under that account", async () => {
  vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, google_email: "changed@example.com", access_level: "manage" } as never);
  const payload = { type: "calendar.invitations", calendarId: "primary", eventId: "invite", decision: "accepted", filter: "all", accountEmail: "changed@example.com" };
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload } }));
  vi.spyOn(GoogleCalendarService, "invitations").mockRejectedValue(new Error("No selected-account read allowed"));
  const confirm = vi.spyOn(GoogleCalendarService, "confirmAttendance");
  useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: { ownerId: "owner", accountEmail: "owner@example.com", calendarId: "primary", eventId: "invite", request: "Accept this invitation" } });
  workspace();
  await screen.findByText("The connected Calendar account changed. Close this review and ask One to check the invitation again.");
  expect(screen.queryByRole("button", { name: "Confirm accept" })).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close invitations" }));
  expect(screen.queryByText(/The connected Calendar account changed/)).toBeNull();
});

it("binds invitation reconnect to the unlocked owner and retires its capability on unmount", async () => {
  vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, accounts: [{ account_id: "account-b", connected: true, google_email: "selected@example.test", status: "connected" }] } as never);
  vi.spyOn(GoogleCalendarService, "invitations").mockRejectedValue(new GoogleCalendarError("Connect Calendar", "calendar_not_connected", 409));
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: {
    kind: "action", delegateAgentId: "agent_calendar", payload: { type: "calendar.invitations", accountId: "account-b", filter: "pending" },
  } }));
  const connect = vi.spyOn(connections, "connectCalendarInPlace").mockReturnValue({ surface: "native", result: new Promise(() => {}) });
  const view = workspace();
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Review my invitations" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.click(await screen.findByRole("button", { name: "Allow Calendar access" }));
  expect(connect).toHaveBeenCalledOnce();
  const controls = connect.mock.calls[0][0];
  expect(controls.accountId).toBe("account-b");
  expect(controls.vaultOwnerCapability).toBe(fixture.vault.vaultOwnerToken);
  expect(controls.isCurrent?.()).toBe(true);
  view.unmount();
  expect(controls.isCurrent?.()).toBe(false);
  expect(controls.signal?.aborted).toBe(true);
});

it.each(["navigation", "vault lock", "owner change", "verification required"])(
  "finishes pasted-profile capture after %s only while its original vault session is authorized",
  async boundary => {
    const ingestion = await import("@/lib/pkm/pkm-natural-language-ingestion");
    const memory = await chatMemoryPorts();
    const legacyPreparation = vi.spyOn(ingestion, "prepareNaturalLanguagePkm");
    fixture.captureReady = true;
    const profile = Array.from({ length: 33 }, (_, index) =>
      `Synthetic profile line ${index}: I study mechanical engineering and build robots.`).join("\n");
    let finish!: (value: { markdown: string }) => void;
    memory.rewrite.mockImplementation(
      () => new Promise(resolve => { finish = resolve; }),
    );
    const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
    const view = workspace();
    const composer = await screen.findByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "Save this about me" } });
    fireEvent.paste(composer, { clipboardData: { getData: () => profile } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(memory.rewrite).toHaveBeenCalledOnce());
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    expect(memory.rewrite.mock.calls[0][1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "user", content: `Save this about me\n\n${profile}` }),
    ]));
    expect(legacyPreparation).not.toHaveBeenCalled();
    // The answer can finish while the independent semantic preparation is pending.
    await screen.findByRole("button", { name: "Add to Calendar" });
    view.unmount();
    if (boundary === "vault lock") advanceVaultSessionEpoch();
    if (boundary === "owner change") publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
    if (boundary === "verification required") fixture.tokenAccess.available = false;
    await act(async () => finish({ markdown: "## Facts\n- I build robots.\n" }));
    expect(memory.replace).toHaveBeenCalledTimes(boundary === "navigation" ? 1 : 0);
  },
  15_000,
);

it.each(["capture", "read", "locked"] as const)("keeps a background memory %s failure out of the answer unless the vault is locked", async failure => {
  const [{ morphyToast }, observability] = await Promise.all([
    import("@hushh/morphy/ui/morphy"), import("@/lib/observability/client")]);
  const memory = await chatMemoryPorts();
  const [failureToast, track] = [vi.spyOn(morphyToast, "error"), vi.spyOn(observability, "trackEvent")];
  Object.assign(fixture, { captureReady: true, memoryReadFails: failure !== "capture" });
  if (failure === "locked") fixture.vault.vaultKey = null as never;
  memory.rewrite.mockRejectedValue(new Error("Synthetic memory rewrite failure"));
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Remember that I study robotics at Example University." } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const blocked = "One couldn't load your private memory for this turn. Keep your vault unlocked and try again.";
  await (failure === "locked" ? screen.findByText(blocked) : screen.findByRole("button", { name: "Add to Calendar" }));
  if (failure === "capture") await waitFor(() => expect(memory.rewrite).toHaveBeenCalled());
  else expect(memory.rewrite).not.toHaveBeenCalled();
  expect(memory.replace).not.toHaveBeenCalled(); expect(failureToast).not.toHaveBeenCalled();
  expect(screen.queryByText("Synthetic memory rewrite failure")).not.toBeInTheDocument();
  expect(stream).toHaveBeenCalledTimes(failure === "locked" ? 0 : 1);
  expect(Boolean(screen.queryByText(blocked))).toBe(failure === "locked");
  expect(screen.queryByText(/memory\.md status/)).toBeNull(); expect(Boolean(screen.queryByText("Private memory could not load."))).toBe(failure === "read");
  if (failure === "read") expect(JSON.parse(String(stream.mock.calls[0][1]?.body)).forwardedProps.pkmContext)
    .toContain("memory.md status: could not be read for this turn; its contents are unknown, not empty.");
  if (failure !== "capture") expect(track).toHaveBeenCalledWith("agent_pkm_context_unavailable",
    expect.objectContaining({ reason: failure === "read" ? "load_failed" : "vault_locked" }));
});

it("meeting context continues the current conversation with source attachments and no automatic PKM capture", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  const memory = await chatMemoryPorts();
  fixture.captureReady = true;
  const contextRead = vi.spyOn(CalendarInsightsService, "read").mockResolvedValue({ title: "QA Review", sources: [{ title: "Verified notes", url: "https://docs.google.com/document/d/verified", text: "Private meeting source", truncated: false }] });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  const earlier = "Earlier conversation";
  // A finished answer. A turn that only prepared an unconfirmed action is not remembered.
  const run = { threadId: "same-conversation", runId: "run-earlier" };
  stream.mockImplementationOnce(async () => new Response([
    { type: "RUN_STARTED", ...run },
    { type: "TEXT_MESSAGE_START", messageId: "earlier-answer", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "earlier-answer", delta: "Here is an earlier answer." },
    { type: "TEXT_MESSAGE_END", messageId: "earlier-answer" },
    { type: "RUN_FINISHED", ...run },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }));
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: earlier } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  await screen.findByText("Here is an earlier answer.");
  await waitFor(() => expect(memory.pendingMessages().map(message => message.content)).toContain(earlier));
  expect(memory.rewrite).not.toHaveBeenCalled();
  const earlierThread = JSON.parse(String(stream.mock.calls[0][1]?.body)).threadId;
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "verified-event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(contextRead).toHaveBeenCalledWith("meetings/context", { calendar_id: "primary", event_id: "verified-event", expected_account_email: "owner@example.com" }, "test-id-token", expect.any(AbortSignal), expect.any(String));
  const wire = JSON.parse(String(stream.mock.calls.at(-1)?.[1]?.body));
  expect(wire.threadId).toBe(earlierThread);
  expect(screen.getByText(earlier)).toBeInTheDocument();
  const source = Buffer.from(wire.messages.at(-1).content.find((part: { type: string }) => part.type === "document").source.value, "base64").toString("utf8");
  expect(source).toContain("Private meeting source");
  expect(source).toContain("https://docs.google.com/document/d/verified");
  expect(memory.rewrite).not.toHaveBeenCalled();
  expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Meeting sources.txt/ }));
  await screen.findByTestId("text-attachment-viewer");
  expect(screen.queryByRole("button", { name: "Edit and send again" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
  await waitFor(() => expect(memory.rewrite).toHaveBeenCalledOnce());
  await waitFor(() => expect(memory.pendingMessages()).toEqual([]));
  const remembered = memory.rewrite.mock.calls[0][1].messages.map(message => message.content).join("\n");
  expect(remembered).toContain(earlier);
  expect(remembered).not.toContain("Private meeting source");
  expect(remembered).not.toContain("Summarize this meeting.");
});

it("discards pending meeting context when the workspace owner changes", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  let finish!: (value: unknown) => void;
  const contextRead = vi.spyOn(CalendarInsightsService, "read").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  const view = workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(contextRead).toHaveBeenCalled());
  const signal = contextRead.mock.calls[0][3];
  fixture.auth.user.uid = "replacement";
  publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
  view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  await waitFor(() => expect(signal?.aborted).toBe(true));
  await act(async () => finish({ title: "Private", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Must be discarded" }] }));
  expect(stream).not.toHaveBeenCalled();
  expect(screen.queryByText(/Meeting access changed/)).toBeNull();
});

it("rechecks meeting permission on retry without copying source text into Memory", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  const ingestion = await import("@/lib/pkm/pkm-natural-language-ingestion");
  fixture.captureReady = true;
  const preparation = vi.spyOn(ingestion, "prepareNaturalLanguagePkm").mockResolvedValue({ cards: [] } as never);
  const contextRead = vi.spyOn(CalendarInsightsService, "read").mockResolvedValue({ title: "Review", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Authorized first read", truncated: false }] });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockRejectedValueOnce(new Error("Network failure")).mockImplementation(async () => sse("tool"));
  workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  const retry = await screen.findByRole("button", { name: "Try again" });
  contextRead.mockRejectedValueOnce(new Error("Permission revoked"));
  fireEvent.click(retry);
  await screen.findByText("Meeting access changed or could not be verified. Open Calendar and check the meeting again.");
  expect(contextRead).toHaveBeenCalledTimes(2);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(preparation).not.toHaveBeenCalled();
});

it("cancels pending meeting context when the same owner starts another chat", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  let finish!: (value: unknown) => void;
  const contextRead = vi.spyOn(CalendarInsightsService, "read").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(contextRead).toHaveBeenCalled());
  const signal = contextRead.mock.calls[0][3];
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", transcript: "Start another conversation" }); });
  await waitFor(() => expect(signal?.aborted).toBe(true));
  await act(async () => finish({ title: "Private", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Discarded meeting source" }] }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  const wire = JSON.parse(String(stream.mock.calls[0][1]?.body));
  expect(wire.messages.at(-1).content).toBe("Start another conversation");
  expect(JSON.stringify(wire)).not.toContain("Meeting sources.txt");
  expect(screen.queryByText("Summarize this meeting.")).toBeNull();
});

it("retries the meeting after initial permission denial, never the preceding ordinary request", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  const read = vi.spyOn(CalendarInsightsService, "read").mockRejectedValueOnce(new Error("Permission required")).mockResolvedValue({ title: "Review", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Fresh authorized notes" }] });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Ordinary request" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByRole("button", { name: "Add to Calendar" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await screen.findByText(/Meeting access changed/);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(JSON.parse(String(stream.mock.calls[1][1]?.body)).messages.at(-1).content).toContainEqual({ type: "text", text: "Summarize this meeting." });
});

it.each(["untouched", "edited-and-cleared", "edited-inflight", "owner-replaced", "permission-revoked"] as const)(
  "keeps meeting sources private during chat-key recovery: %s", async scenario => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  const { noteChatKeyAccepted } = await import("@/lib/vault/one-chat-key");
  noteChatKeyAccepted();
  const { rememberInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  rememberInAppChat("owner", "same-conversation");
  clearAgentChatHistoryCache("owner");
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({ conversations: [{ id: "same-conversation", title: "Existing chat", status: "active", message_count: 1 }] }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async () => Response.json({ conversation_id: "same-conversation", messages: [{ id: "history-user", conversation_id: "same-conversation", role: "user", status: "complete", content: "Earlier conversation" }] }));
  const read = vi.spyOn(CalendarInsightsService, "read").mockResolvedValue({ title: "Review", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Private recovery source" }] });
  const refusal = new Response(`data: ${JSON.stringify({ type: "RUN_ERROR", code: "CHAT_KEY_REQUIRED", message: "Unlock" })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  let releaseRefusal!: (response: Response) => void;
  const firstResponse = scenario === "edited-inflight" ? new Promise<Response>(resolve => { releaseRefusal = resolve; }) : Promise.resolve(refusal);
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce(() => firstResponse).mockImplementation(async () => sse("tool"));
  const view = workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  await screen.findByText("Earlier conversation");
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(1));
  if (scenario === "edited-inflight") {
    const composer = screen.getByRole("textbox", { name: "Message One" });
    fireEvent.change(composer, { target: { value: "A newer intention" } });
    fireEvent.change(composer, { target: { value: "" } });
    await act(async () => releaseRefusal(refusal));
    await screen.findByText(/Check the previous result before sending another request\./);
    expect(composer).toHaveValue("");
  } else {
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("Summarize this meeting."));
  }
  expect(screen.queryByTestId("agent-chat-text-attachment-size")).toBeNull();
  fixture.vault.isVaultUnlocked = false;
  view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  expect(useOneConversationSession.getState().composerDraft).toBeNull();
  expect(screen.queryByText("Earlier conversation")).toBeNull();
  if (scenario === "edited-and-cleared") {
    const lockedComposer = screen.getByRole("textbox", { name: "Message One" });
    fireEvent.change(lockedComposer, { target: { value: "A newer intention" } });
    fireEvent.change(lockedComposer, { target: { value: "" } });
  } else if (scenario === "owner-replaced") {
    // ABA must not inherit an earlier authentication generation's operation.
    publishValidatedAuthSessionPrincipal({ firebaseUid: "another-owner", ownerId: "another-owner", accountGeneration: 0 });
    publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
  }
  if (scenario === "permission-revoked") read.mockRejectedValueOnce(new Error("Permission revoked"));
  else read.mockResolvedValueOnce({ title: "Review", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Fresh recovery source" }] });
  fixture.vault.isVaultUnlocked = true;
  view.rerender(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  await screen.findByText("Earlier conversation");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue(""));
  expect(read).toHaveBeenCalledTimes(1);
  expect(stream).toHaveBeenCalledTimes(1);
  if (scenario === "edited-and-cleared" || scenario === "edited-inflight" || scenario === "owner-replaced") {
    return;
  }
  // A streaming refusal cannot prove the first turn did not execute. Only a
  // fresh user request may read the current authorized meeting sources again.
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  if (scenario === "permission-revoked") {
    await screen.findByText("Meeting access changed or could not be verified. Open Calendar and check the meeting again.");
    expect(stream).toHaveBeenCalledTimes(1);
    return;
  }
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(screen.queryByTestId("agent-chat-text-attachment-size")).toBeNull();
  const retried = JSON.parse(String(stream.mock.calls[1][1]?.body));
  expect(retried.threadId).toBe("same-conversation");
  const source = retried.messages.at(-1).content.find((part: { type: string }) => part.type === "document");
  const sourceText = atob(source.source.value);
  expect(sourceText).toContain("Fresh recovery source");
  expect(sourceText).not.toContain("Private recovery source");
});

it("keeps the selected Calendar zone in the wire while the visible request uses UTC offsets", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: {
    ownerId: "owner", request: "Find another time on Nov 1 in New York (UTC-04:00 → UTC-05:00).", timeZone: "America/New_York",
  } }); });
  await waitFor(() => expect(stream).toHaveBeenCalledOnce());
  const wire = JSON.parse(String(stream.mock.calls[0][1]?.body));
  expect(wire.forwardedProps.timezone).toBe("America/New_York");
  expect(JSON.stringify(wire.messages.at(-1).content)).not.toContain("America/New_York");
  expect(JSON.stringify(wire.messages.at(-1).content)).toContain("UTC-04:00");
});

it("does not retry a restored Calendar day search in the device time zone", async () => {
  const { noteChatKeyAccepted } = await import("@/lib/vault/one-chat-key");
  const { morphyToast } = await import("@hushh/morphy/ui/morphy");
  noteChatKeyAccepted();
  const notice = vi.spyOn(morphyToast, "info");
  const { rememberInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  rememberInAppChat("owner", "same-conversation");
  clearAgentChatHistoryCache("owner");
  const request = calendarDaySearchRequest("2026-11-01", "America/New_York", 30);
  vi.mocked(ApiService.listAgentChatConversations).mockResolvedValue(Response.json({ conversations: [
    { id: "same-conversation", title: "Calendar chat", status: "active", message_count: 2 },
  ] }));
  vi.mocked(ApiService.getAgentChatHistory).mockResolvedValue(Response.json({ conversation_id: "same-conversation", messages: [
    { id: "calendar-day-user", conversation_id: "same-conversation", role: "user", status: "complete", content: request },
    { id: "calendar-day-answer", conversation_id: "same-conversation", role: "assistant", status: "complete", content: "I found an opening." },
  ] }));
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  workspace();
  await screen.findByText(request);
  const actions = await screen.findByTestId("agent-message-response-actions");
  const regenerate = within(actions).getByRole("button", { name: "Regenerate response" });
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  fireEvent.click(regenerate);
  expect(notice).toHaveBeenCalledWith("Open Calendar and choose the day again.");
  expect(stream).not.toHaveBeenCalled();
}, 15_000);

it("preserves retry for an ordinary chat request with similar words", async () => {
  const request = calendarDaySearchRequest("2026-11-01", "America/New_York", 30)
    .replace(/^Calendar request: /, "");
  const stream = vi.spyOn(ApiService, "apiFetchStream")
    .mockRejectedValueOnce(new Error("Network failure"))
    .mockImplementation(async () => sse("tool"));
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: request } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.click((await screen.findAllByRole("button", { name: "Try again" })).at(-1)!);
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
});

it("does not borrow an active Mail reply workflow for a meeting turn", async () => {
  const { CalendarInsightsService } = await import("@/lib/services/calendar-insights-service");
  vi.spyOn(CalendarInsightsService, "read").mockResolvedValue({ title: "Review", sources: [{ title: "Notes", url: "https://docs.google.com/document/d/f", text: "Verified notes" }] });
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("tool"));
  workspace();
  await screen.findByRole("textbox", { name: "Message One" });
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", gmailInformationRequest: { workflow_id: "mail-workflow", requested_field_labels: [], candidate_scopes: [], attachment_review_required: false } }); });
  await screen.findByRole("button", { name: "Add to Calendar" });
  const first = JSON.parse(String(stream.mock.calls[0][1]?.body));
  expect(JSON.stringify(first)).toContain("mail-workflow");
  act(() => { useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarRequest: { ownerId: "owner", request: "Summarize this meeting.", meeting: { calendar_id: "primary", event_id: "event", expected_account_email: "owner@example.com" } } }); });
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  const next = JSON.parse(String(stream.mock.calls[1][1]?.body));
  expect(next.threadId).toBe(first.threadId);
  expect(JSON.stringify(next.context)).not.toContain("mail-workflow");
  expect(next.gmailInformationRequestWorkflowId).toBeUndefined();
});

it.each([false, true])("reports authorized Calendar/Mail settlement without repeating effects (history retry: %s)", async retryHistory => {
  const { snapshotVaultSessionEpoch } = await import("@/lib/vault/session-epoch");
  let settle!: (value: { result: { calendar: "declined"; email: "sent"; calendar_error: null; email_error: null } }) => void;
  const outcome = new Promise<{ result: { calendar: "declined"; email: "sent"; calendar_error: null; email_error: null } }>(resolve => { settle = resolve; });
  if (retryHistory) {
    clearAgentChatHistoryCache("owner");
    vi.mocked(ApiService.listAgentChatConversations).mockRejectedValueOnce(new Error("temporary history failure"));
  }
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  const confirm = vi.spyOn(GoogleCalendarService, "confirmAttendance");
  useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarAttendance: { ownerId: "owner", epoch: snapshotVaultSessionEpoch(), title: "Client Sync", recipient: "organizer@example.com", outcome } });
  workspace();
  if (retryHistory) fireEvent.click(await screen.findByRole("button", { name: "Retry conversation" }));
  await screen.findByText(/Declining Client Sync and sending your email/);
  await act(async () => { settle({ result: { calendar: "declined", email: "sent", calendar_error: null, email_error: null } }); });
  await screen.findByText(/Your email was sent to the organizer/);
  expect(stream).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
});


it("retires the previous booking review when its replacement needs clarification", async () => {
  const stream = vi.spyOn(ApiService, "apiFetchStream").mockImplementationOnce(async () => sse("tool"))
    .mockImplementation(async () => sse("tool", { status: "input_required", reason_code: "calendar_time_invalid", message: "Choose a valid time." }));
  const execute = vi.spyOn(GoogleCalendarService, "executeProposal");
  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Book a call" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(await screen.findByRole("button", { name: "Add to Calendar" })).toBeEnabled();
  fireEvent.change(composer, { target: { value: "Change the time first" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByTestId("agent-calendar-proposal-card")).toBeNull());
  expect(execute).not.toHaveBeenCalled();
});


it("rejects an invitation account substitution even when both entries have the same email", async () => {
  vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, google_email: "same@example.test", accounts: [
    { account_id: "account-b", google_email: "same@example.test", connected: true },
    { account_id: "account-c", google_email: "same@example.test", connected: true },
  ] } as never);
  const payload = { type: "calendar.invitations", accountId: "account-c", calendarId: "primary", eventId: "invite", accountEmail: "same@example.test" };
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload } }));
  const reads = vi.spyOn(GoogleCalendarService, "invitations");
  const confirm = vi.spyOn(GoogleCalendarService, "confirmAttendance");
  useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: {
    ownerId: "owner", accountId: "account-b", accountEmail: "same@example.test", calendarId: "primary", eventId: "invite", request: "Accept this invitation" } });
  workspace();
  await screen.findByText("The Calendar account selection changed. Close this review and check the invitation again.");
  expect(reads).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
});

it("does not read primary invitations when the selected account disappears from inventory", async () => {
  vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, google_email: "primary@example.test", accounts: [
    { account_id: "default", google_email: "primary@example.test", connected: true },
  ] } as never);
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: {
    type: "calendar.invitations", accountId: "account-b", filter: "pending",
  } } }));
  const reads = vi.spyOn(GoogleCalendarService, "invitations");
  const connect = vi.spyOn(connections, "connectCalendarInPlace").mockReturnValue({ surface: "native", result: new Promise(() => {}) });
  const view = workspace();
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Show selected invitations" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reconnect Google Calendar" }));
  expect(reads).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ accountId: "account-b" }));
  view.unmount();
});


it("blocks a substituted reconnect directive before opening another account's OAuth", async () => {
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async () => sse("state", { directive: { kind: "action", delegateAgentId: "agent_calendar", payload: {
    type: "calendar.connect", accountId: "default", summary: "Renew Calendar", confirmLabel: "Renew Calendar",
  } } }));
  const connect = vi.spyOn(connections, "connectCalendarInPlace");
  useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarInvitation: {
    ownerId: "owner", accountId: "account-b", accountEmail: "selected@example.test", calendarId: "primary", eventId: "invite", request: "Accept this invitation" } });
  workspace();
  fireEvent.click(await screen.findByRole("button", { name: "Renew Calendar" }));
  await screen.findByText("The Calendar account selection changed. Check the selected account again before reconnecting.");
  expect(connect).not.toHaveBeenCalled();
});

it("starts a fresh reconnect after capability renewal and invalidates the old attempt", async () => {
  vi.mocked(GoogleCalendarService.status).mockResolvedValue({ connected: true, accounts: [] } as never);
  const connect = vi.spyOn(connections, "connectCalendarInPlace").mockReturnValue({ surface: "native", result: new Promise(() => {}) });
  const props = { owner: fixture.auth.user, ownerId: "owner", payload: { accountId: "account-b" }, onResult: vi.fn(), onClose: vi.fn() };
  const view = render(<CalendarInvitationChat {...props} vaultOwnerCapability="synthetic-first-capability" />);
  fireEvent.click(await screen.findByRole("button", { name: "Reconnect Google Calendar" }));
  const first = connect.mock.calls[0][0];
  expect(first.isCurrent?.()).toBe(true);
  view.rerender(<CalendarInvitationChat {...props} vaultOwnerCapability="synthetic-next-capability" />);
  expect(first.isCurrent?.()).toBe(false);
  expect(first.signal?.aborted).toBe(true);
  const reconnect = await screen.findByRole("button", { name: "Reconnect Google Calendar" });
  expect(reconnect).toBeEnabled();
  fireEvent.click(reconnect);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect.mock.calls[1][0].vaultOwnerCapability).toBe("synthetic-next-capability");
});


it.each(["", null, 17])("rejects malformed explicit invitation account %s before any read", async accountId => {
  const reads = vi.spyOn(GoogleCalendarService, "invitations");
  const connect = vi.spyOn(connections, "connectCalendarInPlace");
  render(<CalendarInvitationChat owner={fixture.auth.user} ownerId="owner" payload={{ accountId }} onResult={vi.fn()} onClose={vi.fn()} />);
  await screen.findByText("The Calendar account selection is invalid. Close this review and check the invitation again.");
  expect(GoogleCalendarService.status).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
});

it("keeps consecutive turns on the single canonical Main chat without spawning sidebar chats", async () => {
  const encoder = new TextEncoder();
  const requests: Array<{ threadId: string; mainChat?: boolean }> = [];
  vi.spyOn(ApiService, "apiFetchStream").mockImplementation(async (_url, init) => {
    const wire = JSON.parse(String(init?.body ?? "{}"));
    requests.push({
      threadId: wire.threadId,
      mainChat: wire.forwardedProps?.mainChat,
    });
    const turnNumber = requests.length;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "RUN_STARTED", threadId: wire.threadId, runId: `run-${turnNumber}` })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: `msg-${turnNumber}`, role: "assistant" })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: `msg-${turnNumber}`, delta: `Reply ${turnNumber}` })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "TEXT_MESSAGE_END", messageId: `msg-${turnNumber}` })}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "RUN_FINISHED", threadId: wire.threadId, runId: `run-${turnNumber}` })}\n\n`));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });

  workspace();
  const composer = await screen.findByRole("textbox", { name: "Message One" });

  fireEvent.change(composer, { target: { value: "Hey" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Reply 1");

  const listCallsAfterFirstTurn = vi.mocked(ApiService.listAgentChatConversations).mock.calls.length;

  fireEvent.change(composer, { target: { value: "how are you" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Reply 2");

  expect(requests).toHaveLength(2);
  expect(requests[0]?.mainChat).toBe(true);
  expect(requests[1]?.mainChat).toBe(true);
  expect(requests[1]?.threadId).toBe(requests[0]?.threadId);
  // Ongoing Main chat turns must not hammer the pod with forced sidebar list reloads.
  expect(vi.mocked(ApiService.listAgentChatConversations).mock.calls.length).toBe(listCallsAfterFirstTurn);

  // Open sidebar and verify the Main chat stays pinned under One and never spawns a row in Chats.
  fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
  expect(await screen.findByTestId("agent-history-pinned-one")).toHaveAttribute("aria-current", "page");
  expect(screen.queryByRole("list", { name: "Today conversations" })).toBeNull();
}, 15_000);

it.each([
  ["UUID", "14f2552b-73b3-4926-950f-ff0b895a9839"],
  ["32-hex", "14f2552b73b34926950fff0b895a9839"],
])("reloads an already-open %s conversation on push tap without losing unsent text, sending a turn, or reacting to another account", async (_shape, threadId) => {
  const { clearInAppChatSelection, rememberInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  clearInAppChatSelection();
  clearAgentChatHistoryCache();
  rememberInAppChat("owner", threadId);

  let serverMessages = [
    { id: "m-1", conversation_id: threadId, role: "assistant", content: "Earlier message in thread", created_at: "2030-10-14T10:00:00Z" },
  ];
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: [
      { id: "00000000-0000-4000-8000-000000000001", title: "One", status: "active", message_count: 1, is_main_chat: true },
      { id: threadId, title: "Secondary thread", status: "active", message_count: 1, is_main_chat: false },
    ],
  }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) =>
    Response.json({ conversation_id: conversationId, messages: serverMessages }),
  );
  const stream = vi.spyOn(ApiService, "apiFetchStream");
  const agentReq = vi.spyOn(ApiService, "agentChatRequest");

  workspace();
  await screen.findByText("Earlier message in thread");

  // Type unsent text into the composer.
  const composer = screen.getByRole("textbox", { name: "Message One" });
  fireEvent.change(composer, { target: { value: "Unsent follow-up note" } });
  expect(composer).toHaveValue("Unsent follow-up note");

  // Server writes a new background message while this conversation is already open.
  serverMessages = [
    ...serverMessages,
    { id: "m-2", conversation_id: threadId, role: "assistant", content: "Fresh reply from push", created_at: "2030-10-14T10:05:00Z" },
  ];

  // Push for another account must be ignored.
  const historyCallsBefore = vi.mocked(ApiService.getAgentChatHistory).mock.calls.length;
  act(() => { requestOpenAgentConversation("other-owner", threadId); });
  await Promise.resolve();
  expect(vi.mocked(ApiService.getAgentChatHistory).mock.calls.length).toBe(historyCallsBefore);
  expect(screen.queryByText("Fresh reply from push")).toBeNull();

  // Push for the current owner reloads the already-open conversation.
  act(() => { requestOpenAgentConversation("owner", threadId); });
  await screen.findByText("Fresh reply from push");

  // Unsent text preserved and zero turns sent from the tap (only read-only feedback GET is allowed).
  expect(screen.getByRole("textbox", { name: "Message One" })).toHaveValue("Unsent follow-up note");
  expect(stream).not.toHaveBeenCalled();
  expect(
    agentReq.mock.calls.filter(
      ([path, init]) =>
        (init?.method && init.method.toUpperCase() !== "GET") ||
        !String(path).startsWith("/api/one/agent-chat/feedback"),
    ),
  ).toEqual([]);
}, 15_000);

it.each([
  ["UUID", "24f2552b-73b3-4926-950f-ff0b895a9840"],
  ["32-hex", "24f2552b73b34926950fff0b895a9840"],
])("opens an older %s conversation after cold start and unlock instead of falling back to Main chat", async (_shape, olderId) => {
  const { clearInAppChatSelection, rememberInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  const mainId = "00000000-0000-4000-8000-000000000001";
  const recentId = "00000000-0000-4000-8000-000000000002";
  clearInAppChatSelection();
  clearAgentChatHistoryCache();

  // Page 1 of conversations does NOT include `olderId`.
  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: [
      { id: mainId, title: "One", status: "active", message_count: 1, is_main_chat: true },
      { id: recentId, title: "Recent chat", status: "active", message_count: 1, is_main_chat: false },
    ],
  }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    if (conversationId === olderId) {
      return Response.json({
        conversation_id: olderId,
        messages: [{ id: "m-old", conversation_id: olderId, role: "assistant", content: "Reply in older thread", created_at: "2030-10-14T10:05:00Z" }],
      });
    }
    return Response.json({
      conversation_id: mainId,
      messages: [{ id: "m-main", conversation_id: mainId, role: "assistant", content: "Main chat message", created_at: "2030-10-14T10:00:00Z" }],
    });
  });
  // Returning user unlock: page-1 history cache is already hydrated/warmed before chat mounts,
  // a push tap remembered `olderId` (which is not on page 1), and history invalidation forces a refresh.
  await historyCache.warmAgentChatHistoryCache({
    userId: "owner",
    vaultOwnerToken: "test-owner-token",
    vaultKey: "12".repeat(32),
  });
  rememberInAppChat("owner", olderId);
  const { dispatchAgentChatHistoryInvalidated } = await import("@/lib/agent/agent-chat-history-events");
  const stream = vi.spyOn(ApiService, "apiFetchStream");

  workspace();
  // Immediately after mount, cached snapshot must NOT drop olderId for Main chat.
  expect(screen.queryByText("Main chat message")).toBeNull();
  // And a forced history refresh (e.g. after background turn settlement / unlock) must still open olderId.
  act(() => { dispatchAgentChatHistoryInvalidated("owner"); });
  await screen.findByText("Reply in older thread");
  expect(screen.queryByText("Main chat message")).toBeNull();
  expect(stream).not.toHaveBeenCalled();
}, 15_000);

it("falls back cleanly to Main chat when a cold-start conversation belongs to another account (404)", async () => {
  const { clearInAppChatSelection, rememberInAppChat, selectedInAppChat } = await import("@/lib/agent/in-app-chat-selection");
  const mainId = "00000000-0000-4000-8000-000000000001";
  const foreignId = "34f2552b73b34926950fff0b895a9841";
  clearInAppChatSelection();
  clearAgentChatHistoryCache();
  rememberInAppChat("owner", foreignId);

  vi.mocked(ApiService.listAgentChatConversations).mockImplementation(async () => Response.json({
    conversations: [{ id: mainId, title: "One", status: "active", message_count: 1, is_main_chat: true }],
  }));
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    if (conversationId === foreignId) {
      return Response.json({ detail: "Conversation not found." }, { status: 404 });
    }
    return Response.json({
      conversation_id: mainId,
      messages: [{ id: "m-main", conversation_id: mainId, role: "assistant", content: "Safe main chat fallback", created_at: "2030-10-14T10:00:00Z" }],
    });
  });

  workspace();
  await screen.findByText("Safe main chat fallback");
  expect(selectedInAppChat("owner")).toBeNull();

  // A push tap for another foreign conversation while already on `/` must also be ignored
  // and clear the foreign selection pointer without leaving the current conversation.
  const foreignTapId = "44f2552b-73b3-4926-950f-ff0b895a9842";
  vi.mocked(ApiService.getAgentChatHistory).mockImplementation(async ({ conversationId }) => {
    if (conversationId === foreignTapId) {
      return Response.json({ detail: "Conversation not found." }, { status: 404 });
    }
    return Response.json({
      conversation_id: mainId,
      messages: [{ id: "m-main", conversation_id: mainId, role: "assistant", content: "Safe main chat fallback", created_at: "2030-10-14T10:00:00Z" }],
    });
  });
  act(() => {
    rememberInAppChat("owner", foreignTapId);
    requestOpenAgentConversation("owner", foreignTapId);
  });
  await waitFor(() => {
    expect(ApiService.getAgentChatHistory).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: foreignTapId }),
    );
    expect(selectedInAppChat("owner")).toBeNull();
  });
  expect(screen.getByText("Safe main chat fallback")).toBeInTheDocument();
}, 15_000);
