import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MessageSafetyService } from "@/lib/services/message-safety-service";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { toast } from "sonner";

import {
  AgentDockProvider,
  AgentDockVoiceBoundary,
} from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { DirectMessagesPage as ProductionDirectMessagesPage } from "@/components/direct-messages/direct-messages-page";
import type { ComponentProps } from "react";
import type { AppPageShell } from "@/components/app-ui/app-page-shell";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { CacheService } from "@/lib/services/cache-service";
import { DirectMessagesServiceRequestError } from "@/lib/services/direct-messages-service";
import { MessagesDraftService } from "@/lib/services/messages-draft-service";
import { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";
import { Capacitor } from "@capacitor/core";
import { NativeAttachmentReadError } from "@/lib/services/native-attachment-picker";
import { VaultContext } from "@/lib/vault/vault-context";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import type { ConnectionSummaryEntry } from "@/lib/services/connections-service";
import { publishPendingAuthSessionIdentity, publishValidatedAuthSessionOwner, snapshotAuthSessionGeneration } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { registerDirectMessageVideoCases, registerDirectMessagePhotoPreviewCase, registerDirectMessageReplyCases, registerDirectMessageVoiceCases } from "./direct-message-media-cases";

const mocks = vi.hoisted(() => {
  const conversation = {
    id: "conversation-1",
    peerPersonRef: "person-1",
    peerDisplayName: "Ankit Kumar Singh",
    peerPhotoUrl: null,
    createdAt: "2026-10-06T10:00:00.000Z",
    lastMessageAt: null,
    latestMessage: null,
    unreadCount: 0,
  };

  return {
    commandActive: false,
    commandPhase: "idle",
    voiceActive: false,
    navigateSelection: vi.fn(),
    router: { push: vi.fn(), replace: vi.fn() },
    user: {
      uid: "viewer-1",
      getIdToken: vi.fn().mockResolvedValue("test-token"),
    },
    conversation,
    search: "person=person-1",
    signedIn: true,
    listConversations: vi.fn(),
    getChatPreferences: vi.fn(),
    setChatMuted: vi.fn(),
    setChatFavorite: vi.fn(),
    listConnectionsPage: vi.fn(),
    getConversationWithPerson: vi.fn(),
    getConversationMessages: vi.fn(),
    getAttachment: vi.fn(),
    getViewerProfile: vi.fn(),
    markConversationRead: vi.fn(),
    acknowledgeDelivery: vi.fn(),
    captureStart: vi.fn(), captureFinish: vi.fn(), captureCancel: vi.fn(),
    captureInstances: [] as unknown[],
    openEvents: vi.fn(),
    liveMessageEvents: false,
    sendMessage: vi.fn(),
    sharedSend: null as null | ((content: string, clientMessageId: string) => Promise<void>),
    captureSharedReview: false,
    sharedReview: null as null | { onRequestAnother?: () => void; onShareAgain?: () => void },
    resolveHref: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    deleteConversation: vi.fn(),
    updateConversationPreferences: vi.fn(),
    reactToMessage: vi.fn(),
    removeReaction: vi.fn(),
    morphyToast: { error: vi.fn(), info: vi.fn(), promise: vi.fn(), success: vi.fn() },
    copyClipboard: vi.fn(),
    requestAgentConversationAfterRoute: vi.fn(),
  };
});
const attachmentPickerMocks = vi.hoisted(() => ({ photos: vi.fn(), files: vi.fn() }));
vi.mock("@/lib/services/native-attachment-picker", () => ({
  NativeAttachmentReadError: class extends Error {},
  captureNativeCameraPhoto: vi.fn(),
  captureNativePhotos: attachmentPickerMocks.photos,
  pickNativeIosFiles: attachmentPickerMocks.files,
}));
vi.mock("@/lib/voice/command-capture", () => ({ CommandCapture: class {
  constructor() { mocks.captureInstances.push(this); }
  start(...args: unknown[]) { return mocks.captureStart(...args); }
  finish() { return mocks.captureFinish(); }
  cancel() { return mocks.captureCancel(); }
} }));

vi.mock("@/components/agent/location-command-provider", () => ({
  useOptionalLocationCommand: () => ({ active: mocks.commandActive, view: { phase: mocks.commandPhase } }),
}));

vi.mock("@/components/one-voice/voice-session-provider", () => ({
  useOptionalVoiceSession: () => ({ state: { phase: mocks.voiceActive ? "live" : "idle", error: null } }),
}));

vi.mock("@/lib/direct-messages/navigate-direct-message", () => ({
  resolveDirectMessageHref: (...args: unknown[]) => mocks.resolveHref(...args),
  navigateDirectMessage: (router: { push: (href: string) => void }, selection: unknown) => {
    mocks.navigateSelection(selection);
    router.push("/one/messages?token=dm1.fixture");
  },
}));

vi.mock("@/components/direct-messages/direct-message-share-request-dialogs", async importOriginal => {
  const actual = await importOriginal<typeof import("@/components/direct-messages/direct-message-share-request-dialogs")>();
  return { ...actual, DirectMessageAnswerRequestDialog: ({ onSendOpaqueMessage, presentation, onOpenChange }: {
    onSendOpaqueMessage: (content: string, clientMessageId: string) => Promise<void>;
    presentation?: "question" | "document";
    onOpenChange: (open: boolean) => void;
  }) => {
    mocks.sharedSend = onSendOpaqueMessage;
    return mocks.captureSharedReview && presentation === "question"
      ? <div data-testid="terminal-question-review"><button onClick={() => onOpenChange(false)}>Close review</button></div>
      : <div data-testid="answer-request-dialog" data-presentation={presentation} />;
  },
  DirectMessageLocationShareDialog: (props: ComponentProps<typeof actual.DirectMessageLocationShareDialog>) =>
    mocks.captureSharedReview
      ? <div data-testid="terminal-location-review"><button onClick={() => props.onOpenChange(false)}>Close review</button></div>
      : <actual.DirectMessageLocationShareDialog {...props} />,
  };
});

vi.mock("@/components/direct-messages/direct-message-shared-content", async importOriginal => {
  const actual = await importOriginal<typeof import("@/components/direct-messages/direct-message-shared-content")>();
  return { ...actual, DirectMessageSharedContent: (props: ComponentProps<typeof actual.DirectMessageSharedContent>) => {
    if (!mocks.captureSharedReview) return <actual.DirectMessageSharedContent {...props} />;
    mocks.sharedReview = { onRequestAnother: props.onRequestAnother, onShareAgain: props.onShareAgain };
    return <div>
      <button disabled={!props.onRequestAnother} onClick={props.onRequestAnother}>Review another request</button>
      <button disabled={!props.onShareAgain} onClick={props.onShareAgain}>Review another share</button>
    </div>;
  } };
});

vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: mocks.signedIn ? mocks.user : null,
    // Generation-0 fixtures: the application owner equals the Firebase UID.
    userId: mocks.signedIn ? mocks.user.uid : null,
    loading: false,
  }),
}));

vi.mock("@/lib/services/direct-message-preferences-service", () => ({
  DirectMessagePreferencesService: { get: mocks.getChatPreferences, setMuted: mocks.setChatMuted, setFavorite: mocks.setChatFavorite },
}));

vi.mock("@/components/app-ui/app-page-shell", () => ({
  AppPageShell: ({ children, nativeTest }: ComponentProps<typeof AppPageShell>) => (
    <div data-testid="route-readiness" data-state={nativeTest?.dataState}
      data-error-code={nativeTest?.errorCode}>{children}</div>
  ),
}));

vi.mock("@/components/connections/connection-person-avatar", () => ({
  ConnectionPersonAvatar: ({ label }: { label: string }) => <span>{label}</span>,
}));

vi.mock("@/components/agent/chat-message-styles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/agent/chat-message-styles")>();
  return {
    ...actual,
    OneChatBubble: ({ children, tone: _tone, ...props }: { children: React.ReactNode; tone?: string } & React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  };
});

vi.mock("@/lib/direct-messages/direct-message-events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/direct-messages/direct-message-events")>();
  return {
    dispatchDirectMessagesUpdated: (...args: Parameters<typeof actual.dispatchDirectMessagesUpdated>) => {
      if (mocks.liveMessageEvents) actual.dispatchDirectMessagesUpdated(...args);
    },
    subscribeToDirectMessagesUpdated: (...args: Parameters<typeof actual.subscribeToDirectMessagesUpdated>) =>
      mocks.liveMessageEvents ? actual.subscribeToDirectMessagesUpdated(...args) : () => undefined,
  };
});

vi.mock("@/lib/agent/agent-voice-settings", () => ({
  requestAgentConversationAfterRoute: (...args: unknown[]) =>
    mocks.requestAgentConversationAfterRoute(...args),
}));

vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: mocks.morphyToast,
}));
vi.mock("@/lib/utils/clipboard", () => ({ copyToClipboard: mocks.copyClipboard }));

// The recipient viewer's unlock/decryption lifecycle has its own production
// component tests. This suite verifies Chat never renders/indexes its envelope.
vi.mock("@/components/wallet/wallet-shared-card-message", () => ({
  WalletSharedCardMessage: () => <section aria-label="Shared payment card">Shared payment card</section>,
}));

vi.mock("@/lib/services/direct-messages-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/direct-messages-service")>()),
  DirectMessagesService: {
    listConversations: (...args: unknown[]) => mocks.listConversations(...args),
    getConversationWithPerson: (...args: unknown[]) =>
      mocks.getConversationWithPerson(...args),
    getConversationMessages: (...args: unknown[]) =>
      mocks.getConversationMessages(...args),
    getAttachment: (...args: unknown[]) => mocks.getAttachment(...args),
    markConversationRead: (...args: unknown[]) =>
      mocks.markConversationRead(...args),
    acknowledgeDelivery: (...args: unknown[]) => mocks.acknowledgeDelivery(...args),
    openEvents: (...args: unknown[]) => mocks.openEvents(...args),
    sendMessage: (...args: unknown[]) => mocks.sendMessage(...args),
    editMessage: (...args: unknown[]) => mocks.editMessage(...args),
    deleteMessage: (...args: unknown[]) => mocks.deleteMessage(...args),
    deleteConversation: (...args: unknown[]) => mocks.deleteConversation(...args),
    updateConversationPreferences: (...args: unknown[]) => mocks.updateConversationPreferences(...args),
    reactToMessage: (...args: unknown[]) => mocks.reactToMessage(...args),
    removeReaction: (...args: unknown[]) => mocks.removeReaction(...args),
  },
}));

vi.mock("@/lib/services/person-profile-service", () => ({
  PersonProfileService: { getViewer: (...args: unknown[]) => mocks.getViewerProfile(...args) },
}));

vi.mock("@/lib/services/connections-service", () => ({
  ConnectionsService: { listConnectionsPage: (...args: unknown[]) => mocks.listConnectionsPage(...args) },
}));

const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function validVoiceWav() {
  const bytes = new Uint8Array(32044), view = new DataView(bytes.buffer);
  for (const [offset, tag] of [[0, "RIFF"], [8, "WAVE"], [12, "fmt "], [36, "data"]] as const) bytes.set(new TextEncoder().encode(tag), offset);
  view.setUint32(4, 32036, true); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); view.setUint32(40, 32000, true);
  return bytes;
}
const visibleMessage = {
  id: "visible-message", conversationId: "conversation-1", senderIsViewer: false,
  content: "Visible unread message", createdAt: "2026-10-06T10:01:00.000Z", readAt: null,
};
const connectedPerson: ConnectionSummaryEntry = { connectionId: "accepted-connection", userId: "connected-user", publicPersonRef: "connected-person", displayName: "Divya", photoUrl: null, createdAt: null };
function acceptedPage(items: ConnectionSummaryEntry[], page = 1, hasMore = false) {
  return { items, page, hasMore, totalCount: items.length, audience: "all" as const };
}

function exposeLatestMessage() {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const measure = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    if (this.dataset.testid === "direct-message-list") return new DOMRect(0, 0, 320, 400);
    if (this.parentElement?.dataset.testid === "direct-message-list" && this === this.parentElement.lastElementChild) return new DOMRect(0, 399, 320, 1);
    return measure.call(this);
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve() {}
    disconnect() {}
  });
}

function ConnectionThread() {
  return (
    <AgentDockProvider>
      <AgentDockVoiceBoundary>
        <AgentBarSurface data-testid="shared-chat-dock">
          <span>Talk to One</span>
        </AgentBarSurface>
      </AgentDockVoiceBoundary>
      <DirectMessagesPage />
    </AgentDockProvider>
  );
}

function renderConnectionThread() {
  return render(<ConnectionThread />);
}

const thread = () => within(screen.getByTestId("direct-message-list"));
const findInThread = async (text: string | RegExp) =>
  within(await screen.findByTestId("direct-message-list")).findByText(text);

function connectionThread() { return <ConnectionThread />; }

function DirectMessagesPage() {
  const params = new URLSearchParams(mocks.search);
  const conversation = params.get("conversation");
  const person = params.get("person");
  return <ProductionDirectMessagesPage selection={conversation ? { kind: "conversation", ref: conversation } : person ? { kind: "person", ref: person } : null} />;
}

describe("DirectMessagesPage", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    for (const item of toast.getToasts()) toast.dismiss(item.id);
    mocks.user = { uid: "viewer-1", getIdToken: vi.fn().mockResolvedValue("test-token") };
    act(() => {
      advanceVaultSessionEpoch();
      publishValidatedAuthSessionOwner("viewer-1");
    });
    mocks.search = "person=person-1";
    mocks.signedIn = true;
    mocks.commandActive = false;
    mocks.commandPhase = "idle";
    mocks.voiceActive = false;
    mocks.router.push.mockReset();
    mocks.router.replace.mockReset();
    mocks.sharedSend = null;
    mocks.captureSharedReview = false;
    mocks.sharedReview = null;
    mocks.resolveHref.mockReset().mockResolvedValue("/one/messages?token=dm1.fixture");
    mocks.user.getIdToken.mockReset().mockResolvedValue("test-token");
    mocks.query = "person=person-1";
    mocks.liveMessageEvents = false;
    mocks.getViewerProfile.mockReset().mockResolvedValue({ personRef: "person-1", relationship: { status: "connected" }, contactEmail: null, contactPhoneNumber: null });
    mocks.listConversations.mockResolvedValue({
      items: [mocks.conversation],
      unreadCount: 0,
    });
    mocks.listConnectionsPage.mockReset().mockResolvedValue({
      items: [{ connectionId: "connection-new", userId: "viewer-2", publicPersonRef: "person-new",
        displayName: "Divya", photoUrl: null, createdAt: null }],
      page: 1, hasMore: false, totalCount: 1, audience: "all",
    });
    mocks.getConversationWithPerson.mockResolvedValue({
      conversation: mocks.conversation,
      peerPersonRef: "person-1",
      peerDisplayName: "Ankit Kumar Singh",
      peerPhotoUrl: null,
      canSend: true,
      disconnectedNotice: null,
    });
    mocks.getChatPreferences.mockReset().mockResolvedValue({ conversationId: mocks.conversation.id, muted: false, favorite: false });
    mocks.setChatMuted.mockReset().mockResolvedValue({ conversationId: mocks.conversation.id, muted: true });
    mocks.setChatFavorite.mockReset().mockResolvedValue({ conversationId: mocks.conversation.id, muted: false, favorite: true });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, pinnedAt: null, archivedAt: null, muted: false },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.markConversationRead.mockResolvedValue({ readCount: 0, readAt: null });
    mocks.acknowledgeDelivery.mockReset().mockResolvedValue(undefined);
    mocks.getAttachment.mockReset().mockResolvedValue(new Blob(["synthetic document"]));
    mocks.captureStart.mockReset().mockResolvedValue(undefined);
    mocks.captureCancel.mockReset().mockResolvedValue(undefined);
    mocks.captureFinish.mockReset(); mocks.captureInstances.length = 0;
    appInteractionCoordinator.handleLifecycle("active");
    mocks.getAttachment.mockResolvedValue(new Blob(["synthetic document"]));
    mocks.openEvents.mockImplementation(() => new Promise(() => undefined));
    mocks.morphyToast.error.mockReset();
    mocks.morphyToast.info.mockReset();
    mocks.morphyToast.promise.mockReset();
    mocks.morphyToast.success.mockReset();
    mocks.copyClipboard.mockReset().mockResolvedValue(true);
    mocks.sendMessage.mockReset().mockResolvedValue({
      conversation: mocks.conversation,
      message: {
        id: "message-1",
        conversationId: "conversation-1",
        senderIsViewer: true,
        content: "Hello Ankit",
        createdAt: "2026-10-06T10:01:00.000Z",
        readAt: null,
      },
    });
    mocks.editMessage.mockResolvedValue({
      id: "message-1",
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: "Edited message",
      createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null,
      editedAt: "2026-10-06T10:02:00.000Z",
      reactions: [],
    });
    mocks.deleteMessage.mockResolvedValue({ scope: "me", message: null });
    mocks.deleteConversation.mockReset().mockResolvedValue({ conversationId: "conversation-1", deleted: true, scope: "me" });
    mocks.updateConversationPreferences.mockReset().mockResolvedValue({
      conversationId: "conversation-1",
      pinnedAt: null,
      archivedAt: null,
    });
    mocks.reactToMessage.mockResolvedValue({
      id: "message-1",
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: "Hello Ankit",
      createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null,
      reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }],
    });
    mocks.removeReaction.mockResolvedValue({
      id: "message-1", conversationId: "conversation-1", senderIsViewer: true,
      content: "Hello Ankit", createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null, reactions: [],
    });
    });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["info", "location"])("opens fresh %s review without sending and rejects a retired account callback", async mode => {
    const review = mode === "info" ? "question" : "location";
    mocks.captureSharedReview = true;
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation, canSend: true, disconnectedNotice: null, nextBefore: null,
      items: [{ ...visibleMessage, senderIsViewer: true,
        content: `[${mode === "info" ? "info-request" : "location-share"}:11111111-2222-4333-8444-555555555555]` }],
    });
    render(<VaultContext.Provider value={{ vaultKey: "ab".repeat(32), vaultOwnerToken: "test-vault-token",
      isVaultUnlocked: true } as never}><ConnectionThread /></VaultContext.Provider>);
    const button = await screen.findByRole("button", { name: mode === "info" ? "Review another request" : "Review another share" });
    await waitFor(() => expect(button).toBeEnabled());
    const callback = mode === "info" ? mocks.sharedReview?.onRequestAnother : mocks.sharedReview?.onShareAgain;
    expect(callback).toBeTypeOf("function");
    fireEvent.click(button);
    expect(screen.getByTestId(`terminal-${review}-review`)).toBeTruthy();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close review" }));
    act(() => { publishValidatedAuthSessionOwner(null); publishValidatedAuthSessionOwner("viewer-1"); });
    act(() => callback?.());
    expect(screen.queryByTestId(`terminal-${review}-review`)).toBeNull();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  function arrangePhoto() {
    const decode = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("Image", class {
      src = "";
      naturalWidth = 400;
      naturalHeight = 300;
      decode = decode;
    });
    const observers = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) { observers.set(target, this.callback); }
      unobserve(target: Element) { observers.delete(target); }
      disconnect() {}
    });
    const create = vi.fn(() => "blob:fixture-photo"), revoke = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ ...visibleMessage, attachment: { kind: "photo", name: "Photo", mimeType: "image/png", size: 24 } }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const enterViewport = () => {
      const target = [...observers.keys()].find(node => node.querySelector('button[aria-label="Load photo"]'))!;
      act(() => observers.get(target)!([{ target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
    };
    return { create, revoke, enterViewport, decode };
  }

  it("filters the sidebar on the server while preserving the open conversation and All view", async () => {
    const older = { ...mocks.conversation, id: "older-chat", peerPersonRef: "older-person", peerDisplayName: "Older unread", unreadCount: 1 };
    mocks.listConversations.mockImplementation(async (input: { filter?: string }) => ({
      items: input.filter === "unread" ? [older] : [mocks.conversation], nextCursor: null, unreadCount: 1,
    }));
    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    const readCount = mocks.markConversationRead.mock.calls.length;
    const filters = screen.getByRole("group", { name: "Filter People chats" });
    fireEvent.click(within(filters).getByRole("button", { name: "Unread", exact: true }));
    const list = screen.getByRole("navigation", { name: "Conversation list" });
    expect(await within(list).findByRole("group", { name: "Older unread chat" })).toBeVisible();
    expect(within(list).queryByRole("group", { name: "Ankit Kumar Singh chat" })).toBeNull();
    expect(composer).toBeInTheDocument();
    expect(mocks.listConversations).toHaveBeenCalledWith(expect.objectContaining({ filter: "unread", idToken: "test-token" }));
    fireEvent.click(within(filters).getByRole("button", { name: "All", exact: true }));
    expect(await within(list).findByRole("group", { name: "Ankit Kumar Singh chat" })).toBeVisible();
    expect(mocks.markConversationRead).toHaveBeenCalledTimes(readCount);
  });

  it("removes a saved favorite immediately and keeps keyboard focus in the active filter", async () => {
    let favorite = true;
    mocks.getChatPreferences.mockImplementation(async () => ({ conversationId: "conversation-1", muted: false, favorite }));
    mocks.setChatFavorite.mockImplementation(async () => { favorite = false; return { conversationId: "conversation-1", muted: false, favorite }; });
    mocks.listConversations.mockImplementation(async (input: { filter?: string }) => ({
      items: input.filter === "favorites" && !favorite ? [] : [{ ...mocks.conversation, favorite }], nextCursor: null, unreadCount: 0,
    }));
    renderConnectionThread();
    await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    const filter = within(screen.getByRole("group", { name: "Filter People chats" })).getByRole("button", { name: "Favorites", exact: true });
    fireEvent.click(filter);
    const list = screen.getByRole("navigation", { name: "Conversation list" });
    const row = await within(list).findByRole("group", { name: "Ankit Kumar Singh chat" });
    expect(within(row).queryByLabelText("Favorite chat")).not.toBeInTheDocument();
    fireEvent.keyDown(within(row).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from favorites" }));
    expect(await within(list).findByText("No favorites yet")).toBeVisible();
    expect(filter).toHaveFocus();
    expect(mocks.setChatFavorite).toHaveBeenCalledWith(expect.objectContaining({ favorite: false, conversationId: "conversation-1" }));
  });

  it("saves People mute from the existing chat menu with its current conversation", async () => {
    renderConnectionThread();
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mute chat" }));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(within(group).getByLabelText("Muted chat")).toBeVisible();
    expect(mocks.setChatMuted).toHaveBeenCalledWith(expect.objectContaining({
      idToken: "test-token", conversationId: "conversation-1", muted: true,
    }));
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });

  it.each(["report", "block"] as const)("submits a received DM %s for the open chat", async action => {
    const submit = vi.spyOn(MessageSafetyService, "submit").mockResolvedValue(undefined);
    onTestFinished(() => { submit.mockRestore(); });
    const history = { conversation: mocks.conversation, items: [visibleMessage], canSend: true, nextBefore: null };
    mocks.getConversationMessages.mockResolvedValue(history);
    renderConnectionThread();
    fireEvent.contextMenu(await findInThread(visibleMessage.content));
    fireEvent.click(await screen.findByRole("menuitem", { name: action === "report" ? "Report message" : "Block user" }));
    expect(submit).not.toHaveBeenCalled();
    const reads = mocks.getConversationMessages.mock.calls.length;
    if (action === "block") mocks.getConversationMessages.mockResolvedValue({ ...history, canSend: false });
    fireEvent.click(await screen.findByRole("button", { name: action === "report" ? "Submit report" : "Block" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      kind: "direct", threadId: visibleMessage.conversationId, messageId: visibleMessage.id,
      action, token: "test-token", ...(action === "report" ? { reason: "spam" } : {}),
    }));
    if (action === "block") {
      await waitFor(() => expect(mocks.getConversationMessages.mock.calls.length).toBeGreaterThan(reads));
      expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeDisabled();
    }
  });

  it("keeps message info current through receipt refresh and hides it when the row is removed", async () => {
    mocks.liveMessageEvents = true;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    mocks.openEvents.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } })));
    const outgoing = { ...visibleMessage, senderIsViewer: true, deliveredAt: null };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [outgoing], canSend: true, nextBefore: null });
    renderConnectionThread();
    fireEvent.contextMenu(await screen.findByText(outgoing.content));
    expect(screen.queryByRole("menuitem", { name: "Report message" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Block user" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Message info" }));
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(dialog).toHaveTextContent("Awaiting receipt");
    const updated = { ...outgoing, deliveredAt: "2026-10-06T10:02:00Z", deliveryAcknowledgedAt: "2026-10-06T10:02:00Z", readAt: "2026-10-06T10:03:00Z" };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [updated], canSend: true, nextBefore: null });
    await act(async () => stream.enqueue(new TextEncoder().encode("event: direct_message\ndata: {\"conversationId\":\"conversation-1\"}\n\n")));
    await waitFor(() => expect(dialog.querySelectorAll("time")).toHaveLength(3));
    expect(dialog.querySelector('time[datetime="2026-10-06T10:02:00.000Z"]')).not.toBeNull();
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [{ ...updated, deletedForEveryoneAt: "2026-10-06T10:04:00Z" }], canSend: true, nextBefore: null });
    await act(async () => stream.enqueue(new TextEncoder().encode("event: direct_message\ndata: {\"conversationId\":\"conversation-1\"}\n\n")));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Message info" })).not.toBeInTheDocument());
  });

  it.each(["route", "owner"])("retires message info across a %s change", async boundary => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage], canSend: true, nextBefore: null });
    const view = renderConnectionThread();
    fireEvent.contextMenu(await findInThread(visibleMessage.content));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Message info" }));
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(dialog).not.toHaveTextContent("Read");
    if (boundary === "route") mocks.search = "";
    else {
      mocks.user = { uid: "different-owner", getIdToken: vi.fn().mockResolvedValue("other-token") };
      act(() => publishValidatedAuthSessionOwner("different-owner"));
    }
    view.rerender(connectionThread());
    expect(screen.queryByRole("dialog", { name: "Message info" })).not.toBeInTheDocument();
    if (boundary === "route") {
      mocks.search = "person=person-1";
      view.rerender(connectionThread());
      await findInThread(visibleMessage.content);
      expect(screen.queryByRole("dialog", { name: "Message info" })).not.toBeInTheDocument();
    }
  });

  it("returns focus to the message options after closing message info", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage], canSend: true, nextBefore: null });
    renderConnectionThread();
    fireEvent.contextMenu(await findInThread(visibleMessage.content));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Message info" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Message info" })).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Message options" })).toHaveFocus());
  });

  it.each(["lock", "token"])("retires message info without stealing focus after a vault %s change", async boundary => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage], canSend: true, nextBefore: null });
    const vault = { vaultKey: "ab".repeat(32), vaultOwnerToken: "test-owner-token", isVaultUnlocked: true };
    const content = (value: typeof vault) => <VaultContext.Provider value={value as never}><ConnectionThread /></VaultContext.Provider>;
    const view = render(content(vault));
    fireEvent.contextMenu(await findInThread(visibleMessage.content));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Message info" }));
    expect(screen.getByRole("dialog", { name: "Message info" })).toBeVisible();
    const options = screen.getByRole("button", { name: "Message options", hidden: true });
    const focus = vi.spyOn(options, "focus");
    view.rerender(content({ ...vault, ...(boundary === "lock" ? { isVaultUnlocked: false, vaultKey: "" } : { vaultOwnerToken: "replacement-token" }) }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Message info" })).not.toBeInTheDocument());
    await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
    expect(focus).not.toHaveBeenCalled();
    view.rerender(content(vault));
    expect(screen.queryByRole("dialog", { name: "Message info" })).not.toBeInTheDocument();
  });

  it("confirms whole-chat deletion and removes it only after acknowledgment", async () => {
    const invalidateFeed = vi.spyOn(CacheSyncService, "onFeedHistoryMutated");
    let finish!: () => void;
    mocks.deleteConversation.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const view = renderConnectionThread();
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    fireEvent.change(input, { target: { value: "Discard this deleted chat's draft" } });
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this conversation?" })).toBeVisible();
    expect(within(dialog).getByText("All messages in this chat will be permanently removed from your device.")).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete chat", exact: true }));
    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledTimes(1));
    expect(group).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Deleting" })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByRole("group", { name: "Ankit Kumar Singh chat" })).not.toBeInTheDocument());
    expect(mocks.router.replace).toHaveBeenCalledWith("/one/messages", { scroll: false });
    expect(mocks.deleteConversation).toHaveBeenCalledWith({ idToken: "test-token", conversationId: "conversation-1" });
    expect(invalidateFeed).toHaveBeenCalledWith("viewer-1");
    mocks.search = ""; view.rerender(connectionThread());
    mocks.search = "person=person-1"; view.rerender(connectionThread());
    expect(await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveValue("");
  });

  it("keeps the whole chat on cancellation or failed deletion and permits retry", async () => {
    renderConnectionThread();
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    const openDelete = async () => {
      fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    };
    await openDelete();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    await openDelete();
    mocks.deleteConversation.mockRejectedValueOnce(new Error("Synthetic failure"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true }));
    await waitFor(() => expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true })).toBeEnabled());
    expect(group).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true }));
    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Ankit Kumar Singh chat" })).not.toBeInTheDocument());
  });

  it("does not close another selected conversation when an older chat deletion completes", async () => {
    let finish!: () => void;
    mocks.deleteConversation.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const other = { ...mocks.conversation, id: "conversation-2", peerPersonRef: "person-2", peerDisplayName: "Divya" };
    mocks.listConversations.mockResolvedValue({ items: [mocks.conversation, other], unreadCount: 0 });
    const view = renderConnectionThread();
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true }));
    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledTimes(1));
    mocks.search = "conversation=conversation-2";
    mocks.getConversationMessages.mockResolvedValueOnce({ conversation: other, items: [], canSend: true, disconnectedNotice: null, nextBefore: null });
    view.rerender(connectionThread());
    expect(await screen.findByRole("textbox", { name: "Message Divya" })).toBeEnabled();
    const otherGroup = await screen.findByRole("group", { name: "Divya chat" });
    fireEvent.keyDown(within(otherGroup).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete this conversation?");
    mocks.router.replace.mockClear();
    await act(async () => finish());
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete this conversation?");
    expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true })).toBeEnabled();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("textbox", { name: "Message Divya" })).toBeEnabled();
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it("retires a pending chat deletion when its account changes", async () => {
    let finish!: () => void;
    mocks.deleteConversation.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const view = renderConnectionThread();
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete chat", exact: true }));
    await waitFor(() => expect(mocks.deleteConversation).toHaveBeenCalledTimes(1));
    mocks.user = { ...mocks.user, uid: "viewer-2" };
    view.rerender(connectionThread());
    expect(await screen.findByRole("group", { name: "Ankit Kumar Singh chat" })).toBeInTheDocument();
    mocks.user = { ...mocks.user, uid: "viewer-1" };
    view.rerender(connectionThread());
    expect(await screen.findByRole("group", { name: "Ankit Kumar Singh chat" })).toBeInTheDocument();
    mocks.router.replace.mockClear();
    await act(async () => finish());
    expect(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).toBeInTheDocument();
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it("repairs missed messages immediately on a stream resync", async () => {
    mocks.liveMessageEvents = true;
    const cancelled = vi.fn();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    mocks.openEvents.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; }, cancel: cancelled })));
    const view = renderConnectionThread();
    try {
      await screen.findByText("Start the conversation with Ankit Kumar Singh.");
      const received = { ...visibleMessage, id: "recovered-message", senderIsViewer: false, content: "Recovered without waiting for polling" };
      mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [received], canSend: true, disconnectedNotice: null, nextBefore: null });
      await act(async () => { stream.enqueue(new TextEncoder().encode("event: resync\ndata: {}\n\n")); });
      expect(await findInThread(received.content)).toBeVisible();
    } finally {
      view.unmount();
      await waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
    }
  });

  it("does not render an empty conversation before the selected person's history resolves", () => {
    mocks.getConversationWithPerson.mockReturnValueOnce(new Promise(() => {}));
    renderConnectionThread();
    expect(screen.queryByText(/Start the conversation with/)).not.toBeInTheDocument();
    expect(screen.queryByText("Messaging unavailable")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();
    expect(screen.queryByText("Connecting…")).not.toBeInTheDocument();
    expect(screen.getByTestId("direct-message-list")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("link", { name: /View .*profile/ })).not.toBeInTheDocument();
  });

  it.each([true, false])("links the name and peer avatars to the existing profile when canSend is %s", async (canSend) => {
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation,
      items: [visibleMessage], canSend,
      disconnectedNotice: canSend ? null : "Connection ended", nextBefore: null,
    });
    renderConnectionThread();
    expect(await findInThread(visibleMessage.content)).toBeVisible();
    const profileLinks = () => screen.getAllByRole("link", { name: "View Ankit Kumar Singh's profile" });
    expect(profileLinks()).toHaveLength(3);
    for (const link of document.querySelectorAll('a[aria-label="View Ankit Kumar Singh\'s profile"]')) {
      expect(link).toHaveAttribute("href", "/people/person-1?from=%2Fone%2Fmessages");
    }
  });

  it("keeps avatars noninteractive when no public person reference is available", async () => {
    mocks.search = "conversation=conversation-1";
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, peerPersonRef: null }], unreadCount: 0 });
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: { ...mocks.conversation, peerPersonRef: null },
      items: [visibleMessage], canSend: false,
      disconnectedNotice: "Messaging unavailable", nextBefore: null,
    });
    renderConnectionThread();
    expect(await findInThread(visibleMessage.content)).toBeVisible();
    expect(screen.queryByRole("link", { name: /View .*profile/ })).not.toBeInTheDocument();
  });

  it("opens a new connected person's chat with their identity before the first message", async () => {
    mocks.getConversationWithPerson.mockResolvedValue({
      conversation: null,
      peerPersonRef: "person-1",
      peerDisplayName: "Ankit Kumar Singh",
      peerPhotoUrl: "https://example.com/ankit.jpg",
      canSend: true,
      disconnectedNotice: null,
    });
    renderConnectionThread();

    expect(await screen.findByRole("heading", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    expect(screen.getByText("Connected", { exact: true })).toBeVisible();
    expect(screen.getByText("Start the conversation with Ankit Kumar Singh.")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh", exact: true })).toBeEnabled();
    expect(mocks.getConversationWithPerson).toHaveBeenCalledWith({ idToken: "test-token", personRef: "person-1" });
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Conversation", exact: true })).not.toBeInTheDocument();
  });

  it("opens the selected connected person's existing history using its conversation ID", async () => {
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [visibleMessage],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    renderConnectionThread();

    expect(await findInThread(visibleMessage.content)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh", exact: true })).toBeEnabled();
    expect(mocks.getConversationWithPerson).toHaveBeenCalledWith({ idToken: "test-token", personRef: "person-1" });
    expect(mocks.getConversationMessages).toHaveBeenCalledWith({ idToken: "test-token", conversationId: "conversation-1", limit: 60 });
    expect(screen.queryByText(/Start the conversation with/)).not.toBeInTheDocument();
    const newest = { ...visibleMessage, id: "latest-on-tap", content: "Latest message on tap", createdAt: "2026-10-06T10:02:00Z" };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage, newest],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    fireEvent.click(screen.getByRole("button", { name: /^Ankit Kumar Singh/ }));
    expect(await findInThread(newest.content)).toBeVisible();
    expect(thread().getByText(visibleMessage.content)).toBeVisible();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it("restores a visited thread immediately while checking permission again", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    await findInThread(visibleMessage.content);
    mocks.search = "conversation=another-thread";
    mocks.getConversationMessages.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    expect(thread().queryByText(visibleMessage.content)).not.toBeInTheDocument();
    mocks.search = "person=person-1";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    expect(thread().getByText(visibleMessage.content)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeDisabled();
    expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();
    expect(screen.queryByText("You are no longer connected.")).not.toBeInTheDocument();
  });
  it.each(["edit", "deletion"])("keeps a cached %s when the inbox still has the older latest-message preview", async (change) => {
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: visibleMessage }], unreadCount: 0 });
    const edited = { ...visibleMessage, content: "Edited on another device", editedAt: "2026-10-06T10:02:00Z" };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: change === "edit" ? [edited] : [],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeEnabled());
    mocks.search = "conversation=another-thread";
    mocks.getConversationMessages.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    mocks.search = "person=person-1";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    if (change === "edit") expect(screen.getByTestId("direct-message-list")).toHaveTextContent(edited.content);
    expect(screen.getByTestId("direct-message-list")).not.toHaveTextContent(visibleMessage.content);
  });

  it("waits for the first history page instead of painting a newest-only transcript", async () => {
    let finish!: (value: unknown) => void;
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: visibleMessage }], unreadCount: 1 });
    mocks.getConversationMessages.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderConnectionThread();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeDisabled());
    expect(screen.getByTestId("direct-message-list")).not.toHaveTextContent(visibleMessage.content);
    expect(screen.getByRole("status", { name: "Loading message history" })).toBeVisible();
    const older = { ...visibleMessage, id: "earlier-message", content: "Earlier history", createdAt: "2026-10-06T10:00:00.000Z" };
    await act(async () => finish({ conversation: mocks.conversation, items: [older, visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null }));
    expect(screen.getByTestId("direct-message-list")).toHaveTextContent(older.content);
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeEnabled();
  });

  it("replaces the cached preview with the whole live page and server cursor", async () => {
    const latest = { conversation: mocks.conversation, items: [visibleMessage], canSend: true,
      disconnectedNotice: null, nextBefore: "preview-only" };
    mocks.getConversationMessages.mockResolvedValueOnce(latest);
    const first = renderConnectionThread();
    await findInThread(visibleMessage.content);
    first.unmount();

    const earlier = { ...visibleMessage, id: "first-page-earlier", content: "Server page first row",
      createdAt: "2026-10-05T10:00:00Z" };
    mocks.getConversationMessages.mockResolvedValueOnce({ ...latest, items: [earlier, visibleMessage], nextBefore: "server-page" });
    renderConnectionThread();
    expect(screen.getByTestId("direct-message-list")).toHaveTextContent(visibleMessage.content);
    await findInThread(earlier.content);
    mocks.getConversationMessages.mockResolvedValueOnce({ ...latest, items: [], nextBefore: null });
    fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ before: "server-page" }),
    ));
  });

  it("keeps a cached transcript on transport failure and offers retry", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    await findInThread(visibleMessage.content);
    view.unmount();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    onTestFinished(() => { clock.mockRestore(); });
    mocks.getConversationWithPerson.mockRejectedValue(new TypeError("Offline"));
    renderConnectionThread();
    expect(screen.getByText(visibleMessage.content)).toBeInTheDocument();
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByText(visibleMessage.content)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeDisabled();
  });

  it.each([401, 403, 404])("clears cached history after an authoritative %s response", async (status) => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    await findInThread(visibleMessage.content);
    view.unmount();
    mocks.getConversationWithPerson.mockRejectedValue(new DirectMessagesServiceRequestError(status, "Unavailable"));
    renderConnectionThread();
    await screen.findByText("This conversation is not available right now.");
    expect(screen.queryByText(visibleMessage.content)).not.toBeInTheDocument();
  });

  it("does not restore a denied transcript from an earlier pagination response", async () => {
    const history = { conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: "older-cursor" };
    let finishOlder!: (value: unknown) => void;
    mocks.getConversationMessages.mockResolvedValueOnce(history)
      .mockReturnValueOnce(new Promise(resolve => { finishOlder = resolve; }))
      .mockRejectedValueOnce(new DirectMessagesServiceRequestError(403, "Unavailable"));
    renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "Load older messages" }));
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2));
    fireEvent(window, new Event("focus"));
    await screen.findByText("This conversation is not available right now.");
    await act(async () => finishOlder(history));
    expect(screen.queryByText(visibleMessage.content)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load older messages" })).not.toBeInTheDocument();
  });

  it("never restores another account's cached transcript", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    const view = renderConnectionThread();
    await findInThread(visibleMessage.content);
    mocks.user.uid = "viewer-2";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    expect(screen.queryByText(visibleMessage.content)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message Ankit Kumar Singh" })).not.toBeInTheDocument();
  });

  it.each([false, true])("keeps a third reaction visible through stale history, successful save=%s", async (success) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const message = { ...visibleMessage, reactions: [
      { emoji: "👍", count: 1, reactedByViewer: false },
      { emoji: "😂", count: 2, reactedByViewer: false },
    ] };
    const history = { conversation: mocks.conversation, items: [message], canSend: true, disconnectedNotice: null, nextBefore: null };
    mocks.getConversationMessages.mockResolvedValue(history);
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    mocks.reactToMessage.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    renderConnectionThread();
    fireEvent.click(await findInThread(message.content));
    fireEvent.click(screen.getByRole("button", { name: "React to message" }));
    fireEvent.change(await screen.findByPlaceholderText("Search emoji"), { target: { value: "heart" } });
    fireEvent.click(screen.getByRole("button", { name: "Use ❤️" }));
    await screen.findByRole("button", { name: "❤️ reaction, 1" });
    await waitFor(() => expect(mocks.reactToMessage).toHaveBeenCalled());

    // A refresh can include a remote edit/count update before our PUT commits.
    const refreshed = { ...message, content: "Remote edit while saving", reactions: [
      { emoji: "👍", count: 3, reactedByViewer: false }, message.reactions[1]!,
    ] };
    mocks.getConversationMessages.mockResolvedValue({ ...history, items: [refreshed] });
    fireEvent(window, new Event("focus"));
    await findInThread(refreshed.content);
    expect(screen.getByRole("button", { name: "❤️ reaction, 1" })).toBeVisible();
    expect(screen.getByRole("button", { name: "👍 reaction, 3" })).toBeVisible();
    expect(screen.getByRole("button", { name: "😂 reaction, 2" })).toBeVisible();

    const committed = { ...refreshed, reactions: [...refreshed.reactions, { emoji: "❤️", count: 1, reactedByViewer: true }] };
    mocks.getConversationMessages.mockResolvedValue({ ...history, items: [success ? committed : refreshed] });
    await act(async () => { if (success) finish(committed); else fail(new Error("Reaction rejected")); });
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenCalledTimes(3));
    if (success) expect(screen.getByRole("button", { name: "❤️ reaction, 1" })).toBeVisible();
    else expect(screen.queryByRole("button", { name: "❤️ reaction, 1" })).not.toBeInTheDocument();
    expect(thread().getByText(refreshed.content)).toBeVisible();
    expect(screen.getByRole("button", { name: "👍 reaction, 3" })).toBeVisible();
  });

  it.each(["edit", "delete"] as const)("preserves a remote %s when a held reaction fails", async (change) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const history = { conversation: mocks.conversation, items: [{ ...visibleMessage, reactions: [] }], canSend: true, disconnectedNotice: null, nextBefore: null };
    mocks.getConversationMessages.mockResolvedValue(history);
    let reject!: (error: Error) => void;
    mocks.reactToMessage.mockImplementationOnce(() => new Promise((_, failure) => { reject = failure; }));
    renderConnectionThread();
    fireEvent.click(await findInThread(visibleMessage.content));
    fireEvent.click(screen.getByRole("button", { name: "React to message" }));
    fireEvent.change(await screen.findByPlaceholderText("Search emoji"), { target: { value: "heart" } });
    fireEvent.click(screen.getByRole("button", { name: "Use ❤️" }));
    await screen.findByRole("button", { name: "❤️ reaction, 1" });
    await waitFor(() => expect(mocks.reactToMessage).toHaveBeenCalled());
    const content = change === "edit" ? "Latest remote edit" : "This message was deleted.";
    mocks.getConversationMessages.mockResolvedValue({ ...history, items: [{ ...visibleMessage, content,
      deletedForEveryoneAt: change === "delete" ? "2026-11-09T10:00:00Z" : null, reactions: [] }] });
    act(() => window.dispatchEvent(new Event("focus")));
    await findInThread(content);
    await act(async () => reject(new Error("Rejected reaction")));
    await screen.findByText(/Couldn’t update that reaction/);
    expect(thread().getByText(content)).toBeVisible();
    expect(thread().queryByText(visibleMessage.content)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "❤️ reaction, 1" })).not.toBeInTheDocument();
  });

  it("hides Edited and reaction chips on legacy tombstones while retaining live edit labels", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ ...visibleMessage, id: "live-edited", content: "A live edited message", editedAt: "2026-11-08T10:00:00Z" },
        { ...visibleMessage, content: "This message was deleted.", deletedForEveryoneAt: "2026-11-09T10:00:00Z", editedAt: "2026-11-08T10:00:00Z",
        reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }] }], canSend: true, nextBefore: null });
    renderConnectionThread();
    await screen.findByText("This message was deleted.");
    expect(screen.getAllByText("Edited", { exact: true })).toHaveLength(1);
    expect(within(screen.getByText("A live edited message").closest<HTMLElement>("[data-chat-message]")!).getByText("Edited")).toBeVisible();
    expect(within(screen.getByText("This message was deleted.").closest<HTMLElement>("[data-chat-message]")!).queryByText("Edited")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "❤️ reaction, 1" })).not.toBeInTheDocument();
  });

  it.each(["me", "everyone"] as const)("refreshes the authoritative inbox after deleting the latest message for %s", async (scope) => {
    const removed = { ...visibleMessage, senderIsViewer: true, content: "Synthetic latest message to remove" };
    const tombstone = { ...removed, content: "", deletedForEveryoneAt: "2026-11-09T10:00:00Z" };
    const previous = { ...visibleMessage, id: "previous-message", content: "Synthetic previous message", createdAt: "2026-10-06T10:00:00.000Z" };
    let finishInbox!: (value: unknown) => void;
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [{ ...mocks.conversation, latestMessage: removed }], unreadCount: 0 })
      .mockReturnValueOnce(new Promise(resolve => { finishInbox = resolve; }));
    mocks.getConversationMessages.mockResolvedValue({ conversation: { ...mocks.conversation, latestMessage: removed },
      items: [removed], canSend: true, nextBefore: "older-history" });
    mocks.deleteMessage.mockReset().mockResolvedValue({ scope, message: scope === "everyone" ? tombstone : null });
    const invalidate = vi.spyOn(CacheSyncService, "onDirectMessagesMutated");
    renderConnectionThread();
    fireEvent.click(await screen.findByText(removed.content));
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: scope === "me" ? "Delete for me" : "Delete for everyone" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete", exact: true }));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    expect(invalidate).toHaveBeenCalledWith("viewer-1");
    const row = screen.getByRole("group", { name: "Ankit Kumar Singh chat" });
    expect(within(row).getByText("Message deleted")).toBeVisible();
    expect(within(row).queryByText(`You: ${removed.content}`)).not.toBeInTheDocument();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    await act(async () => finishInbox({ items: [{ ...mocks.conversation, latestMessage: scope === "me" ? previous : tombstone }], unreadCount: 0 }));
    expect(within(row).getByText(scope === "me" ? previous.content : "Message deleted")).toBeVisible();
  });

  it("keeps a newer inbox preview while deleting an older message", async () => {
    const removed = { ...visibleMessage, senderIsViewer: true, content: "Synthetic older message to remove" };
    const latest = { ...visibleMessage, id: "newest-message", content: "Synthetic latest preview to retain", createdAt: "2026-10-06T10:02:00.000Z" };
    mocks.listConversations.mockReset().mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: latest }], unreadCount: 0 });
    mocks.getConversationMessages.mockResolvedValue({ conversation: { ...mocks.conversation, latestMessage: latest }, items: [removed], canSend: true, nextBefore: null });
    mocks.deleteMessage.mockReset().mockResolvedValue({ scope: "me", message: null });
    renderConnectionThread();
    fireEvent.click(await screen.findByText(removed.content));
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete for me" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete", exact: true }));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    expect(within(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).getByText(latest.content)).toBeVisible();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });

  it.each(["tail", "newer-head", "stale-target", "wrong-conversation", "wrong-peer", "wrong-latest-conversation", "failed-target", "owner-change", "route-change"] as const)(
    "reconciles a removed preview outside the refreshed inbox head: %s", async (outcome) => {
      const removed = { ...visibleMessage, senderIsViewer: true, content: "Synthetic paginated message to remove" };
      const previous = { ...visibleMessage, id: "previous-preview", content: "Synthetic canonical previous preview" };
      const newer = { ...visibleMessage, id: "newer-preview", content: "Synthetic newer head preview" };
      const target = { ...mocks.conversation, latestMessage: removed };
      const head = { ...mocks.conversation, id: "head-conversation", peerPersonRef: "head-person", peerDisplayName: "Head connection" };
      let finishTarget!: (value: unknown) => void;
      let failTarget!: (error: Error) => void;
      mocks.listConversations.mockReset()
        .mockResolvedValueOnce({ items: [head, target], unreadCount: 0, nextCursor: "older-inbox" })
        .mockResolvedValueOnce({ items: outcome === "newer-head" ? [head, { ...target, latestMessage: newer }] : [head], unreadCount: 0 });
      mocks.getConversationMessages.mockReset()
        .mockResolvedValueOnce({ conversation: target, items: [removed], canSend: true, nextBefore: "older-history" })
        .mockReturnValueOnce(new Promise((resolve, reject) => { finishTarget = resolve; failTarget = reject; }));
      mocks.deleteMessage.mockReset().mockResolvedValue({ scope: "me", message: null });
      const view = renderConnectionThread();
      fireEvent.click(await screen.findByText(removed.content));
      fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete for me" }));
      fireEvent.click(screen.getByRole("button", { name: "Yes, delete", exact: true }));
      await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenLastCalledWith({ idToken: "test-token", conversationId: target.id, limit: 1 }));
      const row = screen.getByRole("group", { name: "Ankit Kumar Singh chat" });
      if (outcome === "newer-head") await within(row).findByText(newer.content);
      else expect(within(row).getByText("Message deleted")).toBeVisible();
      if (outcome === "owner-change" || outcome === "route-change") {
        const nextConversation = { ...mocks.conversation, id: "next-conversation", peerPersonRef: "next-person", peerDisplayName: "New active peer" };
        mocks.getConversationWithPerson.mockResolvedValue({ conversation: nextConversation, peerPersonRef: "next-person", peerDisplayName: "New active peer", canSend: true, disconnectedNotice: null });
        mocks.getConversationMessages.mockResolvedValue({ conversation: nextConversation, items: [], canSend: true, nextBefore: null });
        if (outcome === "owner-change") {
          mocks.listConversations.mockResolvedValue({ items: [nextConversation], unreadCount: 0 });
          mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
        } else mocks.search = "person=next-person";
        view.rerender(connectionThread());
        await screen.findByRole("heading", { name: "New active peer", exact: true });
      }
      await act(async () => {
        if (outcome === "failed-target") failTarget(new Error("Synthetic metadata read failure"));
        else finishTarget({ conversation: { ...target, id: outcome === "wrong-conversation" ? "unrelated-conversation" : target.id,
          peerPersonRef: outcome === "wrong-peer" ? "unrelated-person" : target.peerPersonRef,
          latestMessage: outcome === "stale-target" ? removed : { ...previous,
            conversationId: outcome === "wrong-latest-conversation" ? "unrelated-conversation" : target.id } }, items: [previous], canSend: true, nextBefore: null });
      });
      if (outcome === "tail") expect(within(row).getByText(previous.content)).toBeVisible();
      else {
        expect(screen.queryByText(previous.content)).not.toBeInTheDocument();
        if (outcome === "newer-head") expect(within(row).getByText(newer.content)).toBeVisible();
        else if (outcome !== "owner-change") expect(within(row).getByText("Message deleted")).toBeVisible();
      }
      expect(mocks.deleteConversation).not.toHaveBeenCalled();
    },
  );

  it("preserves the inbox preview and cache when deleting a message fails", async () => {
    const removed = { ...visibleMessage, senderIsViewer: true, content: "Synthetic message whose deletion fails" };
    mocks.listConversations.mockReset().mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: removed }], unreadCount: 0 });
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [removed], canSend: true, nextBefore: null });
    mocks.deleteMessage.mockReset().mockRejectedValueOnce(new Error("Synthetic delete failure"));
    const invalidate = vi.spyOn(CacheSyncService, "onDirectMessagesMutated");
    renderConnectionThread();
    fireEvent.click(await screen.findByText(removed.content));
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete for me" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete", exact: true }));
    await screen.findByText("Couldn’t delete this message. Try again.");
    expect(mocks.listConversations).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
    expect(within(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).getByText(`You: ${removed.content}`)).toBeVisible();
  });

  it("loads older conversations once, deduplicates them and retries a failed page", async () => {
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [mocks.conversation], unreadCount: 1, nextCursor: "page-2" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [mocks.conversation, { ...mocks.conversation, id: "older", peerDisplayName: "Oldest unread" }], unreadCount: 1, nextCursor: null });
    renderConnectionThread();
    const more = await screen.findByRole("button", { name: "Load more chats" });
    expect(screen.getByRole("tab", { name: "People 1 loaded, more available" })).toHaveTextContent("1+");
    fireEvent.click(more);
    fireEvent.click(await screen.findByRole("button", { name: "Retry loading chats" }));
    await screen.findByRole("button", { name: "Oldest unread", exact: true });
    expect(screen.getAllByRole("button", { name: "Ankit Kumar Singh", exact: true })).toHaveLength(1);
    expect(mocks.listConversations).toHaveBeenLastCalledWith({ idToken: "test-token", cursor: "page-2" });
    expect(screen.queryByRole("button", { name: "Load more chats" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "People 2", exact: true })).toBeVisible();
  });

  it("searches remaining pages before declaring no matches and stops on repeated cursors", async () => {
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [mocks.conversation], unreadCount: 1, nextCursor: "page-2" })
      .mockResolvedValueOnce({ items: [], unreadCount: 1, nextCursor: "page-2" })
      .mockResolvedValueOnce({ items: [{ ...mocks.conversation, id: "older", peerDisplayName: "Oldest unread" }], unreadCount: 1, nextCursor: null });
    renderConnectionThread();
    await screen.findByRole("button", { name: "Load more chats" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "Oldest unread" } });
    const retry = await screen.findByRole("button", { name: "Retry loading chats" });
    expect(screen.queryByText("No matching chats")).not.toBeInTheDocument();
    expect(mocks.listConversations).toHaveBeenCalledTimes(2);
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "Oldest unread", exact: true });
  });

  it("retains exhausted search results across a background head refresh", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const older = { ...mocks.conversation, id: "older", peerDisplayName: "Oldest unread" };
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [mocks.conversation], unreadCount: 1, nextCursor: "page-2" })
      .mockResolvedValueOnce({ items: [older], unreadCount: 1, nextCursor: null })
      .mockResolvedValue({ items: [mocks.conversation], unreadCount: 1, nextCursor: "page-2" });
    renderConnectionThread();
    await screen.findByRole("button", { name: "Load more chats" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "Oldest" } });
    await screen.findByRole("button", { name: "Oldest unread", exact: true });
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: "Oldest unread", exact: true })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load more chats" })).not.toBeInTheDocument();
  });

  it("fences an old owner's held inbox page and retires its loading lease", async () => {
    let release!: (value: unknown) => void;
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [mocks.conversation], unreadCount: 1, nextCursor: "old-page" })
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValue({ items: [{ ...mocks.conversation, id: "new-chat", peerDisplayName: "New owner chat" }], unreadCount: 0, nextCursor: "new-page" });
    const view = renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "Load more chats" }));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    mocks.user = { uid: "new-owner", getIdToken: vi.fn().mockResolvedValue("new-token") };
    view.rerender(<ConnectionThread />);
    await screen.findByRole("button", { name: "New owner chat", exact: true });
    await act(async () => release({ items: [{ ...mocks.conversation, id: "old-tail", peerDisplayName: "Old private tail" }], nextCursor: null }));
    expect(screen.queryByRole("button", { name: "Old private tail", exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load more chats" })).toBeEnabled();
  });

  it("does not cache an optimistic reaction when navigation interrupts its rollback", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [{ ...visibleMessage, reactions: [] }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    let reject!: (error: Error) => void;
    mocks.reactToMessage.mockImplementation(() => new Promise((_, failure) => { reject = failure; }));
    const view = renderConnectionThread();
    fireEvent.click(await findInThread(visibleMessage.content));
    fireEvent.click(screen.getByRole("button", { name: "React to message" }));
    fireEvent.change(await screen.findByPlaceholderText("Search emoji"), { target: { value: "heart" } });
    fireEvent.click(screen.getByRole("button", { name: "Use ❤️" }));
    await waitFor(() => expect(mocks.reactToMessage).toHaveBeenCalled());
    mocks.search = "conversation=another-thread";
    mocks.getConversationMessages.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    await act(async () => reject(new Error("Offline")));
    mocks.search = "person=person-1";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    expect(thread().getByText(visibleMessage.content)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "❤️ reaction, 1" })).not.toBeInTheDocument();
  });

  it("starts cached photo loading only after fresh read admission succeeds", async () => {
    arrangePhoto();
    const view = renderConnectionThread();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeEnabled());
    const history = await mocks.getConversationMessages.mock.results[0]!.value;
    view.unmount();
    const photo = arrangePhoto();
    let finish!: (value: unknown) => void;
    mocks.getConversationMessages.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    mocks.getAttachment.mockResolvedValue(new Blob(["synthetic-photo"], { type: "image/png" }));
    renderConnectionThread();
    await screen.findByRole("button", { name: "Load photo" });
    expect(mocks.getAttachment).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2));
    await act(async () => finish(history));
    photo.enterViewport();
    expect(await screen.findByRole("img", { name: "Photo" })).toBeVisible();
    expect(mocks.getAttachment).toHaveBeenCalledOnce();
  });

  it("downloads an inline photo only near the viewport and releases its preview on unmount", async () => {
    const photo = arrangePhoto();
    mocks.getAttachment.mockResolvedValue(new Blob(["synthetic-photo"], { type: "image/png" }));
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Load photo" });
    expect(mocks.getAttachment).not.toHaveBeenCalled();
    photo.enterViewport();
    expect(await screen.findByRole("img", { name: "Photo" })).toHaveAttribute("src", "blob:fixture-photo");
    expect(mocks.getAttachment).toHaveBeenCalledOnce();
    expect(screen.queryByText("photo.png")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open photo", exact: true }));
    expect(await screen.findByRole("img", { name: "Shared photo" })).toBeVisible();
    act(() => { expect(unwindBackLayer("/one/messages")).toBe(true); });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open photo", exact: true })).toBeVisible();
    view.unmount();
    expect(photo.revoke).toHaveBeenCalledWith("blob:fixture-photo");
  });

  it.each(["download", "decode"])("keeps Open available after an automatic photo %s failure and retries explicitly", async (failure) => {
    const photo = arrangePhoto();
    mocks.getAttachment.mockResolvedValue(new Blob(["synthetic-photo"], { type: "image/png" }));
    if (failure === "download") mocks.getAttachment.mockRejectedValueOnce(new Error("Temporary download failure"));
    else photo.decode.mockRejectedValueOnce(new Error("Temporary decode failure"));
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Load photo" });
    photo.enterViewport();
    const open = screen.getByRole("button", { name: /Loading photo|Load photo/ });
    await waitFor(() => expect(mocks.getAttachment).toHaveBeenCalledOnce());
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    expect(await screen.findByRole("img", { name: "Photo" })).toHaveAttribute("src", "blob:fixture-photo");
    expect(mocks.getAttachment).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it.each(["automatic", "retry"])("releases a decoding photo immediately when its conversation unmounts (%s)", async (mode) => {
    const photo = arrangePhoto();
    let finish!: () => void;
    photo.decode.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    mocks.getAttachment.mockResolvedValue(new Blob(["synthetic-photo"], { type: "image/png" }));
    if (mode === "retry") mocks.getAttachment.mockRejectedValueOnce(new Error("Temporary download failure"));
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Load photo" });
    photo.enterViewport();
    if (mode === "retry") {
      const retry = await screen.findByRole("button", { name: "Load photo" });
      await waitFor(() => expect(retry).toBeEnabled());
      fireEvent.click(retry);
    }
    await waitFor(() => expect(photo.decode).toHaveBeenCalledOnce());
    expect(screen.queryByRole("img", { name: "Photo" })).not.toBeInTheDocument();
    view.unmount();
    expect(photo.revoke).toHaveBeenCalledWith("blob:fixture-photo");
    await act(async () => finish());
    expect(screen.queryByRole("img", { name: "Photo" })).not.toBeInTheDocument();
  });

  registerDirectMessageVideoCases({ mocks, visibleMessage, renderConnectionThread, connectionThread });

  it("discards a pending inline photo when its conversation unmounts", async () => {
    const photo = arrangePhoto();
    let finish!: (value: Blob) => void;
    mocks.getAttachment.mockImplementation(() => new Promise<Blob>(resolve => { finish = resolve; }));
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Load photo" });
    photo.enterViewport();
    await waitFor(() => expect(mocks.getAttachment).toHaveBeenCalledOnce());
    const input = mocks.getAttachment.mock.calls[0]![0];
    view.unmount();
    expect(input.isEffectCurrent()).toBe(false);
    await act(async () => { finish(new Blob(["synthetic-photo"])); });
    expect(photo.create).not.toHaveBeenCalled();
  });

  describe("native attachment selection", () => {
    beforeEach(() => {
      publishValidatedAuthSessionOwner("viewer-1");
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      vi.spyOn(Capacitor, "getPlatform").mockReturnValue("ios");
      attachmentPickerMocks.photos.mockReset().mockResolvedValue([]);
      attachmentPickerMocks.files.mockReset().mockResolvedValue([]);
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL = vi.fn(() => "blob:selected-photo");
        static revokeObjectURL = vi.fn();
      });
    });
    afterEach(() => act(() => publishValidatedAuthSessionOwner(null)));

    it("opens Photos once, shows its pending state, and treats cancellation as unchanged", async () => {
      let finish!: (files: File[]) => void;
      attachmentPickerMocks.photos.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      renderConnectionThread();
      const photo = await screen.findByRole("button", { name: "Share photo" });
      const draft = screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" });
      fireEvent.change(draft, { target: { value: "Keep my draft" } });
      fireEvent.click(photo);
      fireEvent.click(photo);
      expect(attachmentPickerMocks.photos).toHaveBeenCalledExactlyOnceWith(1, { reportUnreadableSelection: true });
      expect(screen.getByRole("button", { name: "Add attachment" })).toHaveAttribute("aria-busy", "true");
      await act(async () => finish([new File(["photo"], "selected.png", { type: "image/png" })]));
      expect(await screen.findByRole("img", { name: "Photo ready to send" })).toHaveAttribute("src", "blob:selected-photo");
      expect(screen.getByRole("textbox", { name: "Add a caption" })).toBe(draft);
      expect(draft).toHaveAttribute("placeholder", "Add a caption");
      expect(draft).toHaveValue("Keep my draft");
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      fireEvent.click(photo);
      await waitFor(() => expect(photo).toBeEnabled());
      expect(screen.getByRole("img", { name: "Photo ready to send" })).toBeVisible();
      expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    });

    it("reports a native Photos failure and permits a successful retry", async () => {
      attachmentPickerMocks.photos.mockRejectedValueOnce(new Error("synthetic permission failure"))
        .mockResolvedValueOnce([new File(["photo"], "selected.png", { type: "image/png" })]);
      renderConnectionThread();
      const photo = await screen.findByRole("button", { name: "Share photo" });
      fireEvent.click(photo);
      await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith(
        "Could not open Photos. Check photo access in Settings and try again."));
      expect(photo).toBeEnabled();
      fireEvent.click(photo);
      expect(await screen.findByRole("img", { name: "Photo ready to send" })).toBeVisible();
    });

    it("reports an unreadable iOS file, preserves the draft, and retries through Files", async () => {
      attachmentPickerMocks.files.mockResolvedValueOnce(null)
        .mockResolvedValueOnce([new File(["pdf"], "selected.pdf", { type: "application/pdf" })]);
      renderConnectionThread();
      const files = await screen.findByRole("button", { name: "Share document" });
      fireEvent.click(files);
      await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith(
        "Could not read the selected file. Try choosing it again from Files."));
      fireEvent.click(files);
      expect(await screen.findByText(/selected.pdf/)).toBeVisible();
      expect(attachmentPickerMocks.files).toHaveBeenCalledTimes(2);
      expect(mocks.sendMessage).not.toHaveBeenCalled();
    });

    it.each(["owner", "conversation", "lane", "unmount"] as const)(
      "ignores a native photo after its %s changes", async change => {
        let finish!: (files: File[]) => void;
        attachmentPickerMocks.photos.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const view = renderConnectionThread();
        fireEvent.click(await screen.findByRole("button", { name: "Share photo" }));
        if (change === "owner") {
          mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("new-owner") };
          act(() => publishValidatedAuthSessionOwner("viewer-2"));
          view.rerender(connectionThread());
        } else if (change === "conversation") {
          mocks.search = "person=person-2";
          view.rerender(connectionThread());
        } else if (change === "lane") {
          fireEvent.click(screen.getByRole("tab", { name: /^Circles/ }));
        } else view.unmount();
        await act(async () => finish([new File(["private photo"], "retired.png", { type: "image/png" })]));
        expect(URL.createObjectURL).not.toHaveBeenCalled();
        expect(screen.queryByRole("img", { name: "Photo ready to send" })).not.toBeInTheDocument();
        expect(mocks.morphyToast.error).not.toHaveBeenCalled();
      });

    it("allows a new auth episode to pick before the retired native operation settles", async () => {
      let finishOld!: (files: File[]) => void;
      let finishNew!: (files: File[]) => void;
      attachmentPickerMocks.photos
        .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
        .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
      renderConnectionThread();
      const photo = await screen.findByRole("button", { name: "Share photo" });
      fireEvent.click(photo);
      act(() => { publishValidatedAuthSessionOwner(null); publishValidatedAuthSessionOwner("viewer-1"); });
      expect(photo).toBeEnabled();
      fireEvent.click(photo);
      expect(attachmentPickerMocks.photos).toHaveBeenCalledTimes(2);
      await act(async () => finishOld([new File(["old"], "old.png", { type: "image/png" })]));
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Add attachment" })).toHaveAttribute("aria-busy", "true");
      await act(async () => finishNew([new File(["new"], "new.png", { type: "image/png" })]));
      expect(await screen.findByRole("img", { name: "Photo ready to send" })).toBeVisible();
      expect(photo).toBeEnabled();
    });

    it("distinguishes an unreadable selected photo from a user cancellation", async () => {
      attachmentPickerMocks.photos.mockRejectedValueOnce(new NativeAttachmentReadError());
      renderConnectionThread();
      fireEvent.click(await screen.findByRole("button", { name: "Share photo" }));
      await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith(
        "Could not read the selected photo. Try choosing it again."));
      expect(screen.queryByRole("button", { name: "Remove attachment" })).not.toBeInTheDocument();
    });

    it("keeps browser file selection in the original click and reports an opening failure", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(false);
      const click = vi.spyOn(HTMLInputElement.prototype, "click")
        .mockImplementationOnce(() => { throw new DOMException("synthetic blocked picker", "NotAllowedError"); })
        .mockImplementation(() => undefined);
      renderConnectionThread();
      const photo = await screen.findByRole("button", { name: "Share photo" });
      fireEvent.click(photo);
      expect(click).toHaveBeenCalledOnce();
      expect(mocks.morphyToast.error).toHaveBeenCalledOnce();
      fireEvent.click(photo);
      expect(click).toHaveBeenCalledTimes(2);
      expect(attachmentPickerMocks.photos).not.toHaveBeenCalled();
      expect(photo).toBeEnabled();
    });

    it("does not accept a file event from a browser input belonging to the previous chat", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(false);
      const view = renderConnectionThread();
      await screen.findByRole("button", { name: "Share photo" });
      const previous = document.querySelector<HTMLInputElement>('input[accept="image/jpeg,image/png,image/webp"]')!;
      mocks.search = "person=person-2";
      view.rerender(connectionThread());
      expect(previous.isConnected).toBe(false);
      fireEvent.change(previous, { target: { files: [new File(["old photo"], "old.png", { type: "image/png" })] } });
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Remove attachment" })).not.toBeInTheDocument();
    });

    it("shows a composer-scoped attachment replacement notice without private filenames or global toasts", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(false);
      const view = renderConnectionThread();
      await screen.findByRole("button", { name: "Share document" });
      const docInput = document.querySelector<HTMLInputElement>('input[accept*=".pdf"]')!;
      const first = new File(["first"], "secret-contract.txt", { type: "text/plain" });
      const second = new File(["second"], "secret-passport.txt", { type: "text/plain" });
      const invalid = new File(["bad"], "secret-script.exe", { type: "application/x-msdownload" });

      fireEvent.change(docInput, { target: { files: [first] } });
      expect(screen.getByText(/secret-contract\.txt/)).toBeVisible();
      expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();

      fireEvent.change(docInput, { target: { files: [invalid] } });
      expect(mocks.morphyToast.error).toHaveBeenCalledWith("Unsupported file type.");
      expect(screen.getByText(/secret-contract\.txt/)).toBeVisible();
      expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();

      fireEvent.change(docInput, { target: { files: [second] } });
      expect(screen.getByText(/secret-passport\.txt/)).toBeVisible();
      const notice = screen.getByText("Replaced previous attachment. Only one attachment can be sent per message.");
      expect(notice.closest("form")).not.toBeNull();
      expect(notice.textContent).not.toContain("secret-contract");
      expect(notice.textContent).not.toContain("secret-passport");
      expect(mocks.morphyToast.info).not.toHaveBeenCalled();

      mocks.search = "person=person-2";
      view.rerender(connectionThread());
      expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();
    });
  });

  registerDirectMessagePhotoPreviewCase({ renderConnectionThread });

  it("sends a finished voice note immediately and freezes an uncertain empty-content retry", async () => {
    mocks.captureFinish.mockResolvedValue({ audioBase64: btoa(String.fromCharCode(...validVoiceWav())), mimeType: "audio/wav" });
    mocks.sendMessage.mockRejectedValueOnce(new Error("Response lost"));
    renderConnectionThread();
    const record = await screen.findByRole("button", { name: "Record voice message" });
    await waitFor(() => expect(record).toBeEnabled());
    fireEvent.click(record);
    const send = await screen.findByRole("button", { name: "Send voice message" });
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce());
    const original = mocks.sendMessage.mock.calls[0]![0];
    expect(original.content).toBe("");
    expect(original.attachment).toMatchObject({ type: "audio/wav", size: 32044 });
    const retry = await screen.findByRole("button", { name: "Retry", exact: true });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(screen.getByRole("button", { name: "Remove attachment" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add attachment" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveAttribute("readonly");
    fireEvent.click(retry);
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2));
    expect(mocks.sendMessage.mock.calls[1]![0]).toEqual(original);
    expect(mocks.sendMessage.mock.calls[1]![0].attachment).toBe(original.attachment);
  });

  it("opens search directly without a conversation menu or contact-details read", async () => {
    renderConnectionThread();
    const search = await screen.findByRole("button", { name: "Search messages", exact: true });
    await waitFor(() => expect(search).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Conversation options" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Contact info" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Search messages", exact: true }));
    expect(screen.getByRole("searchbox", { name: "Search messages" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Contact info" })).not.toBeInTheDocument();
    expect(mocks.getViewerProfile).not.toHaveBeenCalled();
    expect(screen.getAllByRole("link", { name: "View Ankit Kumar Singh's profile" })[0])
      .toHaveAttribute("href", "/people/person-1?from=%2Fone%2Fmessages");
  });

  it("acknowledges received inbox bodies, without treating sender messages or push hints as delivery", async () => {
    mocks.search = "";
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: visibleMessage }], unreadCount: 1 });
    render(<DirectMessagesPage />);
    await waitFor(() => expect(mocks.acknowledgeDelivery).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conversation-1", messageIds: ["visible-message"], isEffectCurrent: expect.any(Function) })));
  });

  registerDirectMessageVoiceCases({ mocks, validVoiceWav });

  it.each(["open", "late"])("releases the %s response stream on route departure", async (phase) => {
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel: cancelled });
    let deliver!: (response: Response) => void;
    mocks.openEvents.mockImplementation(() => new Promise<Response>((resolve) => { deliver = resolve; }));
    const view = renderConnectionThread();
    await waitFor(() => expect(mocks.openEvents).toHaveBeenCalled());
    if (phase === "open") {
      await act(async () => { deliver(new Response(body)); });
      await waitFor(() => expect(body.locked).toBe(true));
    }
    view.unmount();
    if (phase === "late") await act(async () => { deliver(new Response(body)); });
    await waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(body.locked).toBe(false));
  });

  it("uses the shared Chat dock while sending to the selected connection", async () => {
    const view = renderConnectionThread();

    expect(await screen.findByRole("button", { name: /Ankit Kumar Singh/ })).toBeVisible();
    const composer = await screen.findByRole("textbox", {
      name: "Message Ankit Kumar Singh",
    });
    await waitFor(() => expect(composer).toBeEnabled());
    expect(composer.closest("form")?.parentElement).not.toBe(screen.getByTestId("shared-chat-dock"));

    fireEvent.change(composer, { target: { value: "Hello Ankit" } });
    fireEvent.submit(composer.closest("form")!);

    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith({
        idToken: "test-token",
        content: "Hello Ankit",
        recipientPersonRef: "person-1",
        clientMessageId: expect.stringMatching(messageIdPattern),
        replyToMessageId: undefined,
      }),
    );
    await waitFor(() => expect(mocks.router.replace).toHaveBeenCalledWith("/one/messages?token=dm1.fixture", { scroll: false }));
    // Navigation may settle on a later frame. The server-accepted message
    // must remain visible on the source route too, not blink out meanwhile.
    expect(screen.getByText("Hello Ankit")).toBeVisible();
    mocks.search = "conversation=conversation-1";
    let settleHistory!: (value: unknown) => void;
    mocks.getConversationMessages.mockImplementationOnce(() => new Promise(resolve => { settleHistory = resolve; }));
    view.rerender(<ConnectionThread />);
    // The accepted exact-owner/destination handoff remains visible while its
    // history refresh is pending; it does not authorize another send.
    expect(screen.getByText("Hello Ankit")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeDisabled();
    expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "loading");
    await waitFor(() => expect(settleHistory).toBeDefined());
    const accepted = await mocks.sendMessage.mock.results[0]!.value;
    await act(async () => { settleHistory({ conversation: mocks.conversation, canSend: true,
      disconnectedNotice: null, items: [accepted.message], nextBefore: null }); });
    expect(await screen.findByText("Hello Ankit")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeEnabled();
  });

  it("keeps the inbox available and opens a selected chat from its row", async () => {
    mocks.search = "";
    renderConnectionThread();
    expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "loading");

    expect(await screen.findByRole("heading", { name: "Messages" })).toBeVisible();
    const lanes = within(screen.getByRole("complementary", { name: "Conversations" }))
      .getByRole("tablist", { name: "Message lanes" });
    const laneTabs = within(lanes);
    expect(laneTabs.getByRole("tab", { name: "People 1" })).toHaveAttribute("aria-selected", "true");
    expect(laneTabs.getByRole("tab", { name: "Circles count unavailable" })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByLabelText("Search conversations")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Select a conversation" })).getByText("Start a conversation")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    expect(screen.getByTestId("shared-chat-dock")).not.toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Ankit Kumar Singh/ }));
    expect(mocks.navigateSelection).toHaveBeenCalledWith({ conversationId: "conversation-1" });
    expect(mocks.router.push).toHaveBeenCalledWith("/one/messages?token=dm1.fixture");
  });

  it("finds accepted people inline, distinguishes returned duplicate-name emails, and opens a read-gated person route", async () => {
    mocks.search = "";
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, peerDisplayName: "Divya", latestMessage: { ...visibleMessage, content: "Existing chat context" } }], unreadCount: 0 });
    const first = { ...connectedPerson, email: "divya.first@example.test" };
    const second = { ...connectedPerson, userId: "second-user", publicPersonRef: "second-person", email: "divya.second@example.test" };
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([first, second, first, { ...first, userId: "alias-user" },
      { ...connectedPerson, userId: "existing-user", publicPersonRef: "person-1", email: "divya.chat@example.test" }]));
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Divya", exact: true });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "Divya" } });
    const people = screen.getByRole("region", { name: "Connected people" });
    const choice = await within(people).findByRole("button", { name: "Message Divya, divya.first@example.test" });
    expect(within(people).getAllByRole("button", { name: /^Message Divya/ })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Divya, divya.chat@example.test", exact: true })).toBeVisible();
    expect(screen.getByText("Existing chat context")).toBeVisible();
    expect(mocks.listConnectionsPage).toHaveBeenLastCalledWith({ idToken: "test-token", query: "divya", page: 1, limit: 50 });
    fireEvent.click(choice);
    expect(mocks.navigateSelection).toHaveBeenCalledWith({ personRef: first.publicPersonRef });
    expect(screen.queryByRole("dialog", { name: "New chat" })).toBeNull();
    mocks.search = "person=connected-person";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(connectionThread());
    expect(screen.getByRole("heading", { name: "Divya", exact: true })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Divya", exact: true })).toBeDisabled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("loads accepted people one page at a time, retries a failed page and keeps equal names as distinct people", async () => {
    mocks.search = "";
    const second = { ...connectedPerson, userId: "second-user", publicPersonRef: "second-person" };
    mocks.listConnectionsPage.mockReset().mockResolvedValueOnce(acceptedPage([connectedPerson], 1, true))
      .mockRejectedValueOnce(new Error("Synthetic connection search failure"))
      .mockResolvedValueOnce(acceptedPage([connectedPerson, { ...connectedPerson, userId: "alias-user" }, second], 2));
    renderConnectionThread();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "Divya" } });
    const people = screen.getByRole("region", { name: "Connected people" });
    await within(people).findByRole("button", { name: "Message Divya", exact: true });
    expect(mocks.listConnectionsPage).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Load more connections" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry connection search" }));
    await waitFor(() => expect(within(people).getAllByRole("button", { name: "Message Divya, Account details unavailable", exact: true })).toHaveLength(2));
    expect(mocks.listConnectionsPage).toHaveBeenLastCalledWith({ idToken: "test-token", query: "divya", page: 2, limit: 50 });
    expect(screen.queryByRole("button", { name: "Load more connections" })).toBeNull();
    expect(people).not.toHaveTextContent("connected-user");
    expect(people).not.toHaveTextContent("second-user");
  });

  it("does not pretend a shared email distinguishes two accepted people with the same name", async () => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([{ ...connectedPerson, email: "shared@example.test" },
      { ...connectedPerson, userId: "second-user", publicPersonRef: "second-person", email: "shared@example.test" }]));
    renderConnectionThread();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "Divya" } });
    const people = screen.getByRole("region", { name: "Connected people" });
    await waitFor(() => expect(within(people).getAllByRole("button", { name: "Message Divya, Account details unavailable", exact: true })).toHaveLength(2));
    expect(people).not.toHaveTextContent("shared@example.test");
  });

  it.each((["owner", "query"] as const).flatMap(change => (["authentication", "response"] as const).map(phase => ({ change, phase }))))(
    "retires an accepted-person lookup after $change changes during $phase", async ({ change, phase }) => {
      mocks.search = "";
      const view = renderConnectionThread();
      await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
      let finish!: (value: unknown) => void;
      const pending = new Promise(resolve => { finish = resolve; });
      const current = { ...connectedPerson, userId: "current-user", publicPersonRef: "current-person", displayName: "Current peer" };
      mocks.listConnectionsPage.mockImplementation(() => Promise.resolve(acceptedPage([current])));
      const tokenReads = mocks.user.getIdToken.mock.calls.length;
      if (phase === "authentication") mocks.user.getIdToken.mockReturnValueOnce(pending);
      else mocks.listConnectionsPage.mockReturnValueOnce(pending);
      const search = screen.getByRole("searchbox", { name: "Search conversations" });
      fireEvent.change(search, { target: { value: "old" } });
      await waitFor(() => phase === "authentication" ? expect(mocks.user.getIdToken.mock.calls.length).toBeGreaterThan(tokenReads) : expect(mocks.listConnectionsPage).toHaveBeenCalledTimes(1));
      if (change === "owner") {
        mocks.user = { uid: "next-owner", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
        act(() => publishValidatedAuthSessionOwner("next-owner"));
        view.rerender(connectionThread());
        expect(search).toHaveValue("");
      }
      fireEvent.change(search, { target: { value: "current" } });
      await screen.findByRole("button", { name: "Message Current peer" });
      await act(async () => finish(phase === "authentication" ? "retired-person-token" : acceptedPage([{ ...connectedPerson, displayName: "Old private peer" }])));
      expect(screen.queryByRole("button", { name: "Message Old private peer" })).toBeNull();
      expect(screen.getByRole("button", { name: "Message Current peer" })).toBeVisible();
      expect(mocks.listConnectionsPage.mock.calls.some(([input]) => input.idToken === "retired-person-token")).toBe(false);
    },
  );

  it("preserves long human-message inbox searches without sending invalid connection queries", async () => {
    mocks.search = "";
    const query = "x".repeat(161);
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: { ...visibleMessage, content: query } }], unreadCount: 0 });
    renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    const search = screen.getByRole("searchbox", { name: "Search conversations" });
    fireEvent.change(search, { target: { value: query } });
    expect(search).toHaveValue(query);
    expect(screen.getByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    expect(screen.getByText("Use up to 160 characters to find connected people.")).toBeVisible();
    expect(mocks.listConnectionsPage).not.toHaveBeenCalled();
  });

  it("retires admitted people and held authentication when the same UID enters a new auth generation", async () => {
    const previousOwner = snapshotAuthSessionGeneration()?.userId ?? null;
    act(() => publishValidatedAuthSessionOwner("viewer-1"));
    mocks.search = "";
    const old = { ...connectedPerson, displayName: "Old session peer" };
    const current = { ...connectedPerson, userId: "current-user", publicPersonRef: "current-person", displayName: "Current session peer" };
    mocks.listConnectionsPage.mockReset().mockResolvedValueOnce(acceptedPage([old], 1, true)).mockResolvedValue(acceptedPage([current]));
    const view = renderConnectionThread();
    try {
      await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
      fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "divya" } });
      await screen.findByRole("button", { name: "Message Old session peer" });
      let finish!: (value: string) => void;
      mocks.user.getIdToken.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
      const reads = mocks.user.getIdToken.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Load more connections" }));
      await waitFor(() => expect(mocks.user.getIdToken.mock.calls.length).toBeGreaterThan(reads));
      await act(async () => {
        publishPendingAuthSessionIdentity("viewer-1", true);
        publishValidatedAuthSessionOwner("viewer-1");
        finish("retired-generation-token");
        await Promise.resolve();
      });
      expect(mocks.user.uid).toBe("viewer-1");
      expect(screen.queryByRole("button", { name: "Message Old session peer" })).toBeNull();
      await screen.findByRole("button", { name: "Message Current session peer" });
      expect(mocks.listConnectionsPage.mock.calls.some(([input]) => input.idToken === "retired-generation-token")).toBe(false);
      expect(mocks.listConnectionsPage).toHaveBeenLastCalledWith({ idToken: "test-token", query: "divya", page: 1, limit: 50 });
    } finally {
      view.unmount();
      act(() => publishValidatedAuthSessionOwner(previousOwner));
    }
  });

  it("shows an unavailable profile without inventing a person reference or navigating", async () => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([{ ...connectedPerson, publicPersonRef: null }]));
    renderConnectionThread();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "divya" } });
    const choice = await screen.findByRole("button", { name: "Message Divya", exact: true });
    expect(choice).toBeDisabled();
    expect(screen.getByText("Profile unavailable")).toBeVisible();
    fireEvent.click(choice);
    expect(mocks.navigateSelection).not.toHaveBeenCalled();
  });

  it("does not read tokens or look up people after the validated owner is cleared while user props remain", async () => {
    mocks.search = "";
    const previousOwner = snapshotAuthSessionGeneration()?.userId ?? null;
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([connectedPerson], 1, true));
    const view = renderConnectionThread();
    let timers = false;
    try {
      await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
      fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "divya" } });
      await screen.findByRole("button", { name: "Message Divya", exact: true });
      let finish!: (value: string) => void;
      mocks.user.getIdToken.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
      const beforeRead = mocks.user.getIdToken.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Load more connections" }));
      await waitFor(() => expect(mocks.user.getIdToken.mock.calls.length).toBeGreaterThan(beforeRead));
      const tokenReads = mocks.user.getIdToken.mock.calls.length;
      vi.useFakeTimers(); timers = true;
      await act(async () => {
        publishValidatedAuthSessionOwner(null);
        finish("anonymous-generation-token");
        await Promise.resolve();
      });
      expect(mocks.user.uid).toBe("viewer-1");
      expect(screen.queryByRole("button", { name: "Message Divya", exact: true })).toBeNull();
      // Exercise the search debounce without advancing the unrelated background refresh interval.
      await act(async () => { await vi.advanceTimersByTimeAsync(180); });
      expect(mocks.user.getIdToken).toHaveBeenCalledTimes(tokenReads);
      expect(mocks.listConnectionsPage).toHaveBeenCalledTimes(1);
    } finally {
      if (timers) vi.useRealTimers();
      view.unmount();
      act(() => publishValidatedAuthSessionOwner(previousOwner));
    }
  });

  it("retires an accepted-person authentication before HTTP when Messages unmounts", async () => {
    mocks.search = "";
    const view = renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    let finish!: (value: string) => void;
    mocks.user.getIdToken.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
    const reads = mocks.user.getIdToken.mock.calls.length;
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "old" } });
    await waitFor(() => expect(mocks.user.getIdToken.mock.calls.length).toBeGreaterThan(reads));
    view.unmount();
    await act(async () => finish("unmounted-person-token"));
    expect(mocks.listConnectionsPage).not.toHaveBeenCalled();
  });

  it.each(["opaque", "deleted"] as const)("does not search unavailable message bodies while looking for accepted people: %s", async (kind) => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([]));
    const content = kind === "opaque" ? 'hushh-wallet-card:v1:{"ciphertext":"synthetic-sealed-payload"}' : "synthetic-sealed-payload";
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: { ...visibleMessage, content,
      deletedForEveryoneAt: kind === "deleted" ? "2026-12-14T10:00:00Z" : null } }], unreadCount: 0 });
    renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "synthetic-sealed-payload" } });
    await screen.findByText("No matching chats");
    expect(screen.queryByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeNull();
    expect(document.body).not.toHaveTextContent("synthetic-sealed-payload");
  });

  it.each(["wrong-page", "oversized-page"] as const)("rejects an unverified accepted-person search page: %s", async (outcome) => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage(outcome === "oversized-page" ? Array(51).fill(connectedPerson) : [connectedPerson], outcome === "wrong-page" ? 2 : 1));
    renderConnectionThread();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), { target: { value: "divya" } });
    await screen.findByRole("button", { name: "Retry connection search" });
    expect(screen.queryByRole("button", { name: "Message Divya" })).toBeNull();
    expect(screen.queryByText("No matching chats")).toBeNull();
  });

  it.each([
    { outgoing: true, deliveredAt: null, readAt: null, deleted: false, status: "Sent" },
    { outgoing: true, deliveredAt: "2026-10-06T10:02:00Z", readAt: null, deleted: false, status: "Delivered" },
    { outgoing: true, deliveredAt: null, readAt: "2026-10-06T10:03:00Z", deleted: false, status: "Read" },
    { outgoing: false, deliveredAt: "2026-10-06T10:02:00Z", readAt: "2026-10-06T10:03:00Z", deleted: false, status: null },
    { outgoing: true, deliveredAt: "2026-10-06T10:02:00Z", readAt: "2026-10-06T10:03:00Z", deleted: true, status: null },
  ])("projects inbox receipts only for outgoing available messages ($status, outgoing=$outgoing, deleted=$deleted)", async ({ outgoing, deliveredAt, readAt, deleted, status }) => {
    mocks.search = "";
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation, latestMessage: {
      ...visibleMessage, senderIsViewer: outgoing, deliveredAt, readAt,
      deletedForEveryoneAt: deleted ? "2026-10-06T10:04:00Z" : null,
    } }], unreadCount: 0 });
    renderConnectionThread();
    const row = within(await screen.findByRole("group", { name: "Ankit Kumar Singh chat", exact: true }));
    if (status) expect(row.getByRole("img", { name: status })).toHaveAttribute("title", status);
    else expect(row.queryByRole("img", { name: /^(Sent|Delivered|Read)$/ })).not.toBeInTheDocument();
    expect(mocks.markConversationRead).not.toHaveBeenCalled();
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
    if (deleted) expect(row.getByText("Message deleted")).toBeVisible();
  });

  it("distinguishes same-name New chat choices using returned unique emails without changing the selected person", async () => {
    mocks.search = "";
    const second = { ...connectedPerson, userId: "second-user", publicPersonRef: "second-person", email: "divya.second@example.test" };
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([{ ...connectedPerson, email: "divya.first@example.test" }, second]));
    renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "New chat", exact: true }));
    const picker = within(await screen.findByRole("dialog", { name: "New chat" }));
    expect(await picker.findByRole("button", { name: "Message Divya, divya.first@example.test" })).toBeVisible();
    fireEvent.click(picker.getByRole("button", { name: "Message Divya, divya.second@example.test" }));
    expect(mocks.navigateSelection).toHaveBeenCalledWith({ personRef: second.publicPersonRef });
    expect(mocks.getViewerProfile).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it.each([null, "shared@example.test"])("does not invent distinctions for New chat choices with unavailable or shared emails (%s)", async (email) => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(acceptedPage([{ ...connectedPerson, email },
      { ...connectedPerson, userId: "second-user", publicPersonRef: "second-person", email }]));
    renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "New chat", exact: true }));
    const picker = within(await screen.findByRole("dialog", { name: "New chat" }));
    await waitFor(() => expect(picker.getAllByRole("button", { name: "Message Divya, Account details unavailable" })).toHaveLength(2));
    if (email) expect(picker.queryByText(email)).not.toBeInTheDocument();
    expect(mocks.getViewerProfile).not.toHaveBeenCalled();
  });

  it("restores a warm cached inbox immediately on remount without flashing Loading conversations", async () => {
    mocks.search = "";
    const first = renderConnectionThread();
    expect(await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    first.unmount();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
    onTestFinished(() => { clock.mockRestore(); });

    mocks.listConversations.mockImplementationOnce(() => new Promise(() => {}));
    renderConnectionThread();
    expect(screen.getByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    expect(screen.queryByText("Loading conversations")).toBeNull();
    expect(screen.getByRole("button", { name: "Chat options" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "People 1" })).toBeVisible();
  });

  it("repopulates the warm inbox cache after a cache invalidation and background refresh", async () => {
    mocks.search = "";
    const first = renderConnectionThread();
    expect(await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    CacheSyncService.onDirectMessagesMutated("viewer-1");
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    first.unmount();

    mocks.listConversations.mockImplementationOnce(() => new Promise(() => {}));
    renderConnectionThread();
    expect(screen.getByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeVisible();
    expect(screen.queryByText("Loading conversations")).toBeNull();
    expect(screen.getByRole("tab", { name: "People 1" })).toBeVisible();
  });

  it("hides connections with existing chats from the default New chat list while still allowing explicit search", async () => {
    mocks.search = "";
    const existingPeer = {
      connectionId: "connection-existing",
      userId: "existing-user",
      publicPersonRef: mocks.conversation.peerPersonRef,
      displayName: "Ankit Kumar Singh",
      photoUrl: null,
      createdAt: null,
    };
    const newPeer = {
      connectionId: "connection-new",
      userId: "new-user",
      publicPersonRef: "person-new",
      displayName: "Divya",
      photoUrl: null,
      createdAt: null,
    };
    mocks.listConnectionsPage.mockImplementation(async ({ query }: { query?: string }) =>
      acceptedPage(
        query?.trim()
          ? [existingPeer, newPeer].filter((person) =>
              person.displayName.toLowerCase().includes(query.trim().toLowerCase()),
            )
          : [existingPeer, newPeer],
      ),
    );
    renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    fireEvent.click(screen.getByRole("button", { name: "New chat", exact: true }));
    const picker = within(await screen.findByRole("dialog", { name: "New chat" }));
    expect(await picker.findByRole("button", { name: "Message Divya" })).toBeVisible();
    expect(picker.queryByRole("button", { name: "Message Ankit Kumar Singh" })).toBeNull();

    fireEvent.change(picker.getByRole("searchbox", { name: "Search connections" }), {
      target: { value: "Ankit" },
    });
    expect(await picker.findByRole("button", { name: "Message Ankit Kumar Singh" })).toBeVisible();
  });

  it("excludes connections whose existing chat is on a later inbox page while preserving explicit search", async () => {
    mocks.search = "";
    const pageTwoConv = {
      ...mocks.conversation,
      id: "conversation-page-2",
      peerPersonRef: "person-page-2",
      peerDisplayName: "Meera Page Two",
    };
    mocks.listConversations.mockImplementation(async ({ cursor }: { cursor?: string | null }) =>
      cursor === "cursor-page-2"
        ? { items: [pageTwoConv], unreadCount: 0, nextCursor: null }
        : { items: [mocks.conversation], unreadCount: 0, nextCursor: "cursor-page-2" },
    );
    const pageOnePeer = {
      connectionId: "connection-page-1",
      userId: "page-1-user",
      publicPersonRef: mocks.conversation.peerPersonRef,
      displayName: "Ankit Kumar Singh",
      photoUrl: null,
      createdAt: null,
    };
    const pageTwoPeer = {
      connectionId: "connection-page-2",
      userId: "page-2-user",
      publicPersonRef: "person-page-2",
      displayName: "Meera Page Two",
      photoUrl: null,
      createdAt: null,
    };
    const newPeer = {
      connectionId: "connection-new",
      userId: "new-user",
      publicPersonRef: "person-new",
      displayName: "Divya",
      photoUrl: null,
      createdAt: null,
    };
    mocks.listConnectionsPage.mockImplementation(async ({ query }: { query?: string }) =>
      acceptedPage(
        query?.trim()
          ? [pageOnePeer, pageTwoPeer, newPeer].filter((person) =>
              person.displayName.toLowerCase().includes(query.trim().toLowerCase()),
            )
          : [pageOnePeer, pageTwoPeer, newPeer],
      ),
    );
    renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    fireEvent.click(screen.getByRole("button", { name: "New chat", exact: true }));
    const picker = within(await screen.findByRole("dialog", { name: "New chat" }));
    expect(await picker.findByRole("button", { name: "Message Divya" })).toBeVisible();
    expect(picker.queryByRole("button", { name: "Message Ankit Kumar Singh" })).toBeNull();
    expect(picker.queryByRole("button", { name: "Message Meera Page Two" })).toBeNull();
    expect(mocks.listConversations).toHaveBeenCalledWith(expect.objectContaining({ cursor: "cursor-page-2" }));

    fireEvent.change(picker.getByRole("searchbox", { name: "Search connections" }), {
      target: { value: "Meera" },
    });
    expect(await picker.findByRole("button", { name: "Message Meera Page Two" })).toBeVisible();
  });

  it("shows a truthful empty state in New chat when all connections already have existing chats", async () => {
    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValue(
      acceptedPage([
        {
          connectionId: "connection-existing",
          userId: "existing-user",
          publicPersonRef: mocks.conversation.peerPersonRef,
          displayName: "Ankit Kumar Singh",
          photoUrl: null,
          createdAt: null,
        },
      ]),
    );
    renderConnectionThread();
    await screen.findByRole("button", { name: "Ankit Kumar Singh", exact: true });
    fireEvent.click(screen.getByRole("button", { name: "New chat", exact: true }));
    const picker = within(await screen.findByRole("dialog", { name: "New chat" }));
    expect(
      await picker.findByText("You already have chats with all your connections."),
    ).toBeVisible();
    expect(picker.getByRole("link", { name: "Find people in Connect" })).toHaveAttribute(
      "href",
      "/one/connect",
    );
  });

  it("starts a chat with an accepted connection that has no conversation yet", async () => {
    mocks.search = "";
    const view = renderConnectionThread();
    const inbox = within(screen.getByRole("complementary", { name: "Conversations" }));
    expect(inbox.queryByRole("button", { name: "Compose message", exact: true })).toBeNull();
    expect(inbox.getAllByRole("button", { name: "New chat", exact: true })).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    const picker = await screen.findByRole("dialog", { name: "New chat" });
    expect(picker).toHaveAttribute("aria-modal", "true");
    expect(mocks.listConnectionsPage).toHaveBeenCalledWith({
      idToken: "test-token", page: 1, limit: 50, query: "",
    });
    CacheSyncService.onDirectMessagesMutated("viewer-1");
    fireEvent.click(await within(picker).findByRole("button", { name: "Message Divya" }));
    expect(mocks.navigateSelection).toHaveBeenCalledWith({ personRef: "person-new" });
    mocks.search = "person=person-new";
    mocks.getConversationWithPerson.mockImplementation(() => new Promise(() => {}));
    view.rerender(<ConnectionThread />);
    expect(screen.getByRole("heading", { name: "Divya", exact: true })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message Divya", exact: true })).toBeDisabled();
    expect(screen.queryByRole("heading", { name: "Conversation", exact: true })).not.toBeInTheDocument();
  });

  it.each(["voice", "command", "command-result"] as const)("keeps the inbox free of an active %s composer", async (owner) => {
    mocks.search = "";
    mocks.voiceActive = owner === "voice";
    mocks.commandActive = owner === "command";
    mocks.commandPhase = owner === "command-result" ? "result" : owner === "command" ? "working" : "idle";
    renderConnectionThread();

    expect(await screen.findByRole("heading", { name: "Messages" })).toBeVisible();
    expect(screen.getByTestId("shared-chat-dock")).not.toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  async function openSharedSender() {
    const view = renderConnectionThread();
    await waitFor(() => expect(screen.getByRole("button", { name: "Add attachment" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Add attachment" }));
    fireEvent.click(await screen.findByRole("button", { name: "Request a document" }));
    await screen.findByTestId("answer-request-dialog");
    return { view, send: mocks.sharedSend! };
  }

  it("opens the question and card request flows separately from document and Wallet sharing", async () => {
    const view = renderConnectionThread();
    const openMenu = async () => {
      await waitFor(() => expect(screen.getByRole("button", { name: "Add attachment" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Add attachment" }));
    };
    await openMenu();
    expect(screen.queryByRole("button", { name: "Request info" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share Wallet card" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Ask a question" }));
    expect(await screen.findByTestId("answer-request-dialog")).toHaveAttribute("data-presentation", "question");
    view.unmount();
    render(<VaultContext.Provider value={{ vaultKey: "ab".repeat(32), vaultOwnerToken: "test-vault-token", isVaultUnlocked: true } as never}><ConnectionThread /></VaultContext.Provider>);
    await openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Request a card" }));
    expect(await screen.findByRole("dialog", { name: "Request a card" })).toBeVisible();
    expect(screen.getByText("Ask Ankit Kumar Singh to choose a card to share with you.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    expect(screen.queryByRole("dialog", { name: "Request a card" })).not.toBeInTheDocument();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["unmount", "return"] as const)("rejects a shared-card callback from an earlier visit after %s", async (change) => {
    const { view, send } = await openSharedSender();
    if (change === "unmount") view.unmount();
    else {
      mocks.search = "";
      view.rerender(<ConnectionThread />);
      expect(screen.queryByTestId("answer-request-dialog")).not.toBeInTheDocument();
      mocks.search = "person=person-1";
      view.rerender(<ConnectionThread />);
      await waitFor(() => expect(screen.getByRole("button", { name: "Add attachment" })).toBeEnabled());
    }
    await expect(send("old shared card", "shared-client-id")).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.router.replace).not.toHaveBeenCalled();
  });

  it("sends a shared card in its current conversation", async () => {
    const { send } = await openSharedSender();
    await act(async () => { await send("Hello Ankit", "shared-client-id"); });
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith({ idToken: "test-token", content: "Hello Ankit",
      recipientPersonRef: "person-1", clientMessageId: "shared-client-id" });
    expect(screen.getByText("Hello Ankit")).toBeVisible();
    expect(mocks.router.replace).toHaveBeenCalledExactlyOnceWith("/one/messages?token=dm1.fixture", { scroll: false });
  });

  it.each(["token", "send", "route"] as const)("fences shared-card completion after switching chats during %s resolution", async (stage) => {
    const { view, send } = await openSharedSender();
    let finish!: () => void;
    if (stage === "token") mocks.user.getIdToken.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("test-token"); }));
    if (stage === "send") mocks.sendMessage.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({
      conversation: mocks.conversation,
      message: { id: "late-share", conversationId: mocks.conversation.id, senderIsViewer: true,
        content: "old shared card", createdAt: "2026-10-06T10:01:00.000Z", readAt: null },
    }); }));
    if (stage === "route") mocks.resolveHref.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve("/one/messages?token=old-share"); }));
    let outcome!: Promise<unknown>;
    act(() => { outcome = send("old shared card", "shared-client-id").then(() => null, error => error); });
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    const next = { ...mocks.conversation, id: "conversation-2", peerPersonRef: "person-2", peerDisplayName: "Next person" };
    mocks.getConversationWithPerson.mockResolvedValue({ conversation: next, peerPersonRef: next.peerPersonRef,
      peerDisplayName: next.peerDisplayName, peerPhotoUrl: null, canSend: true, disconnectedNotice: null });
    mocks.getConversationMessages.mockResolvedValue({ conversation: next, items: [{ id: "next-message", conversationId: next.id,
      senderIsViewer: false, content: "Next conversation message", createdAt: "2026-10-06T10:02:00.000Z", readAt: null }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    mocks.search = "person=person-2";
    view.rerender(<ConnectionThread />);
    await screen.findByText("Next conversation message");
    await act(async () => { finish(); await outcome; });
    expect(screen.getByRole("textbox", { name: "Message Next person" })).toBeEnabled();
    expect(screen.getByText("Next conversation message")).toBeVisible();
    expect(screen.queryByText("old shared card")).not.toBeInTheDocument();
    expect(mocks.router.replace).not.toHaveBeenCalled();
    expect(await outcome).toMatchObject({ name: "AbortError" });
    if (stage === "token") expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps one row from sending to sent, and empties the message box at once", async () => {
    let finishSend!: (value: unknown) => void;
    mocks.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));
    renderConnectionThread();
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "One bubble only" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const text = thread().getByText("One bubble only");
    const row = text.closest("[data-message-row]")!;
    expect(row).toHaveAttribute("data-pending-message");
    expect(input).toHaveValue("");
    await waitFor(() => expect(finishSend).toBeTypeOf("function"));
    await act(async () => finishSend({ conversation: mocks.conversation, message: { ...visibleMessage, id: "server-id",
      senderIsViewer: true, content: "One bubble only", createdAt: "2026-10-06T10:03:00.000Z" } }));
    const sent = await waitFor(() => document.querySelector('[data-chat-message="server-id"]')!);
    expect(sent.closest("[data-message-row]")).toBe(row);
    expect(thread().getByText("One bubble only")).toBe(text);
    expect(row).not.toHaveAttribute("data-pending-message");
  });

  it("keeps the inbox disabled when a pending send finishes after leaving its chat", async () => {
    let finishSend!: (value: unknown) => void;
    mocks.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { finishSend = resolve; }));
    mocks.listConversations.mockResolvedValue({ items: [{ ...mocks.conversation,
      latestMessage: { ...visibleMessage, senderIsViewer: true, readAt: "2026-10-06T10:02:00Z" } }], unreadCount: 0 });
    const view = renderConnectionThread();
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: "Hello Ankit" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(1));
    const feed = screen.getByTestId("direct-message-list");
    expect(within(feed).getByText("Hello Ankit")).toBeVisible();
    expect(within(feed).getByRole("status")).toHaveTextContent("Sending");
    expect(within(feed).queryByRole("button", { name: "Message options" })).not.toBeInTheDocument();
    const pendingRow = screen.getByRole("group", { name: "Ankit Kumar Singh chat" });
    expect(within(pendingRow).queryByRole("img", { name: "Read" })).not.toBeInTheDocument();
    mocks.search = "";
    view.rerender(<ConnectionThread />);
    const group = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(group).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete chat" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
    await act(async () => finishSend({
      conversation: mocks.conversation,
      message: { id: "late-message", conversationId: "conversation-1", senderIsViewer: true,
        content: "Hello Ankit", createdAt: "2026-10-06T10:01:00.000Z", readAt: null },
    }));
    expect(screen.queryByRole("textbox", { name: "Message" })).not.toBeInTheDocument();
    expect(screen.getByTestId("shared-chat-dock")).not.toBeVisible();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("clears the active chat badge while its messages are visible", async () => {
    exposeLatestMessage();
    const unreadConversation = { ...mocks.conversation, unreadCount: 3 };
    mocks.listConversations.mockResolvedValue({
      items: [unreadConversation],
      unreadCount: 3,
    });
    mocks.getConversationWithPerson.mockResolvedValue({
      conversation: unreadConversation,
      peerPersonRef: "person-1",
      peerDisplayName: "Ankit Kumar Singh",
      peerPhotoUrl: null,
      canSend: true,
      disconnectedNotice: null,
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: unreadConversation,
      items: [visibleMessage],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();

    expect(await screen.findByRole("button", { name: /Ankit Kumar Singh/ })).toBeVisible();
    await waitFor(() => expect(mocks.markConversationRead).toHaveBeenCalledWith({
      idToken: "test-token",
      ownerUserId: "viewer-1",
      conversationId: "conversation-1",
      throughMessageId: visibleMessage.id,
      throughCreatedAt: visibleMessage.createdAt,
    }));
    expect(screen.queryByLabelText("3 unread")).not.toBeInTheDocument();
  });

  it("acknowledges visible history and preserves later server unread counts", async () => {
    exposeLatestMessage();
    mocks.search = "conversation=conversation-1";
    mocks.listConversations
      .mockResolvedValueOnce({
        items: [{ ...mocks.conversation, unreadCount: 2 }],
        unreadCount: 2,
      })
      .mockResolvedValue({
        items: [{ ...mocks.conversation, unreadCount: 0 }],
        unreadCount: 0,
      });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [visibleMessage],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();

    expect(await screen.findByRole("heading", { name: "Ankit Kumar Singh" })).toBeVisible();
    await waitFor(() =>
      expect(mocks.markConversationRead).toHaveBeenCalledWith({
        idToken: "test-token",
        ownerUserId: "viewer-1",
        conversationId: "conversation-1",
        throughMessageId: visibleMessage.id,
        throughCreatedAt: visibleMessage.createdAt,
      }),
    );
    expect(screen.queryByLabelText("2 unread")).not.toBeInTheDocument();
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    expect(screen.queryByLabelText("2 unread")).not.toBeInTheDocument();
    // A new server count is not cleared just because this conversation is open;
    // those unseen messages have not crossed the visible read boundary.
    mocks.listConversations.mockResolvedValue({
      items: [{ ...mocks.conversation, unreadCount: 2 }], unreadCount: 2,
    });
    fireEvent(window, new Event("focus"));
    expect(await screen.findByLabelText("2 unread")).toBeInTheDocument();
    expect(mocks.markConversationRead).toHaveBeenCalledTimes(1);
  });

  it.each(["authentication", "response"] as const)(
    "does not publish an attachment whose owner changes during %s",
    async (phase) => {
      mocks.getConversationMessages.mockResolvedValue({
        conversation: mocks.conversation,
        items: [{ ...visibleMessage, attachment: {
          kind: "document", name: "synthetic.txt", mimeType: "text/plain", size: 18,
        } }],
        canSend: true, disconnectedNotice: null, nextBefore: null,
      });
      const createUrl = vi.fn(() => "blob:synthetic-document");
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL = createUrl;
        static revokeObjectURL = vi.fn();
      });
      const view = renderConnectionThread();
      const download = await screen.findByRole("button", { name: "Download synthetic.txt" });
      let finish!: (value: unknown) => void;
      const pending = new Promise((resolve) => { finish = resolve; });
      if (phase === "authentication") mocks.user.getIdToken.mockImplementationOnce(() => pending);
      else mocks.getAttachment.mockImplementationOnce(() => pending);
      fireEvent.click(download);
      if (phase === "response") await waitFor(() => expect(mocks.getAttachment).toHaveBeenCalledTimes(1));
      mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
      view.rerender(connectionThread());
      await act(async () => finish(phase === "authentication" ? "previous-owner-token" : new Blob(["synthetic document"])));
      expect(mocks.getAttachment).toHaveBeenCalledTimes(phase === "authentication" ? 0 : 1);
      expect(createUrl).not.toHaveBeenCalled();
      expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    },
  );

  it("navigates highlighted thread matches without hiding context or taking typing focus", async () => {
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [
        {
          id: "message-search-match",
          conversationId: "conversation-1",
          senderIsViewer: false,
          content: "Budget review tomorrow",
          createdAt: "2026-10-06T10:01:00.000Z",
          readAt: null,
          reactions: [],
        },
        {
          id: "message-search-miss",
          conversationId: "conversation-1",
          senderIsViewer: true,
          content: "See you then",
          createdAt: "2026-10-06T10:02:00.000Z",
          readAt: null,
          reactions: [],
        },
        { ...visibleMessage, id: "message-search-second", content: "Budget agreed", createdAt: "2026-10-06T10:03:00.000Z" },
      ],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();

    expect(await screen.findByText("Budget review tomorrow")).toBeVisible();
    const list = screen.getByTestId("direct-message-list");
    list.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    const search = screen.getByRole("searchbox", { name: "Search messages" });
    fireEvent.change(search, {
      target: { value: "budget" },
    });
    expect(list).toHaveTextContent("Budget review tomorrow");
    expect(screen.getByText("1 of 2 · loaded messages")).toBeVisible();
    expect(screen.getByText("See you then")).toBeVisible();
    expect(Array.from(list.querySelectorAll("mark"), mark => mark.textContent)).toEqual(["Budget", "Budget"]);
    expect(search).toHaveFocus();
    expect(list.querySelector('[aria-current="true"]')).toHaveAttribute("data-chat-message", "message-search-match");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByText("2 of 2 · loaded messages")).toBeVisible();
    expect(list.querySelector('[aria-current="true"]')).toHaveAttribute("data-chat-message", "message-search-second");
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1 of 2 · loaded messages")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("2 of 2 · loaded messages")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("1 of 2 · loaded messages")).toBeVisible();
    expect(search).toHaveFocus();
    expect(list.scrollTo).toHaveBeenCalledTimes(5);

    expect(screen.getByRole("button", { name: "Start voice call" })).toBeDisabled();
    expect(mocks.router.push).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(list.querySelector("mark")).toBeNull();
    expect(list.querySelector('[aria-current="true"]')).toBeNull();
    expect(screen.getByText("Budget review tomorrow")).toBeVisible();
  });

  it("searches live human reply text without indexing tombstones or deleted quotes", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [
      { ...visibleMessage, id: "deleted", content: "Needle tombstoned secret", deletedForEveryoneAt: "2026-10-06T10:02:00Z" },
      { ...visibleMessage, id: "deleted-quote", content: "Reply with unavailable quote", replyTo: { id: "old-quote", content: "Needle deleted quote", senderIsViewer: false, deletedForEveryoneAt: "2026-10-06T10:02:00Z" } },
      { ...visibleMessage, id: "live-quote", content: "Reply with live quote", replyTo: { id: "live-original", content: "Needle live quote", senderIsViewer: false, deletedForEveryoneAt: null } },
    ], canSend: true, nextBefore: null });
    renderConnectionThread();
    await findInThread("Reply with live quote");
    const list = screen.getByTestId("direct-message-list"); list.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search messages" }), { target: { value: "needle" } });
    expect(screen.getByText("1 of 1 · loaded messages")).toBeVisible();
    expect(list.querySelector('[aria-current="true"]')).toHaveAttribute("data-chat-message", "live-quote");
    expect(list.querySelectorAll("mark")).toHaveLength(1);
    expect(list).not.toHaveTextContent("Needle tombstoned secret");
    expect(list).not.toHaveTextContent("Needle deleted quote");
    expect(screen.getByText("Reply with unavailable quote")).toBeVisible();
  });

  it("searches one older history page on request and preserves the current match", async () => {
    const latest = { ...visibleMessage, content: "Budget latest context" };
    const older = { ...visibleMessage, id: "older-match", content: "Budget older context", createdAt: "2026-10-05T10:00:00Z" };
    let finish!: (value: unknown) => void;
    mocks.getConversationMessages.mockReset()
      .mockResolvedValueOnce({ conversation: mocks.conversation, items: [latest], canSend: true, nextBefore: "older-page" })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderConnectionThread();
    await findInThread(latest.content);
    const list = screen.getByTestId("direct-message-list"); list.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search messages" }), { target: { value: "budget" } });
    expect(screen.getByText("1 of 1 · loaded messages")).toBeVisible();
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Search older messages" }));
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenLastCalledWith({ idToken: "test-token", conversationId: "conversation-1", before: "older-page", limit: 60 }));
    expect(screen.getByRole("button", { name: "Loading" })).toBeDisabled();
    await act(async () => finish({ conversation: mocks.conversation, items: [older], canSend: true, nextBefore: "further-page" }));
    expect(screen.getByText("2 of 2 · loaded messages")).toBeVisible();
    expect(list.querySelector('[aria-current="true"]')).toHaveAttribute("data-chat-message", latest.id);
    expect(list).toHaveTextContent(older.content);
    expect(list).toHaveTextContent(latest.content);
    expect(screen.getByRole("button", { name: "Search older messages" })).toBeEnabled();
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2);
  });

  it.each(["owner", "route"] as const)("retires the visible message search when its %s changes", async (change) => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ ...visibleMessage, content: "Previous private search context" }], canSend: true, nextBefore: null });
    const view = renderConnectionThread();
    await findInThread("Previous private search context");
    screen.getByTestId("direct-message-list").scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search messages" }), { target: { value: "private" } });
    expect(screen.getByText("1 of 1 · loaded messages")).toBeVisible();
    const next = change === "owner" ? mocks.conversation : { ...mocks.conversation, id: "next-conversation", peerPersonRef: "next-person", peerDisplayName: "Next peer" };
    mocks.getConversationWithPerson.mockResolvedValue({ conversation: next, peerPersonRef: next.peerPersonRef, peerDisplayName: next.peerDisplayName, canSend: true, disconnectedNotice: null });
    mocks.getConversationMessages.mockResolvedValue({ conversation: next,
      items: [{ ...visibleMessage, id: "next-message", conversationId: next.id, content: "Current context" }], canSend: true, nextBefore: null });
    if (change === "owner") mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
    else mocks.search = "person=next-person";
    view.rerender(connectionThread());
    expect(screen.queryByRole("searchbox", { name: "Search messages" })).toBeNull();
    expect(screen.queryByText("1 of 1 · loaded messages")).toBeNull();
    await findInThread("Current context");
    expect((change === "owner" ? screen : thread()).queryByText("Previous private search context")).toBeNull();
    const list = screen.getByTestId("direct-message-list"); list.scrollTo = vi.fn();
    expect(list.querySelector("mark")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    const search = screen.getByRole("searchbox", { name: "Search messages" });
    expect(search).toHaveValue("");
    fireEvent.change(search, { target: { value: "current" } });
    expect(list.querySelector('[aria-current="true"]')).toHaveAttribute("data-chat-message", "next-message");
    expect(search).toHaveFocus();
  });

  it("keeps encrypted card envelopes out of message previews, search, replies, and editing", async () => {
    const content = 'hushh-wallet-card:v1:{"ciphertext":"synthetic-encrypted-payload"}';
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [{ id: "encrypted-card", conversationId: "conversation-1", senderIsViewer: true, content, createdAt: "2026-10-10T10:00:00Z", readAt: null, reactions: [] }], canSend: true, disconnectedNotice: null, nextBefore: null });
    renderConnectionThread();
    await screen.findByRole("region", { name: "Shared payment card" });
    expect(document.body).not.toHaveTextContent(content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "Reply" });
    expect(screen.queryByRole("menuitem", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Copy text" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Forward" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
    expect(document.body).not.toHaveTextContent("synthetic-encrypted-payload");
    fireEvent.click(screen.getByRole("button", { name: "Search messages" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search messages" }), { target: { value: "synthetic-encrypted-payload" } });
    expect(screen.getByRole("region", { name: "Shared payment card" })).toBeVisible();
    expect(screen.getByText("No matches in loaded messages")).toBeVisible();
    expect(screen.getByTestId("direct-message-list").querySelector("mark")).toBeNull();
  });

  it("opens the forward review from an ordinary message", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    renderConnectionThread();
    await findInThread(visibleMessage.content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forward" }));
    expect(await screen.findByRole("heading", { name: "Forward message" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "Choose Divya" })).toBeVisible();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("retires an open forward review when the same owner signs in again", async () => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [visibleMessage],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    renderConnectionThread();
    await findInThread(visibleMessage.content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forward" }));
    await screen.findByRole("heading", { name: "Forward message" });
    act(() => { publishValidatedAuthSessionOwner(null); publishValidatedAuthSessionOwner("viewer-1"); });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Forward message" })).toBeNull());
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it.each(["authentication", "response"] as const)(
    "conceals the old owner's inbox and ignores its late %s after a new owner's read fails",
    async (phase) => {
      mocks.search = "";
      const view = renderConnectionThread();
      await screen.findByRole("button", { name: /Ankit Kumar Singh/ });
      fireEvent.change(screen.getByLabelText("Search conversations"), { target: { value: "Ankit" } });
      let finishOldRead!: (value: unknown) => void;
      const pending = new Promise((resolve) => { finishOldRead = resolve; });
      if (phase === "authentication") mocks.user.getIdToken.mockImplementationOnce(() => pending);
      else mocks.listConversations.mockImplementationOnce(() => pending);
      const beforeRefresh = phase === "authentication"
        ? mocks.user.getIdToken.mock.calls.length : mocks.listConversations.mock.calls.length;
      fireEvent.focus(window);
      await waitFor(() => expect(phase === "authentication"
        ? mocks.user.getIdToken.mock.calls.length : mocks.listConversations.mock.calls.length)
        .toBeGreaterThan(beforeRefresh));

      mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
      mocks.listConversations.mockRejectedValueOnce(new Error("Synthetic inbox read failure"));
      view.rerender(<ConnectionThread />);
      expect(screen.getByLabelText("Search conversations")).toHaveValue("");
      expect(screen.queryByRole("button", { name: /Ankit Kumar Singh/ })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error"));
      const settledCalls = mocks.listConversations.mock.calls.length;
      await act(async () => finishOldRead(phase === "authentication" ? "previous-owner-token"
        : { items: [mocks.conversation], unreadCount: 0 }));
      expect(mocks.listConversations).toHaveBeenCalledTimes(settledCalls);
      expect(screen.queryByRole("button", { name: /Ankit Kumar Singh/ })).not.toBeInTheDocument();
      expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error");
    },
  );

  it.each(["failed", "pending"] as const)(
    "does not turn an initially %s inbox read into empty success when background refresh also fails",
    async (initial) => {
      mocks.search = "";
      let finishInitial!: (value: unknown) => void;
      if (initial === "failed") mocks.listConversations.mockRejectedValueOnce(new Error("Synthetic initial failure"));
      else mocks.listConversations.mockImplementationOnce(() => new Promise((resolve) => { finishInitial = resolve; }));
      renderConnectionThread();
      await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(1));
      if (initial === "failed") await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error"));
      mocks.listConversations.mockRejectedValueOnce(new Error("Synthetic refresh failure"));
      fireEvent.focus(window);
      await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error"));
      if (initial === "pending") await act(async () => finishInitial({ items: [mocks.conversation], unreadCount: 0 }));
      expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error");
      mocks.listConversations.mockRejectedValueOnce(new Error("Synthetic repeated refresh failure"));
      fireEvent.focus(window);
      await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error"));
      expect(screen.queryByText("No chats yet")).not.toBeInTheDocument();
    },
  );


  it("preserves a bounded message draft through overflow typing, whole-paste rejection, and IME input", async () => {
    const write = vi.spyOn(MessagesDraftService, "write").mockResolvedValue(true);
    render(<VaultContext.Provider value={{ vaultKey: "ab".repeat(32) } as never}><ConnectionThread /></VaultContext.Provider>);
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveAttribute("maxlength", String(DIRECT_MESSAGE_MAX_LENGTH));
    const initial = "a".repeat(DIRECT_MESSAGE_MAX_LENGTH - 1);
    fireEvent.change(input, { target: { value: initial } });
    input.setSelectionRange(initial.length, initial.length);
    expect(fireEvent.paste(input, { clipboardData: { getData: () => "bc" } })).toBe(false);
    expect(input).toHaveValue(initial);
    expect(screen.getByText(/Paste not added/)).toBeVisible();
    input.setSelectionRange(0, 2);
    expect(fireEvent.paste(input, { clipboardData: { getData: () => "xyz" } })).toBe(true);
    const full = `xyz${initial.slice(2)}`;
    // JSDOM does not perform the browser's default clipboard insertion.
    fireEvent.change(input, { target: { value: full } });
    expect(input).toHaveValue(full);
    expect(screen.getByText(/Character limit reached/)).toBeVisible();
    input.setSelectionRange(full.length, full.length);
    fireEvent.keyDown(input, { key: "b" });
    expect(screen.getByText(/Character limit reached/)).toBeVisible();
    fireEvent.change(input, { target: { value: `${full}b` } });
    expect(input).toHaveValue(full);
    expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
    await waitFor(() => expect(write.mock.calls.at(-1)?.[3]).toBe(full));
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.compositionEnd(input, { data: "好" });
    expect(input).toHaveValue("你好");
    expect(screen.queryByText(/Your text wasn’t changed/)).toBeNull();
    await waitFor(() => expect(write.mock.calls.at(-1)?.[3]).toBe("你好"));
    fireEvent.compositionStart(input);
    const composedAtLimit = `${initial}好`;
    fireEvent.change(input, { target: { value: composedAtLimit } });
    fireEvent.compositionEnd(input, { data: "好" });
    expect(input).toHaveValue(composedAtLimit);
    expect(screen.queryByText(/Your text wasn’t changed/)).toBeNull();
    await waitFor(() => expect(write.mock.calls.at(-1)?.[3]).toBe(composedAtLimit));
    expect(write.mock.calls.every(call => call[3].length <= DIRECT_MESSAGE_MAX_LENGTH)).toBe(true);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { length: DIRECT_MESSAGE_MAX_LENGTH - 2, replace: false, accepted: true },
    { length: DIRECT_MESSAGE_MAX_LENGTH - 1, replace: false, accepted: false },
    { length: DIRECT_MESSAGE_MAX_LENGTH, replace: true, accepted: true },
  ])("keeps emoji insertion within the UTF-16 message limit: $length, replacement $replace", async ({ length, replace, accepted }) => {
    const write = vi.spyOn(MessagesDraftService, "write").mockResolvedValue(true);
    render(<VaultContext.Provider value={{ vaultKey: "ab".repeat(32) } as never}><ConnectionThread /></VaultContext.Provider>);
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    const original = "a".repeat(length);
    fireEvent.change(input, { target: { value: original } });
    input.setSelectionRange(replace ? length - 2 : length, length);
    fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Use 😀" })[0]!);
    const expected = accepted ? `${original.slice(0, replace ? -2 : original.length)}😀` : original;
    expect(input).toHaveValue(expected);
    if (!accepted) expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
    await waitFor(() => expect(write.mock.calls.at(-1)?.[3]).toBe(expected));
    expect(write.mock.calls.every(call => call[3].length <= DIRECT_MESSAGE_MAX_LENGTH)).toBe(true);
  });

  it("keeps the message edit intact when a paste or committed change exceeds the message limit", async () => {
    const message = { ...visibleMessage, senderIsViewer: true, content: "Original to edit" };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [message], canSend: true, nextBefore: null });
    renderConnectionThread();
    await screen.findByText(message.content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit", exact: true }));
    const input = await screen.findByRole("textbox", { name: "Edit message" }) as HTMLTextAreaElement;
    const full = "a".repeat(DIRECT_MESSAGE_MAX_LENGTH);
    fireEvent.change(input, { target: { value: full } });
    expect(input).toHaveAttribute("maxlength", String(DIRECT_MESSAGE_MAX_LENGTH));
    input.setSelectionRange(full.length, full.length);
    expect(fireEvent.paste(input, { clipboardData: { getData: () => "bc" } })).toBe(false);
    expect(input).toHaveValue(full);
    expect(screen.getByText(/Paste not added/)).toBeVisible();
    fireEvent.change(input, { target: { value: `${full}b` } });
    expect(input).toHaveValue(full);
    input.setSelectionRange(0, 2);
    expect(fireEvent.paste(input, { clipboardData: { getData: () => "😀" } })).toBe(true);
    const replacement = `😀${full.slice(2)}`;
    fireEvent.change(input, { target: { value: replacement } });
    mocks.editMessage.mockResolvedValueOnce({ ...message, content: replacement });
    fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    await waitFor(() => expect(mocks.editMessage).toHaveBeenCalledWith({ idToken: "test-token", conversationId: message.conversationId, messageId: message.id, content: replacement }));
  });

  it.each(["owner", "route"] as const)("retires queued emoji caret changes and limit feedback when the %s changes", async (change) => {
    const view = renderConnectionThread();
    const input = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    const original = "a".repeat(DIRECT_MESSAGE_MAX_LENGTH - 1);
    fireEvent.change(input, { target: { value: original } });
    input.setSelectionRange(original.length, original.length);
    fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.push(callback); return frames.length; });
    fireEvent.click(screen.getAllByRole("button", { name: "Use 😀" })[0]!);
    expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
    if (change === "owner") mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
    else {
      mocks.search = "person=next-person";
      const next = { ...mocks.conversation, id: "next-conversation", peerPersonRef: "next-person", peerDisplayName: "Next peer" };
      mocks.getConversationWithPerson.mockResolvedValue({ conversation: next, peerPersonRef: "next-person", peerDisplayName: "Next peer", canSend: true, disconnectedNotice: null });
      mocks.getConversationMessages.mockResolvedValue({ conversation: next, items: [], canSend: true, nextBefore: null });
    }
    view.rerender(connectionThread());
    const nextInput = await screen.findByRole("textbox", { name: change === "owner" ? "Message Ankit Kumar Singh" : "Message Next peer" }) as HTMLTextAreaElement;
    await waitFor(() => expect(nextInput).toBeEnabled());
    expect(screen.queryByText(/Your text wasn’t changed/)).toBeNull();
    fireEvent.change(nextInput, { target: { value: "Current draft" } });
    nextInput.setSelectionRange(0, 0);
    act(() => { for (const frame of [...frames]) frame(0); });
    expect(nextInput).toHaveValue("Current draft");
    expect(nextInput.selectionStart).toBe(0);
    expect(nextInput.selectionEnd).toBe(0);
  });

  it("offers the full emoji picker and a voice recorder for the selected person", async () => {
    const view = renderConnectionThread();

    const composer = await screen.findByRole("textbox", {
      name: "Message Ankit Kumar Singh",
    });
    expect(
      screen.queryByLabelText("Video calls are not available in Messages yet"),
    ).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Record voice message" })).toBeEnabled();
    expect(mocks.requestAgentConversationAfterRoute).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
    expect(screen.getByLabelText("Emoji picker")).toBeVisible();
    expect(within(screen.getByRole("tablist", { name: "Emoji categories" })).getAllByRole("tab")).toHaveLength(9);
    expect(
      screen.getByRole("tab", { name: "Animals and nature" }),
    ).toBeInTheDocument();
    const emojiSearch = screen.getByPlaceholderText("Search emoji");
    fireEvent.change(emojiSearch, { target: { value: "cat" } });
    expect(screen.getByRole("button", { name: "Use 🐱" })).toBeVisible();
    fireEvent.change(emojiSearch, { target: { value: "" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Use 😀" })[0]!);
    expect(composer).toHaveValue("😀");
    fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
    fireEvent.change(screen.getByPlaceholderText("Search emoji"), { target: { value: "cat" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Use 🐱" })[0]!);
    expect(composer).toHaveValue("😀🐱");
    expect(screen.queryByRole("button", { name: "Talk to One" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
    fireEvent.change(composer, { target: { value: "A draft update" } });
    expect(screen.getByLabelText("Emoji picker")).toBeVisible();
    mocks.user = { ...mocks.user, uid: "viewer-2" };
    view.rerender(connectionThread());
    await waitFor(() => expect(screen.queryByLabelText("Emoji picker")).not.toBeInTheDocument());
  });

  it("does not admit an empty thread until its owner-bound read succeeds, or accept a failed read", async () => {
    let resolvePeer!: (value: unknown) => void;
    mocks.getConversationWithPerson.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePeer = resolve; }),
    );
    const view = renderConnectionThread();
    expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "loading");
    await waitFor(() => expect(resolvePeer).toBeDefined());
    await act(async () => resolvePeer({
      conversation: null, peerPersonRef: "person-1", peerDisplayName: "Connection",
      peerPhotoUrl: null, canSend: true, disconnectedNotice: null,
    }));
    await waitFor(() => expect(screen.getByTestId("route-readiness"))
      .toHaveAttribute("data-state", "empty-valid"));

    mocks.search = "person=person-2";
    mocks.getConversationWithPerson.mockRejectedValueOnce(new Error("synthetic provider failure"));
    view.rerender(<ConnectionThread />);
    expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "loading");
    await waitFor(() => expect(screen.getByTestId("route-readiness"))
      .toHaveAttribute("data-state", "error"));
    expect(screen.getByTestId("route-readiness"))
      .toHaveAttribute("data-error-code", "direct_messages_read");
  });

  it("does not continue a pending history read after its owner signs out", async () => {
    let resolveOldPeer!: (value: unknown) => void;
    mocks.getConversationWithPerson.mockImplementationOnce(
      () => new Promise((resolve) => { resolveOldPeer = resolve; }),
    );
    const view = renderConnectionThread();
    await waitFor(() => expect(resolveOldPeer).toBeDefined());
    mocks.signedIn = false;
    view.rerender(<ConnectionThread />);
    await waitFor(() => expect(screen.getByTestId("route-readiness"))
      .toHaveAttribute("data-state", "unavailable-valid"));
    await act(async () => resolveOldPeer({
      conversation: mocks.conversation, peerPersonRef: "old-owner-person",
      peerDisplayName: "Old owner connection", peerPhotoUrl: null, canSend: true,
      disconnectedNotice: null,
    }));
    expect(screen.queryByText("Old owner connection")).not.toBeInTheDocument();
    expect(mocks.getConversationMessages).not.toHaveBeenCalled();
  });

  it.each([false, true])("remembers the People target across lane changes without crossing owners (%s)", async changedOwner => {
    const original = { kind: "person" as const, ref: "person-1" };
    const clear = vi.fn(); const select = vi.fn();
    const frame = (selection: typeof original | null) => <AgentDockProvider>
      <AgentDockVoiceBoundary><AgentBarSurface data-testid="shared-chat-dock"><span>Talk to One</span></AgentBarSurface></AgentDockVoiceBoundary>
      <ProductionDirectMessagesPage selection={selection} onSelect={select} onClearSelection={clear} /></AgentDockProvider>;
    const view = render(frame(original));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeEnabled());
    fireEvent.click(screen.getAllByRole("tab", { name: /^Circles/ })[0]!);
    expect(clear).toHaveBeenCalledOnce();
    if (changedOwner) { mocks.user = { ...mocks.user, uid: "viewer-2" }; act(() => publishValidatedAuthSessionOwner("viewer-2")); }
    view.rerender(frame(null));
    fireEvent.click(screen.getAllByRole("tab", { name: /^People/ })[0]!);
    if (changedOwner) expect(select).not.toHaveBeenCalled();
    else expect(select).toHaveBeenCalledWith(original);
  });

  it("does not re-admit the previous owner's messages when the new owner's same-route read fails", async () => {
    mocks.search = "conversation=conversation-1";
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation,
      items: [{ id: "old-message", conversationId: "conversation-1", senderIsViewer: false,
        content: "Previous owner's private message", createdAt: "2026-10-06T10:01:00.000Z", readAt: null }],
      canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    const view = renderConnectionThread();
    expect(await findInThread("Previous owner's private message")).toBeVisible();

    mocks.user = { ...mocks.user, uid: "viewer-2" };
    mocks.getConversationMessages.mockRejectedValueOnce(new Error("synthetic read failure"));
    view.rerender(<ConnectionThread />);
    expect(screen.queryByText("Previous owner's private message")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "error"));
    expect(screen.queryByText("Previous owner's private message")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message Ankit Kumar Singh" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "View Ankit Kumar Singh's profile" })).not.toBeInTheDocument();
  });

  it.each(["send", "pagination"] as const)("ignores a %s completion from an owner that no longer owns the screen", async (operation) => {
    mocks.search = "conversation=conversation-1";
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [], canSend: true,
      disconnectedNotice: null, nextBefore: "earlier-page",
    });
    const view = renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    let finishOldOperation!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finishOldOperation = resolve; });
    if (operation === "send") {
      mocks.sendMessage.mockReturnValueOnce(pending);
      fireEvent.change(composer, { target: { value: "Old owner's draft" } });
      fireEvent.submit(composer.closest("form")!);
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled());
    } else {
      mocks.getConversationMessages.mockReturnValueOnce(pending);
      fireEvent.click(screen.getByRole("button", { name: "Load older messages" }));
      await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2));
    }
    mocks.user = { ...mocks.user, uid: "viewer-2" };
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [], canSend: true,
      disconnectedNotice: null, nextBefore: null,
    });
    view.rerender(<ConnectionThread />);
    await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "empty-valid"));
    let finishCurrentSend!: (value: unknown) => void;
    if (operation === "send") {
      // Returning to the first owner starts a new lease at the same scope.
      mocks.user = { ...mocks.user, uid: "viewer-1" };
      view.rerender(<ConnectionThread />);
      await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "empty-valid"));
      mocks.sendMessage.mockReturnValueOnce(new Promise(resolve => { finishCurrentSend = resolve; }));
      const currentInput = screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" });
      fireEvent.change(currentInput, { target: { value: "Current owner's pending message" } });
      fireEvent.submit(currentInput.closest("form")!);
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2));
    }
    await act(async () => finishOldOperation({
      conversation: mocks.conversation,
      message: { id: "late-message", conversationId: "conversation-1", senderIsViewer: true,
        content: "Old owner's private result", createdAt: "2026-10-06T10:01:00.000Z", readAt: null },
      items: [{ id: "late-message", conversationId: "conversation-1", senderIsViewer: false,
        content: "Old owner's private result", createdAt: "2026-10-06T10:01:00.000Z", readAt: null }],
      canSend: true, disconnectedNotice: null, nextBefore: null,
    }));
    expect(screen.queryByText("Old owner's private result")).not.toBeInTheDocument();
    const currentInput = screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" });
    expect(currentInput).toHaveValue("");
    if (operation === "send") {
      expect(within(screen.getByTestId("direct-message-list")).getByText("Current owner's pending message")).toBeVisible();
      expect(currentInput).toHaveAttribute("readonly");
      await act(async () => finishCurrentSend({ conversation: mocks.conversation,
        message: { ...visibleMessage, senderIsViewer: true, content: "Current owner's accepted message" } }));
      await waitFor(() => expect(currentInput).not.toHaveAttribute("readonly"));
      fireEvent.change(currentInput, { target: { value: "Next valid message" } });
      fireEvent.submit(currentInput.closest("form")!);
      await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(3));
    }
    if (operation === "pagination") {
      expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "empty-valid");
      expect(mocks.router.replace).not.toHaveBeenCalled();
    }
  });

  it("keeps day separators and delivery state inside the conversation bubbles", async () => {
    const messages = [
      {
        id: "message-yesterday",
        conversationId: "conversation-1",
        senderIsViewer: false,
        content: "Older message",
        createdAt: "2026-10-06T10:01:00.000Z",
        readAt: null,
        reactions: [],
      },
      {
        id: "message-today",
        conversationId: "conversation-1",
        senderIsViewer: true,
        content: "Read message",
        createdAt: "2026-10-07T10:02:00.000Z",
        readAt: "2026-10-07T10:03:00.000Z",
        reactions: [],
      },
      {
        id: "message-sent",
        conversationId: "conversation-1",
        senderIsViewer: true,
        content: "Sent message",
        createdAt: "2026-10-07T10:04:00.000Z",
        readAt: null,
        reactions: [],
      },
    ];
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: messages,
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();

    const dayLabel = (value: string) => {
      const date = new Date(value);
      const now = new Date();
      if (date.toDateString() === now.toDateString()) return "Today";
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
      return date.toLocaleDateString([], {
        month: "short",
        day: "numeric",
        year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
      });
    };
    expect(await findInThread(dayLabel(messages[0].createdAt))).toBeVisible();
    expect(thread().getByText(dayLabel(messages[1].createdAt))).toBeVisible();
    expect(thread().getByLabelText("Read")).toHaveAttribute("title", "Read");
    expect(thread().getByLabelText("Sent")).toHaveAttribute("title", "Sent");
    expect(screen.getAllByRole("article")).toHaveLength(3);
  });

  it("renders bubble timestamps beside delivery status without a gesture", async () => {
    const message = {
      id: "message-time",
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: "Swipe me",
      createdAt: "2026-10-07T10:04:00.000Z",
      readAt: null,
      reactions: [],
    };
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [message],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();

    const article = await screen.findByRole("article");
    const timestamp = article.querySelector(
      `time[datetime="${message.createdAt}"]`,
    );
    expect(timestamp).toBeInTheDocument();
    expect(timestamp).toBeVisible();
    expect(timestamp?.parentElement?.parentElement).toContainElement(thread().getByLabelText("Sent"));
  });

  it.each(["answer-request", "info-request", "wallet-request", "location-share"])("omits Edit from %s message actions", async tag => {
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation,
      items: [{ id: "read-only-card", conversationId: "conversation-1", senderIsViewer: true,
        content: `[${tag}:11111111-2222-4333-8444-555555555555]`, createdAt: "2026-12-24T10:00:00Z", readAt: null }],
      canSend: true, disconnectedNotice: null, nextBefore: null });
    renderConnectionThread();
    await screen.findByRole("article");
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Edit", exact: true })).not.toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Reply", exact: true })).toBeVisible();
    expect(mocks.editMessage).not.toHaveBeenCalled();
  });

  it("keeps People message actions aligned with Circle quick and expanded reactions", async () => {
    const message = {
      id: "message-1",
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: "Hello Ankit",
      createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null,
      reactions: [],
    };
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [message],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    // The refresh after completion must read the committed reaction, as the
    // real history port does, rather than the pre-mutation fixture snapshot.
    mocks.reactToMessage.mockImplementationOnce(async () => {
      const updated = { ...message, reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }] };
      mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [updated], canSend: true, disconnectedNotice: null, nextBefore: null });
      return updated;
    });
    renderConnectionThread();
    const bubble = await screen.findByText("Hello Ankit");
    const pointer = (type: string, x = 20) => fireEvent(bubble, Object.assign(new Event(type, { bubbles: true }), { pointerType: "touch", button: 0, clientX: x, clientY: 20 }));
    vi.useFakeTimers();
    try {
      pointer("pointerdown"); pointer("pointerup");
      act(() => vi.advanceTimersByTime(1_100));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      pointer("pointerdown"); pointer("pointermove", 40);
      act(() => vi.advanceTimersByTime(1_100));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      pointer("pointerdown"); pointer("pointercancel");
      act(() => vi.advanceTimersByTime(1_100));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      pointer("pointerdown");
      act(() => vi.advanceTimersByTime(499));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      pointer("pointerup");
    } finally { vi.useRealTimers(); }
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("group", { name: "Quick reactions" })).toBeInTheDocument();
    const quickReactions = within(menu).getByRole("group", { name: "Quick reactions" });
    expect(within(quickReactions).getAllByRole("menuitem", { name: /^React / })).toHaveLength(5);
    expect(within(quickReactions).getByRole("menuitem", { name: "More reactions…", exact: true }).textContent).toBe("");
    expect(within(menu).queryByText("More reactions…")).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "React ❤️", exact: true }));
    await waitFor(() =>
      expect(mocks.reactToMessage).toHaveBeenCalledWith({
        idToken: "test-token",
        conversationId: "conversation-1",
        messageId: "message-1",
        emoji: "❤️",
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "❤️ reaction, 1" }));
    await waitFor(() => expect(mocks.removeReaction).toHaveBeenCalledWith({
      idToken: "test-token", conversationId: "conversation-1", messageId: "message-1", emoji: "❤️",
    }));

    fireEvent.contextMenu(bubble);
    fireEvent.click(await screen.findByRole("menuitem", { name: "More reactions…", exact: true }));
    expect(await screen.findByRole("dialog", { name: "Emoji picker" })).toHaveFocus();
    fireEvent.change(await screen.findByPlaceholderText("Search emoji"), { target: { value: "heart" } });
    expect(screen.getByRole("button", { name: "Use ❤️" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Emoji picker" }), { key: "Escape" });
    expect(mocks.morphyToast.promise).not.toHaveBeenCalled();

    // Reply must work from the direct long-press opening too; changing a
    // controlled Radix `open` prop does not call its onOpenChange callback.
    vi.useFakeTimers();
    try {
      pointer("pointerdown");
      act(() => vi.advanceTimersByTime(1_000));
      pointer("pointerup");
    } finally { vi.useRealTimers(); }
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reply" }));
    expect(screen.getByText("Replying to yourself")).toBeVisible();

    const composer = screen.getByRole("textbox", {
      name: "Message Ankit Kumar Singh",
    });
    fireEvent.change(composer, { target: { value: "Thanks" } });
    fireEvent.submit(composer.closest("form")!);

    await waitFor(() =>
      expect(mocks.sendMessage).toHaveBeenCalledWith({
        idToken: "test-token",
        content: "Thanks",
        recipientPersonRef: "person-1",
        clientMessageId: expect.stringMatching(messageIdPattern),
        replyToMessageId: "message-1",
      }),
    );
  });

  it("copies exact readable text, reports failure, and expires its clipboard scope on unmount", async () => {
    const message = { ...visibleMessage, content: "  Copy this text\nexactly.  " };
    mocks.getConversationMessages.mockResolvedValue({ conversation: mocks.conversation, items: [message], canSend: true, nextBefore: null });
    const view = renderConnectionThread();
    const text = await findInThread(/Copy this text/);
    fireEvent.contextMenu(text);
    const copyAction = await screen.findByRole("menuitem", { name: "Copy text" });
    expect(copyAction.querySelector("svg")).not.toBeNull();
    fireEvent.click(copyAction);
    await waitFor(() => expect(mocks.morphyToast.success).toHaveBeenCalledWith("Copied."));
    expect(mocks.copyClipboard).toHaveBeenCalledWith(message.content, expect.any(Function));
    const isCurrent = mocks.copyClipboard.mock.calls[0][1] as () => boolean;
    expect(isCurrent()).toBe(true);
    mocks.copyClipboard.mockResolvedValueOnce(false);
    fireEvent.contextMenu(text);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy text" }));
    await waitFor(() => expect(mocks.morphyToast.error).toHaveBeenCalledWith("Couldn't copy. Try again."));
    view.unmount();
    expect(isCurrent()).toBe(false);
  });

  it.each(["edit", "delete"] as const)("reconciles the selected reply quote after a remote %s", async (change) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const history = { conversation: mocks.conversation, items: [visibleMessage], canSend: true, disconnectedNotice: null, nextBefore: null };
    mocks.getConversationMessages.mockResolvedValue(history);
    renderConnectionThread();
    const content = await findInThread(visibleMessage.content);
    fireEvent.click(content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reply", exact: true }));
    expect(await screen.findByText("Replying to Ankit Kumar Singh")).toBeVisible();
    mocks.getConversationMessages.mockResolvedValue({ ...history, items: [{ ...visibleMessage,
      content: change === "edit" ? "Updated original" : "", deletedForEveryoneAt: change === "delete" ? "2026-10-06T10:02:00Z" : null }] });
    act(() => window.dispatchEvent(new Event("focus")));
    if (change === "delete") await waitFor(() => expect(screen.queryByText("Replying to Ankit Kumar Singh")).not.toBeInTheDocument());
    else await waitFor(() => expect(document.querySelector('[class*="composerReplyPreview"]')).toHaveTextContent("Updated original"));
  });

  registerDirectMessageReplyCases({ mocks, visibleMessage, renderConnectionThread });

  it("keeps a failed reply in the composer without a toast", async () => {
    const message = {
      id: "message-1",
      conversationId: "conversation-1",
      senderIsViewer: false,
      content: "Can you review this?",
      createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null,
      reactions: [],
    };
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: [message],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.sendMessage.mockRejectedValueOnce(new Error("temporary failure"));

    renderConnectionThread();
    fireEvent.click(await findInThread("Can you review this?"));
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reply" }));

    const composer = screen.getByRole("textbox", {
      name: "Message Ankit Kumar Singh",
    });
    fireEvent.change(composer, { target: { value: "Yes, I can." } });
    fireEvent.submit(composer.closest("form")!);

    expect(
      await screen.findByText("Couldn’t send this reply. Your message is ready to try again."),
    ).toBeVisible();
    expect(composer).toHaveValue("Yes, I can.");
    expect(screen.getByText("Replying to Ankit Kumar Singh")).toBeVisible();
    expect(mocks.morphyToast.error).not.toHaveBeenCalled();
    const originalAttempt = mocks.sendMessage.mock.calls[0]?.[0];
    expect(originalAttempt.clientMessageId).toMatch(messageIdPattern);
    fireEvent.submit(composer.closest("form")!);
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledTimes(2));
    expect(mocks.sendMessage.mock.calls[1]?.[0]).toEqual(originalAttempt);
    await waitFor(() => expect(composer).toHaveValue(""));
  });

  it.each((["edit", "reaction", "delete"] as const).flatMap((action) =>
    (["result", "failure", "authorization"] as const).map((outcome) => ({ action, outcome })),
  ))("retires an old owner's $action selection and $outcome", async ({ action, outcome }) => {
    mocks.search = "conversation=conversation-1";
    const message = { id: "message-1", conversationId: "conversation-1", senderIsViewer: true,
      content: "Synthetic owner A message", createdAt: "2026-10-06T10:01:00.000Z", readAt: null };
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [message], canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    const view = renderConnectionThread();
    fireEvent.click(await screen.findByText(message.content));
    let finish!: (value: unknown) => void;
    let fail!: (reason: Error) => void;
    const pending = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    const operation = action === "edit" ? mocks.editMessage : action === "reaction" ? mocks.reactToMessage : mocks.deleteMessage;
    const tokenReads = mocks.user.getIdToken.mock.calls.length;
    if (outcome === "authorization") mocks.user.getIdToken.mockReturnValueOnce(pending);
    else operation.mockReturnValueOnce(pending);
    if (action === "reaction") {
      fireEvent.click(screen.getByRole("button", { name: "React to message" }));
      fireEvent.change(screen.getByPlaceholderText("Search emoji"), { target: { value: "heart" } });
      fireEvent.click(screen.getByRole("button", { name: "Use ❤️" }));
    } else {
      fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: action === "edit" ? "Edit" : "Delete for me" }));
      if (action === "edit") {
        fireEvent.change(await screen.findByRole("textbox", { name: "Edit message" }), { target: { value: "Synthetic A edit" } });
        fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
      } else fireEvent.click(screen.getByRole("button", { name: "Yes, delete", exact: true }));
    }
    await waitFor(() => outcome === "authorization"
      ? expect(mocks.user.getIdToken.mock.calls.length).toBeGreaterThan(tokenReads)
      : expect(operation).toHaveBeenCalled());
    mocks.user = { ...mocks.user, uid: "viewer-2" };
    // The same identifier makes stale replacement/deletion observable.
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [{ ...message, senderIsViewer: false, content: "Synthetic owner B message" }],
      canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    view.rerender(<ConnectionThread />);
    expect(await findInThread("Synthetic owner B message")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await act(async () => {
      if (outcome === "failure") fail(new Error("Synthetic retired action"));
      else if (outcome === "authorization") finish("retired-owner-token");
      else finish(action === "delete" ? { scope: "me", message: null } : { ...message, content: "Synthetic stale A result" });
    });
    if (outcome === "authorization") expect(operation).not.toHaveBeenCalled();
    expect(screen.queryByText(/Couldn’t (update this message|add that reaction|delete this message)/)).not.toBeInTheDocument();
    expect(thread().getByText("Synthetic owner B message")).toBeVisible();
    expect(screen.queryByText("Synthetic stale A result")).not.toBeInTheDocument();
    expect(toast.getToasts().map((item) => item.title)).not.toContain(
      action === "edit" ? "Message edited" : action === "reaction" ? "Reaction added" : "Message deleted for you",
    );
  });

  it.each(["owner", "route"] as const)("retires reply and deletion presentations when the %s changes", async (change) => {
    mocks.search = "conversation=conversation-1";
    const message = { id: "message-1", conversationId: "conversation-1", senderIsViewer: true,
      content: "Synthetic selected reply", createdAt: "2026-10-06T10:01:00.000Z", readAt: null };
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [message], canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    const view = renderConnectionThread();
    await screen.findByText(message.content);
    fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "Enter" });
    const frames: FrameRequestCallback[] = [];
    const scheduleFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reply" }));
      expect(screen.getByText("Replying to yourself")).toBeVisible();
      // Force the reported ordering: the reply frame runs before Radix's
      // deferred close focus. Focus must remain in the composer afterward.
      await act(async () => {
        for (const callback of frames.splice(0)) callback(performance.now());
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveFocus());
    } finally {
      scheduleFrame.mockRestore();
    }
    const options = screen.getByRole("button", { name: "Message options" });
    fireEvent.keyDown(options, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(options).toHaveFocus());
    fireEvent.keyDown(options, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete for me" }));
    expect(await screen.findByRole("alertdialog")).toBeVisible();
    if (change === "owner") mocks.user = { ...mocks.user, uid: "viewer-2" };
    else mocks.search = "conversation=conversation-2";
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: { ...mocks.conversation, id: change === "route" ? "conversation-2" : "conversation-1" },
      items: [], canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    view.rerender(<ConnectionThread />);
    await waitFor(() => expect(screen.getByTestId("route-readiness")).toHaveAttribute("data-state", "empty-valid"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByText("Replying to yourself")).not.toBeInTheDocument();
    expect(mocks.deleteMessage).not.toHaveBeenCalled();
  });

  it("erases account drafts before returning to a previously signed-in owner", async () => {
    const view = renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    fireEvent.change(composer, { target: { value: "Synthetic owner A draft" } });
    const originalOwner = mocks.user;
    mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("next-owner-token") };
    view.rerender(<ConnectionThread />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveValue(""));
    fireEvent.change(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" }), { target: { value: "Synthetic owner B draft" } });
    mocks.user = originalOwner;
    view.rerender(<ConnectionThread />);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveValue(""));
  });

  it("settles Reply focus for the latest menu opening and preserves Escape focus return", async () => {
    mocks.search = "conversation=conversation-1";
    const message = { id: "message-1", conversationId: "conversation-1", senderIsViewer: true,
      content: "Synthetic menu reopen", createdAt: "2026-10-06T10:01:00.000Z", readAt: null };
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation, items: [message], canSend: true, disconnectedNotice: null, nextBefore: null,
    });
    renderConnectionThread();
    await screen.findByText(message.content);
    const trigger = screen.getByRole("button", { name: "Message options" });
    const composer = screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const reply = await screen.findByRole("menuitem", { name: "Reply" });
    const focus = vi.spyOn(composer, "focus");
    vi.useFakeTimers();
    try {
      fireEvent.click(reply);
      // Reopen and choose again before the previous menu's close callback runs.
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      expect(composer).toHaveFocus();
      expect(focus).toHaveBeenCalledOnce();
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      expect(trigger).toHaveFocus();
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      focus.mockRestore();
    }
  });

  it("preserves the durable draft when sending fails with a transient error", async () => {
    const preserveWrite = vi.spyOn(MessagesDraftService, "write").mockResolvedValue(true);
    mocks.sendMessage.mockRejectedValueOnce(new Error("Network error"));
    render(
      <VaultContext.Provider value={{ vaultKey: "ab".repeat(32) } as never}>
        <ConnectionThread />
      </VaultContext.Provider>,
    );
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());
    fireEvent.change(composer, { target: { value: "Unsent transient draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce());
    await waitFor(() => expect(preserveWrite).toHaveBeenCalled());
    expect(preserveWrite.mock.calls.at(-1)?.[3]).toBe("Unsent transient draft");
  });

  it("keeps transcript ResizeObserver stable when a new message is sent", async () => {
    mocks.search = "conversation=conversation-1";
    const initial = {
      id: "message-1",
      conversationId: "conversation-1",
      senderIsViewer: true,
      content: "Initial message",
      createdAt: "2026-10-06T10:01:00.000Z",
      readAt: null,
    };
    mocks.getConversationMessages.mockResolvedValueOnce({
      conversation: mocks.conversation,
      items: [initial],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.sendMessage.mockResolvedValueOnce({
      conversation: mocks.conversation,
      message: {
        ...initial,
        id: "message-2",
        content: "Observer stability check",
        createdAt: "2026-10-06T10:02:00.000Z",
      },
    });
    const observed = vi.fn();
    const disconnected = vi.fn();
    const BaseResizeObserver = globalThis.ResizeObserver;
    let instances = 0;
    vi.stubGlobal("ResizeObserver", class {
      constructor() {
        instances += 1;
      }
      observe(target: Element) { observed(target); }
      unobserve() {}
      disconnect() { disconnected(); }
    });
    try {
      renderConnectionThread();
      await screen.findByText("Initial message");
      const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
      await waitFor(() => expect(composer).toBeEnabled());
      const initialInstances = instances;
      const initialDisconnects = disconnected.mock.calls.length;
      fireEvent.change(composer, { target: { value: "Observer stability check" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await screen.findByText("Observer stability check");
      expect(instances).toBe(initialInstances);
      expect(disconnected).toHaveBeenCalledTimes(initialDisconnects);
    } finally {
      vi.stubGlobal("ResizeObserver", BaseResizeObserver);
    }
  });

  it("shows starter quick actions in empty People threads and recovery actions when disconnected or without connections", async () => {
    const starterView = renderConnectionThread();
    await screen.findByText("Start the conversation with Ankit Kumar Singh.");
    fireEvent.click(screen.getByRole("button", { name: "Write a message" }));
    expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Share photo" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Share document" })).toBeEnabled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    starterView.unmount();

    mocks.search = "";
    mocks.listConnectionsPage.mockResolvedValueOnce({
      items: [], page: 1, hasMore: false, totalCount: 0, audience: "all",
    });
    const inboxView = renderConnectionThread();
    fireEvent.click(await screen.findByRole("button", { name: "Start a new chat" }));
    const picker = await screen.findByRole("dialog", { name: "New chat" });
    expect(await within(picker).findByRole("link", { name: "Find people in Connect" })).toHaveAttribute(
      "href",
      "/one/connect",
    );
    inboxView.unmount();

    mocks.search = "person=person-1";
    mocks.getConversationWithPerson.mockResolvedValueOnce({
      conversation: null,
      peerPersonRef: "person-1",
      peerDisplayName: "Ankit Kumar Singh",
      peerPhotoUrl: null,
      canSend: false,
      disconnectedNotice: "You are no longer connected.",
    });
    renderConnectionThread();
    const notice = await screen.findByText("You are no longer connected.");
    const emptyState = notice.closest('[role="status"]') as HTMLElement;
    expect(within(emptyState).getByRole("link", { name: "Open Connect" })).toHaveAttribute("href", "/one/connect");
    fireEvent.click(within(emptyState).getByRole("button", { name: "Back to messages" }));
    expect(mocks.router.replace).toHaveBeenCalledWith("/one/messages", { scroll: false });
  });

  it("keeps the DM composer unlocked when preflight attachment validation fails", async () => {
    mocks.sendMessage.mockRejectedValueOnce(
      new DirectMessagesServiceRequestError(422, "Choose a valid document.", {
        code: "DIRECT_MESSAGE_VALIDATION_FAILED",
        preflight: true,
      }),
    );
    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    const docInput = document.querySelector(
      'input[type="file"][accept="application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,.pdf,.docx,.txt"]',
    ) as HTMLInputElement;
    const badPdf = new File(["not-a-pdf"], "broken.pdf", { type: "application/pdf" });
    fireEvent.change(docInput, { target: { files: [badPdf] } });
    fireEvent.change(composer, { target: { value: "See attached" } });
    const messagesCallsBefore = mocks.getConversationMessages.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledOnce());

    expect(await screen.findByText("Choose a valid document.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(composer).not.toHaveAttribute("readonly");
    expect(composer).toHaveValue("See attached");
    const removeAttachment = screen.getByRole("button", { name: "Remove attachment" });
    expect(removeAttachment).toBeEnabled();
    fireEvent.click(removeAttachment);
    expect(screen.queryByLabelText("Selected attachment")).not.toBeInTheDocument();
    expect(mocks.getConversationMessages).toHaveBeenCalledTimes(messagesCallsBefore);
  });

  it("keeps composer editable when idToken fails before POST while preserving Retry lock for uncertain network failures", async () => {
    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    mocks.user.getIdToken.mockRejectedValueOnce(new Error("Firebase auth offline"));
    fireEvent.change(composer, { target: { value: "Draft before token glitch" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled(),
    );
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(composer).not.toHaveAttribute("readonly");

    mocks.sendMessage
      .mockRejectedValueOnce(new Error("Connection reset"))
      .mockResolvedValueOnce({
        conversation: mocks.conversation,
        message: {
          id: "recovered-id",
          conversationId: "conversation-1",
          senderIsViewer: true,
          content: "Draft before token glitch",
          createdAt: "2026-10-06T10:02:00.000Z",
          readAt: null,
        },
      });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(composer).toHaveAttribute("readonly");
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await screen.findByText("Draft before token glitch");
  });

  it.each(["empty", "populated", "failed"] as const)("keeps the People count unknown until the current inbox read is admitted: %s", async (outcome) => {
    mocks.search = "";
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    mocks.listConversations.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    renderConnectionThread();
    const unknown = screen.getByRole("tab", { name: "People count unavailable" });
    expect(unknown).toHaveTextContent("—");
    expect(screen.queryByRole("tab", { name: "People 0", exact: true })).toBeNull();
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(1));
    await act(async () => {
      if (outcome === "failed") fail(new Error("Synthetic count read failure"));
      else finish({ items: outcome === "empty" ? [] : [mocks.conversation], unreadCount: 0 });
    });
    expect(screen.getByRole("tab", { name: outcome === "failed" ? "People count unavailable" : `People ${outcome === "empty" ? 0 : 1}`, exact: true })).toBeVisible();
  });

  it.each(["success", "failure"] as const)("shows real refresh feedback while preserving the admitted People count: %s", async (outcome) => {
    mocks.search = "";
    const tail = { ...mocks.conversation, id: "tail-chat", peerPersonRef: "tail-person", peerDisplayName: "Loaded tail" };
    const newest = { ...mocks.conversation, id: "newest-chat", peerPersonRef: "newest-person", peerDisplayName: "Newest chat" };
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    mocks.listConversations.mockReset()
      .mockResolvedValueOnce({ items: [mocks.conversation, tail], unreadCount: 0, nextCursor: "remaining-page" })
      .mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    renderConnectionThread();
    await screen.findByRole("tab", { name: "People 2 loaded, more available" });
    expect(screen.queryByRole("button", { name: "Refresh conversations", exact: true })).toBeNull();
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Refreshing conversations")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "People 2 loaded, more available" })).toHaveTextContent("2+");
    expect(screen.getByRole("button", { name: "Loaded tail", exact: true })).toBeVisible();
    await act(async () => {
      if (outcome === "failure") fail(new Error("Synthetic refresh failure"));
      else finish({ items: [newest, mocks.conversation], unreadCount: 0, nextCursor: "new-head-page" });
    });
    expect(screen.queryByText("Refreshing conversations")).toBeNull();
    expect(screen.getByRole("button", { name: "Loaded tail", exact: true })).toBeVisible();
    expect(screen.getByRole("tab", { name: `People ${outcome === "success" ? 3 : 2} loaded, more available` })).toHaveTextContent(outcome === "success" ? "3+" : "2+");
  });

  it("does not let a retired owner's refresh settle the current owner's count or spinner", async () => {
    mocks.search = "";
    let finishOld!: (value: unknown) => void;
    let finishNew!: (value: unknown) => void;
    mocks.listConversations.mockReset().mockResolvedValueOnce({ items: [mocks.conversation], unreadCount: 0 })
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const view = renderConnectionThread();
    await screen.findByRole("tab", { name: "People 1", exact: true });
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));
    mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("new-owner-token") };
    view.rerender(connectionThread());
    expect(screen.getByRole("tab", { name: "People count unavailable" })).toBeVisible();
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(3));
    await act(async () => finishOld({ items: [mocks.conversation], unreadCount: 0 }));
    expect(screen.getByText("Refreshing conversations")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "People count unavailable" })).toBeVisible();
    const current = { ...mocks.conversation, id: "current-chat", peerDisplayName: "Current owner chat" };
    await act(async () => finishNew({ items: [current], unreadCount: 0 }));
    expect(screen.queryByText("Refreshing conversations")).toBeNull();
    expect(screen.getByRole("tab", { name: "People 1", exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Current owner chat", exact: true })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Ankit Kumar Singh", exact: true })).toBeNull();
  });

  it.each([
    ["revoked", "Revoked"],
    ["not_found", "Not found"],
    ["approved", "Approved"],
    ["answering", "Preparing"],
  ] as const)("renders exact inbox preview status for %s PDF and Question requests without matching Pending", async (status, expectedLabel) => {
    mocks.search = "";
    const makeConv = (id: string, peerDisplayName: string, formatPreference: "pdf" | "text") => ({
      ...mocks.conversation,
      id,
      peerPersonRef: `person-${id}`,
      peerDisplayName,
      latestMessage: {
        id: `msg-${id}`,
        conversationId: id,
        senderIsViewer: true,
        content: `[answer-request:11111111-2222-4333-8444-555555555555]`,
        createdAt: "2026-12-26T10:00:00.000Z",
        readAt: null,
        requestPresentation: {
          kind: "answer" as const,
          requestId: "11111111-2222-4333-8444-555555555555",
          role: "requester" as const,
          requestStatus: status,
          question: "Share latest statement",
          formatPreference,
        },
      },
    });
    mocks.listConversations.mockReset().mockResolvedValue({
      items: [
        makeConv("conv-pdf", "PDF Peer", "pdf"),
        makeConv("conv-q", "Question Peer", "text"),
      ],
      unreadCount: 0,
      nextCursor: null,
    });

    renderConnectionThread();
    const list = screen.getByRole("navigation", { name: "Conversation list" });
    expect(await within(list).findByText(`You: Document request · ${expectedLabel}`)).toBeVisible();
    expect(within(list).getByText(`You: Question request · ${expectedLabel}`)).toBeVisible();
    expect(within(list).queryByText(/Pending/)).toBeNull();

    if (status === "revoked") {
      fireEvent.change(screen.getByRole("searchbox", { name: "Search conversations" }), {
        target: { value: "Pending" },
      });
      await waitFor(() => {
        expect(within(list).queryByRole("button", { name: "PDF Peer", exact: true })).toBeNull();
        expect(within(list).queryByRole("button", { name: "Question Peer", exact: true })).toBeNull();
      });
    }
  });

  it("shows owner-scoped Draft preview in inbox rows using the shared draft scope tuple and clears it on owner change", async () => {
    const secondConv = {
      ...mocks.conversation,
      id: "conv-2",
      peerPersonRef: "person-2",
      peerDisplayName: "Bob",
      latestMessage: {
        id: "msg-bob",
        conversationId: "conv-2",
        senderIsViewer: false,
        content: "Hey from Bob",
        createdAt: "2026-12-26T09:00:00Z",
        readAt: null,
      },
    };
    mocks.listConversations.mockResolvedValue({
      items: [mocks.conversation, secondConv],
      unreadCount: 0,
      nextCursor: null,
    });
    mocks.getConversationWithPerson.mockImplementation(async ({ personRef }: { personRef: string }) => ({
      conversation: personRef === "person-2" ? secondConv : mocks.conversation,
      peerPersonRef: personRef,
      peerDisplayName: personRef === "person-2" ? "Bob" : mocks.conversation.peerDisplayName,
      peerPhotoUrl: null,
      canSend: true,
      disconnectedNotice: null,
    }));
    mocks.getConversationMessages.mockImplementation(async ({ conversationId }: { conversationId: string }) => ({
      conversation: conversationId === "conv-2" ? secondConv : mocks.conversation,
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    }));
    const view = renderConnectionThread();
    const draftBox = await screen.findByPlaceholderText(/Message /);
    fireEvent.change(draftBox, { target: { value: "Unsent private note" } });

    // Switch to conv-2: conv-1 row should display Draft: Unsent private note.
    mocks.search = "person=person-2";
    view.rerender(connectionThread());
    const list = screen.getByRole("navigation", { name: "Conversation list" });
    expect(await within(list).findByText("Draft:")).toBeVisible();
    expect(within(list).getByText(/Unsent private note/)).toBeVisible();

    // Switch signed-in owner: viewer-1's draft must not leak to viewer-2.
    mocks.user = { uid: "viewer-2", getIdToken: vi.fn().mockResolvedValue("token-2") };
    act(() => publishValidatedAuthSessionOwner("viewer-2"));
    view.rerender(connectionThread());
    await waitFor(() => {
      expect(within(list).queryByText(/Unsent private note/)).toBeNull();
    });
  });

  it("returns focus to Add attachment on Escape from attach menu and share dialog on the same thread, without stealing focus after switching threads", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const vaultValue = {
      vaultKey: "ab".repeat(32),
      vaultOwnerToken: "test-vault-token",
      isVaultUnlocked: true,
    } as never;
    const renderWithVault = () => (
      <VaultContext.Provider value={vaultValue}>
        {connectionThread()}
      </VaultContext.Provider>
    );
    const view = render(renderWithVault());
    const attachButton = await screen.findByRole("button", { name: "Add attachment" });

    // Escape from the attach dropdown returns focus to Add attachment via supported Radix behavior.
    fireEvent.click(attachButton);
    const menu = await screen.findByTestId("message-attach-popover");
    fireEvent.keyDown(menu, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("message-attach-popover")).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(attachButton));

    // Escape from a share dialog returns focus to Add attachment on the same thread.
    fireEvent.click(attachButton);
    fireEvent.click(await screen.findByTestId("dm-composer-share-location"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add attachment" }));

    // Re-open, close via Escape, and switch thread before the rAF runs: focus must not jump to the new thread's attach button.
    fireEvent.click(screen.getByRole("button", { name: "Add attachment" }));
    fireEvent.click(await screen.findByTestId("dm-composer-share-location"));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog2, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    mocks.search = "person=person-2";
    view.rerender(renderWithVault());
    const searchInput = screen.getByRole("searchbox", { name: "Search conversations" });
    searchInput.focus();
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    expect(document.activeElement).toBe(searchInput);
  });

  it("syncs a stale sidebar preview and timestamp with newer loaded thread history and latest-message edits", async () => {
    const stalePreview = {
      ...visibleMessage,
      id: "msg-older",
      content: "Stale inbox preview",
      createdAt: "2026-10-06T09:00:00Z",
    };
    const newerInThread = {
      ...visibleMessage,
      id: "msg-newer",
      senderIsViewer: true,
      content: "Fresh thread message",
      createdAt: "2026-10-06T10:30:00Z",
    };
    mocks.listConversations.mockResolvedValue({
      items: [{
        ...mocks.conversation,
        latestMessage: stalePreview,
        lastMessageAt: stalePreview.createdAt,
      }],
      unreadCount: 0,
      nextCursor: null,
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: {
        ...mocks.conversation,
        latestMessage: newerInThread,
        lastMessageAt: newerInThread.createdAt,
      },
      items: [stalePreview, newerInThread],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();
    const list = screen.getByRole("navigation", { name: "Conversation list" });
    expect(await within(list).findByText("You: Fresh thread message")).toBeVisible();
    expect(within(list).queryByText("Stale inbox preview")).toBeNull();
    expect(list.querySelector('time[datetime="2026-10-06T10:30:00Z"]')).not.toBeNull();

    // Editing the latest message updates the sidebar preview immediately.
    mocks.editMessage.mockResolvedValueOnce({
      ...newerInThread,
      content: "Fresh edited preview",
      editedAt: "2026-10-06T10:31:00Z",
    });
    const optionsButtons = screen.getAllByRole("button", { name: "Message options" });
    fireEvent.keyDown(optionsButtons.at(-1)!, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    const editBox = await screen.findByRole("textbox", { name: "Edit message" });
    fireEvent.change(editBox, { target: { value: "Fresh edited preview" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
    expect(await within(list).findByText("You: Fresh edited preview")).toBeVisible();
  });

  it("closes the Contact info drawer on Back at 390px while keeping the chat open", async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    try {
      renderConnectionThread();
      const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
      await waitFor(() => expect(composer).toBeEnabled());

      const threadHeader = screen.getByRole("button", { name: "Search messages", exact: true }).closest("header") as HTMLElement;
      fireEvent.keyDown(within(threadHeader).getByRole("button", { name: "Chat options" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Contact info" }));
      expect(await screen.findByRole("complementary", { name: "Contact info" })).toBeVisible();

      act(() => {
        expect(unwindBackLayer("/one/messages")).toBe(true);
      });
      await waitFor(() => {
        expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument();
      });
      expect(mocks.router.replace).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Message Ankit Kumar Singh" })).toBeVisible();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: previousWidth });
    }
  });

  it("keeps the unread badge and shows an error when Mark all as read fails for one of two chats", async () => {
    mocks.search = "";
    const okChat = {
      ...mocks.conversation,
      id: "chat-ok",
      peerPersonRef: "person-ok",
      peerDisplayName: "Asha Rao",
      unreadCount: 2,
      latestMessage: {
        ...visibleMessage,
        id: "msg-ok",
        conversationId: "chat-ok",
        content: "Unread one",
        createdAt: "2026-10-06T10:00:00Z",
      },
      lastMessageAt: "2026-10-06T10:00:00Z",
    };
    const failChat = {
      ...mocks.conversation,
      id: "chat-fail",
      peerPersonRef: "person-fail",
      peerDisplayName: "Vikram Sen",
      unreadCount: 3,
      latestMessage: {
        ...visibleMessage,
        id: "msg-fail",
        conversationId: "chat-fail",
        content: "Unread two",
        createdAt: "2026-10-06T10:01:00Z",
      },
      lastMessageAt: "2026-10-06T10:01:00Z",
    };
    mocks.listConversations.mockResolvedValue({ items: [okChat, failChat], unreadCount: 5 });
    mocks.markConversationRead.mockImplementation(async (params: { conversationId: string }) => {
      if (params.conversationId === "chat-fail") {
        throw new Error("Offline");
      }
      return { readCount: 2, readAt: "2026-10-06T10:05:00Z" };
    });

    render(<DirectMessagesPage />);
    const okGroup = await screen.findByRole("group", { name: "Asha Rao chat" });
    const failGroup = await screen.findByRole("group", { name: "Vikram Sen chat" });
    expect(within(okGroup).getByText("2")).toBeVisible();
    expect(within(failGroup).getByText("3")).toBeVisible();

    fireEvent.keyDown(screen.getByRole("button", { name: "More options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark all as read" }));

    await waitFor(() => {
      expect(mocks.morphyToast.error).toHaveBeenCalledWith("Couldn’t mark 1 chat as read.");
    });
    expect(mocks.morphyToast.success).not.toHaveBeenCalled();
    expect(within(okGroup).queryByText("2")).not.toBeInTheDocument();
    expect(within(failGroup).getByText("3")).toBeVisible();
  });

  it("toggles Contact info from the 1-click thread header button while preserving profile link and Close chat", async () => {
    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    expect(screen.getAllByRole("link", { name: "View Ankit Kumar Singh's profile" })[0])
      .toHaveAttribute("href", "/people/person-1?from=%2Fone%2Fmessages");

    const infoButton = screen.getByRole("button", { name: "Contact info" });
    fireEvent.click(infoButton);
    expect(await screen.findByRole("complementary", { name: "Contact info" })).toBeVisible();
    expect(infoButton).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(infoButton);
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument();
    });

    const threadHeader = screen.getByRole("button", { name: "Search messages", exact: true }).closest("header") as HTMLElement;
    fireEvent.keyDown(within(threadHeader).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close chat" }));
    expect(mocks.router.replace).toHaveBeenCalledWith("/one/messages", { scroll: false });
  });

  it("opens inline sidebar Starred messages from More lists and closes it on Back", async () => {
    mocks.search = "";
    mocks.listConversations.mockResolvedValue({ items: [mocks.conversation], unreadCount: 0 });
    render(<DirectMessagesPage />);
    await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });

    fireEvent.keyDown(screen.getByRole("button", { name: "More lists" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Starred/ }));

    expect(await screen.findByRole("heading", { name: "Starred messages" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Starred messages" })).toBeVisible();

    act(() => {
      expect(unwindBackLayer("/one/messages")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Starred messages" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("heading", { name: "Messages" })).toBeVisible();
  });

  it("archives only succeeded chats in Select messages mode and keeps failed selections on partial failure", async () => {
    mocks.search = "";
    const okChat = {
      ...mocks.conversation,
      id: "chat-ok",
      peerPersonRef: "person-ok",
      peerDisplayName: "Asha Rao",
      archivedAt: null,
      pinnedAt: null,
    };
    const failChat = {
      ...mocks.conversation,
      id: "chat-fail",
      peerPersonRef: "person-fail",
      peerDisplayName: "Vikram Sen",
      archivedAt: null,
      pinnedAt: null,
    };
    mocks.listConversations.mockResolvedValue({ items: [okChat, failChat], unreadCount: 0 });
    mocks.updateConversationPreferences.mockImplementation(async (params: { conversationId: string }) => {
      if (params.conversationId === "chat-fail") {
        throw new Error("Offline");
      }
      return {
        conversationId: params.conversationId,
        pinnedAt: null,
        archivedAt: "2026-10-06T12:00:00Z",
      };
    });

    render(<DirectMessagesPage />);
    await screen.findByRole("group", { name: "Asha Rao chat" });
    await screen.findByRole("group", { name: "Vikram Sen chat" });

    fireEvent.keyDown(screen.getByRole("button", { name: "More options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Select messages" }));
    expect(await screen.findByRole("heading", { name: "0 selected" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Asha Rao" }));
    fireEvent.click(screen.getByRole("button", { name: "Vikram Sen" }));
    expect(screen.getByRole("heading", { name: "2 selected" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Archive selected" }));

    await waitFor(() => {
      expect(mocks.morphyToast.error).toHaveBeenCalledWith("Couldn’t archive 1 chat.");
    });
    expect(mocks.morphyToast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Asha Rao chat" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Vikram Sen chat" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "1 selected" })).toBeVisible();

    act(() => {
      expect(unwindBackLayer("/one/messages")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Messages" })).toBeVisible();
    });
  });

  it("confirms bulk delete in Select messages mode and keeps failed chats selected on partial failure", async () => {
    mocks.search = "";
    const okChat = {
      ...mocks.conversation,
      id: "chat-ok",
      peerPersonRef: "person-ok",
      peerDisplayName: "Asha Rao",
    };
    const failChat = {
      ...mocks.conversation,
      id: "chat-fail",
      peerPersonRef: "person-fail",
      peerDisplayName: "Vikram Sen",
    };
    mocks.listConversations.mockResolvedValue({ items: [okChat, failChat], unreadCount: 0 });
    mocks.deleteConversation.mockImplementation(async (params: { conversationId: string }) => {
      if (params.conversationId === "chat-fail") {
        throw new Error("Offline");
      }
      return { conversationId: params.conversationId, deleted: true, scope: "me" };
    });

    render(<DirectMessagesPage />);
    await screen.findByRole("group", { name: "Asha Rao chat" });

    fireEvent.keyDown(screen.getByRole("button", { name: "More options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Select messages" }));
    fireEvent.click(screen.getByRole("button", { name: "Asha Rao" }));
    fireEvent.click(screen.getByRole("button", { name: "Vikram Sen" }));

    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    expect(await screen.findByText("Delete 2 conversations?")).toBeVisible();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete chats" }));
    await waitFor(() => {
      expect(mocks.morphyToast.error).toHaveBeenCalledWith("Couldn’t delete 1 chat.");
    });
    expect(mocks.morphyToast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Asha Rao chat" })).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Vikram Sen chat" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "1 selected" })).toBeVisible();
  });

  it("keeps Favorite enabled in Contact info when a preceding Mute save fails and omits duplicate Search", async () => {
    let rejectMute!: (reason?: unknown) => void;
    mocks.setChatMuted.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectMute = reject; }),
    );
    mocks.setChatFavorite.mockResolvedValueOnce({ muted: false, favorite: true });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    expect(within(drawer).queryByRole("button", { name: "Search" })).not.toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole("button", { name: "Mute" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "Favorite" }));

    await waitFor(() => expect(mocks.setChatMuted).toHaveBeenCalledOnce());
    expect(mocks.setChatFavorite).not.toHaveBeenCalled();

    await act(async () => {
      rejectMute(new Error("Mute failed"));
    });

    await waitFor(() => expect(mocks.setChatFavorite).toHaveBeenCalledOnce());
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Mute" })).not.toHaveAttribute("data-active");
      expect(within(drawer).getByRole("button", { name: "Favorited" })).toHaveAttribute("data-active", "true");
    });
  });

  it("shows Muted, Favorited, and Pinned in Contact info from the inbox row and unmutes in one tap", async () => {
    mocks.listConversations.mockResolvedValue({
      items: [{ ...mocks.conversation, muted: true, favorite: true, pinnedAt: "2026-10-06T09:00:00Z" }],
      unreadCount: 0,
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, muted: false, favorite: false, pinnedAt: null },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.setChatMuted.mockResolvedValueOnce({ conversationId: mocks.conversation.id, muted: false });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());
    await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });

    expect(within(drawer).getByRole("button", { name: "Muted" })).toHaveAttribute("data-active", "true");
    expect(within(drawer).getByRole("button", { name: "Favorited" })).toHaveAttribute("data-active", "true");
    expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");

    fireEvent.click(within(drawer).getByRole("button", { name: "Muted" }));
    await waitFor(() => {
      expect(mocks.setChatMuted).toHaveBeenCalledWith(expect.objectContaining({
        conversationId: mocks.conversation.id,
        muted: false,
      }));
    });
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Mute" })).not.toHaveAttribute("data-active");
    });
  });

  it("refreshes the Contact info rollback baseline after cross-device inbox sync and resets Media view on close", async () => {
    mocks.listConversations
      .mockResolvedValueOnce({
        items: [{ ...mocks.conversation, muted: false, favorite: false, pinnedAt: null }],
        unreadCount: 0,
      })
      .mockResolvedValueOnce({
        items: [{ ...mocks.conversation, muted: true, favorite: false, pinnedAt: null }],
        unreadCount: 0,
      });
    mocks.setChatMuted.mockRejectedValueOnce(new Error("Offline"));

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());
    await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });

    const infoButton = screen.getByRole("button", { name: "Contact info" });
    fireEvent.click(infoButton);
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    expect(within(drawer).getByRole("button", { name: "Mute" })).not.toHaveAttribute("data-active");

    // Simulate cross-device inbox refresh while queue is idle: chat becomes muted=true on server.
    fireEvent(window, new Event("focus"));
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Muted" })).toHaveAttribute("data-active", "true");
    });

    // A subsequent failed unmute must roll back to the refreshed muted=true baseline, not stale false.
    fireEvent.click(within(drawer).getByRole("button", { name: "Muted" }));
    await waitFor(() => {
      expect(mocks.morphyToast.error).toHaveBeenCalledWith("Offline");
    });
    expect(within(drawer).getByRole("button", { name: "Muted" })).toHaveAttribute("data-active", "true");

    // Open Media, links and docs, close Contact info via header toggle, reopen -> must reset to main view.
    fireEvent.click(within(drawer).getByRole("button", { name: /Media, links and docs/ }));
    expect(within(drawer).getByRole("heading", { name: "Media, links and docs" })).toBeVisible();
    fireEvent.click(infoButton);
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument();
    });
    fireEvent.click(infoButton);
    const reopened = await screen.findByRole("complementary", { name: "Contact info" });
    expect(within(reopened).getByRole("heading", { name: "Contact info" })).toBeVisible();
  });

  it("paginates Contact info Media, links and docs with useLongList and unwinds Back step by step", async () => {
    const docMessages = Array.from({ length: 25 }, (_, idx) => ({
      ...visibleMessage,
      id: `doc-msg-${idx + 1}`,
      content: "",
      createdAt: `2026-10-06T10:${String(idx).padStart(2, "0")}:00.000Z`,
      attachment: {
        kind: "document" as const,
        name: `Statement-${idx + 1}.pdf`,
        mimeType: "application/pdf",
        size: 1024,
      },
    }));
    mocks.getConversationMessages.mockResolvedValue({
      conversation: mocks.conversation,
      items: docMessages,
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: /Media, links and docs/ }));
    expect(within(drawer).getByRole("heading", { name: "Media, links and docs" })).toBeVisible();

    fireEvent.click(within(drawer).getByRole("tab", { name: "Docs" }));
    // First page shows 20 newest items; oldest Statement-1.pdf appears after clicking Show more.
    expect(within(drawer).getByText("Statement-25.pdf")).toBeVisible();
    expect(within(drawer).queryByText("Statement-1.pdf")).not.toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole("button", { name: "Show more" }));
    expect(await within(drawer).findByText("Statement-1.pdf")).toBeVisible();

    // First Back unwinds Media, links and docs -> main Contact info; second Back closes drawer.
    act(() => {
      expect(unwindBackLayer("/one/messages")).toBe(true);
    });
    expect(await within(drawer).findByRole("heading", { name: "Contact info" })).toBeVisible();
    act(() => {
      expect(unwindBackLayer("/one/messages")).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument();
    });

    // Reopening the same chat must reset expanded count back to 20.
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const reopened = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(reopened).getByRole("button", { name: /Media, links and docs/ }));
    fireEvent.click(within(reopened).getByRole("tab", { name: "Docs" }));
    expect(within(reopened).getByText("Statement-25.pdf")).toBeVisible();
    expect(within(reopened).queryByText("Statement-1.pdf")).not.toBeInTheDocument();
  }, 15_000);

  it("pairs Contact info SegmentedTabs aria-controls with SwipeViews panel ids", async () => {
    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });

    const starredTab = within(drawer).getByRole("tab", { name: "Starred" });
    const starredPanelId = starredTab.getAttribute("aria-controls");
    expect(starredPanelId).toBe("top-shell-contact-info-shared-panel-starred");
    expect(drawer.querySelector(`#${CSS.escape(starredPanelId!)}`)).not.toBeNull();

    fireEvent.click(within(drawer).getByRole("button", { name: /Media, links and docs/ }));
    const docsTab = await within(drawer).findByRole("tab", { name: "Docs" });
    const docsPanelId = docsTab.getAttribute("aria-controls");
    expect(docsPanelId).toBe("top-shell-contact-info-media-panel-docs");
    expect(drawer.querySelector(`#${CSS.escape(docsPanelId!)}`)).not.toBeNull();
  });

  it("hydrates pinnedAt and archivedAt from preferences GET for a direct thread missing from the inbox list", async () => {
    mocks.listConversations.mockResolvedValue({ items: [], unreadCount: 0, nextCursor: null });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, pinnedAt: null, archivedAt: null, muted: false },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.getChatPreferences.mockResolvedValue({
      conversationId: mocks.conversation.id,
      muted: true,
      favorite: true,
      pinnedAt: "2026-10-06T09:00:00Z",
      archivedAt: "2026-10-06T09:05:00Z",
      updatedAt: "2026-10-06T09:05:00Z",
    });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });

    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");
      expect(within(drawer).getByRole("button", { name: "Favorited" })).toHaveAttribute("data-active", "true");
      expect(within(drawer).getByRole("button", { name: "Muted" })).toHaveAttribute("data-active", "true");
    });

    // Trigger a focus history refresh with normalized null/false defaults -> Pinned must persist and one tap sends Unpin.
    mocks.updateConversationPreferences.mockResolvedValueOnce({
      conversationId: mocks.conversation.id,
      pinnedAt: null,
      archivedAt: "2026-10-06T09:05:00Z",
    });
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(mocks.getConversationMessages).toHaveBeenCalledTimes(2));
    expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");
    fireEvent.click(within(drawer).getByRole("button", { name: "Pinned" }));
    await waitFor(() =>
      expect(mocks.updateConversationPreferences).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: mocks.conversation.id, pinned: false }),
      ),
    );
  });

  it("honors an explicit pinnedAt null clear from preferences GET when reopening Contact info outside inbox lists", async () => {
    mocks.listConversations.mockResolvedValue({ items: [], unreadCount: 0, nextCursor: null });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, pinnedAt: null, archivedAt: null, muted: false },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.getChatPreferences
      .mockResolvedValueOnce({
        conversationId: mocks.conversation.id,
        muted: false,
        favorite: false,
        pinnedAt: "2026-10-06T09:00:00Z",
        archivedAt: null,
        updatedAt: "2026-10-06T09:00:00Z",
      })
      .mockResolvedValueOnce({
        conversationId: mocks.conversation.id,
        muted: false,
        favorite: false,
        pinnedAt: null,
        archivedAt: null,
        updatedAt: "2026-10-06T09:10:00Z",
      });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    await waitFor(() => expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true"));

    // Close and reopen after another device unpinned the chat -> GET returns pinnedAt: null and must clear it.
    fireEvent.click(within(drawer).getByRole("button", { name: "Close contact info" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const reopened = await screen.findByRole("complementary", { name: "Contact info" });
    await waitFor(() => expect(within(reopened).getByRole("button", { name: "Pin" })).not.toHaveAttribute("data-active"));
  });

  it("keeps an accepted list-menu Unmute alive when the menu closes behind an in-flight Contact info Mute", async () => {
    let resolveMute!: (value: { conversationId: string; muted: boolean; favorite: boolean; updatedAt: string }) => void;
    let resolveUnmute!: (value: { conversationId: string; muted: boolean; favorite: boolean; updatedAt: string }) => void;
    mocks.listConversations.mockResolvedValue({
      items: [{ ...mocks.conversation, muted: false, favorite: false, pinnedAt: null, archivedAt: null }],
      unreadCount: 0,
      nextCursor: null,
    });
    mocks.getChatPreferences.mockResolvedValue({
      conversationId: mocks.conversation.id,
      muted: false,
      favorite: false,
      pinnedAt: null,
      archivedAt: null,
      updatedAt: "2026-10-06T09:00:00Z",
    });
    mocks.setChatMuted
      .mockImplementationOnce(() => new Promise((resolve) => { resolveMute = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveUnmute = resolve; }));

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    // Start Mute from Contact info.
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Mute" }));
    await waitFor(() => expect(mocks.setChatMuted).toHaveBeenCalledTimes(1));

    // Open row menu, tap Unmute chat, which dismisses the menu immediately -> write must still queue and run.
    const rowGroup = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    fireEvent.keyDown(within(rowGroup).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unmute chat" }));
    expect(mocks.setChatMuted).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveMute({ conversationId: mocks.conversation.id, muted: true, favorite: false, updatedAt: "2026-10-06T09:01:00Z" });
    });
    await waitFor(() => expect(mocks.setChatMuted).toHaveBeenCalledTimes(2));
    expect(mocks.setChatMuted).toHaveBeenNthCalledWith(1, expect.objectContaining({ muted: true }));
    expect(mocks.setChatMuted).toHaveBeenNthCalledWith(2, expect.objectContaining({ muted: false }));

    await act(async () => {
      resolveUnmute({ conversationId: mocks.conversation.id, muted: false, favorite: false, updatedAt: "2026-10-06T09:02:00Z" });
    });
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Mute" })).not.toHaveAttribute("data-active");
    });
  });

  it("rejects a stale inbox refresh even after a newer Pin write has already drained", async () => {
    let resolveStaleRefresh!: (value: { items: Array<typeof mocks.conversation>; unreadCount: number; nextCursor: null }) => void;
    mocks.listConversations
      .mockResolvedValueOnce({ items: [{ ...mocks.conversation, pinnedAt: null, archivedAt: null }], unreadCount: 0, nextCursor: null })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleRefresh = resolve; }));
    mocks.updateConversationPreferences.mockResolvedValueOnce({
      conversationId: mocks.conversation.id,
      pinnedAt: "2026-10-06T09:30:00Z",
      archivedAt: null,
    });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    // Start refresh before Pin completes.
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(mocks.listConversations).toHaveBeenCalledTimes(2));

    // Pin settles and queue drains before the stale refresh resolves.
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true"));

    await act(async () => {
      resolveStaleRefresh({
        items: [{ ...mocks.conversation, pinnedAt: null, archivedAt: null }],
        unreadCount: 0,
        nextCursor: null,
      });
    });
    expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");
  });

  it("keeps an in-flight Favorites fetch alive during Pin and aborts it on vault epoch retirement", async () => {
    let rejectPin!: (reason?: unknown) => void;
    const favChat = { ...mocks.conversation, favorite: true, pinnedAt: null, archivedAt: null };
    let favoritesSignal: AbortSignal | undefined;

    mocks.listConversations.mockImplementation(async (params: { filter?: string; signal?: AbortSignal }) => {
      if (params?.filter === "favorites") {
        favoritesSignal = params.signal;
        return new Promise(() => undefined);
      }
      return { items: [favChat], unreadCount: 0, nextCursor: null };
    });
    mocks.updateConversationPreferences.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPin = reject; }),
    );

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(
      within(screen.getByRole("group", { name: "Filter People chats" })).getByRole("button", { name: "Favorites", exact: true }),
    );
    await waitFor(() => expect(favoritesSignal).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Pin" }));
    expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");
    expect(favoritesSignal?.aborted).toBe(false);

    // Wait until the first deferred write is actually in flight before rotating vault epoch.
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(1));

    // Queue a second toggle then rotate vault epoch -> fetch aborts, second write and error toast drop.
    fireEvent.click(within(drawer).getByRole("button", { name: "Pinned" }));
    act(() => {
      advanceVaultSessionEpoch();
    });
    expect(favoritesSignal?.aborted).toBe(true);
    await act(async () => {
      rejectPin(new Error("Late pin failure"));
    });

    expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(1);
    expect(mocks.morphyToast.error).not.toHaveBeenCalled();
  });

  it("keeps confirmed Unpin visible in Favorites when follow-up refresh fails", async () => {
    let favoritesCalls = 0;
    const pinnedFav = { ...mocks.conversation, favorite: true, pinnedAt: "2026-10-06T09:00:00Z", archivedAt: null };
    mocks.listConversations.mockImplementation(async (params: { filter?: string }) => {
      if (params?.filter === "favorites") {
        favoritesCalls += 1;
        if (favoritesCalls === 1) {
          return { items: [pinnedFav], unreadCount: 0, nextCursor: null };
        }
        throw new Error("Favorites refresh failed");
      }
      return { items: [pinnedFav], unreadCount: 0, nextCursor: null };
    });
    mocks.updateConversationPreferences.mockResolvedValueOnce({
      conversationId: mocks.conversation.id,
      pinnedAt: null,
      archivedAt: null,
    });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(
      within(screen.getByRole("group", { name: "Filter People chats" })).getByRole("button", { name: "Favorites", exact: true }),
    );
    await waitFor(() => expect(favoritesCalls).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Pinned" }));
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(favoritesCalls).toBeGreaterThanOrEqual(2));

    expect(within(drawer).getByRole("button", { name: "Pin" })).not.toHaveAttribute("data-active");
  });

  it("keeps confirmed Unpin on a Favorites-only row across delayed Load more pagination and filter round-trip", async () => {
    let resolvePageTwo!: (value: { items: Array<typeof mocks.conversation>; unreadCount: number; nextCursor: null }) => void;
    let resolveUnpin!: (value: { conversationId: string; pinnedAt: string | null; archivedAt: string | null }) => void;
    let favoritesCalls = 0;
    const pinnedFav = { ...mocks.conversation, favorite: true, pinnedAt: "2026-10-06T09:00:00Z", archivedAt: null };
    const secondFav = {
      ...mocks.conversation,
      id: "conversation-2",
      peerPersonRef: "person-2",
      peerDisplayName: "Second Favorite",
      favorite: true,
      pinnedAt: null,
      archivedAt: null,
    };

    mocks.listConversations.mockImplementation(async (params: { filter?: string; cursor?: string }) => {
      if (params?.filter === "favorites") {
        if (params.cursor === "fav-cursor-1") {
          return new Promise((resolve) => { resolvePageTwo = resolve; });
        }
        favoritesCalls += 1;
        if (favoritesCalls === 1) {
          return { items: [pinnedFav], unreadCount: 0, nextCursor: "fav-cursor-1" };
        }
        throw new Error("Favorites refresh failed");
      }
      return { items: [], unreadCount: 0, nextCursor: null };
    });
    mocks.getChatPreferences.mockResolvedValue({
      conversationId: mocks.conversation.id,
      muted: false,
      favorite: true,
      pinnedAt: "2026-10-06T09:00:00Z",
      archivedAt: null,
      updatedAt: "2026-10-06T09:00:00Z",
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, pinnedAt: null, archivedAt: null, muted: false },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.updateConversationPreferences.mockImplementationOnce(
      () => new Promise((resolve) => { resolveUnpin = resolve; }),
    );

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    const filterGroup = screen.getByRole("group", { name: "Filter People chats" });
    fireEvent.click(within(filterGroup).getByRole("button", { name: "Favorites", exact: true }));
    await waitFor(() => expect(favoritesCalls).toBe(1));

    // Start Load more page 2, then open Contact info and start Unpin.
    fireEvent.click(await screen.findByRole("button", { name: "Load more chats" }));
    await waitFor(() => expect(resolvePageTwo).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Pinned" }));
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(1));

    // Resolve Unpin while page 2 is still in flight -> page-2 merge must keep confirmed Unpin on page 1.
    await act(async () => {
      resolveUnpin({ conversationId: mocks.conversation.id, pinnedAt: null, archivedAt: null });
    });
    await act(async () => {
      resolvePageTwo({ items: [secondFav], unreadCount: 0, nextCursor: null });
    });

    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Pin" })).not.toHaveAttribute("data-active");
    });
    expect(await screen.findByRole("button", { name: /Second Favorite/ })).toBeVisible();
    const firstFavRowAfterUnpin = screen.getByRole("group", { name: "Ankit Kumar Singh chat" });
    expect(within(firstFavRowAfterUnpin).queryByLabelText("Pinned chat")).toBeNull();

    // Also verify Favorites -> All -> Favorites round-trip while a subsequent Pin save is in flight.
    let resolvePinAgain!: (value: { conversationId: string; pinnedAt: string | null; archivedAt: string | null }) => void;
    mocks.updateConversationPreferences.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePinAgain = resolve; }),
    );
    fireEvent.click(within(drawer).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(2));
    fireEvent.click(within(filterGroup).getByRole("button", { name: "All", exact: true }));
    fireEvent.click(within(filterGroup).getByRole("button", { name: "Favorites", exact: true }));
    await act(async () => {
      resolvePinAgain({ conversationId: mocks.conversation.id, pinnedAt: "2026-10-06T09:40:00Z", archivedAt: null });
    });
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Pinned" })).toHaveAttribute("data-active", "true");
    });
    expect(within(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).getByLabelText("Pinned chat")).toBeVisible();

    // Warm revisit back to Favorites must still preserve the confirmed Pinned chat marker.
    fireEvent.click(within(filterGroup).getByRole("button", { name: "All", exact: true }));
    fireEvent.click(within(filterGroup).getByRole("button", { name: "Favorites", exact: true }));
    await waitFor(() => {
      expect(within(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).getByLabelText("Pinned chat")).toBeVisible();
    });
  });

  it("syncs authoritative preference GET clears (pinnedAt null and favorite false) to visible Favorites rows", async () => {
    const pinnedFav = { ...mocks.conversation, favorite: true, pinnedAt: "2026-10-06T09:00:00Z", archivedAt: null };
    mocks.listConversations.mockImplementation(async (params: { filter?: string }) => {
      if (params?.filter === "favorites") {
        return { items: [pinnedFav], unreadCount: 0, nextCursor: null };
      }
      return { items: [], unreadCount: 0, nextCursor: null };
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: { ...mocks.conversation, pinnedAt: null, archivedAt: null, muted: false },
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.getChatPreferences
      .mockResolvedValueOnce({
        conversationId: mocks.conversation.id,
        muted: false,
        favorite: true,
        pinnedAt: null,
        archivedAt: null,
        updatedAt: "2026-10-06T09:10:00Z",
      })
      .mockResolvedValueOnce({
        conversationId: mocks.conversation.id,
        muted: false,
        favorite: false,
        pinnedAt: null,
        archivedAt: null,
        updatedAt: "2026-10-06T09:15:00Z",
      });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Ankit Kumar Singh" });
    await waitFor(() => expect(composer).toBeEnabled());

    fireEvent.click(within(screen.getByRole("group", { name: "Filter People chats" })).getByRole("button", { name: "Favorites", exact: true }));
    const favRow = await screen.findByRole("group", { name: "Ankit Kumar Singh chat" });
    expect(within(favRow).getByLabelText("Pinned chat")).toBeVisible();

    // First Contact info open receives pinnedAt: null -> removes Pinned chat marker from visible Favorites row.
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    const drawer = await screen.findByRole("complementary", { name: "Contact info" });
    await waitFor(() => {
      expect(within(drawer).getByRole("button", { name: "Pin" })).not.toHaveAttribute("data-active");
      expect(within(screen.getByRole("group", { name: "Ankit Kumar Singh chat" })).queryByLabelText("Pinned chat")).toBeNull();
    });

    // Reopen receives favorite: false -> removes the row from Favorites immediately.
    fireEvent.click(within(drawer).getByRole("button", { name: "Close contact info" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Contact info" })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Contact info" }));
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Ankit Kumar Singh chat" })).not.toBeInTheDocument();
    });
  });

  it("does not replay an earlier bulk unarchive clear over a later re-archive of row A when row B finishes last", async () => {
    mocks.search = "person=person-a";
    let resolveUnarchiveA!: (value: { conversationId: string; pinnedAt: string | null; archivedAt: string | null }) => void;
    let resolveUnarchiveB!: (value: { conversationId: string; pinnedAt: string | null; archivedAt: string | null }) => void;
    const chatA = {
      ...mocks.conversation,
      id: "chat-a",
      peerPersonRef: "person-a",
      peerDisplayName: "Asha Rao",
      archivedAt: "2026-10-06T08:00:00Z",
      pinnedAt: null,
    };
    const chatB = {
      ...mocks.conversation,
      id: "chat-b",
      peerPersonRef: "person-b",
      peerDisplayName: "Vikram Sen",
      archivedAt: "2026-10-06T08:05:00Z",
      pinnedAt: null,
    };
    mocks.listConversations.mockResolvedValue({ items: [chatA, chatB], unreadCount: 0, nextCursor: null });
    mocks.getConversationWithPerson.mockResolvedValue({
      conversation: chatA,
      peerPersonRef: "person-a",
      peerDisplayName: "Asha Rao",
      peerPhotoUrl: null,
      canSend: true,
      disconnectedNotice: null,
    });
    mocks.getConversationMessages.mockResolvedValue({
      conversation: chatA,
      items: [],
      canSend: true,
      disconnectedNotice: null,
      nextBefore: null,
    });
    mocks.updateConversationPreferences.mockImplementation(async (params: { conversationId: string; archived?: boolean }) => {
      if (params.conversationId === "chat-a" && params.archived === false) {
        return new Promise((resolve) => { resolveUnarchiveA = resolve; });
      }
      if (params.conversationId === "chat-b" && params.archived === false) {
        return new Promise((resolve) => { resolveUnarchiveB = resolve; });
      }
      return {
        conversationId: params.conversationId,
        pinnedAt: null,
        archivedAt: "2026-10-06T12:00:00Z",
      };
    });

    renderConnectionThread();
    const composer = await screen.findByRole("textbox", { name: "Message Asha Rao" });
    await waitFor(() => expect(composer).toBeEnabled());

    // Open Archived view from the sidebar More options menu.
    fireEvent.keyDown(screen.getByRole("button", { name: "More options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Archived/ }));
    await screen.findByRole("group", { name: "Asha Rao chat" });
    await screen.findByRole("group", { name: "Vikram Sen chat" });

    fireEvent.keyDown(screen.getByRole("button", { name: "More options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Select messages" }));
    fireEvent.click(screen.getByRole("button", { name: "Asha Rao" }));
    fireEvent.click(screen.getByRole("button", { name: "Vikram Sen" }));
    fireEvent.click(screen.getByRole("button", { name: "Unarchive selected" }));

    await waitFor(() => {
      expect(resolveUnarchiveA).toBeDefined();
      expect(resolveUnarchiveB).toBeDefined();
    });

    // Row A finishes unarchiving first while row B is still in flight.
    await act(async () => {
      resolveUnarchiveA({ conversationId: "chat-a", pinnedAt: null, archivedAt: null });
    });
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Asha Rao chat" })).not.toBeInTheDocument();
    });

    // In desktop split view, re-archive open row A via the thread header menu before row B finishes.
    const threadHeader = screen.getByRole("button", { name: "Back to messages" }).closest("header")!;
    fireEvent.keyDown(within(threadHeader).getByRole("button", { name: "Chat options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive chat" }));
    await waitFor(() => expect(mocks.updateConversationPreferences).toHaveBeenCalledTimes(3));

    // Row B finishes last -> row A MUST remain archived (not replayed back into active All).
    await act(async () => {
      resolveUnarchiveB({ conversationId: "chat-b", pinnedAt: null, archivedAt: null });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Back to chats" }));
    expect(await screen.findByRole("group", { name: "Vikram Sen chat" })).toBeVisible();
    expect(screen.queryByRole("group", { name: "Asha Rao chat" })).not.toBeInTheDocument();
  });

});
