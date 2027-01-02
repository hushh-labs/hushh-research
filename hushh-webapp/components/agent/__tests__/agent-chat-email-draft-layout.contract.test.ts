import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { publishValidatedAuthSessionPrincipal, snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { titleRevision } from "@/lib/agent/chat-navigation";
import { isUntitledConversationTitle } from "@/lib/agent/agent-chat-history-cache";
import type { ComponentProps } from "react";
import type { EmailDraftCard } from "@/components/agent/email-draft-card";
import { createSourceBoundEmailReply } from "@/lib/chat/email-draft-review";
import { keptEmailSlotId } from "@/lib/chat/kept-email-draft";
import { EMAIL_DRAFT_SLOTS, newEmailDraft } from "@/lib/chat/open-email-drafts";
import { EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import { AgentChatDeleteError, chatDeleteFailureCause } from "@/lib/services/agent-chat-client";

const source = readFileSync(
  join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
  "utf8",
);
const transformsSource = readFileSync(
  join(process.cwd(), "components/agent/workspace/agent-message-transforms.ts"),
  "utf8",
);
const bubbleSource = readFileSync(
  join(process.cwd(), "components/agent/workspace/agent-bubble.tsx"),
  "utf8",
);
const workspaceUnitSource = `${source}\n${transformsSource}\n${bubbleSource}`;

// Execute the authored render callback and actual reply adapter; the element
// factory observes props without mounting the native workspace or copying policy.
function renderedEmailDraft(input: {
  draft: EmailDraft; workflowId?: string; kycEnvelope?: { to: string; subject: string };
}): ComponentProps<typeof EmailDraftCard> {
  const start = source.indexOf("  const renderEmailDraftCard = (open: OpenEmailDraft) => {");
  const end = source.indexOf("\n  };", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const compiled = ts.transpileModule(source.slice(start, end + "\n  };".length) + "\nreturn renderEmailDraftCard(open);", {
    fileName: "email-draft-render.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React, jsxFactory: "element" },
  }).outputText;
  const deps = {
    element: (_type: unknown, props: unknown, ...children: unknown[]) => ({ props, children }),
    OpenEmailDraftCard: "OpenEmailDraftCard",
    open: { ...newEmailDraft({ slot: 0, openedAt: 0, instruction: "Review the reply", initialValue: input.draft,
      workflowId: input.workflowId ?? null, envelope: input.kycEnvelope ?? null }) },
    workspaceOwnerIdRef: { current: "draft-owner" },
    emailScopeRef: { current: { ownerId: "draft-owner", epoch: snapshotVaultSessionEpoch() } },
    isVaultSessionEpochCurrent, mailReplyBindings: {}, applicationOwnerId: "draft-owner", vaultOwnerToken: null,
    closeEmailDraft: vi.fn(), handleEmailSendStarted: vi.fn(), handleEmailDraftChange: vi.fn(),
    handleEmailDrafting: vi.fn(), refreshMailReply: vi.fn(), openConnectorSurface: vi.fn(),
    runDirectiveConnect: vi.fn(),
    gmailSendConnect: { pending: null }, createSourceBoundEmailReply,
    // What the workspace resolves before rendering: unrenewed, the draft as opened.
    emailDraftReply: () => ({ sourceMailRef: input.draft.sourceMailRef, envelope: input.draft, renewal: undefined }),
  };
  const tree = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as {
    children: { props: ComponentProps<typeof EmailDraftCard> }[];
  };
  return tree.children[0].props;
}

// Select the actual declarations once. Adjacent features and comment wording
// must not change which callbacks run in the isolated history fixture.
const historyProgram = (() => {
  const file = ts.createSourceFile("workspace.tsx", source, ts.ScriptTarget.ES2022);
  const workspace = file.statements.filter(ts.isFunctionDeclaration)
    .find((fn) => fn.name?.text === "AgentChatWorkspace");
  const names = new Set([
    "CHAT_RENAME_NOTICE", "draftTitleRef",
    "historyListRequest", "historyActionRequest", "loadConversationList",
    "offerRenameUndo", "handleRenameConversation", "handleDeleteConversation",
  ]);
  const statements = [...file.statements, ...(workspace?.body?.statements ?? [])]
    .filter(ts.isVariableStatement)
    .filter((statement) => statement.declarationList.declarations.some(
      (decl) => ts.isIdentifier(decl.name) && names.has(decl.name.text),
    ));
  if (statements.length !== names.size) throw new Error("Workspace history declarations changed");
  const program = statements.map((statement) => statement.getText(file)).join("\n");
  return ts.transpileModule(program + "\nreturn { draftTitleRef, loadConversationList, handleRenameConversation, handleDeleteConversation };",
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
})();

// Execute the same workspace callbacks at their service ports. The native
// workspace cannot be mounted here; no authorization logic is copied to this fixture.
function historyCallbacks() {
  const session = { forgetComposerDraft: vi.fn() };
  publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 });
  const deps = {
    useCallback: <T,>(callback: T) => callback,
    useRef: <T,>(value: T) => ({ current: value }),
    applicationOwnerId: "history-owner", user: { uid: "history-owner" },
    workspaceOwnerIdRef: { current: "history-owner" },
    historyListOwner: { current: null as { auth: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionOwner>>; epoch: number } | null },
    snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent,
    snapshotVaultSessionEpoch, isVaultSessionEpochCurrent,
    getVaultOwnerToken: () => "synthetic-capability",
    vaultKeyRef: { current: "synthetic-key" },
    pkmCaptureReadinessRef: { current: { authLoading: false, sessionVerificationRequired: false, isVaultUnlocked: true } },
    titleRevision, isUntitledConversationTitle, updateAgentChatConversation: vi.fn(), dispatchAgentChatTitlesChanged: vi.fn(),
    clearTitleReconcile: vi.fn(), patchAgentChatHistoryConversation: vi.fn(),
    warmAgentChatHistoryCache: vi.fn(), renameAgentChatConversation: vi.fn(), deleteAgentChatConversation: vi.fn(),
    clearAgentChatHistoryCache: vi.fn(), dropKeptEmailDraft: vi.fn(), EMAIL_DRAFT_SLOTS, keptEmailSlotId,
    setRefreshingHistoryList: vi.fn(),
    setConversations: vi.fn(), setTotalFocusedConversationsCount: vi.fn(), setIsLoadingHistory: vi.fn(), setHistoryActionPendingId: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), promise: vi.fn() },
    conversations: [{ id: "selected-chat", is_main_chat: false }],
    historyInteractionDisabled: false, conversationId: "selected-chat", conversationIdRef: { current: "selected-chat" },
    pinnedOneConversationIdRef: { current: null as string | null },
    pendingMainChatIdRef: { current: null as string | null },
    setPendingMainChatId: vi.fn(),
    currentDraftRef: { current: { input: "Unsent synthetic draft", attachment: { text: "Synthetic attachment" } } },
    useOneConversationSession: { getState: () => session },
    chatMemory: { withdrawConversation: vi.fn(async () => undefined) },
    handleHistoryDrawerOpenChange: vi.fn(), handleCreateNewChat: vi.fn(),
    AgentChatDeleteError, chatDeleteFailureCause,
  };
  const callbacks = new Function(...Object.keys(deps), historyProgram)(...Object.values(deps)) as {
    draftTitleRef: { current: { conversationId: string; title: string } | null };
    loadConversationList: () => Promise<unknown>;
    handleRenameConversation: (id: string, title: string) => Promise<void>;
    handleDeleteConversation: (id: string) => Promise<void>;
  };
  return { callbacks, deps, session };
}

describe("History caller authority", () => {
  it("keeps the sidebar pending until the latest list refresh settles", async () => {
    const { callbacks, deps } = historyCallbacks();
    let finish!: () => void;
    let finishLatest!: () => void;
    deps.warmAgentChatHistoryCache
      .mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ conversations: [] }); }))
      .mockReturnValueOnce(new Promise(resolve => { finishLatest = () => resolve({ conversations: [] }); }));
    const earlier = callbacks.loadConversationList();
    const latest = callbacks.loadConversationList();
    finish();
    await earlier;
    expect(deps.setRefreshingHistoryList).toHaveBeenLastCalledWith(true);
    expect(deps.setConversations).not.toHaveBeenCalled();
    finishLatest();
    await latest;
    expect(deps.setRefreshingHistoryList).toHaveBeenLastCalledWith(false);
    expect(deps.setConversations).toHaveBeenCalledWith([]);
    publishValidatedAuthSessionPrincipal(null);
  });

  it.each(["current", "owner ABA", "vault change"])("publishes deferred list and rename only for %s", async (transition) => {
    const { callbacks, deps } = historyCallbacks();
    const admittedAuth = snapshotValidatedAuthSessionOwner();
    const admittedEpoch = snapshotVaultSessionEpoch();
    let settleList!: (value: { conversations: { id: string }[] }) => void;
    let settleRename!: (value: { id: string }) => void;
    deps.warmAgentChatHistoryCache.mockReturnValueOnce(new Promise(resolve => { settleList = resolve; }));
    deps.renameAgentChatConversation.mockReturnValueOnce(new Promise(resolve => { settleRename = resolve; }));
    deps.warmAgentChatHistoryCache.mockResolvedValue({ conversations: [] });
    const list = callbacks.loadConversationList();
    callbacks.draftTitleRef.current = { conversationId: "selected-chat", title: "Unsent title" };
    const rename = callbacks.handleRenameConversation("selected-chat", "Synthetic title");
    expect(callbacks.draftTitleRef.current).toBeNull();
    deps.setIsLoadingHistory.mockClear(); deps.setHistoryActionPendingId.mockClear();
    if (transition === "owner ABA") {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "another-owner", ownerId: "another-owner", accountGeneration: 0 }); publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 });
    } else if (transition === "vault change") advanceVaultSessionEpoch();
    settleList({ conversations: [{ id: "selected-chat" }] }); settleRename({ id: "selected-chat" });
    await Promise.all([list, rename]);
    if (transition === "current") {
      expect(deps.setConversations).toHaveBeenCalled();
      expect(deps.toast.success).not.toHaveBeenCalled();
      expect(deps.dispatchAgentChatTitlesChanged).toHaveBeenCalledExactlyOnceWith("history-owner");
      expect(deps.historyListOwner.current).toEqual({ auth: admittedAuth, epoch: admittedEpoch });
    } else {
      expect(deps.setConversations).not.toHaveBeenCalled();
      expect(deps.toast.success).not.toHaveBeenCalled();
      expect(deps.dispatchAgentChatTitlesChanged).not.toHaveBeenCalled();
      expect(deps.setIsLoadingHistory).not.toHaveBeenCalled();
      expect(deps.setHistoryActionPendingId).not.toHaveBeenCalled();
      expect(deps.historyListOwner.current).toBeNull();
    }
    publishValidatedAuthSessionPrincipal(null);
  });

  it.each(["current", "changed owner", "stale"])("undo submits the exact server revision once for %s", async mode => {
    const {callbacks, deps} = historyCallbacks();
    const revision = crypto.randomUUID();
    const id = "selected-chat";
    deps.warmAgentChatHistoryCache.mockResolvedValue({ conversations: [] });
    deps.renameAgentChatConversation.mockResolvedValue({ id, title: "New", is_main_chat:false, undoable:true, title_revision:revision });
    await callbacks.handleRenameConversation(id, "New");
    const undo = deps.toast.success.mock.calls[0][1].action.onClick;
    if (mode === "changed owner") publishValidatedAuthSessionPrincipal(null);
    if (mode === "stale") deps.updateAgentChatConversation.mockRejectedValue(new Error("conflict"));
    else deps.updateAgentChatConversation.mockResolvedValue({ id, title:"Old", undoable:false, title_revision:null });
    await Promise.all([undo(),undo()]);
    expect(deps.updateAgentChatConversation).toHaveBeenCalledTimes(mode === "changed owner" ? 0 : 1);
    if (mode !== "changed owner") {
      const body = deps.updateAgentChatConversation.mock.calls[0][0];
      expect(body).toMatchObject({conversationId:id, undoTitleRevision:revision});
      expect(body).not.toHaveProperty("title");
    }
    expect(deps.toast.success).toHaveBeenCalledTimes(mode === "current" ? 2 : 1);
    expect(deps.dispatchAgentChatTitlesChanged).toHaveBeenCalledTimes(mode === "current" ? 2 : 1);
    expect(deps.toast.error).toHaveBeenCalledTimes(mode === "stale" ? 1 : 0);
    publishValidatedAuthSessionPrincipal(null);
  });

  it("refuses unresolved and pinned targets before any local deletion effect", async () => {
    const { callbacks, deps } = historyCallbacks();
    await expect(callbacks.handleDeleteConversation("missing")).rejects.toThrow("CHAT_IDENTITY_PROTECTED");
    deps.pinnedOneConversationIdRef.current = "selected-chat";
    await expect(callbacks.handleDeleteConversation("selected-chat")).rejects.toThrow("CHAT_IDENTITY_PROTECTED");
    expect(deps.deleteAgentChatConversation).not.toHaveBeenCalled();
    expect(deps.chatMemory.withdrawConversation).not.toHaveBeenCalled();
    publishValidatedAuthSessionPrincipal(null);
  });

  it("withdraws memory after a confirmed delete even when the vault session moved on", async () => {
    const { callbacks, deps } = historyCallbacks();
    let release!: () => void;
    deps.deleteAgentChatConversation.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const pending = callbacks.handleDeleteConversation("selected-chat");
    await Promise.resolve();
    expect(deps.chatMemory.withdrawConversation).not.toHaveBeenCalled();
    advanceVaultSessionEpoch();
    release();
    await pending.catch(() => undefined);
    expect(deps.chatMemory.withdrawConversation).toHaveBeenCalledExactlyOnceWith("selected-chat");
    publishValidatedAuthSessionPrincipal(null);
  });

  it("preserves text and attachment until deletion commits", async () => {
    const { callbacks, deps, session } = historyCallbacks();
    const draft = structuredClone(deps.currentDraftRef.current);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    deps.deleteAgentChatConversation.mockRejectedValueOnce(new AgentChatDeleteError({
      message: "upstream connect error", status: 503, requestId: "req-synthetic-503",
    }));
    await expect(callbacks.handleDeleteConversation("selected-chat")).rejects.toThrow("CHAT_DELETE_FAILED");
    // A refused delete keeps the chat and its memory: nothing is withdrawn.
    expect(deps.chatMemory.withdrawConversation).not.toHaveBeenCalled();
    expect(deps.toast.error).toHaveBeenCalledExactlyOnceWith(
      "Could not delete chat. Your private agent did not answer. Try again in a moment.",
    );
    expect(warn).toHaveBeenCalledWith("[one-chat] chat delete failed", { status: 503, requestId: "req-synthetic-503" });
    warn.mockRestore();
    expect(deps.currentDraftRef.current).toEqual(draft);
    expect(session.forgetComposerDraft).not.toHaveBeenCalled();
    expect(deps.dropKeptEmailDraft).not.toHaveBeenCalled();
    expect(deps.handleCreateNewChat).not.toHaveBeenCalled();
    expect(deps.setConversations).not.toHaveBeenCalled();
    deps.deleteAgentChatConversation.mockResolvedValueOnce(undefined);
    deps.warmAgentChatHistoryCache.mockResolvedValue({ conversations: [] });
    await callbacks.handleDeleteConversation("selected-chat");
    expect(deps.chatMemory.withdrawConversation).toHaveBeenCalledExactlyOnceWith("selected-chat");
    expect(session.forgetComposerDraft).toHaveBeenCalledExactlyOnceWith("history-owner", "selected-chat");
    // Every email the chat kept goes with it, not only the first.
    expect(deps.dropKeptEmailDraft.mock.calls).toEqual(
      EMAIL_DRAFT_SLOTS.map((slot) => ["history-owner", keptEmailSlotId("selected-chat", slot)]));
    expect(deps.dropKeptEmailDraft).toHaveBeenCalledWith("history-owner", "selected-chat");
    expect(session.forgetComposerDraft.mock.invocationCallOrder[0]).toBeLessThan(deps.handleCreateNewChat.mock.invocationCallOrder[0]);
    expect(deps.handleCreateNewChat).toHaveBeenCalledWith({
      triggerMemory: false,
      oneStreamDraft: false,
    });
    expect(deps.setConversations).toHaveBeenCalledTimes(1);
    expect(deps.clearAgentChatHistoryCache).toHaveBeenCalledWith("history-owner", { includeDevice: true });
    expect(deps.clearAgentChatHistoryCache.mock.invocationCallOrder[0]).toBeLessThan(deps.warmAgentChatHistoryCache.mock.invocationCallOrder[0]);
    publishValidatedAuthSessionPrincipal(null);
  });
});

describe("Initial history warm return", () => {
  it.each(["current", "payload update", "owner ABA", "vault change", "cache invalidation"])(
    "acknowledges an already-rendered initial snapshot and fences %s", (transition) => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 });
      const snapshot = { ownerId: "history-owner", cacheGeneration: "original",
        conversations: [{ id: "selected-chat" }], latestConversationId: "selected-chat",
        latestMessages: [{ id: "cached", text: "Existing reply" }], isFresh: true };
      let current = snapshot;
      let invalidated: typeof snapshot | null = null;
      const historyListOwner = { current: null as { auth: NonNullable<ReturnType<typeof snapshotValidatedAuthSessionOwner>>; epoch: number } | null };
      const deps = {
        initialActiveSession: null, isVaultUnlocked: true, applicationOwnerId: "history-owner",
        initialSelectedConversationId: "selected-chat", initialHistorySnapshot: snapshot,
        peekAgentChatConversationMessages: vi.fn(), historyListOwner,
        snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent,
        vaultSessionEpoch: snapshotVaultSessionEpoch(), isVaultSessionEpochCurrent, snapshotVaultSessionEpoch,
        isAgentChatHistorySnapshotCurrent: (_owner: string, value: typeof snapshot) => value !== invalidated,
        storedMessagesToAgentMessages: vi.fn((messages: unknown[]) => messages),
        createGreetingMessage: () => ({ id: "greeting" }),
        useState: (initialize: () => unknown) => [initialize(), vi.fn()],
        peekAgentChatHistoryCache: () => current,
        applyCachedHistorySnapshot: vi.fn(),
      };
      const initialStart = source.indexOf("  const [messages, setMessages] = useState<AgentMessage[]>(() => {");
      const initialEnd = source.indexOf("  // Retained live turns", initialStart);
      expect(initialStart).toBeGreaterThan(0); expect(initialEnd).toBeGreaterThan(initialStart);
      const compile = (body: string) => ts.transpileModule(body, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
      }).outputText;
      const initialized = new Function(...Object.keys(deps), compile(source.slice(initialStart, initialEnd) + "\nreturn messages;"))(...Object.values(deps));
      expect(initialized).toEqual([{ ...snapshot.latestMessages[0], restoredFromHistory: true }]);
      if (transition === "payload update") current = { ...snapshot, latestMessages: [{ id: "cached", text: "Updated reply" }] };
      if (transition === "owner ABA") {
        publishValidatedAuthSessionPrincipal({ firebaseUid: "other-owner", ownerId: "other-owner", accountGeneration: 0 });
        publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 });
      }
      if (transition === "vault change") advanceVaultSessionEpoch();
      if (transition === "cache invalidation") {
        invalidated = snapshot;
        current = { ...snapshot, cacheGeneration: "replacement" };
      }
      const start = source.indexOf("    const existingSnap =\n      typeof peekAgentChatHistoryCache");
      const end = source.indexOf("    const restoreEpoch = historyRestoreEpochRef.current;", start);
      expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
      new Function(...Object.keys(deps), compile(source.slice(start, end)))(...Object.values(deps));
      expect(deps.storedMessagesToAgentMessages).toHaveBeenCalledTimes(1);
      if (transition === "current") expect(deps.applyCachedHistorySnapshot).not.toHaveBeenCalled();
      else expect(deps.applyCachedHistorySnapshot).toHaveBeenCalledWith("history-owner", current, expect.any(Object));
      publishValidatedAuthSessionPrincipal(null);
    },
  );

  it.each(["current", "watched turn", "selection", "typed turn", "foreground stream", "owner ABA", "vault change", "cache invalidation", "refresh failure"])(
    "renders expired memory before network and fences %s", async (transition) => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 });
      const start = source.indexOf('    const loadKey = `${applicationOwnerId}:${vaultKeyRef.current ? "unlocked" : "locked"}`;');
      const endMarker = "    setRestoringHistoryList(true);";
      const endIndex = source.indexOf(endMarker, start);
      const end = endIndex >= 0 ? endIndex + endMarker.length : -1;
      expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
      const compiled = ts.transpileModule(source.slice(start, end) + "\nreturn loadRecentConversation;",
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
      const cached = { conversations: [{ id: "selected-chat" }], latestConversationId: "selected-chat", latestMessages: [{ id: "cached" }], isFresh: false };
      let watched = transition === "watched turn";
      if (watched) cached.isFresh = true;
      let chatEpoch = 1, cacheCurrent = true;
      let settle!: (value: typeof cached) => void, fail!: (reason: Error) => void;
      const deps = {
        applicationOwnerId: "history-owner", user: { uid: "history-owner" }, vaultOwnerToken: "synthetic-token", vaultKeyRef: { current: "synthetic-key" },
        skipInitialHistoryLoadRef: { current: false }, historyLoadKeyRef: { current: null }, historyRestoreEpochRef: { current: 1 },
        chatSessionRef: { current: { value: 1, isCurrent: (value: number) => value === chatEpoch } },
        streamAbortControllerRef: { current: null as AbortController | null },
        workspaceOwnerIdRef: { current: "history-owner" }, historyListOwner: { current: null },
        snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, snapshotVaultSessionEpoch, isVaultSessionEpochCurrent,
        peekAgentChatHistoryCache: () => cached,
        isAgentChatHistorySnapshotCurrent: () => cacheCurrent,
        warmAgentChatHistoryCache: vi.fn(() => new Promise<typeof cached>((resolve, reject) => { settle = resolve; fail = reject; })),
        loadAgentChatConversationHistory: vi.fn(async () => [{ id: "refreshed" }]),
        selectedInAppChat: () => "selected-chat", isAgentTurnWatched: () => watched,
        setIsChatLoading: vi.fn(), setActiveToolCalls: vi.fn(),
        responseOutputRef: { current: false }, setHasResponseOutput: vi.fn(), setIsStreaming: vi.fn(), stampNow: () => ({}),
        storedMessagesToAgentMessages: (value: unknown) => value,
        mergePendingConsentMessages: (value: unknown) => value,
        preserveLiveLocationMessages: (value: unknown) => value,
        liveLocationOrigin: { current: null },
        createGreetingMessage: () => ({ id: "greeting" }),
        setConversations: vi.fn(), setTotalFocusedConversationsCount: vi.fn(), setMessages: vi.fn(), updateConversationId: vi.fn(),
        conversationIdRef: { current: "selected-chat" as string | null },
        restoreHistoryConversation: vi.fn(),
        historyReadyForSlotRef: { current: false },
        slotHistoryRetry: 0, lastSlotHistoryRetryRef: { current: 0 }, slotHistoryFailedRef: { current: false },
        setHistoryReadyForSlot: vi.fn(), setRestoringHistoryList: vi.fn(), setIsLoadingHistory: vi.fn(), setSlotHistoryFailed: vi.fn(),
        restorePendingMcpReviews: vi.fn(async () => undefined),
        isPinnedOneStreamConversation: (item: { is_main_chat?: boolean }) => item.is_main_chat === true,
        pendingMainChatIdRef: { current: null },
        setPendingMainChatId: vi.fn(),
        isOneStreamDraftRef: { current: true },
        setIsOneStreamDraft: vi.fn(),
        initialBottomPinPendingRef: { current: false },
        lastInitialPinnedConversationIdRef: { current: null },
        transcriptUserScrollRef: { current: false },
        transcriptStuckToEndRef: { current: false },
        recoveryScrollTopRef: { current: null },
      };
      const restore = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as () => Promise<void>;
      const pending = restore();
      expect(deps.setRestoringHistoryList).toHaveBeenCalledWith(true);
      await vi.waitFor(() => expect(deps.setHistoryReadyForSlot).toHaveBeenCalledWith(true));
      expect(deps.restoreHistoryConversation).toHaveBeenCalledExactlyOnceWith("selected-chat", null);
      expect(deps.warmAgentChatHistoryCache).toHaveBeenCalledTimes(1);
      expect(deps.setIsLoadingHistory).not.toHaveBeenCalledWith(true);
      expect(deps.setMessages.mock.calls[0][0]([])[0]).toEqual({ id: "cached", restoredFromHistory: true });
      if (watched) {
        expect(deps.setMessages.mock.calls[0][0]([])[1]).toMatchObject({ status: "streaming" });
        watched = false;
      }
      deps.restoreHistoryConversation.mockClear();
      deps.setMessages.mockClear(); deps.setConversations.mockClear(); deps.setSlotHistoryFailed.mockClear();
      if (transition === "selection") chatEpoch++;
      if (transition === "typed turn") deps.historyRestoreEpochRef.current++;
      if (transition === "foreground stream") deps.streamAbortControllerRef.current = new AbortController();
      if (transition === "owner ABA") { publishValidatedAuthSessionPrincipal({ firebaseUid: "other-owner", ownerId: "other-owner", accountGeneration: 0 }); publishValidatedAuthSessionPrincipal({ firebaseUid: "history-owner", ownerId: "history-owner", accountGeneration: 0 }); }
      if (transition === "vault change") advanceVaultSessionEpoch();
      if (transition === "cache invalidation") cacheCurrent = false;
      if (transition === "refresh failure") fail(new Error("synthetic refresh failure"));
      else settle(cached);
      await pending;
      if (transition === "current" || transition === "watched turn") {
        expect(deps.restoreHistoryConversation).toHaveBeenCalledExactlyOnceWith("selected-chat", null);
        expect(deps.loadAgentChatConversationHistory).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
        expect(deps.setMessages.mock.calls[0][0]([])).toEqual([{ id: "refreshed", restoredFromHistory: true }]);
      } else {
        expect(deps.restoreHistoryConversation).not.toHaveBeenCalled();
        expect(deps.setMessages).not.toHaveBeenCalled();
      }
      if (transition === "foreground stream") {
        expect(deps.setConversations).toHaveBeenCalledWith(cached.conversations);
        expect(deps.loadAgentChatConversationHistory).not.toHaveBeenCalled();
      }
      if (transition === "current" || transition === "watched turn" || transition === "foreground stream") {
        expect(deps.setSlotHistoryFailed).toHaveBeenCalledExactlyOnceWith(false);
      } else {
        expect(deps.setSlotHistoryFailed).not.toHaveBeenCalled();
      }
      publishValidatedAuthSessionPrincipal(null);
    },
  );
});

describe("Agent Chat email draft layout contract", () => {
  it("keeps a draft in the conversation scroller, then hands send work to a collapsible history item", () => {
    expect(workspaceUnitSource).toContain("emailDraftOpen");
    expect(workspaceUnitSource).toContain("initialInstruction={open.instruction}");
    expect(workspaceUnitSource).toContain(
      "emailDraftInstruction = handoff.emailDraftInstruction?.trim()",
    );
    expect(workspaceUnitSource).toContain("openGmailEmailDraftFromDirective");
    expect(workspaceUnitSource).toContain('event.raw.toolName !== "open_gmail_email_draft"');
    expect(workspaceUnitSource).toContain("mergeOpenEmailDraft(");
    expect(workspaceUnitSource).toContain("autoDraft: !mergedDraft?.body?.trim()");
    expect(workspaceUnitSource).toContain("getGmailInformationRequestReplyPayload");
    expect(workspaceUnitSource).toContain('event.raw.toolName !== "open_gmail_information_request_reply"');
    expect(workspaceUnitSource).toContain(
      '"Reply to the selected Gmail email with appropriate details from my memory."',
    );
    expect(workspaceUnitSource).not.toContain("appropriate details from my PKM");
    expect(workspaceUnitSource).toContain("gmailInformationRequestWorkflowId: gmailInformationRequest.workflow_id");
    expect(workspaceUnitSource).not.toContain("prepareScopedGmailInformationRequestDraft");
    expect(workspaceUnitSource).toContain("autoDraft={open.autoDraft}");
    expect(workspaceUnitSource).toContain("onSendStarted={(draft) => handleEmailSendStarted(open, draft)}");
    expect(workspaceUnitSource).toContain("EmailDeliveryHistoryCard");
    expect(workspaceUnitSource).toContain("bucketEmailDeliveryTimelineItems");
    expect(workspaceUnitSource).toContain("anchorMessageId: assistantMessageId");
    expect(workspaceUnitSource).toContain("renderEmailDrafts((draft) => draft.anchorMessageId === message.id)");
    expect(workspaceUnitSource).toContain("renderEmailDrafts((draft) => !emailDraftIsAnchored(draft))");
    expect(workspaceUnitSource).toContain("sourceBoundReply=");
    expect(workspaceUnitSource).toContain("sourceBoundReply={createSourceBoundEmailReply(");
    expect(workspaceUnitSource).toContain("source.reply_to?.trim() || source.from.trim()");
    expect(workspaceUnitSource).not.toContain("sourceBoundContext=");
    expect(workspaceUnitSource).not.toContain("gmailKycRequestSummary");
    expect(workspaceUnitSource).not.toContain("GmailInformationRequestsService.prepareReply");
    expect(workspaceUnitSource).not.toContain("GmailKycReplyCard");
    expect(workspaceUnitSource).toContain("itemsAfterMessage.get(message.id)");
    expect(workspaceUnitSource).toContain(
      "openGmailEmailDraftFromDirective(toolEvent, assistantMessageId);",
    );
    expect(workspaceUnitSource).toContain("kycInformationSaveConfirmed:");
    expect(workspaceUnitSource).toContain("gmailInformationRequestWorkflowId:");
    expect(workspaceUnitSource).not.toContain(
      "current.filter((message) => message.id !== assistantMessageId)",
    );
    expect(workspaceUnitSource).toContain("setQueuedHandoffPrompt({ text: emailDraftInstruction });");
    expect(workspaceUnitSource).not.toContain('aria-label="Draft an email"');
    expect(workspaceUnitSource).not.toContain(
      'className="shrink-0 border-t border-border/70 bg-background px-3 pt-3 sm:px-5"',
    );
  });

  it.each(["KYC", "generic", "compose"] as const)("preserves the authored %s envelope and reply authority through the send owner", async (kind) => {
    const draft: EmailDraft = { to: "original@example.com", cc: "", bcc: "", subject: "Re: Original", body: "Reviewed reply." };
    const sourceMailRef = "rs1.nX4-qL9_c2VhbGVkLXJlcGx5LXNvdXJjZQ";
    const kycEnvelope = { to: "verifier@example.com", subject: "Re: Verification" };
    const prepare = vi.spyOn(EmailDeliveryService, "prepare").mockResolvedValue({ actionId: "prepared-action", senderToken: "sender-review", expiresAt: null });
    const send = vi.spyOn(EmailDeliveryService, "send").mockResolvedValue({ actionId: "prepared-action", messageId: "sent-message", threadId: "original-thread", outcomeUnknown: false });
    try {
      const props = renderedEmailDraft({ draft: kind === "generic" ? { ...draft, sourceMailRef } : draft,
        ...(kind === "KYC" ? { workflowId: "kyc-workflow", kycEnvelope } : {}) });
      expect(prepare).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(props.sourceBoundEnvelope).toEqual(kind === "KYC" ? kycEnvelope : kind === "generic" ? { ...draft, sourceMailRef } : null);
      if (kind === "compose") {
        expect(props.sourceBoundReply).toBeNull();
        return;
      }
      expect(props.sourceBoundReply?.reportsSendStart).toBe(true);
      await props.sourceBoundReply!.send({ firebaseIdToken: "firebase-token", vaultOwnerToken: "owner-token", idempotencyKey: "reviewed-send",
        draft: { ...draft, to: "redirect@example.com", cc: "extra@example.com", sourceWorkflowId: "other-workflow", sourceMailRef: "untrusted-reference" } });
      const reviewedDraft = prepare.mock.calls[0][0].draft;
      expect(reviewedDraft).toMatchObject(kind === "KYC" ? { sourceWorkflowId: "kyc-workflow", sourceMailRef: undefined }
        : { ...draft, sourceMailRef, sourceWorkflowId: undefined });
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actionId: "prepared-action", senderToken: "sender-review", draft: reviewedDraft }));
      send.mockClear();
      prepare.mockRejectedValueOnce(new Error("Preparation refused"));
      await expect(props.sourceBoundReply!.send({ firebaseIdToken: "firebase-token", vaultOwnerToken: "owner-token", draft, idempotencyKey: "refused-review" })).rejects.toThrow("Preparation refused");
      expect(send).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      send.mockRestore();
    }
  });

  it("keeps the composer open while a mail draft waits for review", () => {
    const block = (start: string, end: string) => {
      const from = source.indexOf(start);
      expect(from).toBeGreaterThan(-1);
      return source.slice(from, source.indexOf(end, from));
    };
    // The composer and its textarea stay usable.
    expect(block("const canSend =", ";")).not.toContain("emailDraftOpen");
    expect(block('aria-label={composerExpanded ? "Expanded message One"', "placeholder=")).not.toContain(
      "emailDraftOpen",
    );
    // Voice turns do not carry the draft, so voice still waits on the card.
    expect(block("const canToggleVoice =", ";")).toContain("!emailDraftOpen");
    // Ordinary follow-ups carry the current draft; meeting turns must not borrow Mail context.
    expect(source).toContain("onChange={handleEmailDraftChange}");
    expect(source).toContain("const toldEmailDraft = options.calendarMeeting ? null : pendingEmailDraftContext(");
    expect(source).toContain("pendingEmailDraft: toldEmailDraft,");
    expect(source).toContain("buildPendingEmailDraftContext(open.live.value,");
    // A revision is not a confirmed KYC save.
    expect(source).toContain(
      "Boolean(gmailKycReplyRequest?.workflow_id) && !emailDraftOpen",
    );
  });

  it("reserves the expanded editor's full action rail on phones without overlapping text", () => {
    expect(source).toContain(
      '"agent-chat-composer-actions flex shrink-0 items-center justify-end gap-1.5"',
    );
    expect(source).not.toContain("absolute bottom-3 right-3");
  });
});

// Execute the authored callbacks: mounting the workspace would require unrelated
// native ports. This checks authority behavior, rather than snapshotting its text.
describe("Mail status owner-session boundary", () => {
  it("fences deferred tokens, ABA owners, duplicate checks and stale completion", async () => {
    const from = source.indexOf("  const getEmailDeliveryAuth =");
    const block = source.slice(from, source.indexOf("\n  useEffect(() => {\n    if (!user || !applicationOwnerId || !isVaultUnlocked || !tokenIsFresh) return;", from));
    const compiled = ts.transpileModule(block + "\nreturn { getEmailDeliveryAuth, checkEmailDeliveryStatus };",
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => { resolve = settle; });
      return { promise, resolve };
    };
    const token = deferred<string>();
    let epoch = 1;
    const emailScopeRef = { current: { ownerId: "owner-a", epoch } };
    const workspaceOwnerIdRef = { current: "owner-a" };
    const emailStatusOperationRef = { current: null };
    const setCheckingEmailActionId = vi.fn();
    const setEmailDeliveryHistory = vi.fn();
    const forgetPendingEmailSendAction = vi.fn();
    const sendStatus = vi.fn();
    const deps = { emailScopeRef, workspaceOwnerIdRef, emailStatusOperationRef,
      emailDeliveryAuthRef: { current: null }, conversationIdRef: { current: "chat" }, reopenKeptEmailDraft: vi.fn(),
      isVaultSessionEpochCurrent: (value: number) => value === epoch,
      applicationOwnerId: "owner-a", user: { uid: "owner-a", getIdToken: vi.fn(() => token.promise) },
      isVaultUnlocked: true, tokenIsFresh: true, checkingEmailActionId: null,
      getVaultOwnerToken: () => "synthetic-owner-token", setCheckingEmailActionId,
      setVaultDialogOpen: vi.fn(), setEmailDeliveryHistory, forgetPendingEmailSendAction,
      EmailDeliveryService: { sendStatus } };
    const callbacks = new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    const replaceOwner = (ownerId: string) => {
      workspaceOwnerIdRef.current = ownerId;
      emailScopeRef.current = { ownerId, epoch: ++epoch };
    };
    const oldAuth = callbacks.getEmailDeliveryAuth();
    replaceOwner("owner-b"); replaceOwner("owner-a");
    token.resolve("synthetic-firebase-token");
    expect(await oldAuth).toBeNull();
    const oldResult = deferred<{ state: string }>();
    const nextResult = deferred<{ state: string }>();
    sendStatus.mockReturnValueOnce(oldResult.promise).mockReturnValueOnce(nextResult.promise);
    const oldCheck = callbacks.checkEmailDeliveryStatus({ actionId: "old-action" });
    await Promise.resolve(); await Promise.resolve();
    await callbacks.checkEmailDeliveryStatus({ actionId: "duplicate-action" });
    expect(sendStatus).toHaveBeenCalledTimes(1);
    replaceOwner("owner-b"); replaceOwner("owner-a");
    const newCheck = callbacks.checkEmailDeliveryStatus({ actionId: "new-action" });
    await Promise.resolve(); await Promise.resolve();
    expect(sendStatus).toHaveBeenCalledTimes(2);
    oldResult.resolve({ state: "sent" });
    await oldCheck;
    expect(setEmailDeliveryHistory).not.toHaveBeenCalled();
    expect(forgetPendingEmailSendAction).not.toHaveBeenCalled();
    expect(setCheckingEmailActionId).toHaveBeenLastCalledWith("new-action");
    nextResult.resolve({ state: "sent" });
    await newCheck;
    expect(forgetPendingEmailSendAction).toHaveBeenCalledExactlyOnceWith("owner-a", "new-action");
    expect(setEmailDeliveryHistory).toHaveBeenCalledTimes(1);
    expect(setCheckingEmailActionId).toHaveBeenLastCalledWith(null);
    // A same-owner unlock must release stale checking UI without erasing history.
    const resetStart = source.indexOf("  useEffect(() => {", source.indexOf("const emailHistoryOwnerRef ="));
    const reset = source.slice(resetStart, source.indexOf("  const [activeFrontendToolCount", resetStart));
    expect(reset).toContain("[applicationOwnerId, vaultSessionEpoch]");
    const resetDeps = { applicationOwnerId: deps.applicationOwnerId, user: deps.user, vaultSessionEpoch: ++epoch,
      emailStatusOperationRef, setCheckingEmailActionId,
      emailHistoryOwnerRef: { current: "owner-a" }, emailDeliveryActionByAttemptRef: { current: new Map() },
      setEmailDeliveryHistory, useEffect: (callback: () => void) => callback() };
    setCheckingEmailActionId.mockClear(); setEmailDeliveryHistory.mockClear();
    new Function(...Object.keys(resetDeps), ts.transpileModule(reset, {}).outputText)(...Object.values(resetDeps));
    expect(setCheckingEmailActionId).toHaveBeenCalledExactlyOnceWith(null);
    expect(emailStatusOperationRef.current).toBeNull();
    expect(setEmailDeliveryHistory).not.toHaveBeenCalled();
  });
});
