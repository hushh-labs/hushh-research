// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { copyTextToClipboardMock } = vi.hoisted(() => ({
  copyTextToClipboardMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/components/agent/chat-markdown-link", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/agent/chat-markdown-link")>();
  return {
    ...actual,
    copyTextToClipboard: copyTextToClipboardMock,
  };
});

import { ChatCopyButton } from "@/components/agent/chat-copy-button";
import {
  MessageActionBar,
  ONE_CHAT_REPLY_MESSAGE_EVENT,
  type OneChatReplyMessageDetail,
} from "@/components/agent/workspace/message-action-bar";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";

describe("ChatCopyButton", () => {
  afterEach(() => {
    cleanup();
    copyTextToClipboardMock.mockClear();
  });

  it("defaults to Copy response and supports custom Copy message labels", async () => {
    const first = render(<ChatCopyButton text="Assistant reply" />);
    const defaultBtn = screen.getByRole("button", { name: "Copy response" });
    fireEvent.click(defaultBtn);
    await waitFor(() => {
      expect(copyTextToClipboardMock).toHaveBeenCalledWith("Assistant reply");
      expect(defaultBtn).toHaveAttribute("aria-label", "Response copied");
    });
    first.unmount();

    render(<ChatCopyButton text="User prompt" ariaLabel="Copy message" />);
    const userBtn = screen.getByRole("button", { name: "Copy message" });
    fireEvent.click(userBtn);
    await waitFor(() => {
      expect(copyTextToClipboardMock).toHaveBeenCalledWith("User prompt");
      expect(userBtn).toHaveAttribute("aria-label", "Message copied");
    });
  });
});

describe("MessageActionBar", () => {
  afterEach(() => {
    cleanup();
    copyTextToClipboardMock.mockClear();
  });

  it("renders Copy, Reply, and Delete on user messages and invokes direct callbacks", () => {
    const onReply = vi.fn();
    const onDelete = vi.fn();

    render(
      <MessageActionBar
        messageId="u-1"
        role="user"
        text="Can you check my open loops?"
        conversationId="conv-42"
        onReplyMessage={onReply}
        onDeleteMessage={onDelete}
      />,
    );

    const bar = document.querySelector('[data-message-action-bar="user"]');
    expect(bar?.className).toContain("justify-end");

    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));
    expect(onReply).toHaveBeenCalledWith({
      messageId: "u-1",
      role: "user",
      text: "Can you check my open loops?",
      conversationId: "conv-42",
    });

    const deleteBtn = screen.getByRole("button", { name: "Delete exchange" });
    expect(deleteBtn).toHaveAttribute(
      "title",
      expect.stringContaining("entire exchange"),
    );
    expect(deleteBtn).toHaveAttribute(
      "aria-description",
      expect.stringContaining("conversation context"),
    );
    expect(deleteBtn.querySelector(".morphy-ripple-host")).not.toBeNull();
    fireEvent.click(deleteBtn);
    expect(onDelete).toHaveBeenCalledWith("u-1");
  });

  it("dispatches one:reply-message custom event when onReplyMessage prop is omitted and omits Delete when onDeleteMessage is absent", () => {
    const received: OneChatReplyMessageDetail[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<OneChatReplyMessageDetail>).detail);
    };
    window.addEventListener(ONE_CHAT_REPLY_MESSAGE_EVENT, listener);

    try {
      render(
        <MessageActionBar
          messageId="a-9"
          role="assistant"
          text="Here is your weekly digest."
          conversationId="conv-9"
        />,
      );

      expect(screen.getByRole("button", { name: "Copy response" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Delete exchange" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Reply to message" }));
      expect(received).toEqual([
        {
          messageId: "a-9",
          role: "assistant",
          text: "Here is your weekly digest.",
          conversationId: "conv-9",
        },
      ]);
    } finally {
      window.removeEventListener(ONE_CHAT_REPLY_MESSAGE_EVENT, listener);
    }
  });
});

describe("AgentBubble user and assistant message affordances", () => {
  afterEach(() => {
    cleanup();
    copyTextToClipboardMock.mockClear();
  });

  it("mounts right-aligned Copy, Reply, and Delete actions on user messages", () => {
    const onReply = vi.fn();
    const onDelete = vi.fn();

    render(
      <AgentBubble
        message={{
          id: "user-msg-1",
          role: "user",
          text: "Brief me on my mail",
          timestamp: "09:15",
          status: "done",
        }}
        conversationId="conv-1"
        onReplyMessage={onReply}
        onDeleteMessage={onDelete}
      />,
    );

    const inlineRow = screen.getByTestId("agent-message-user-actions");
    expect(inlineRow).toHaveAttribute("data-hover-twin", "true");
    expect(inlineRow.className).toContain("justify-end");

    const hoverRow = document.querySelector('[data-agent-user-actions="hover"]');
    expect(hoverRow).not.toBeNull();
    expect(hoverRow?.className).toContain("one-chat-hover-actions-user");

    const copyBtn = inlineRow.querySelector<HTMLButtonElement>('[aria-label="Copy message"]');
    const replyBtn = inlineRow.querySelector<HTMLButtonElement>('[aria-label="Reply to message"]');
    const deleteBtn = inlineRow.querySelector<HTMLButtonElement>('[aria-label="Delete exchange"]');
    expect(copyBtn).not.toBeNull();
    expect(replyBtn).not.toBeNull();
    expect(deleteBtn).not.toBeNull();

    fireEvent.click(replyBtn!);
    expect(onReply).toHaveBeenCalledWith({
      messageId: "user-msg-1",
      role: "user",
      text: "Brief me on my mail",
      conversationId: "conv-1",
    });

    fireEvent.click(deleteBtn!);
    expect(onDelete).toHaveBeenCalledWith("user-msg-1");
  });

  it("mounts Copy, Reply, Like, Dislike, Delete, and Regenerate cleanly under assistant messages", () => {
    const onReply = vi.fn();
    const onDelete = vi.fn();
    const onRetry = vi.fn();

    render(
      <AgentBubble
        message={{
          id: "assistant-msg-1",
          role: "assistant",
          text: "Your afternoon is open after 3 PM.",
          timestamp: "09:16",
          status: "done",
        }}
        conversationId="conv-1"
        onRate={() => undefined}
        onRetry={onRetry}
        onReplyMessage={onReply}
        onDeleteMessage={onDelete}
      />,
    );

    const inlineRow = screen.getByTestId("agent-message-response-actions");
    expect(inlineRow.querySelector('[aria-label="Copy response"]')).not.toBeNull();
    expect(inlineRow.querySelector('[aria-label="Reply to message"]')).not.toBeNull();
    expect(inlineRow.querySelector('[aria-label="Like response"]')).not.toBeNull();
    expect(inlineRow.querySelector('[aria-label="Dislike response"]')).not.toBeNull();
    expect(inlineRow.querySelector('[aria-label="Delete exchange"]')).not.toBeNull();
    expect(inlineRow.querySelector('[aria-label="Regenerate response"]')).not.toBeNull();

    fireEvent.click(inlineRow.querySelector('[aria-label="Reply to message"]')!);
    expect(onReply).toHaveBeenCalledWith({
      messageId: "assistant-msg-1",
      role: "assistant",
      text: "Your afternoon is open after 3 PM.",
      conversationId: "conv-1",
    });

    fireEvent.click(inlineRow.querySelector('[aria-label="Delete exchange"]')!);
    expect(onDelete).toHaveBeenCalledWith("assistant-msg-1");

    fireEvent.click(inlineRow.querySelector('[aria-label="Regenerate response"]')!);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it.each(["", "One couldn't complete that response."])("deletes a failed reply in one tap with no dialog (%j)", (text) => {
    const onDelete = vi.fn();
    render(
      <AgentBubble
        message={{
          id: "failed-1", role: "assistant", text, timestamp: "09:17", status: "error",
          errorNotice: "One couldn't complete that response.",
        }}
        conversationId="conv-1"
        onRetry={() => undefined}
        onDeleteMessage={onDelete}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete exchange" }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith("failed-1");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
