import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MessageSafetyService } from "@/lib/services/message-safety-service";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { vi, test, expect, beforeEach, onTestFinished } from "vitest";
import { CircleChatMessage, type OpenChatMessage } from "../circle-chat-message";
import { ChatSharedFile } from "../circle-chat-media";
import { CircleMembershipEventPill } from "../circle-chat-system-event";

const api = vi.hoisted(() => ({ react: vi.fn(), image: vi.fn(), copy: vi.fn(), copied: vi.fn(), copyFailed: vi.fn() }));
vi.mock("@/lib/services/circle-chat-service", () => ({ CircleChatService: api }));
vi.mock("@/lib/utils/clipboard", () => ({ copyToClipboard: api.copy }));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { success: api.copied, error: api.copyFailed } }));

const session = { circleId: "circle-1", userId: "alice", vaultOwnerToken: "token", vaultKey: "key" };
const message: OpenChatMessage = {
  id: "message-1", sequence: 1, clientMessageId: "client-1", senderUserId: "bob", senderName: "Bob",
  createdAt: "2026-10-10T08:00:00Z", ciphertext: "cipher", iv: "iv", hasImage: false,
  envelope: {} as OpenChatMessage["envelope"], content: { text: "Hello" }, failed: false, reactions: [],
};
beforeEach(() => { api.react.mockReset(); api.image.mockReset(); api.copy.mockReset().mockResolvedValue(true); api.copied.mockReset(); api.copyFailed.mockReset(); window.localStorage.clear(); });

test.each(["report", "block"] as const)("submits a received Circle message %s with the current vault session", async action => {
  publishValidatedAuthSessionOwner(session.userId);
  const submit = vi.spyOn(MessageSafetyService, "submit").mockResolvedValue(undefined);
  onTestFinished(() => { submit.mockRestore(); publishValidatedAuthSessionOwner(null); });
  const props = { message, session, messagesLane: action === "report", visible: true, layoutBlocked: false,
    scrollRoot: { current: null }, onMediaError: vi.fn(), onViewerChange: vi.fn(), onAction: vi.fn() };
  render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  fireEvent.click(screen.getByRole("menuitem", { name: action === "report" ? "Report message" : "Block user" }));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: action === "report" ? "Submit report" : "Block" }));
  await waitFor(() => expect(submit).toHaveBeenCalledWith({
    kind: "circle", threadId: session.circleId, messageId: message.id, action, token: session.vaultOwnerToken,
    ...(action === "report" ? { reason: "spam" } : {}),
  }));
});

test("Circle message info shows live aggregate receipts and retires on session or visibility changes", async () => {
  const props = { message: { ...message, senderUserId: "alice", receipt: { recipientCount: 3, readCount: 1 } }, session,
    messagesLane: true, visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: () => {}, onViewerChange: () => {}, onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  expect(screen.queryByRole("menuitem", { name: "Report message" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Block user" })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Message info" }));
  expect(screen.getByRole("dialog", { name: "Message info" })).toHaveTextContent("1 of 3");
  expect(props.onAction).not.toHaveBeenCalled();
  const focus = vi.spyOn(screen.getByRole("button", { name: "Message options", hidden: true }), "focus");
  view.rerender(<CircleChatMessage {...props} message={{ ...props.message, receipt: { recipientCount: 3, readCount: 3 } }} />);
  expect(screen.getByRole("dialog", { name: "Message info" })).toHaveTextContent("3 of 3");
  view.rerender(<CircleChatMessage {...props} session={{ ...session, userId: "other-owner" }} />);
  expect(screen.queryByRole("dialog", { name: "Message info" })).toBeNull();
  await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
  expect(focus).not.toHaveBeenCalled();
  view.rerender(<CircleChatMessage {...props} />);
  expect(screen.queryByRole("dialog", { name: "Message info" })).toBeNull();
  fireEvent.contextMenu(screen.getByText("Hello"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Message info" }));
  view.rerender(<CircleChatMessage {...props} visible={false} />);
  expect(screen.queryByRole("dialog", { name: "Message info" })).toBeNull();
});

test("message info is exclusive to Messages and does not expose incoming Circle receipts", () => {
  const props = { message: { ...message, receipt: { recipientCount: 3, readCount: 2 } }, session,
    visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: () => {}, onViewerChange: () => {}, onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  expect(screen.queryByRole("menuitem", { name: "Message info" })).toBeNull();
  view.rerender(<CircleChatMessage {...props} messagesLane />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  fireEvent.click(screen.getByRole("menuitem", { name: "Message info" }));
  expect(screen.getByRole("dialog", { name: "Message info" })).not.toHaveTextContent("Read");
});

test("retains a pending third reaction while refreshing other emoji counts", async () => {
  let finish!: (value: unknown) => void;
  api.react.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const baseline = [{ emoji: "❤️", count: 2, reactedByViewer: false }, { emoji: "😂", count: 1, reactedByViewer: false }];
  const props = { message: { ...message, reactions: baseline }, session, visible: true, layoutBlocked: false,
    scrollRoot: { current: null }, onMediaError: vi.fn(), onViewerChange: vi.fn(), onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "React 👍" })));
  expect(screen.getByRole("button", { name: "👍, 1 reactions, you reacted" })).toBeVisible();
  view.rerender(<CircleChatMessage {...props} message={{ ...props.message,
    reactions: [{ ...baseline[0]!, count: 5 }, baseline[1]!] }} />);
  expect(screen.getByRole("button", { name: "👍, 1 reactions, you reacted" })).toBeVisible();
  expect(screen.getByRole("button", { name: "❤️, 5 reactions" })).toBeVisible();
  await act(async () => finish({ messageId: message.id, reactions: [...baseline, { emoji: "👍", count: 1, reactedByViewer: true }] }));
  expect(screen.getByRole("button", { name: "❤️, 5 reactions" })).toBeVisible();
  expect(screen.getByRole("button", { name: "👍, 1 reactions, you reacted" })).toBeVisible();
});

test("rolls a failed removal back to the latest refreshed count", async () => {
  let reject!: (error: Error) => void;
  api.react.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const props = { message: { ...message, reactions: [{ emoji: "❤️", count: 4, reactedByViewer: true }] }, session,
    visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: vi.fn(), onViewerChange: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "❤️, 4 reactions, you reacted" })));
  view.rerender(<CircleChatMessage {...props} message={{ ...props.message,
    reactions: [{ emoji: "❤️", count: 7, reactedByViewer: true }] }} />);
  expect(screen.getByRole("button", { name: "❤️, 6 reactions" })).toBeVisible();
  await act(async () => reject(new Error("Reaction failed")));
  expect(screen.getByRole("button", { name: "❤️, 7 reactions, you reacted" })).toBeVisible();
});

test.each(["success", "failure"])("preserves a newer server echo after delayed reaction %s", async outcome => {
  let finish!: () => void;
  api.react.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = () => outcome === "success"
    ? resolve({ messageId: message.id, reactions: [{ emoji: "❤️", count: 3, reactedByViewer: true }] })
    : reject(new Error("Late failure")); }));
  const settled = vi.fn();
  const props = { message, session, visible: true, layoutBlocked: false, scrollRoot: { current: null },
    onMediaError: vi.fn(), onViewerChange: vi.fn(), onReactionSettled: settled, onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "React ❤️" })));
  view.rerender(<CircleChatMessage {...props} message={{ ...message,
    reactions: [{ emoji: "❤️", count: 9, reactedByViewer: true }] }} />);
  await act(async () => finish());
  expect(screen.getByRole("button", { name: "❤️, 9 reactions, you reacted" })).toBeVisible();
  expect(settled).toHaveBeenCalledExactlyOnceWith(message.id, undefined);
});

test.each(["delete", "session", "unmount"])("ignores a reaction completion after %s", async change => {
  let reject!: (error: Error) => void;
  api.react.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  const settled = vi.fn();
  const props = { message, session, visible: true, layoutBlocked: false, scrollRoot: { current: null },
    onMediaError: vi.fn(), onViewerChange: vi.fn(), onReactionSettled: settled, onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.contextMenu(screen.getByText("Hello"));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "React ❤️" })));
  if (change === "delete") view.rerender(<CircleChatMessage {...props} message={{ ...message, deletedForEveryoneAt: "2026-12-11T12:00:00Z" }} />);
  else if (change === "session") view.rerender(<CircleChatMessage {...props} session={{ ...session, userId: "carol" }} />);
  else view.unmount();
  await act(async () => reject(new Error("Late failure")));
  expect(screen.queryByRole("button", { name: "❤️, 1 reactions, you reacted" })).not.toBeInTheDocument();
  expect(screen.queryByText(/Reaction could not be saved/)).not.toBeInTheDocument();
  expect(settled).not.toHaveBeenCalled();
});

test("hides contact-only Circle sender, reply and membership labels without changing identity targets", () => {
  const target = { ...message, id: "original", senderName: "member@example.test", content: { text: "Quoted body" } };
  const onJump = vi.fn();
  const view = render(<>
    <CircleChatMessage message={{ ...message, senderName: "98******10", replyToMessageId: target.id }}
      replyTarget={target} onJump={onJump} session={session} visible layoutBlocked={false}
      scrollRoot={{ current: null }} onMediaError={() => {}} onViewerChange={() => {}} />
    <CircleMembershipEventPill events={[{ id: "event-1", kind: "member_joined", subjectName: "member@example.test", actorName: "98******10", createdAt: message.createdAt }]} />
  </>);
  expect(view.container).not.toHaveTextContent("member@example.test");
  expect(view.container).not.toHaveTextContent("98******10");
  expect(screen.getByText("Hello")).toBeTruthy();
  // Distinct raw identities must not collapse into a self-join after redaction.
  expect(screen.getByText("Hussh member added Hussh member")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View original message from Hussh member" }));
  expect(onJump).toHaveBeenCalledExactlyOnceWith(target);
});

test("touch actions wait for a stationary hold, cancel on scroll, and retain quick reactions", async () => {
  const savedReaction = { messageId: message.id, reactions: [{ emoji: "❤️", count: 1, reactedByViewer: true }] };
  let finishReaction!: (value: typeof savedReaction) => void;
  api.react.mockImplementationOnce(() => new Promise(resolve => { finishReaction = resolve; }));
  const props = { message, session, messagesLane: true, visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: () => {}, onViewerChange: () => {}, onAction: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  const bubble = screen.getByText("Hello");
  const pointer = (type: string, x = 20) => fireEvent(bubble, Object.assign(new Event(type, { bubbles: true }), { pointerType: "touch", button: 0, clientX: x, clientY: 20 }));
  vi.useFakeTimers();
  try {
    pointer("pointerdown"); pointer("pointerup");
    act(() => vi.advanceTimersByTime(1_100));
    expect(screen.queryByRole("menu")).toBeNull();
    pointer("pointerdown"); pointer("pointermove", 40);
    act(() => vi.advanceTimersByTime(1_100));
    expect(screen.queryByRole("menu")).toBeNull();
    pointer("pointerdown"); pointer("pointercancel");
    act(() => vi.advanceTimersByTime(1_100));
    expect(screen.queryByRole("menu")).toBeNull();
    pointer("pointerdown");
    act(() => vi.advanceTimersByTime(499));
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("menu")).toBeTruthy();
    pointer("pointerup");
  } finally { vi.useRealTimers(); }
  const copyAction = screen.getByRole("menuitem", { name: "Copy text" });
  expect(copyAction.querySelector("svg")).not.toBeNull();
  fireEvent.click(copyAction, { detail: 1 });
  expect(api.copy).not.toHaveBeenCalled();
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Copy text" }), { pointerType: "touch", button: 0 });
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Copy text" }), { detail: 1 }));
  expect(api.copy).toHaveBeenCalledWith("Hello", expect.any(Function));
  expect(api.copied).toHaveBeenCalledWith("Copied.");
  const copyIsCurrent = api.copy.mock.calls[0][1] as () => boolean;
  expect(copyIsCurrent()).toBe(true);
  fireEvent.contextMenu(bubble);
  const quickReactions = screen.getByRole("group", { name: "Quick reactions" });
  expect(within(quickReactions).getAllByRole("menuitem", { name: /^React / })).toHaveLength(5);
  const moreReactions = within(quickReactions).getByRole("menuitem", { name: "More reactions…" });
  expect(moreReactions.textContent).toBe("");
  expect(screen.queryByText("More reactions…")).toBeNull();
  fireEvent.click(moreReactions);
  expect(await screen.findByRole("dialog", { name: "Emoji picker" })).toHaveFocus();
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Emoji picker" }), { key: "Escape" });
  fireEvent.contextMenu(bubble);
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "React ❤️" })));
  expect(api.react).toHaveBeenCalledWith(session, message, "❤️", true);
  fireEvent.contextMenu(bubble);
  const busyMore = screen.getByRole("menuitem", { name: "More reactions…" });
  expect(busyMore).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(busyMore);
  expect(screen.queryByRole("dialog", { name: "Emoji picker" })).toBeNull();
  await act(async () => finishReaction(savedReaction));
  expect(screen.getByRole("button", { name: "❤️, 1 reactions, you reacted" })).toBeTruthy();
  // Retained panes must discard pending holds before they can open a portal.
  pointer("pointerdown");
  view.rerender(<CircleChatMessage {...props} visible={false} />);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(copyIsCurrent()).toBe(false);
});

test("deleting or revoking a file while it downloads cancels it and discards late bytes", async () => {
  let finish!: (blob: Blob) => void;
  api.image.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const allocate = vi.spyOn(URL, "createObjectURL");
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const error = vi.fn();
  const view = render(<ChatSharedFile session={session} message={message} visible type="application/pdf" name="private.pdf" onError={error} />);
  const button = screen.getByRole("button", { name: "Download document" });
  fireEvent.click(button); fireEvent.click(button);
  expect(api.image).toHaveBeenCalledTimes(1);
  const signal = api.image.mock.calls[0]![3] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => finish(new Blob(["private bytes"])));
  expect(allocate).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  allocate.mockRestore(); download.mockRestore();
});

test("switching away from a retained circle pauses its video and releases its bytes", async () => {
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const allocate = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-video");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  api.image.mockResolvedValue(new Blob(["video bytes"]));
  const videoMessage: OpenChatMessage = { ...message, content: { text: "", attachment: { kind: "video", type: "video/mp4", name: "clip.mp4" } } };
  const props = { message: videoMessage, session, visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: vi.fn(), onViewerChange: vi.fn() };
  const view = render(<CircleChatMessage {...props} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open video" })));
  expect(view.container.querySelector("video")).toBeInTheDocument();
  view.rerender(<CircleChatMessage {...props} visible={false} />);
  expect(view.container.querySelector("video")).not.toBeInTheDocument();
  expect(pause).toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledWith("blob:private-video");
  pause.mockRestore(); allocate.mockRestore(); revoke.mockRestore();
});

test("Circle smiley opens the reaction picker, saves immediately, toggles a pill, and closes outside", async () => {
  let resolve!: (value: { messageId: string; reactions: NonNullable<OpenChatMessage["reactions"]> }) => void;
  api.react.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  render(<CircleChatMessage message={message} session={session} visible layoutBlocked={false}
    scrollRoot={{ current: null }} onMediaError={() => {}} onViewerChange={() => {}} />);
  const trigger = screen.getByRole("button", { name: "React to message" });
  expect(trigger.textContent).toBe("☺");
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog", { name: "Emoji picker" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Emoji picker" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "React to message" }));
  fireEvent.change(screen.getByPlaceholderText("Search emoji"), { target: { value: "❤️" } });
  fireEvent.click(screen.getByRole("button", { name: "Use ❤️", exact: true }));
  expect(screen.getByRole("button", { name: "❤️, 1 reactions, you reacted" })).toBeTruthy();
  expect(api.react).toHaveBeenCalledWith(session, message, "❤️", true);
  expect(trigger.hasAttribute("disabled")).toBe(true);
  fireEvent.click(trigger);
  expect(api.react).toHaveBeenCalledTimes(1);
  await act(async () => resolve({ messageId: message.id, reactions: [{ emoji: "❤️", count: 2, reactedByViewer: true }] }));
  expect(screen.getByRole("button", { name: "❤️, 2 reactions, you reacted" })).toBeTruthy();
  api.react.mockResolvedValueOnce({ messageId: message.id, reactions: [{ emoji: "❤️", count: 1, reactedByViewer: false }] });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "❤️, 2 reactions, you reacted" })));
  expect(api.react).toHaveBeenLastCalledWith(session, message, "❤️", false);
});

test.each(["💛", "👍🏽", "👩🏽‍💻", "🇮🇳", "1️⃣"])("saves %s from the full picker and restores the previous badge on failure", async (emoji) => {
  api.react.mockResolvedValueOnce({ messageId: message.id, reactions: [{ emoji, count: 1, reactedByViewer: true }] });
  render(<CircleChatMessage message={message} session={session} visible layoutBlocked={false}
    scrollRoot={{ current: null }} onMediaError={() => {}} onViewerChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "React to message" }));
  fireEvent.change(screen.getByPlaceholderText("Search emoji"), { target: { value: emoji } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: `Use ${emoji}`, exact: true })));
  expect(api.react).toHaveBeenCalledWith(session, message, emoji, true);
  expect(screen.queryByRole("dialog", { name: "Emoji picker" })).toBeNull();
  const name = `${emoji}, 1 reactions, you reacted`;
  expect(screen.getByRole("button", { name })).toBeTruthy();
  api.react.mockRejectedValueOnce(new Error("offline"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name })));
  expect(screen.getByRole("button", { name })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Reaction could not be saved");
});

test("hiding the retained thread closes its portalled picker and blocks reactions", () => {
  const props = { message, session, visible: true, layoutBlocked: false, scrollRoot: { current: null }, onMediaError: () => {}, onViewerChange: () => {} };
  const view = render(<CircleChatMessage {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "React to message" }));
  expect(screen.getByRole("dialog", { name: "Emoji picker" })).toBeTruthy();
  view.rerender(<CircleChatMessage {...props} visible={false} />);
  expect(screen.queryByRole("dialog", { name: "Emoji picker" })).toBeNull();
  expect(screen.getByRole("button", { name: "React to message" }).hasAttribute("disabled")).toBe(true);
  expect(api.react).not.toHaveBeenCalled();
});
