import { Activity } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as editor from "@/components/a2ui/a2ui-progressive-editor-sheet";
import * as preview from "@/components/files/files-media-preview-sheet";
import * as attachments from "@/lib/agent/chat-attachments";
import { applyA2uiMessage } from "@/lib/a2ui/surface-store";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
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
