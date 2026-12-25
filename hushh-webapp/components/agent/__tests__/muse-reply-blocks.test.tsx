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

import { splitAssistantReplyBlocks } from "@/lib/agent/muse-reply-blocks";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";

describe("splitAssistantReplyBlocks", () => {
  it("splits opening, colon lead-in + bullet list, and closing question into separate Muse blocks", () => {
    const markdown = [
      "I can help you stay organized and act across your accounts.",
      "Here are three easy ways to start:",
      "- **Plan today:** Map out your priorities.\n- **Remember something:** Save a preference.",
      "Want to start by connecting Gmail or Google Calendar?",
    ].join("\n\n");

    const blocks = splitAssistantReplyBlocks(markdown);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]?.markdown).toBe("I can help you stay organized and act across your accounts.");
    expect(blocks[1]?.markdown).toContain("Here are three easy ways to start:");
    expect(blocks[1]?.markdown).toContain("- **Plan today:**");
    expect(blocks[2]?.markdown).toBe("Want to start by connecting Gmail or Google Calendar?");
    expect(blocks.every((block) => !block.wide)).toBe(true);
  });

  it("keeps fenced code blocks intact and marks them wide", () => {
    const markdown = [
      "Run this command:",
      "```bash\nnpm run typecheck\n\nnpm test\n```",
    ].join("\n\n");

    const blocks = splitAssistantReplyBlocks(markdown);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]?.wide).toBe(true);
    expect(blocks[1]?.markdown).toContain("npm run typecheck");
    expect(blocks[1]?.markdown).toContain("npm test");
  });
});

describe("AgentBubble Muse reply interactions", () => {
  afterEach(() => {
    cleanup();
    copyTextToClipboardMock.mockClear();
  });

  it("renders separate Muse bubbles with center-aligned per-block menus containing Copy, Reply, Like, Dislike, Regenerate, and Delete", async () => {
    const reply = [
      "Opening sentence.",
      "Here are two options:",
      "- First option\n- Second option",
      "Which one do you prefer?",
    ].join("\n\n");
    const onReply = vi.fn();
    const onRate = vi.fn();
    const onRetry = vi.fn();
    const onDelete = vi.fn();

    render(
      <AgentBubble
        message={{
          id: "muse-1",
          role: "assistant",
          text: reply,
          timestamp: "10:15",
          status: "done",
        }}
        conversationId="conv-muse"
        onReplyMessage={onReply}
        onRate={onRate}
        onRetry={onRetry}
        onDeleteMessage={onDelete}
      />,
    );

    const blocks = document.querySelectorAll("[data-one-muse-block]");
    expect(blocks).toHaveLength(3);
    expect(blocks[0]?.className).toContain("items-center");

    const firstMenuBtn = screen.getByRole("button", { name: "More actions for section 1" });
    expect(firstMenuBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(firstMenuBtn);
    expect(firstMenuBtn).toHaveAttribute("aria-expanded", "true");
    const group = screen.getByRole("group", { name: "Actions for section 1" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reply to section 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Like" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dislike" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();

    // Outside click closes menu
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("group", { name: "Actions for section 1" })).toBeNull();

    // Reopen and copy
    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(copyTextToClipboardMock).toHaveBeenCalledWith("Opening sentence.");
    });
    expect(screen.queryByRole("group", { name: "Actions for section 1" })).toBeNull();

    // Like, Dislike, Regenerate, Delete wire cleanly
    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Like" }));
    expect(onRate).toHaveBeenCalledWith("up");

    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Dislike" }));
    expect(onRate).toHaveBeenCalledWith("down");

    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledWith("muse-1");

    // Reopen and Escape closes menu
    fireEvent.click(firstMenuBtn);
    expect(screen.getByRole("group", { name: "Actions for section 1" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Actions for section 1" })).toBeNull();
  });

  it("renders streaming replies with the Muse bubble surface and streaming cursor", () => {
    render(
      <AgentBubble
        message={{
          id: "muse-stream",
          role: "assistant",
          text: "Streaming answer in progress",
          timestamp: "10:16",
          status: "streaming",
        }}
      />,
    );

    const streamBubble = document.querySelector('[data-one-muse-streaming="true"]');
    expect(streamBubble).not.toBeNull();
    expect(streamBubble).toHaveAttribute("data-agent-streaming-cursor", "true");
    expect(streamBubble?.className).toContain("rounded-[6px_18px_18px_18px]");
  });

  it("renders suggested follow-ups above response actions as a separate section", () => {
    render(
      <AgentBubble
        message={{
          id: "muse-followups",
          role: "assistant",
          text: "I can help with that.",
          timestamp: "10:17",
          status: "done",
        }}
        followUpsSection={
          <AgentFollowUpSuggestions
            suggestions={["Help me plan today", "Remember something for me"]}
            onSelect={vi.fn()}
          />
        }
        onRate={vi.fn()}
      />,
    );

    const followUps = screen.getByTestId("agent-follow-up-suggestions");
    const responseActions = screen.getByTestId("agent-message-response-actions");
    expect(
      followUps.compareDocumentPosition(responseActions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(responseActions).toHaveAttribute("data-below-cards", "true");
  });

  it("applies the three-dot block action menu (Copy, Reply, Delete) to user messages too", async () => {
    const onReply = vi.fn();
    const onDelete = vi.fn();

    render(
      <AgentBubble
        message={{
          id: "muse-user-1",
          role: "user",
          text: "Brief me on today",
          timestamp: "10:18",
          status: "done",
        }}
        conversationId="conv-muse"
        onReplyMessage={onReply}
        onDeleteMessage={onDelete}
      />,
    );

    const menuBtn = screen.getByRole("button", { name: "More actions for your message" });
    expect(menuBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(menuBtn);
    expect(menuBtn).toHaveAttribute("aria-expanded", "true");
    const group = screen.getByRole("group", { name: "Actions for your message" });
    expect(group).toBeInTheDocument();

    fireEvent.click(group.querySelector("button")!);
    await waitFor(() => {
      expect(copyTextToClipboardMock).toHaveBeenCalledWith("Brief me on today");
    });

    fireEvent.click(screen.getByRole("button", { name: "Reply to your message" }));
    expect(onReply).toHaveBeenCalledWith({
      messageId: "muse-user-1",
      role: "user",
      text: "Brief me on today",
      conversationId: "conv-muse",
    });

    fireEvent.click(menuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledWith("muse-user-1");
  });
});
