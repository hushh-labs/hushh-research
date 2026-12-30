import { Activity } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as editor from "@/components/a2ui/a2ui-progressive-editor-sheet";
import * as preview from "@/components/files/files-media-preview-sheet";
import * as attachments from "@/lib/agent/chat-attachments";
import { applyA2uiMessage } from "@/lib/a2ui/surface-store";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { dismissTopmostOverlay, unwindBackLayer } from "@/lib/navigation/back-layers";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { AgentBubble } from "../agent-bubble";
import * as muse from "../muse-reply-blocks";

const question = { id: "q", role: "user", text: "Draft a note", status: "done", timestamp: "10:00 AM" } as const;
const answer = { id: "a", role: "assistant", text: "Here is the draft.", status: "done", timestamp: "10:00 AM" } as const;

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
afterEach(() => {
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps untouched rows free of editor, preview and long-press mounts across Activity return", () => {
  const edit = vi.spyOn(editor, "A2uiProgressiveEditorSheet");
  const media = vi.spyOn(preview, "FilesMediaPreviewSheet");
  const actions = vi.spyOn(muse, "MessageLongPressSheet");
  const chat = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <AgentBubble message={question} />
      <AgentBubble message={answer} />
    </Activity>
  );
  const { rerender } = render(chat("visible"));
  const original = screen.getByText(question.text);
  rerender(chat("hidden"));
  rerender(chat("visible"));
  expect(screen.getByText(question.text)).toBe(original);
  expect(edit).not.toHaveBeenCalled();
  expect(media).not.toHaveBeenCalled();
  expect(actions).not.toHaveBeenCalled();
});

it("opens on the first hold, handles Escape and replies on the next hold", () => {
  const reply = vi.fn();
  render(<AgentBubble message={question} conversationId="thread" onReplyMessage={reply} />);
  const text = screen.getByText(question.text);
  vi.useFakeTimers();
  const hold = () => {
    fireEvent.pointerDown(text, { pointerType: "touch" });
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.pointerUp(text);
    return screen.getByRole("dialog", { name: "Message actions" });
  };
  expect(hold()).toBeVisible();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(within(hold()).getByRole("button", { name: "Reply" }));
  expect(reply).toHaveBeenCalledWith({ messageId: "q", role: "user", text: question.text, conversationId: "thread" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

function openMessageActions(reduced = false) {
  const media = window.matchMedia("all");
  vi.stubGlobal("matchMedia", (query: string) => ({
    ...media, media: query, matches: !query.includes("reduced-motion") || reduced,
  }));
  // Exercise the real compositor driver, advancing only its host animations.
  const animations: Array<{ onfinish?: () => void; currentTime: number; cancel: () => void }> = [];
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value() {
      const animation = { currentTime: 48, cancel: vi.fn() };
      animations.push(animation);
      return animation;
    },
  });
  const finish = () => act(() => {
    for (const animation of animations.splice(0)) animation.onfinish?.();
  });
  const chat = (mode: "visible" | "hidden") => (
    <Activity mode={mode}><AgentBubble message={question} /><button>Next action</button></Activity>
  );
  const view = render(chat("visible"));
  const trigger = screen.getByText(question.text).closest<HTMLElement>("[tabindex]")!;
  fireEvent.contextMenu(trigger);
  finish();
  const layer = screen.getByTestId("one-message-long-press-sheet");
  expect(within(layer).getByRole("dialog")).toHaveFocus();
  return { ...view, layer, trigger, finish, chat };
}

it("keeps the last text in a non-interactive exit until focus returns to the message", () => {
  const { layer, trigger, finish } = openMessageActions();
  fireEvent.click(layer);
  expect(layer).toHaveAttribute("inert");
  expect(layer).toHaveAttribute("aria-hidden", "true");
  expect(layer.style.pointerEvents).toBe("none");
  expect(within(layer).getByText(question.text)).toBeInTheDocument();
  expect(Number(layer.style.opacity)).toBeLessThan(1);
  finish();
  expect(layer).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it("reopens during exit and leaves focus alone if the reader taps through the next dismissal", () => {
  const { layer, trigger, finish } = openMessageActions();
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.contextMenu(trigger);
  finish();
  expect(screen.getByRole("dialog")).toHaveFocus();
  expect(layer).not.toHaveAttribute("inert");
  fireEvent.click(layer);
  const next = screen.getByRole("button", { name: "Next action" });
  next.focus();
  finish();
  expect(next).toHaveFocus();
  expect(layer).not.toBeInTheDocument();
});

it("discards an exit interrupted by hiding the retained chat without reclaiming focus", () => {
  const { layer, trigger, finish, chat, rerender } = openMessageActions();
  fireEvent.click(layer);
  rerender(chat("hidden"));
  rerender(chat("visible"));
  finish();
  expect(layer).not.toBeInTheDocument();
  expect(trigger).not.toHaveFocus();
  fireEvent.contextMenu(trigger);
  expect(screen.getByRole("dialog")).toHaveFocus();
});

it("closes immediately under reduced motion", () => {
  const { layer, trigger } = openMessageActions(true);
  fireEvent.click(layer);
  expect(layer).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it.each(["lock", "sign out", "switch owner", "unmount"])("discards an exiting message on %s", change => {
  publishValidatedAuthSessionOwner("fixture-owner");
  const { layer, trigger, unmount, finish } = openMessageActions();
  try {
    act(() => { advanceVaultSessionEpoch({ renewal: true }); });
    fireEvent.click(layer);
    expect(layer).toHaveAttribute("inert");
    act(() => {
      if (change === "lock") advanceVaultSessionEpoch();
      else if (change === "unmount") unmount();
      else publishValidatedAuthSessionOwner(change === "sign out" ? null : "next-owner");
    });
    expect(layer).not.toBeInTheDocument();
    finish();
    expect(trigger).not.toHaveFocus();
  } finally {
    unmount();
    publishValidatedAuthSessionOwner(null);
  }
});

it("opens the draft and deliverable on first tap and passes cleared payloads on dismissal before reopening", async () => {
  const fileId = "a".repeat(32);
  const read = vi.spyOn(attachments, "fetchChatAttachmentBytes").mockResolvedValue({
    bytes: new TextEncoder().encode("Draft text"), mimeType: "text/plain",
  });
  const edit = vi.spyOn(editor, "A2uiProgressiveEditorSheet");
  const media = vi.spyOn(preview, "FilesMediaPreviewSheet");
  const surfaces = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      surfaceId: "draft", catalogId: "hussh.ai:morphy-one/v1",
      components: [
        { id: "root", component: "SurfaceCard", title: "Draft", children: ["actions"] },
        { id: "actions", component: "ActionRow", align: "end", actions: [
          { label: "Edit draft", intent: "mail.open_draft:draft", variant: "primary", density: "default" },
          { label: "Preview file", intent: "deliverable.preview:" + fileId, variant: "primary", density: "default" },
        ] },
      ],
      dataModel: { fileName: "note.txt", subject: "Original subject" },
    },
  });
  render(<AgentBubble message={answer} nativeSurfaces={surfaces} />);
  expect(read).not.toHaveBeenCalled();
  for (let attempt = 1; attempt <= 2; attempt++) {
    fireEvent.click(screen.getByRole("button", { name: "Edit draft" }));
    const subject = await screen.findByDisplayValue("Original subject");
    fireEvent.change(subject, { target: { value: "Unsaved" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(edit.mock.calls.at(-1)?.[0].request).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Preview file" }));
    const close = await screen.findByRole("button", { name: "Close preview" });
    expect(read).toHaveBeenCalledTimes(attempt);
    expect(read).toHaveBeenCalledWith({ fileId });
    fireEvent.click(close);
    expect(media.mock.calls.at(-1)?.[0].target).toBeNull();
  }
});

it.each([
  ["the empty space beside the menu", (layer: HTMLElement) => fireEvent.click(within(layer).getByRole("dialog"))],
  ["the message shown above it", (layer: HTMLElement) => fireEvent.click(within(layer).getByText(question.text))],
  ["a second right click outside", (layer: HTMLElement) => fireEvent.contextMenu(layer)],
  ["the wheel", (layer: HTMLElement) => fireEvent.wheel(layer)],
  ["a drag outside", (layer: HTMLElement) => {
    fireEvent.touchStart(layer, { touches: [{ clientX: 20, clientY: 300 }] });
    fireEvent.touchMove(layer, { touches: [{ clientX: 20, clientY: 340 }] });
  }],
  ["back", () => { act(() => { expect(unwindBackLayer(window.location.pathname)).toBe(true); }); }],
  ["Android back", () => { act(() => { expect(dismissTopmostOverlay()).toBe(true); }); }],
])("closes the message menu on %s", (_name, dismiss) => {
  const pressed = vi.fn();
  const { layer } = openMessageActions(true);
  document.body.addEventListener("click", pressed);
  dismiss(layer);
  expect(layer).not.toBeInTheDocument();
  // Nothing outside the layer was the target of that tap.
  for (const [event] of pressed.mock.calls) expect(layer.contains(event.target as Node)).toBe(true);
  document.body.removeEventListener("click", pressed);
  expect(unwindBackLayer(window.location.pathname)).toBe(false);
});

it("stays open for a tap on the menu card itself and for a finger that barely moves", () => {
  const { layer } = openMessageActions(true);
  fireEvent.click(layer.querySelector("[data-message-actions-card]")!);
  fireEvent.touchStart(layer, { touches: [{ clientX: 20, clientY: 300 }] });
  fireEvent.touchMove(layer, { touches: [{ clientX: 24, clientY: 305 }] });
  expect(layer).toBeInTheDocument();
});

it("shows the row only where asked and keeps every action of an older message in its menu", () => {
  const rate = vi.fn();
  const remove = vi.fn();
  const actions = { conversationId: "thread", onReplyMessage: vi.fn(), onDeleteMessage: remove };
  const { rerender } = render(<AgentBubble message={answer} actionRow {...actions} onRate={rate} />);
  expect(screen.getByTestId("agent-message-response-actions")).toBeInTheDocument();
  expect(screen.queryByTestId("agent-message-open-actions")).toBeNull();
  rerender(<AgentBubble message={answer} actionRow={false} {...actions} onRate={rate} />);
  expect(screen.queryByTestId("agent-message-response-actions")).toBeNull();
  // The same menu press and hold opens, reached by keyboard or a screen reader.
  const open = () => {
    fireEvent.click(screen.getByRole("button", { name: "Actions for One's reply" }));
    return within(screen.getByRole("dialog", { name: "Message actions" }));
  };
  const menu = open();
  for (const name of [/^Reply/, /^Copy/, /^Like/, /^Dislike/, /^Delete/]) {
    expect(menu.getByRole("button", { name })).toBeVisible();
  }
  fireEvent.click(menu.getByRole("button", { name: /^Like/ }));
  expect(rate).toHaveBeenCalledWith("up");
  if (screen.queryByRole("dialog")) fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(open().getByRole("button", { name: /^Delete/ }));
  expect(remove).toHaveBeenCalled();
});

it("opens the menu by right click on a computer, and leaves selected text to the browser", () => {
  const media = window.matchMedia("all");
  vi.stubGlobal("matchMedia", (query: string) => ({ ...media, media: query, matches: false }));
  render(<AgentBubble message={question} actionRow={false} onDeleteMessage={vi.fn()} />);
  const text = screen.getByText(question.text);
  const selection = vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "Draft" } as Selection);
  expect(fireEvent.contextMenu(text)).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  selection.mockReturnValue({ toString: () => "" } as Selection);
  expect(fireEvent.contextMenu(text)).toBe(false);
  expect(screen.getByRole("dialog", { name: "Message actions" })).toBeVisible();
});
