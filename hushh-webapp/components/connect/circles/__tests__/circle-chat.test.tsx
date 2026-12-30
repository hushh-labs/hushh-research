// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/services/api-client";
import { MAX_CHAT_TEXT } from "@/lib/circle-chat/crypto";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { CircleChat } from "../circle-chat";
import { CircleChatMessageActionDialog } from "../circle-chat-message-action-dialog";
import type { OpenChatMessage } from "../circle-chat-message";
import * as feedEvents from "@/lib/feed/feed-events";
import type { ContextType } from "react";
import { CircleMessagesPane } from "../circle-messages-pane";
import { VaultContext } from "@/lib/vault/vault-context";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { ONE_LOCATION_STATE_CHANGED_EVENT } from "@/lib/one-location/one-location-state-events";

// Every mock is reset between tests, the page's matchMedia too.
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
const paneOwner = vi.hoisted(() => ({ id: "alice", listCircles: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: paneOwner.id }) }));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: { listCircles: (...args: unknown[]) => paneOwner.listCircles(...args) } }));

const api = vi.hoisted(() => ({ initialize: vi.fn(), state: vi.fn(), wait: vi.fn(), messages: vi.fn(), prepare: vi.fn(), send: vi.fn(), open: vi.fn(), read: vi.fn(), mute: vi.fn(), image: vi.fn(), refreshFeedRead: vi.fn(), updates: vi.fn(), resolve: vi.fn(), sealMutation: vi.fn(), edit: vi.fn(), delete: vi.fn(), react: vi.fn() }));
vi.mock("@/lib/services/circle-chat-service", () => ({ CircleChatService: api }));
type Observation = { callback: IntersectionObserverCallback; options?: IntersectionObserverInit; target?: Element };
let observations: Observation[];
const session = { userId: "alice", circleId: "circle", vaultKey: "test-key", vaultOwnerToken: "test-token" };
const message = { id: "m1", sequence: 1, senderUserId: "bob", senderName: "Bob", createdAt: "2026-10-02T10:00:00Z" };

beforeEach(() => {
  vi.resetAllMocks(); observations = [];
  paneOwner.id = "alice";
  paneOwner.listCircles.mockResolvedValue(["Family", "Work", "New"].map(name => ({ id: name, name, memberCount: 2, role: "owner", kind: "custom" })));
  vi.stubGlobal("IntersectionObserver", class {
    entry: Observation;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) { this.entry = { callback, options }; observations.push(this.entry); }
    observe(target: Element) { this.entry.target = target; }
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  api.initialize.mockResolvedValue(undefined);
  api.state.mockResolvedValue({ unreadCount: 1, latestSequence: 1, members: [], rosterVersion: "v", muted: false });
  api.wait.mockImplementation(() => new Promise(() => {}));
  api.messages.mockResolvedValue({ items: [message], hasMore: false });
  api.updates.mockResolvedValue({ states: [], unavailableIds: [] });
  api.resolve.mockResolvedValue({ items: [] });
  api.open.mockResolvedValue({ text: "Incoming private message", image: null });
  api.read.mockResolvedValue(undefined);
  appInteractionCoordinator.handleLifecycle("active");
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); appInteractionCoordinator.handleLifecycle("active"); });

function observe(inViewport: boolean) {
  act(() => {
    for (const item of observations) item.callback([{ isIntersecting: item.options?.root ? true : inViewport, target: item.target } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
}

function messagesPane(token = session.vaultOwnerToken, vaultKey = session.vaultKey) {
  return <VaultContext.Provider value={{ vaultOwnerToken: token, vaultKey } as NonNullable<ContextType<typeof VaultContext>>}>
    <AgentDockProvider>
      <AgentDockVoiceBoundary><AgentBarSurface><span>Talk to One</span></AgentBarSurface></AgentDockVoiceBoundary>
    <CircleMessagesPane active initialCircleId="Family" />
    </AgentDockProvider>
  </VaultContext.Provider>;
}

it("keeps the empty conversation canvas clean after history loads successfully", async () => {
  const intro = "Start the conversation. Say hello or share a file.";
  let rejectHistory!: (reason: Error) => void;
  api.messages.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectHistory = reject; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await waitFor(() => expect(rejectHistory).toBeDefined());
  expect(screen.queryByText(intro)).not.toBeInTheDocument();

  await act(async () => rejectHistory(new ApiError("History unavailable", 500)));
  expect(await screen.findByRole("alert")).toHaveTextContent("History unavailable");
  expect(screen.queryByText(intro)).not.toBeInTheDocument();

  api.messages.mockResolvedValue({ items: [], hasMore: false });
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(screen.getByText("Say hello to start")).toBeInTheDocument();
  expect(screen.queryByText(intro)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Write a message" })).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
});

it("returns directly to the latest circle transcript while revalidation is pending", async () => {
  api.messages.mockImplementation(async current => ({ items: [{ ...message, id: current.circleId }], hasMore: false }));
  api.open.mockImplementation(async (_session, row) => ({ text: `${row.id} latest message` }));
  render(messagesPane());
  await screen.findByText("Family latest message");
  const familyEditor = await screen.findByRole("textbox", { name: "Message", exact: true });
  fireEvent.change(familyEditor, { target: { value: "Family private draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Work 2 members" }));
  await screen.findByText("Work latest message");
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
  expect(familyEditor).not.toBeVisible();
  expect(screen.getByRole("log", { name: "Circle message history" })).not.toHaveTextContent("Family latest message");

  api.state.mockImplementation(() => new Promise(() => {}));
  api.messages.mockImplementation(() => new Promise(() => {}));
  fireEvent.click(screen.getByRole("button", { name: "Family 2 members" }));
  expect(screen.getByRole("log", { name: "Circle message history" })).toHaveTextContent("Family latest message");
  expect(screen.getByRole("textbox", { name: "Message", exact: true })).toBe(familyEditor);
  expect(familyEditor).toHaveValue("Family private draft");
  expect(screen.queryByText("Connecting chat…")).not.toBeInTheDocument();
  expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "New 2 members" }));
  expect(screen.getByRole("region", { name: "New chat" })).toHaveAttribute("aria-busy", "true");
  expect(screen.queryByRole("log", { name: "Circle message history" })).not.toBeInTheDocument();
  expect(screen.queryByText("Connecting chat…")).not.toBeInTheDocument();
  expect(screen.queryByText("Loading messages…")).not.toBeInTheDocument();
});

it("retires hidden revoked membership before the first return after rejoining", async () => {
  api.messages.mockImplementation(async current => ({ items: [{ ...message, id: current.circleId }], hasMore: false }));
  api.open.mockImplementation(async (_session, row) => ({ text: `${row.id} latest message` }));
  render(messagesPane());
  await screen.findByText("Family latest message");
  fireEvent.click(screen.getByRole("button", { name: "Work 2 members" }));
  await screen.findByText("Work latest message");
  act(() => window.dispatchEvent(new CustomEvent(ONE_LOCATION_STATE_CHANGED_EVENT, { detail: {
    userId: "alice", domains: ["circles"], changedAt: Date.now(), notificationType: "location_circle_member_removed",
    circleId: "Family", memberUserId: "alice",
  } })));
  expect(screen.queryByText("Family latest message")).not.toBeInTheDocument();
  // Current live admission now succeeds for the newly joined membership.
  fireEvent.click(screen.getByRole("button", { name: "Family 2 members" }));
  expect(await screen.findByText("Family latest message")).toBeVisible();
  expect(api.initialize.mock.calls.filter(([current]) => current.circleId === "Family")).toHaveLength(2);
});

it("does not let late metadata undo known membership revocation", async () => {
  let failWait!: (error: Error) => void;
  api.wait.mockImplementationOnce(() => new Promise((_resolve, reject) => { failWait = reject; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  let finishState!: (value: unknown) => void;
  api.state.mockImplementationOnce(() => new Promise(resolve => { finishState = resolve; }));
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(finishState).toBeDefined());
  await act(async () => failWait(new ApiError("Membership removed", 403)));
  await screen.findByText("You no longer have access to this circle chat.");
  await act(async () => finishState({ unreadCount: 1, latestSequence: 1, members: [], rosterVersion: "old", muted: false }));
  expect(screen.getByText("You no longer have access to this circle chat.")).toBeVisible();
  expect(screen.queryByText("Incoming private message")).not.toBeInTheDocument();
  expect(api.wait).toHaveBeenCalledTimes(1);
});

it("pauses hidden chat reads without overlapping an uncancellable native wait", async () => {
  let finish!: (value: unknown) => void;
  let signal!: AbortSignal;
  api.wait.mockImplementationOnce((_session, _cursor, currentSignal) => {
    signal = currentSignal;
    return new Promise(resolve => { finish = resolve; });
  });
  const view = render(<CircleChat session={session} circleName="Family" initialOpen active />);
  await screen.findByText("Incoming private message");
  view.rerender(<CircleChat session={session} circleName="Family" initialOpen active={false} />);
  expect(signal.aborted).toBe(true);
  observe(true);
  await act(async () => {});
  expect(api.read).not.toHaveBeenCalled();
  view.rerender(<CircleChat session={session} circleName="Family" initialOpen active />);
  expect(api.wait).toHaveBeenCalledTimes(1);
  await act(async () => finish({ latestSequence: 1, changed: false }));
  await waitFor(() => expect(api.wait).toHaveBeenCalledTimes(2));
});

it.each(["owner", "token", "key"] as const)("purges retained circle text when the %s changes", async boundary => {
  const view = render(messagesPane());
  await screen.findByText("Incoming private message");
  api.state.mockImplementation(() => new Promise(() => {}));
  paneOwner.listCircles.mockImplementation(() => new Promise(() => {}));
  if (boundary === "owner") paneOwner.id = "another-owner";
  view.rerender(messagesPane(boundary === "token" ? "renewed-token" : session.vaultOwnerToken,
    boundary === "key" ? "another-key" : session.vaultKey));
  expect(screen.queryByText("Incoming private message")).not.toBeInTheDocument();
});

async function attachPhoto() {
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const file = new File([bytes], "photo.png", { type: "image/png" });
  Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
  fireEvent.change(screen.getByLabelText("Attach photo, video, or document", { selector: "input" }), { target: { files: [file] } });
  fireEvent.load(await screen.findByAltText("Image ready to send"));
  return file;
}

it("fences an old POST after another device deletes the confirmed message", async () => {
  api.messages.mockResolvedValue({ items: [], hasMore: false });
  const sent = { ...message, senderUserId: "alice", clientMessageId: "stable-client", revision: 0 };
  api.open.mockImplementation(async (_session, row) => ({ text: row.senderUserId === "alice" ? "Do not restore" : "Hello" }));
  api.prepare.mockResolvedValue({ clientMessageId: "stable-client" });
  let finishPost!: (value: unknown) => void;
  api.send.mockImplementation(() => new Promise(resolve => { finishPost = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Do not restore" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(finishPost).toBeDefined());
  api.messages.mockResolvedValue({ items: [sent], hasMore: false });
  const changed = () => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } }));
  act(changed);
  await screen.findByText("Do not restore");
  api.updates.mockResolvedValue({ states: [{ id: sent.id, revision: 1, hidden: false, deletedForEveryoneAt: "2026-10-16T10:00:00Z" }], unavailableIds: [] });
  act(changed);
  await screen.findByText("This message was deleted.");
  await act(async () => finishPost(sent));
  expect(screen.queryByText("Do not restore")).not.toBeInTheDocument();
  expect(screen.getByText("This message was deleted.")).toBeInTheDocument();
});

it("repairs a missed edit doorbell for an old sequence, without accepting a stale page", async () => {
  const old = { ...message, revision: 0 };
  const edited = { ...old, revision: 1, editedAt: "2026-10-16T10:00:00Z" };
  api.messages.mockResolvedValue({ items: [old], hasMore: false });
  api.open.mockImplementation(async (_session, row) => ({ text: row.revision === 1 ? "Corrected message" : "Original message" }));
  api.resolve.mockResolvedValue({ items: [edited] });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Original message");
  api.updates.mockResolvedValue({ states: [{ id: old.id, revision: 1, hidden: false, deletedForEveryoneAt: null }], unavailableIds: [] });
  // Online is the same repair path as the periodic refresh; no mutation event.
  act(() => window.dispatchEvent(new Event("online")));
  await screen.findByText("Corrected message");
  expect(screen.queryByText("Original message")).not.toBeInTheDocument();
  expect(api.resolve).toHaveBeenCalledWith(session, [old.id], expect.any(AbortSignal));
});

it.each([false, true])("retains sealed edit retries, rejects empty drafts and prevents double submission (Messages=%s)", async (messagesLane) => {
  const own = { ...message, senderUserId: "alice", content: { text: "Original" }, failed: false } as OpenChatMessage;
  const mutation = { ciphertext: "sealed", iv: "fresh", expectedRevision: 0 };
  api.sealMutation.mockResolvedValue(mutation);
  let finish!: (value: unknown) => void;
  api.edit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockRejectedValueOnce(new ApiError("offline", 504)).mockResolvedValueOnce({ items: [] });
  const onResult = vi.fn(async () => {}), onClose = vi.fn();
  render(<CircleChatMessageActionDialog session={session} message={own} action="edit" messagesLane={messagesLane} onResult={onResult} onClose={onClose} onAccessError={() => {}} />);
  const save = screen.getByRole("button", { name: "Save changes" });
  const editor = screen.getByRole("textbox", { name: "Edit message text" });
  expect(save).toBeDisabled();
  fireEvent.change(editor, { target: { value: "  " } });
  expect(save).toBeDisabled();
  fireEvent.change(editor, { target: { value: "Corrected 👋 مرحبا" } });
  fireEvent.click(save); fireEvent.click(save);
  await waitFor(() => expect(api.edit).toHaveBeenCalledTimes(1));
  expect(save).toBeDisabled();
  await act(async () => finish(Promise.reject(new ApiError("offline", 504))));
  await screen.findByRole("alert");
  fireEvent.click(save);
  await waitFor(() => expect(api.edit).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
  expect(api.sealMutation).toHaveBeenCalledTimes(1);
  expect(api.edit.mock.calls.every(call => call[2] === mutation)).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
});

function renderMessagesCircle() {
  return render(<AgentDockProvider>
    <AgentDockVoiceBoundary><AgentBarSurface><span>Talk to One</span></AgentBarSurface></AgentDockVoiceBoundary>
    <CircleChat session={session} circleName="Family" initialOpen chatLane />
  </AgentDockProvider>);
}

it("rejects a whole oversized Circle paste but accepts a fitting selection replacement and normalized line breaks", async () => {
  renderMessagesCircle();
  await screen.findByText("Incoming private message");
  const editor = screen.getByRole("textbox", { name: "Message", exact: true }) as HTMLTextAreaElement;
  const original = "a".repeat(MAX_CHAT_TEXT - 1);
  fireEvent.change(editor, { target: { value: original } });
  editor.setSelectionRange(original.length, original.length);
  expect(fireEvent.paste(editor, { clipboardData: { getData: () => "xx" } })).toBe(false);
  expect(editor).toHaveValue(original);
  expect(screen.getByText(/Paste not added/)).toBeVisible();
  editor.setSelectionRange(original.length - 2, original.length);
  expect(fireEvent.paste(editor, { clipboardData: { getData: () => "x\r\ny" } })).toBe(true);
  expect(api.prepare).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("keeps the previous Circle draft when an oversized commit is rejected, then accepts IME text", async () => {
  renderMessagesCircle();
  await screen.findByText("Incoming private message");
  const editor = screen.getByRole("textbox", { name: "Message", exact: true });
  const full = "a".repeat(MAX_CHAT_TEXT);
  fireEvent.change(editor, { target: { value: full } });
  expect(screen.getByText(/Character limit reached/)).toBeVisible();
  fireEvent.change(editor, { target: { value: `${full}b` } });
  expect(editor).toHaveValue(full);
  expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
  fireEvent.compositionStart(editor);
  fireEvent.change(editor, { target: { value: "你好" } });
  fireEvent.compositionEnd(editor, { data: "好" });
  expect(editor).toHaveValue("你好");
  expect(screen.queryByText(/Your text wasn’t changed/)).not.toBeInTheDocument();
  expect(api.prepare).not.toHaveBeenCalled();
});

it.each([
  { length: MAX_CHAT_TEXT - 2, replace: false, accepted: true },
  { length: MAX_CHAT_TEXT - 1, replace: false, accepted: false },
  { length: MAX_CHAT_TEXT, replace: true, accepted: true },
])("keeps Circle emoji insertion within the UTF-16 limit ($length, replacement=$replace)", async ({ length, replace, accepted }) => {
  renderMessagesCircle();
  await screen.findByText("Incoming private message");
  const editor = screen.getByRole("textbox", { name: "Message", exact: true }) as HTMLTextAreaElement;
  const original = "a".repeat(length);
  fireEvent.change(editor, { target: { value: original } });
  editor.setSelectionRange(replace ? length - 2 : length, length);
  fireEvent.click(screen.getByRole("button", { name: "Choose emoji" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Use 😀" })[0]!);
  expect(editor).toHaveValue(accepted ? `${original.slice(0, replace ? -2 : original.length)}😀` : original);
  if (!accepted) expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
  expect(api.prepare).not.toHaveBeenCalled();
  if (!accepted) {
    api.prepare.mockResolvedValue({ clientMessageId: "bounded-draft" });
    api.send.mockResolvedValue({ ...message, id: "sent-bounded-draft", sequence: 2, senderUserId: session.userId });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(editor).toHaveValue(""));
    expect(screen.queryByText(/Your text wasn’t changed/)).not.toBeInTheDocument();
    expect(api.send).toHaveBeenCalledOnce();
  }
});

it("preserves the last valid Circle edit instead of truncating an oversized paste or committed value", async () => {
  const own = { ...message, senderUserId: "alice", content: { text: "Original" }, failed: false } as OpenChatMessage;
  api.sealMutation.mockResolvedValue({ ciphertext: "sealed", iv: "fresh", expectedRevision: 0 });
  api.edit.mockResolvedValue({ items: [] });
  render(<CircleChatMessageActionDialog session={session} message={own} action="edit" messagesLane
    onResult={async () => {}} onClose={() => {}} onAccessError={() => {}} />);
  const editor = screen.getByRole("textbox", { name: "Edit message text" }) as HTMLTextAreaElement;
  const full = "a".repeat(MAX_CHAT_TEXT);
  fireEvent.change(editor, { target: { value: full } });
  editor.setSelectionRange(full.length, full.length);
  expect(fireEvent.paste(editor, { clipboardData: { getData: () => "b" } })).toBe(false);
  fireEvent.change(editor, { target: { value: `${full}b` } });
  expect(editor).toHaveValue(full);
  expect(screen.getByText(/Your text wasn’t changed/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.edit).toHaveBeenCalledOnce());
  expect(api.sealMutation).toHaveBeenCalledWith(session, own, { text: full });
});

it("shows the transcript while its quoted message is still opening", async () => {
  const original = { ...message, id: "original" };
  const reply = { ...message, id: "reply", sequence: 2, replyToMessageId: original.id };
  const quote = Promise.withResolvers<{ text: string }>();
  api.messages.mockResolvedValue({ items: [reply], replyTargets: [original], hasMore: false });
  api.open.mockImplementation(async (_session, row) =>
    row.id === original.id ? quote.promise : { text: "Reply body" });

  render(<CircleChat session={session} circleName="Family" initialOpen />);
  expect(await screen.findByText("Reply body")).toBeVisible();
  expect(screen.queryByRole("button", { name: "View original message from Bob" })).toBeNull();
  await act(async () => quote.resolve({ text: "Original body" }));
  expect(await screen.findByRole("button", { name: "View original message from Bob" })).toHaveTextContent("Original body");
  expect(screen.getAllByText("Reply body")).toHaveLength(1);
});

it("keeps the freshest original when jumping and can leave an empty deleted history window", async () => {
  const target = { ...message, id: "original", sequence: 1, revision: 0, senderUserId: "alice" };
  const child = { ...message, id: "child", sequence: 100, replyToMessageId: target.id, senderUserId: "alice" };
  api.messages.mockImplementation(async (_session, cursor) => cursor.before
    ? { items: [target], receipts: [{ id: target.id, recipientCount: 2, readCount: 2 }], hasMore: false }
    : { items: cursor.after ? [] : [child], receipts: [{ id: child.id, recipientCount: 2, readCount: 1 }], replyTargets: [target], hasMore: false });
  api.open.mockImplementation(async (_session, row) => ({ text: row.id === child.id ? "Reply body" : row.revision === 1 ? "Corrected original" : "Original body" }));
  api.resolve.mockResolvedValue({ items: [{ ...target, revision: 1, reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }] }] });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  const quote = await screen.findByRole("button", { name: "View original message from Bob" });
  api.updates.mockResolvedValue({ states: [{ id: target.id, revision: 1, hidden: false, deletedForEveryoneAt: null }], unavailableIds: [] });
  fireEvent.click(quote);
  await screen.findByText("Corrected original");
  expect(screen.queryByText("Original body")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Seen by everyone")).toBeVisible();
  expect(screen.getByRole("button", { name: "❤️, 1 reactions, you reacted" })).toBeVisible();
  api.updates.mockResolvedValue({ states: [{ id: target.id, revision: 1, hidden: true, deletedForEveryoneAt: null }], unavailableIds: [] });
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(screen.queryByText("Corrected original")).not.toBeInTheDocument());
  const latest = screen.getByRole("button", { name: "Go to latest messages" });
  fireEvent.click(latest);
  await screen.findByText("Reply body");
  expect(screen.getByText("Original message unavailable")).toBeInTheDocument();
  expect(screen.getByLabelText("Sent · Read by 1 of 2")).toBeVisible();
});

it("ignores an obsolete decryption failure after private deletion so later reads can advance", async () => {
  api.open.mockRejectedValueOnce(new Error("Missing key"));
  api.delete.mockResolvedValue({ hiddenId: message.id });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("This message could not be opened on this device.");
  let rejectOld!: (error: Error) => void;
  api.open.mockImplementation(async (_session, row) => row.id === message.id
    ? new Promise((_resolve, reject) => { rejectOld = reject; }) : { text: "A later message" });
  api.messages.mockResolvedValue({ items: [message, { ...message, id: "next", sequence: 2 }], hasMore: false });
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(rejectOld).toBeDefined());
  fireEvent.keyDown(screen.getByRole("button", { name: "Message options" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete for me" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete message" }));
  await waitFor(() => expect(screen.queryByText("This message could not be opened on this device.")).not.toBeInTheDocument());
  await act(async () => rejectOld(new Error("Late missing key")));
  await screen.findByText("A later message");
  observe(true);
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 2));
});

it.each([false, true])("keeps the Alerts switch consistent while saving from muted=%s", async (muted) => {
  api.state.mockResolvedValue({ unreadCount: 1, latestSequence: 1, muted });
  let finish!: (value: { muted: boolean }) => void;
  api.mute.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  const toggle = await screen.findByRole("switch", { name: "Chat alerts" });
  expect(toggle).toHaveAttribute("aria-checked", String(!muted));
  fireEvent.click(toggle);
  expect(api.mute).toHaveBeenCalledWith(session, !muted);
  expect(toggle).toBeDisabled();
  expect(toggle).toHaveAttribute("aria-checked", String(!muted));
  fireEvent.click(toggle);
  expect(api.mute).toHaveBeenCalledTimes(1);
  await act(async () => finish({ muted: !muted }));
  expect(toggle).toHaveAttribute("aria-checked", String(muted));
  expect(toggle).toBeEnabled();
});

it("preserves Alerts after a failed save and recovers through Reconnect", async () => {
  api.mute.mockRejectedValueOnce(new ApiError("Unavailable", 500)).mockResolvedValueOnce({ muted: true });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  const toggle = await screen.findByRole("switch", { name: "Chat alerts" });
  fireEvent.click(toggle);
  await screen.findByRole("alert");
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(toggle).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("switch", { name: "Chat alerts" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Chat alerts" })).toHaveAttribute("aria-checked", "false"));
});

it("saves Circle alerts from the Messages header using the existing mute authority", async () => {
  let finish!: (value: { muted: boolean }) => void;
  api.mute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(messagesPane());
  const toggle = await screen.findByRole("switch", { name: "Chat alerts" });
  const headerHost = view.container.querySelector("[data-circle-messages-alerts-host]");
  expect(headerHost).toContainElement(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  fireEvent.click(toggle);
  expect(api.mute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    userId: "alice", circleId: "Family", vaultOwnerToken: "test-token",
  }), true);
  expect(toggle).toBeDisabled();
  expect(toggle).toHaveAttribute("aria-checked", "true");
  await act(async () => finish({ muted: true }));
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(toggle).toBeEnabled();
});

it("keeps a pending Circle mute bound to its original chat when the visible circle changes", async () => {
  let finish!: (value: { muted: boolean }) => void;
  api.mute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(messagesPane());
  fireEvent.click(await screen.findByRole("switch", { name: "Chat alerts" }));
  fireEvent.click(screen.getByRole("button", { name: "Work 2 members" }));
  await waitFor(() => expect(screen.getByRole("heading", { name: "Work" })).toBeVisible());
  const current = await screen.findByRole("switch", { name: "Chat alerts" });
  expect(current).toBeEnabled();
  expect(current).toHaveAttribute("aria-checked", "true");
  await act(async () => finish({ muted: true }));
  expect(current).toHaveAttribute("aria-checked", "true");
  expect(api.mute).toHaveBeenCalledOnce();
  expect(api.mute.mock.calls[0]![0]).toMatchObject({ circleId: "Family", userId: "alice" });
});


it("offers photo, video, and document choices from the circle attachment action", async () => {
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");

  const attachmentAction = screen.getByRole("button", { name: "Add attachment" });
  fireEvent.click(attachmentAction);

  expect(await screen.findByRole("button", { name: "Photo" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Video" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Document" })).toBeInTheDocument();
  expect(screen.getByTestId("circle-attachment-video")).toHaveAttribute("accept", "video/mp4,video/webm");
  expect(screen.getByTestId("circle-attachment-document")).toHaveAttribute("accept", "application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,.pdf,.docx,.txt");
  const openDocument = vi.spyOn(screen.getByTestId("circle-attachment-document"), "click").mockImplementation(() => {});
  fireEvent.click(screen.getByRole("button", { name: "Document" }));
  expect(openDocument).toHaveBeenCalledOnce();
});

it("keeps a valid document sendable when its replacement is rejected", async () => {
  api.prepare.mockResolvedValue({ clientMessageId: "document" });
  api.send.mockResolvedValue({ ...message, id: "sent-document", sequence: 2, senderUserId: "alice" });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  const bytes = new TextEncoder().encode("Keep this document");
  const original = new File([bytes], "original.txt", { type: "text/plain" });
  Object.defineProperty(original, "arrayBuffer", { value: async () => bytes.buffer });
  const input = screen.getByTestId("circle-attachment-document");
  fireEvent.change(input, { target: { files: [original] } });
  await screen.findByText("original.txt");
  const invalid = new File([bytes], "invalid.pdf", { type: "application/pdf" });
  Object.defineProperty(invalid, "arrayBuffer", { value: async () => bytes.buffer });
  fireEvent.change(input, { target: { files: [invalid] } });
  await screen.findByRole("alert");
  expect(screen.getByText("original.txt")).toBeVisible();
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(api.prepare).toHaveBeenCalled());
  expect(api.prepare.mock.calls[0]![2]).toBe(original);
  await waitFor(() => expect(screen.queryByText("original.txt")).not.toBeInTheDocument());
});

it.each(["success", "failure"] as const)("discards a replacement that finishes with %s after sending the original document", async outcome => {
  let finishPrepare!: (value: unknown) => void;
  api.prepare.mockImplementationOnce(() => new Promise(resolve => { finishPrepare = resolve; }));
  api.send.mockResolvedValue({ ...message, id: "sent-document", sequence: 2, senderUserId: "alice" });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  const bytes = new TextEncoder().encode("Keep this document");
  const original = new File([bytes], "original.txt", { type: "text/plain" });
  Object.defineProperty(original, "arrayBuffer", { value: async () => bytes.buffer });
  const input = screen.getByTestId("circle-attachment-document");
  fireEvent.change(input, { target: { files: [original] } });
  await screen.findByText("original.txt");
  let finishReplacement!: () => void;
  const replacement = new File([bytes], "replacement.txt", { type: "text/plain" });
  Object.defineProperty(replacement, "arrayBuffer", { value: () => new Promise<ArrayBuffer>((resolve, reject) => {
    finishReplacement = () => outcome === "success" ? resolve(bytes.buffer) : reject(new Error("Read failed"));
  }) });
  fireEvent.change(input, { target: { files: [replacement] } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(api.prepare).toHaveBeenCalled());
  await act(async () => finishReplacement());
  expect(api.prepare.mock.calls[0]![2]).toBe(original);
  expect(screen.getByText("original.txt")).toBeVisible();
  expect(screen.queryByText("replacement.txt")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await act(async () => finishPrepare({ clientMessageId: "document" }));
  await waitFor(() => expect(screen.queryByText("original.txt")).not.toBeInTheDocument());
});

it.each(["success", "failure"] as const)("keeps the newer attachment when an older picker read ends in %s", async (outcome) => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:older-photo");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  api.prepare.mockResolvedValue({ clientMessageId: "latest-document" });
  api.send.mockResolvedValue({ ...message, id: "sent-document", sequence: 2, senderUserId: "alice" });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");

  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  let finishOlder!: () => void;
  const olderRead = new Promise<ArrayBuffer>((resolve, reject) => {
    finishOlder = () => outcome === "success" ? resolve(bytes.buffer) : reject(new Error("Old read failed"));
  });
  const older = new File([bytes], "older.png", { type: "image/png" });
  Object.defineProperty(older, "arrayBuffer", { value: () => olderRead });
  fireEvent.change(screen.getByLabelText("Attach photo, video, or document", { selector: "input" }), { target: { files: [older] } });

  const textBytes = new TextEncoder().encode("latest attachment");
  const latest = new File([textBytes], "latest.txt", { type: "text/plain" });
  Object.defineProperty(latest, "arrayBuffer", { value: async () => textBytes.buffer });
  const documentInput = screen.getByTestId("circle-attachment-document");
  Object.defineProperty(documentInput, "value", { value: "C:\\fakepath\\latest.txt", writable: true, configurable: true });
  fireEvent.change(documentInput, { target: { files: [latest] } });
  await screen.findByText("latest.txt");
  await act(async () => finishOlder());

  expect(screen.getByText("latest.txt")).toBeVisible();
  expect(documentInput).toHaveValue("C:\\fakepath\\latest.txt");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(api.prepare).toHaveBeenCalled());
  expect(api.prepare.mock.calls[0]![2]).toBe(latest);
  await waitFor(() => expect(screen.queryByText("latest.txt")).not.toBeInTheDocument());
  expect(documentInput).toHaveValue("");
});

it("shows the photo before preparation, retries identical ciphertext and reconciles a transcript confirmation before POST", async () => {
  const allocate = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local-photo");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  let prepare!: (value: unknown) => void;
  let finishPost!: (value: unknown) => void;
  api.prepare.mockImplementationOnce(() => new Promise((resolve) => { prepare = resolve; }));
  api.send.mockRejectedValueOnce(new ApiError("Timed out", 504))
    .mockImplementationOnce(() => new Promise((resolve) => { finishPost = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  await attachPhoto();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Our photo" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(screen.getByText("Sending")).toBeInTheDocument();
  const photo = await screen.findByAltText("Image shared in circle");
  expect(photo).toHaveAttribute("src", "blob:local-photo");
  expect(api.send).not.toHaveBeenCalled();
  expect(api.image).not.toHaveBeenCalled();
  const id = api.prepare.mock.calls[0]![3].clientMessageId;
  const sealed = { clientMessageId: id, ciphertext: "sealed" };
  await act(async () => prepare(sealed));
  await screen.findByText("Not confirmed");
  fireEvent.click(screen.getByRole("button", { name: "Retry message" }));
  await waitFor(() => expect(finishPost).toBeDefined());
  expect(api.prepare).toHaveBeenCalledTimes(1);
  expect(api.send.mock.calls[1]![1]).toBe(sealed);
  observe(true);
  fireEvent.click(screen.getByRole("button", { name: "Open shared image" }));
  await screen.findByRole("dialog", { name: "Shared image" });
  api.read.mockClear();
  const sent = { ...message, id: "sent-photo", clientMessageId: id, sequence: 2, senderUserId: "alice", hasImage: true };
  api.open.mockImplementation(async (_session, row) => row.id === sent.id
    ? { text: "Our photo", attachment: { kind: "photo", type: "image/png", name: "photo.png" } }
    : { text: "Incoming private message", image: null });
  api.messages.mockResolvedValue({ items: [sent], hasMore: false, receipts: [{ id: sent.id, recipientCount: 1, readCount: 1 }] });
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByLabelText("Seen by everyone");
  expect(screen.getAllByAltText("Image shared in circle")).toHaveLength(2); // Transcript and the still-open viewer.
  expect(screen.getAllByAltText("Image shared in circle")[0]).toBe(photo);
  expect(screen.getByRole("dialog", { name: "Shared image" })).toBeInTheDocument();
  expect(screen.queryByText("Sending")).not.toBeInTheDocument();
  expect(api.read).not.toHaveBeenCalled();
  await act(async () => finishPost(sent));
  expect(screen.getByLabelText("Seen by everyone")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 2));
  expect(api.image).not.toHaveBeenCalled();
  act(() => appInteractionCoordinator.handleLifecycle("background"));
  expect(screen.queryByAltText("Image shared in circle")).not.toBeInTheDocument();
  expect(revoke).toHaveBeenCalledWith("blob:local-photo");
  expect(allocate).toHaveBeenCalled();
});

it("keeps a text message visible before sealing and after an uncertain delivery", async () => {
  api.messages.mockResolvedValue({ items: [], hasMore: false });
  api.prepare.mockResolvedValue({ clientMessageId: "text-client", ciphertext: "sealed" });
  api.send.mockRejectedValueOnce(new ApiError("Timed out", 504)).mockResolvedValueOnce({
    ...message, id: "sent-text", clientMessageId: "text-client", sequence: 2, senderUserId: "alice",
  });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "A message that must not disappear" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("A message that must not disappear"));
  await screen.findByText("Not confirmed");
  expect(screen.getByRole("button", { name: "Retry message" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Retry message" }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(api.prepare).toHaveBeenCalledTimes(1);
});

it("keeps the message on its way last and in one row, even when this device's clock is behind", async () => {
  api.prepare.mockImplementation(async (_session, _text, _file, preview) => ({ clientMessageId: preview.clientMessageId }));
  let finishPost!: (value: unknown) => void;
  api.send.mockImplementationOnce(() => new Promise((resolve) => { finishPost = resolve; }));
  api.messages.mockResolvedValue({ items: [{ ...message, createdAt: "2999-01-01T00:00:00Z" }], hasMore: false });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Mine is last" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const row = screen.getByText("Mine is last").closest("li")!;
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("");
  expect(screen.getByRole("log").querySelector("ol")!.lastElementChild).toBe(row);
  await waitFor(() => expect(finishPost).toBeDefined());
  api.open.mockResolvedValue({ text: "Mine is last", image: null });
  await act(async () => finishPost({ ...message, id: "sent-last", clientMessageId: api.prepare.mock.calls[0]![3].clientMessageId,
    sequence: 2, senderUserId: "alice", createdAt: "2026-10-02T10:05:00Z" }));
  await waitFor(() => expect(row).toHaveAttribute("data-chat-message", "sent-last"));
  expect(screen.getByRole("log").querySelector("ol")!.lastElementChild).toBe(row);
});

it("removes a definitely rejected photo and ignores preparation completing after a session change", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local-photo");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  api.prepare.mockImplementation(async (_session, _text, _file, preview) => ({ clientMessageId: preview.clientMessageId }));
  api.send.mockRejectedValue(new ApiError("Invalid request", 422));
  const view = render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  await attachPhoto();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Invalid request");
  expect(screen.queryByAltText("Image shared in circle")).not.toBeInTheDocument();
  expect(await screen.findByAltText("Image ready to send")).toBeInTheDocument();
  let prepare!: (value: unknown) => void;
  api.prepare.mockImplementationOnce(() => new Promise((resolve) => { prepare = resolve; }));
  fireEvent.load(screen.getByAltText("Image ready to send"));
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(prepare).toBeDefined());
  view.rerender(<CircleChat session={{ ...session, vaultOwnerToken: "replacement-token" }} circleName="Family" initialOpen />);
  await act(async () => prepare({ clientMessageId: "obsolete" }));
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(screen.queryByAltText("Image shared in circle")).not.toBeInTheDocument();
});

it("renders an encrypted photo preview during download and releases offscreen originals without blanking the preview", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:thumbnail").mockReturnValue("blob:original");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const thumbnail = { type: "image/jpeg", data: btoa(String.fromCharCode(255, 216, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0)) };
  api.messages.mockResolvedValue({ items: [{ ...message, hasImage: true }], hasMore: false });
  api.open.mockResolvedValue({ text: "", attachment: { kind: "photo", type: "image/png", name: "photo.png", thumbnail } });
  let download!: (value: Blob) => void;
  api.image.mockImplementationOnce(() => new Promise((resolve) => { download = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  expect(await screen.findByAltText("Image shared in circle")).toHaveAttribute("src", "blob:thumbnail");
  observe(true);
  await waitFor(() => expect(download).toBeDefined());
  expect(screen.getByAltText("Image shared in circle")).toHaveAttribute("src", "blob:thumbnail");
  await act(async () => download(new Blob(["original"], { type: "image/png" })));
  expect(screen.getByAltText("Image shared in circle")).toHaveAttribute("src", "blob:original");
  observe(false);
  expect(screen.getByAltText("Image shared in circle")).toHaveAttribute("src", "blob:thumbnail");
  expect(revoke).toHaveBeenCalledWith("blob:original");
  expect(api.image).toHaveBeenCalledTimes(1);
  act(() => appInteractionCoordinator.handleLifecycle("background"));
  expect(revoke).toHaveBeenCalledWith("blob:original");
  expect(revoke).toHaveBeenCalledWith("blob:thumbnail");
});

it("does not resurrect a confirmed photo when history eviction precedes a delayed POST failure", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:photo");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  api.prepare.mockImplementation(async (_session, _text, _file, preview) => ({ clientMessageId: preview.clientMessageId }));
  let rejectPost!: (error: unknown) => void;
  api.send.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  await attachPhoto();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(rejectPost).toBeDefined());
  const sent = { ...message, id: "confirmed-photo", clientMessageId: api.prepare.mock.calls[0]![3].clientMessageId, sequence: 2, senderUserId: "alice", hasImage: true };
  api.open.mockImplementation(async (_session, row) => row.id === sent.id
    ? { text: "", attachment: { kind: "photo", type: "image/png", name: "photo.png" } }
    : { text: `Message ${row.sequence}`, image: null });
  api.messages.mockResolvedValueOnce({ items: [sent], hasMore: false });
  const refresh = () => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } }));
  act(refresh);
  await waitFor(() => expect(screen.queryByText("Sending")).not.toBeInTheDocument());
  api.messages.mockImplementation(async (_session, page) => {
    const after = page.after ?? 2;
    return { items: Array.from({ length: Math.min(40, 310 - after) }, (_, i) => ({ ...message, id: `m${after + i + 1}`, sequence: after + i + 1 })), hasMore: after + 40 < 310 };
  });
  act(refresh);
  // Photo confirmation plus eight catch-up pages can exceed the default CI test budget.
  await screen.findByText("Message 310", {}, { timeout: 8_000 });
  expect(screen.getByRole("list").children).toHaveLength(300);
  expect(document.querySelector('[data-chat-message="confirmed-photo"]')).not.toBeInTheDocument();
  await act(async () => rejectPost(new ApiError("Timed out", 504)));
  expect(screen.queryByText("Not confirmed")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Retry message" })).not.toBeInTheDocument();
}, 15_000);

it("revokes a downloaded image even when unmount wins the state commit", async () => {
  const allocate = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:uncommitted");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  api.open.mockResolvedValue({ text: "", image: { type: "image/png", name: "photo.png" } });
  let download!: (value: Blob) => void;
  api.image.mockImplementationOnce(() => new Promise((resolve) => { download = resolve; }));
  const view = render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Loading image…");
  // The media observer can subscribe after the loading placeholder commits.
  await waitFor(() => {
    observe(true);
    expect(download).toBeDefined();
  });
  await act(async () => {
    download(new Blob(["fixture"]));
    await Promise.resolve(); await Promise.resolve();
    expect(allocate).toHaveBeenCalled();
    view.unmount();
  });
  expect(revoke).toHaveBeenCalledWith("blob:uncommitted");
});

it("keeps an uncertain retry unchanged across collapse and clears plaintext on access loss", async () => {
  const sealed = { clientMessageId: "same-message-uuid", ciphertext: "opaque" };
  api.prepare.mockResolvedValue(sealed);
  api.send.mockRejectedValueOnce(new ApiError("Timed out", 504)).mockResolvedValueOnce({ ...message, id: "sent", sequence: 2, senderUserId: "alice" });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "my draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText(/Delivery is unconfirmed/);
  fireEvent.click(screen.getByRole("button", { name: /Circle chat/ }));
  fireEvent.click(screen.getByRole("button", { name: /Circle chat/ }));
  fireEvent.click(screen.getByRole("button", { name: "Retry message" }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(api.prepare).toHaveBeenCalledTimes(1);
  expect(api.send.mock.calls[0]![1]).toBe(api.send.mock.calls[1]![1]);
  api.messages.mockRejectedValue(new ApiError("No longer available", 404, { detail: { code: "CIRCLE_CHAT_UNAVAILABLE" } }));
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByText("You no longer have access to this circle chat.");
  expect(screen.queryByText("Incoming private message")).not.toBeInTheDocument();
});

it("acknowledges only a visible conversation in the foreground", async () => {
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  observe(false);
  await act(async () => {});
  expect(api.read).not.toHaveBeenCalled();
  act(() => appInteractionCoordinator.handleLifecycle("background"));
  observe(true);
  await act(async () => {});
  expect(api.read).not.toHaveBeenCalled();
  act(() => appInteractionCoordinator.handleLifecycle("active"));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 1));
});

it("discards a reaction snapshot requested before the mutation acknowledgement", async () => {
  const baseline = { items: [message], hasMore: false, reactionUpdates: [{ id: message.id, reactions: [] }] };
  api.messages.mockResolvedValue(baseline);
  api.react.mockResolvedValue({ messageId: message.id, reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }] });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  let finishRead!: (value: unknown) => void;
  api.messages.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(finishRead).toBeTypeOf("function"), { timeout: 5_000 });
  fireEvent.contextMenu(screen.getByText("Incoming private message"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "React ❤️" })));
  expect(screen.getByRole("button", { name: "❤️, 1 reactions, you reacted" })).toBeVisible();
  let finishFreshRead!: (value: unknown) => void;
  api.messages.mockImplementationOnce(() => new Promise(resolve => { finishFreshRead = resolve; }));
  await act(async () => finishRead({ ...baseline, items: [] }));
  await waitFor(() => expect(finishFreshRead).toBeTypeOf("function"), { timeout: 5_000 });
  expect(screen.getByRole("button", { name: "❤️, 1 reactions, you reacted" })).toBeVisible();
  // A new read started after settlement remains authoritative, including removal on another device.
  await act(async () => finishFreshRead({ ...baseline, items: [] }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "❤️, 1 reactions, you reacted" })).not.toBeInTheDocument());
});

it("reconciles reactions on loaded messages and interleaves membership events", async () => {
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  api.messages.mockResolvedValueOnce({ items: [], hasMore: false,
    reactionUpdates: [{ id: "m1", reactions: [{ emoji: "❤️", count: 1, reactedByViewer: false }] }],
    events: [{ id: "joined-1", kind: "member_joined", subjectName: "Bob", actorName: "Alice", createdAt: "2026-10-02T10:00:30Z" }],
  });
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByText("Alice added Bob");
  await screen.findByRole("button", { name: /❤️, 1 reactions/ });
  const rows = screen.getByRole("log", { name: "Circle message history" }).querySelectorAll("li[data-chat-message], li[data-circle-membership-event]");
  expect([...rows].map((row) => row.getAttribute("data-chat-message") ?? row.getAttribute("data-circle-membership-event")))
    .toEqual(["m1", "joined-1"]);
});

it("shows one named activity line for each new group add and keeps old actions separate", async () => {
  const at = (second: number) => `2026-10-02T10:00:${String(second).padStart(2, "0")}Z`;
  api.messages.mockResolvedValue({ items: [], hasMore: false, events: [
    { id: "old-1", kind: "member_joined", subjectName: "Asha", actorName: "Jhumma", createdAt: at(1) },
    { id: "old-2", kind: "member_joined", subjectName: "Bina", actorName: "Jhumma", createdAt: at(2) },
    ...["Divya", "Ms Divya 2", "Roopman", "Smrithi", "Smritika"].map((subjectName, index) => ({
      id: `group-a-${index}`, kind: "member_joined", batchId: "group-a", subjectName,
      actorName: "Jhumma", createdAt: at(3 + index),
    })),
    { id: "group-b-1", kind: "member_joined", batchId: "group-b", subjectName: "Nina", actorName: "Jhumma", createdAt: at(8) },
    { id: "group-b-2", kind: "member_joined", batchId: "group-b", subjectName: "Omar", actorName: "Jhumma", createdAt: at(9) },
  ] });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Divya, Ms Divya 2, Roopman, Smrithi and Smritika were added");
  expect(screen.getByText("Jhumma added Asha")).toBeInTheDocument();
  expect(screen.getByText("Jhumma added Bina")).toBeInTheDocument();
  expect(screen.getByText("Nina and Omar were added")).toBeInTheDocument();
  expect(screen.queryByText("Jhumma added Divya")).not.toBeInTheDocument();
  expect(screen.getByRole("log", { name: "Circle message history" }).querySelectorAll("li[data-circle-membership-event]")).toHaveLength(4);
});

it("does not restore unread from a state response started before a successful read", async () => {
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  let settle!: (value: unknown) => void;
  api.state.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await waitFor(() => expect(settle).toBeDefined());
  observe(true);
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 1));
  await act(async () => settle({ unreadCount: 1, latestSequence: 1, members: [], rosterVersion: "v", muted: false }));
  expect(screen.queryByLabelText("1 unread messages")).not.toBeInTheDocument();
});

it("unlocks the unchanged draft after a definite validation rejection", async () => {
  api.prepare.mockResolvedValue({ clientMessageId: "rejected", ciphertext: "opaque" });
  api.send.mockRejectedValue(new ApiError("Invalid request", 422));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "editable draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Invalid request");
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toBeEnabled());
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("editable draft");
  expect(screen.queryByText(/Delivery is unconfirmed/)).not.toBeInTheDocument();
});

it("coalesces matching busy doorbells into an immediate trailing transcript and state refresh", async () => {
  api.open.mockImplementation(async (_session, item) => ({ text: `Message ${item.sequence}`, image: null }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Message 1");
  let settleMessages!: (value: unknown) => void;
  let settleState!: (value: unknown) => void;
  api.messages.mockImplementationOnce(() => new Promise((resolve) => { settleMessages = resolve; }))
    .mockResolvedValue({ items: [{ ...message, id: "m3", sequence: 3 }], hasMore: false });
  api.state.mockImplementationOnce(() => new Promise((resolve) => { settleState = resolve; }))
    .mockResolvedValue({ unreadCount: 3, latestSequence: 3, members: [], rosterVersion: "v", muted: false });
  const doorbell = () => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } }));
  act(doorbell);
  await waitFor(() => expect(settleMessages).toBeDefined());
  await waitFor(() => expect(settleState).toBeDefined());
  act(() => {
    for (let i = 0; i < 8; i++) doorbell();
    window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: "outsider", circleId: session.circleId } }));
  });
  await act(async () => {
    settleMessages({ items: [{ ...message, id: "m2", sequence: 2 }], hasMore: false });
    settleState({ unreadCount: 2, latestSequence: 2, members: [], rosterVersion: "v", muted: false });
  });
  await screen.findByText("Message 3", {}, { timeout: 1000 });
  await screen.findByLabelText("3 unread messages", {}, { timeout: 1000 });
  expect(api.messages).toHaveBeenCalledTimes(3);
  expect(api.state).toHaveBeenCalledTimes(3);
});

it("acknowledges a message arriving during an outstanding read without another focus event", async () => {
  let settle!: () => void;
  api.read.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
  api.open.mockImplementation(async (_session, item) => ({ text: `Message ${item.sequence}`, image: null }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Message 1");
  observe(true);
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 1));
  api.messages.mockResolvedValue({ items: [{ ...message, id: "m2", sequence: 2 }], hasMore: false });
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByText("Message 2");
  expect(api.read).toHaveBeenCalledTimes(1);
  await act(async () => settle());
  await waitFor(() => expect(api.read).toHaveBeenLastCalledWith(session, 2));
});

it("keeps a non-cancelable wait single-flight through rapid pause/resume and reconnects when it settles", async () => {
  let settle!: (value: unknown) => void;
  api.wait.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  act(() => {
    for (let i = 0; i < 5; i++) {
      appInteractionCoordinator.handleLifecycle("background");
      appInteractionCoordinator.handleLifecycle("active");
    }
  });
  expect(api.wait).toHaveBeenCalledTimes(1);
  await act(async () => settle({ latestSequence: 1, changed: false }));
  await waitFor(() => expect(api.wait).toHaveBeenCalledTimes(2), { timeout: 1000 });
});

it("continues reconnect catch-up beyond the first five pages without waiting for a fallback timer", async () => {
  // The five-second fallback must not supply any of the catch-up pages.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    api.open.mockImplementation(async (_session, item) => ({ text: `Message ${item.sequence}`, image: null }));
    render(<CircleChat session={session} circleName="Family" initialOpen />);
    await screen.findByText("Message 1");
    // Mount also queues a visibility refresh. Drain it before measuring the
    // explicit reconnect, regardless of full-suite scheduling.
    await waitFor(() => expect(api.messages).toHaveBeenCalledTimes(2));
    api.messages.mockClear();
    api.messages.mockImplementation(async (_session, page) => {
      const after = page.after ?? 0;
      return {
        items: Array.from({ length: Math.min(40, 206 - after) }, (_, i) => ({ ...message, id: `m${after + i + 1}`, sequence: after + i + 1 })),
        hasMore: after + 40 < 206,
      };
    });
    act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
    await screen.findByText("Message 206", {}, { timeout: 8_000 });
    expect(screen.getByRole("list").children).toHaveLength(206);
    expect(api.messages.mock.calls.map(([, page]) => page.after)).toEqual([1, 41, 81, 121, 161, 201]);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
}, 15_000);

it("uses a 15-second repair interval while long-poll and doorbells provide live updates", async () => {
  const intervals = vi.spyOn(window, "setInterval");
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  expect(intervals).toHaveBeenCalled();
  expect(intervals.mock.calls.map(([, delay]) => delay)).toContain(15_000);
  expect(intervals.mock.calls.map(([, delay]) => delay)).not.toContain(5_000);
});

it("retains a newer receipt when the committed send response arrives late", async () => {
  const own = { ...message, id: "own", sequence: 2, senderUserId: "alice", receipt: { recipientCount: 1, readCount: 0 } };
  let settle!: (value: unknown) => void;
  api.prepare.mockResolvedValue({ clientMessageId: "held" });
  api.send.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "hello" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(settle).toBeDefined());
  api.messages.mockResolvedValue({ items: [own], hasMore: false, receipts: [{ id: "own", recipientCount: 1, readCount: 1 }] });
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByLabelText("Seen by everyone");
  await act(async () => settle(own));
  expect(screen.getByLabelText("Seen by everyone")).toBeInTheDocument();
});

it("keeps a failed incoming read boundary after more than 300 later messages", async () => {
  api.open.mockImplementation(async (_session, item) => {
    if (item.sequence === 1) throw new Error("Missing key");
    return { text: `Message ${item.sequence}`, image: null };
  });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText(/could not be opened/i);
  observe(true);
  api.messages.mockImplementation(async (_session, page) => {
    const after = page.after ?? 0;
    return { items: Array.from({ length: Math.min(40, 326 - after) }, (_, i) => ({ ...message, id: `m${after + i + 1}`, sequence: after + i + 1 })), hasMore: after + 40 < 326 };
  });
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  // Nine pages and 326 rendered rows need the same shared-runner allowance as the catch-up test above.
  await screen.findByText("Message 326", {}, { timeout: 8_000 });
  observe(true);
  await act(async () => {});
  expect(screen.getByRole("list").children).toHaveLength(300);
  expect(api.read).not.toHaveBeenCalled();
}, 15_000);

it("blocks read acknowledgements while an owned sheet is open and resumes on close", async () => {
  const view = render(<CircleChat session={session} circleName="Family" initialOpen readingBlocked />);
  await screen.findByText("Incoming private message");
  observe(true);
  await act(async () => {});
  expect(api.read).not.toHaveBeenCalled();
  view.rerender(<CircleChat session={session} circleName="Family" initialOpen readingBlocked={false} />);
  await waitFor(() => expect(api.read).toHaveBeenCalledWith(session, 1));
});

it("shows authoritative receipts immediately when loading earlier messages", async () => {
  api.messages.mockImplementation(async (_session, page) => page.before
    ? { items: [{ ...message, id: "older-own", senderUserId: "alice" }], hasMore: false,
        receipts: [{ id: "older-own", recipientCount: 2, readCount: 2 }] }
    : { items: page.after ? [] : [{ ...message, sequence: 2 }], hasMore: !page.after });
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  await waitFor(() => expect(screen.getByRole("button", { name: "Load earlier messages" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  await screen.findByLabelText("Seen by everyone");
  expect(api.messages).toHaveBeenCalledWith(session, { before: 2 });
});

it("does not send an empty draft through the desktop Enter shortcut", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
  await act(async () => {});
  expect(api.prepare).not.toHaveBeenCalled();
});

it("refreshes Feed when a receipt doorbell also carries a newer message revision", async () => {
  const changed = vi.spyOn(feedEvents, "dispatchFeedStateChanged");
  const waits: ((value: unknown) => void)[] = [];
  api.wait.mockImplementation(() => new Promise((resolve) => { waits.push(resolve); }));
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  await act(async () => waits[0]!({ latestSequence: 1, changed: false }));
  await waitFor(() => expect(waits).toHaveLength(2));
  changed.mockClear();
  await act(async () => waits[1]!({ latestSequence: 1, changed: true, receiptsChanged: true }));
  await waitFor(() => expect(waits).toHaveLength(3));
  expect(changed).not.toHaveBeenCalled();
  await act(async () => waits[2]!({ latestSequence: 2, changed: true, receiptsChanged: true }));
  await waitFor(() => expect(changed).toHaveBeenCalledWith("arrived"));
});

it("blocks undecodable image bytes until removed, keeping the text draft available", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  render(<CircleChat session={session} circleName="Family" initialOpen />);
  await screen.findByText("Incoming private message");
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Photo caption" } });
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const brokenFile = new File([bytes], "broken.png", { type: "image/png" });
  Object.defineProperty(brokenFile, "arrayBuffer", { value: async () => bytes.buffer });
  fireEvent.change(screen.getByLabelText("Attach photo, video, or document", { selector: "input" }), { target: { files: [brokenFile] } });
  fireEvent.error(await screen.findByAltText("Image ready to send"));
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  expect(api.prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove attached image" }));
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Photo caption");
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
});

it("retires a mounted editor when the owner's Circle membership incarnation changes", async () => {
  api.state.mockResolvedValue({ unreadCount: 1, latestSequence: 1, members: [], rosterVersion: "v1", muted: false, membershipJoinedAt: "2026-10-02T10:00:00Z" });
  render(<CircleChat session={session} circleName="Friends" initialOpen />);
  const editor = await screen.findByRole("textbox", { name: "Message", exact: true });
  fireEvent.change(editor, { target: { value: "from the previous membership" } });
  api.state.mockResolvedValue({ unreadCount: 0, latestSequence: 1, members: [], rosterVersion: "v2", muted: false, membershipJoinedAt: "2026-10-03T10:00:00Z" });
  act(() => window.dispatchEvent(new Event("online")));
  await waitFor(() => expect(screen.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(""));
});

it("keeps empty chat free of starter action pills and shows Back to circles on revocation", async () => {
  api.messages.mockResolvedValueOnce({
    items: [],
    hasMore: false,
    events: [{ id: "created-1", kind: "member_joined", subjectName: "Bob", actorName: "Alice", createdAt: "2026-10-02T10:00:00Z" }],
  });
  const onBackToCircles = vi.fn();
  render(
    <AgentDockProvider>
      <AgentDockVoiceBoundary><AgentBarSurface><span>Talk to One</span></AgentBarSurface></AgentDockVoiceBoundary>
      <CircleChat
        session={session}
        circleName="Weekend friends"
        initialOpen
        chatLane
        onBackToCircles={onBackToCircles}
      />
    </AgentDockProvider>,
  );
  await screen.findByText("Alice added Bob");
  expect(screen.queryByRole("button", { name: "Write a message" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Share photo" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Share document" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Circle details" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Circle details" })).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Message", exact: true })).toBeInTheDocument();

  api.messages.mockRejectedValueOnce(new ApiError("Removed", 403));
  act(() => window.dispatchEvent(new CustomEvent("hushh:circle-chat-changed", { detail: { userId: session.userId, circleId: session.circleId } })));
  await screen.findByText("You no longer have access to this circle chat.");
  fireEvent.click(screen.getByRole("button", { name: "Back to circles" }));
  expect(onBackToCircles).toHaveBeenCalledOnce();
});

it.each([
  {
    label: "document",
    testId: "circle-attachment-document",
    fileName: "report.pdf",
    mimeType: "application/pdf",
    bytes: new TextEncoder().encode("%PDF-1.4\nfixture"),
  },
  {
    label: "video",
    testId: "circle-attachment-video",
    fileName: "clip.mp4",
    mimeType: "video/mp4",
    bytes: new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
  },
])(
  "clears pending composer lock when background reconciliation confirms an uncertain captionless $label send",
  async ({ label, testId, fileName, mimeType, bytes }) => {
    api.prepare.mockImplementation(async (_session, _text, _file, preview) => ({
      clientMessageId: preview.clientMessageId,
      ciphertext: "sealed",
    }));
    let rejectPost!: (error: unknown) => void;
    api.send.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPost = reject;
        }),
    );

    render(<CircleChat session={session} circleName="Family" initialOpen />);
    await screen.findByText("Incoming private message");

    const file = new File([bytes], fileName, { type: mimeType });
    Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
    const input = screen.getByTestId(testId);
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByText(fileName);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(rejectPost).toBeDefined());
    const clientMessageId = api.prepare.mock.calls[0]![3].clientMessageId as string;
    expect(screen.getByRole("log")).toHaveTextContent(fileName);
    expect(screen.getByText("Sending")).toBeInTheDocument();

    await act(async () => rejectPost(new ApiError("Timed out", 504)));
    await screen.findByText("Not confirmed");
    expect(screen.getByRole("button", { name: "Retry message" })).toBeInTheDocument();
    expect(screen.getByText(/Delivery is unconfirmed/)).toBeInTheDocument();

    const committed = {
      ...message,
      id: `confirmed-${label}`,
      clientMessageId,
      sequence: 2,
      senderUserId: "alice",
    };
    api.open.mockResolvedValueOnce({
      text: "",
      attachment: { kind: label, type: mimeType, name: fileName },
    });
    api.messages.mockResolvedValueOnce({ items: [committed], hasMore: false });
    act(() => {
      window.dispatchEvent(
        new CustomEvent("hushh:circle-chat-changed", {
          detail: { userId: session.userId, circleId: session.circleId },
        }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByText("Not confirmed")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry message" })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).not.toHaveAttribute("readonly");
    expect(
      screen.getByRole("button", { name: "Add attachment" }),
    ).toBeEnabled();
  },
);

it("scopes attachment replacement notices inside the composer without private filenames across normal, invalid, superseded, and delayed-hidden replacements", async () => {
  const { morphyToast } = await import("@hushh/morphy/ui/morphy");
  const toastInfoSpy = vi.spyOn(morphyToast, "info");
  const bytes = new TextEncoder().encode("private content");
  const first = new File([bytes], "secret-tax-return.txt", { type: "text/plain" });
  Object.defineProperty(first, "arrayBuffer", { value: async () => bytes.buffer });
  const second = new File([bytes], "secret-medical-record.txt", { type: "text/plain" });
  Object.defineProperty(second, "arrayBuffer", { value: async () => bytes.buffer });

  const view = render(<CircleChat session={session} circleName="Family" initialOpen active />);
  await screen.findByText("Incoming private message");
  const input = screen.getByTestId("circle-attachment-document");

  // 1. Initial attachment produces no replacement notice
  fireEvent.change(input, { target: { files: [first] } });
  await screen.findByText("secret-tax-return.txt");
  expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();

  // 2. Invalid replacement keeps original staged and emits no replacement notice
  const invalidPdf = new File([bytes], "secret-corrupt.pdf", { type: "application/pdf" });
  Object.defineProperty(invalidPdf, "arrayBuffer", { value: async () => bytes.buffer });
  fireEvent.change(input, { target: { files: [invalidPdf] } });
  await screen.findByRole("alert");
  expect(screen.getByText("secret-tax-return.txt")).toBeVisible();
  expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();

  // 3. Normal replacement shows composer-scoped notice with zero private filenames and zero global toast
  fireEvent.change(input, { target: { files: [second] } });
  await screen.findByText("secret-medical-record.txt");
  const notice = await screen.findByText("Replaced previous attachment. Only one attachment can be sent per message.");
  expect(notice.closest("[data-circle-chat-composer]")).not.toBeNull();
  expect(notice.textContent).not.toContain("secret-tax-return");
  expect(notice.textContent).not.toContain("secret-medical-record");
  expect(toastInfoSpy).not.toHaveBeenCalled();

  // 4. Superseded replacement: slow file B superseded by fast file C before B resolves
  let finishSuperseded!: () => void;
  const superseded = new File([bytes], "secret-superseded.txt", { type: "text/plain" });
  Object.defineProperty(superseded, "arrayBuffer", {
    value: () => new Promise<ArrayBuffer>((resolve) => { finishSuperseded = () => resolve(bytes.buffer); }),
  });
  const newest = new File([bytes], "secret-newest.txt", { type: "text/plain" });
  Object.defineProperty(newest, "arrayBuffer", { value: async () => bytes.buffer });
  fireEvent.change(input, { target: { files: [superseded] } });
  fireEvent.change(input, { target: { files: [newest] } });
  await screen.findByText("secret-newest.txt");
  await act(async () => finishSuperseded());
  expect(screen.getByText("secret-newest.txt")).toBeVisible();
  expect(screen.queryByText("secret-superseded.txt")).not.toBeInTheDocument();
  expect(screen.getByText("Replaced previous attachment. Only one attachment can be sent per message.")).toBeVisible();

  // 5. Delayed-hidden replacement: owner collapses/hides thread before pending file resolves
  let finishHidden!: () => void;
  const delayed = new File([bytes], "secret-hidden-leak.txt", { type: "text/plain" });
  Object.defineProperty(delayed, "arrayBuffer", {
    value: () => new Promise<ArrayBuffer>((resolve) => { finishHidden = () => resolve(bytes.buffer); }),
  });
  fireEvent.change(input, { target: { files: [delayed] } });
  view.rerender(<CircleChat session={session} circleName="Family" initialOpen active={false} />);
  await act(async () => finishHidden());
  expect(toastInfoSpy).not.toHaveBeenCalled();
  expect(screen.queryByText(/Replaced previous attachment/)).not.toBeInTheDocument();
});
