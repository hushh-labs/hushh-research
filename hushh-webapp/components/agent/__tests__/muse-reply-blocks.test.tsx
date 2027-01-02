// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { copyTextToClipboardMock } = vi.hoisted(() => ({
  copyTextToClipboardMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/one" }));

vi.mock("@/components/agent/chat-markdown-link", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/agent/chat-markdown-link")>();
  return {
    ...actual,
    copyTextToClipboard: copyTextToClipboardMock,
  };
});

import { splitAssistantReplyBlocks, wholeAssistantReplyBlock } from "@/lib/agent/muse-reply-blocks";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import { MuseReplyBlocks } from "@/components/agent/workspace/muse-reply-blocks";
import { AgentFollowUpSuggestions } from "@/components/agent/agent-follow-up-suggestions";

describe("wholeAssistantReplyBlock", () => {
  it("keeps plain multi-paragraph replies in one compact bubble", () => {
    const markdown = "Opening sentence.\n\n- First item\n- Second item\n\nClosing line.";
    const blocks = wholeAssistantReplyBlock(markdown);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.id).toBe("reply");
    expect(blocks[0]?.label).toBe("this answer");
    expect(blocks[0]?.wide).toBe(false);
  });

  it("marks single-bubble replies with tables or fenced code blocks as wide", () => {
    const withTable = [
      "Summary:",
      "| Column | Value |\n| --- | --- |\n| Status | Ready |",
    ].join("\n\n");
    expect(wholeAssistantReplyBlock(withTable)[0]?.wide).toBe(true);

    const withCode = "Run this:\n\n```ts\nconsole.log('ok');\n```";
    expect(wholeAssistantReplyBlock(withCode)[0]?.wide).toBe(true);
  });
});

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

  it("restores the comparison whenever its exact review leaves the answer", () => {
    const message = {
      id: "move",
      role: "assistant" as const,
      text: [
        "The change is pending.",
        "| Field | Before | After |\n|---|---|---|\n| Title | Sync | Sync |\n| Start | 5 PM | 6 PM |",
        "**Confirm reschedule**",
      ].join("\n\n"),
      timestamp: "10:15",
      status: "done" as const,
    };
    const review = {
      moveReviewTitle: "Sync",
      moveConfirmLabel: "Confirm reschedule",
      moveLocalStartAt: "2027-01-01T18:00:00+05:30",
    };
    const { rerender } = render(
      <AgentBubble message={message} {...review} />,
    );
    expect(screen.getByText("Review details")).toBeInTheDocument();
    expect(screen.getByText("Confirm reschedule").closest("details")).not.toBeNull();
    rerender(<AgentBubble message={message} {...review} moveReviewTitle="Sync with Pat" />);
    expect(screen.queryByText("Review details")).toBeNull();
    expect(screen.getByText("Before").closest("details")).toBeNull();
    rerender(<AgentBubble message={{ ...message, text: message.text.split("**")[0] + "There is a conflict." }}
      {...review} />);
    expect(screen.getByText("There is a conflict.").closest("details")).toBeNull();
    rerender(<AgentBubble
      message={{ ...message, text: message.text.replace("**Confirm reschedule**", "Do not tap Confirm reschedule until Pat agrees.") }}
      {...review}
    />);
    expect(screen.getByText("Do not tap Confirm reschedule until Pat agrees.").closest("details")).toBeNull();

    for (const local of [undefined, "2027-01-01T19:00:00+05:30"]) {
      rerender(<AgentBubble message={message} {...review} moveLocalStartAt={local} />);
      expect(screen.getByText("Before").closest("details")).toBeNull();
    }
    for (const row of [
      "| Start | 5 PM | 6 PM |\n| Warning | Access expired | Ask Pat first |",
      "| [See details](https://example.test) | 5 PM | 6 PM |",
      "| Start | **5 PM** | 6 PM |",
      "| Start | 5 PM | 6 PM if Pat agrees |",
      "| Start | 25:42 | 18:00 |",
      "| Start | 18:00 | 6 PM |",
    ]) {
      const text = message.text.replace("| Start | 5 PM | 6 PM |", row);
      rerender(<AgentBubble message={{ ...message, text }} {...review} />);
      expect(screen.getByText("Before").closest("details")).toBeNull();
    }
    const clock = message.text.replace("5 PM | 6 PM", "17:00 | 18:00");
    rerender(<AgentBubble message={{ ...message, text: clock }} {...review} />);
    expect(screen.getByText("Review details")).toBeInTheDocument();
  });

  it.each(["## Do not send until legal approves.", "**Do not send until legal approves.**"])(
    "keeps approval conditions above a matching action (%s)",
    (condition) => {
      render(<AgentBubble
        message={{
          id: "conditional",
          role: "assistant",
          text: condition + "\n\n- [ ] Draft the reply",
          timestamp: "10:15",
          status: "done",
        }}
        visibleActions={[{ kind: "ask", label: "Draft the reply", prompt: "Prepare a reply" }]}
      />);
      expect(screen.getByText("Do not send until legal approves.")).toBeVisible();
      expect(screen.queryByText("Draft the reply")).toBeNull();
    },
  );

  it("deduplicates the displayed action and submits its exact prompt only on tap", () => {
    const actions = [
      { kind: "ask" as const, label: "Review options", prompt: "Verify the date" },
      { kind: "ask" as const, label: "Show guests", prompt: "List the guests" },
    ];
    const onSelect = vi.fn();
    render(<AgentBubble
      message={{
        id: "choices",
        role: "assistant",
        text: "- [ ] Review options\n- [ ] Verify the date",
        timestamp: "10:15",
        status: "done",
      }}
      visibleActions={actions}
      followUpsSection={<AgentFollowUpSuggestions suggestions={actions} onSelect={onSelect} />}
    />);
    expect(screen.getByText("Verify the date")).toBeVisible();
    const button = screen.getByRole("button", { name: "Review options" });
    expect(screen.getByText("Review options").closest("button")).toBe(button);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("Verify the date");
  });

  it("keeps independent requests, checked tasks and links when a choice is offered", () => {
    const message = {
      id: "choice",
      role: "assistant" as const,
      text: "Review these.\n\n- [ ] Draft the reply\n- [x] Verify the date\n- [ ] [Read details](https://example.test)\n- [ ] Check the guest list",
      timestamp: "10:15",
      status: "done" as const,
    };
    const { rerender } = render(<AgentBubble
      message={message}
      visibleActions={[
        { kind: "ask", label: "Draft the reply", prompt: "Prepare a reply" },
        { kind: "ask", label: "Read details", prompt: "Verify the date" },
      ]}
    />);
    expect(screen.queryByText("Draft the reply")).toBeNull();
    expect(screen.getByText("Verify the date")).toBeInTheDocument();
    expect(screen.getByText("Read details")).toBeInTheDocument();
    expect(screen.getByText("Check the guest list")).toBeInTheDocument();
    rerender(<AgentBubble message={message} />);
    expect(screen.getByText("Draft the reply")).toBeInTheDocument();
  });

  it("renders a single unified Muse bubble by default with a center-aligned action menu containing Copy, Reply, Like, Dislike, Regenerate, and Delete", async () => {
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
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.getAttribute("data-one-muse-block")).toBe("reply");
    expect(blocks[0]?.className).toContain("items-center");

    const firstMenuBtn = screen.getByRole("button", { name: "More actions for this answer" });
    expect(firstMenuBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(firstMenuBtn);
    expect(firstMenuBtn).toHaveAttribute("aria-expanded", "true");
    const group = screen.getByRole("group", { name: "Actions for this answer" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reply to this answer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Like" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dislike" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeInTheDocument();
    expect(firstMenuBtn.querySelector(".morphy-ripple-host")).not.toBeNull();
    expect(within(group).getByRole("button", { name: "Copy" }).querySelector(".morphy-ripple-host")).not.toBeNull();
    const deleteBtn = within(group).getByRole("button", { name: "Delete" });
    expect(deleteBtn).toBeInTheDocument();
    expect(deleteBtn).toHaveAttribute(
      "title",
      expect.stringContaining("chat history"),
    );
    expect(deleteBtn).toHaveTextContent(/^Delete$/);
    expect(deleteBtn.querySelector(".morphy-ripple-host")).not.toBeNull();

    // Outside click closes menu
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("group", { name: "Actions for this answer" })).toBeNull();

    // Reopen and copy
    fireEvent.click(firstMenuBtn);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(copyTextToClipboardMock).toHaveBeenCalledWith(reply);
    });
    expect(screen.queryByRole("group", { name: "Actions for this answer" })).toBeNull();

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
    const deleteMenu = screen.getByRole("group", { name: "Actions for this answer" });
    fireEvent.click(within(deleteMenu).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledWith("muse-1");

    // Reopen and Escape closes menu
    fireEvent.click(firstMenuBtn);
    expect(screen.getByRole("group", { name: "Actions for this answer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Actions for this answer" })).toBeNull();
  });

  it("unifies desktop ... menu and desktop right-click into one anchored popover and enforces single-open", () => {
    const media = window.matchMedia("all");
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...media,
      media: query,
      matches: false,
    }));
    try {
      const reply = "First paragraph.\n\nSecond paragraph.";
      render(
        <AgentBubble
          message={{
            id: "muse-parity",
            role: "assistant",
            text: reply,
            timestamp: "10:15",
            status: "done",
          }}
          conversationId="conv-parity"
          onReplyMessage={vi.fn()}
          onRate={vi.fn()}
          onRetry={vi.fn()}
          onDeleteMessage={vi.fn()}
        />,
      );

      const more = screen.getByRole("button", { name: "More actions for this answer" });
      fireEvent.click(more);
      const moreMenuLabels = within(screen.getByRole("group", { name: "Actions for this answer" }))
        .getAllByRole("button")
        .map((btn) => btn.textContent);
      expect(moreMenuLabels).toEqual([
        "Copy",
        "Like",
        "Dislike",
        "Regenerate",
        "Delete",
      ]);

      // Right-clicking the bubble on desktop opens the same anchored popover mode (no dimmed sheet, no preview bubble, no Select/Cancel, no white focus outline).
      const firstBlockText = screen.getByText("First paragraph.");
      fireEvent.contextMenu(firstBlockText, { clientX: 240, clientY: 180 });
      expect(screen.queryByRole("group", { name: "Actions for this answer" })).toBeNull();
      const layer = screen.getByTestId("one-message-long-press-sheet");
      expect(layer).toHaveAttribute("data-message-menu-mode", "popover");
      expect(layer.className).toContain("bg-transparent");
      const dialog = within(layer).getByRole("dialog", { name: "Message actions" });
      expect(dialog.className).toContain("outline-none");
      expect(within(layer).queryByText("First paragraph.")).toBeNull();
      const contextMenuLabels = within(dialog)
        .getAllByRole("button")
        .map((btn) => btn.textContent);
      expect(contextMenuLabels).toEqual(["Reply", ...moreMenuLabels]);
      expect(document.querySelectorAll("[data-message-actions-card]")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("supports explicit multi-block mode with single-open popover enforcement when oneBubble is false", () => {
    const reply = "First paragraph.\n\nSecond paragraph.";
    render(
      <MuseReplyBlocks
        text={reply}
        fullText={reply}
        messageId="muse-split"
        conversationId="conv-split"
        isStreaming={false}
        showCursor={false}
        showBlockMenus
        oneBubble={false}
        onReplyMessage={vi.fn()}
        onRate={vi.fn()}
        onRetry={vi.fn()}
        onDeleteMessage={vi.fn()}
      />,
    );

    const firstMore = screen.getByRole("button", { name: "More actions for section 1" });
    const secondMore = screen.getByRole("button", { name: "More actions for section 2" });
    fireEvent.click(firstMore);
    expect(screen.getByRole("group", { name: "Actions for section 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy whole message" })).toBeInTheDocument();

    fireEvent.click(secondMore);
    expect(screen.queryByRole("group", { name: "Actions for section 1" })).toBeNull();
    expect(screen.getByRole("group", { name: "Actions for section 2" })).toBeInTheDocument();
    expect(document.querySelectorAll("[data-message-actions-card]")).toHaveLength(1);
  });

  it.each([
    ["a numbered list with blank lines", "1. One\n\n2. Two\n\n3. Three"],
    ["a list item with a second paragraph", "1. One\n\n    More about one\n\n2. Two"],
    ["a heading, its lead-in and the list", "## Today\n\nThree things:\n\n- a\n- b"],
    ["a long code fence holding a short one", "````\n```\n\na\n```\n````"],
    ["a reply that defines its links at the end", "See [the plan][p].\n\nThen act.\n\n[p]: https://example.com"],
  ])("keeps %s in one block, unchanged", (_name, text) => {
    expect(splitAssistantReplyBlocks(text).map((block) => block.markdown)).toEqual([text]);
  });

  it("writes a reply in the same blocks it settles into", () => {
    const text = "First point.\n\nSecond point.";
    const shown = () => [...document.querySelectorAll("[data-one-muse-block]")].map((node) => node.textContent);
    const { rerender } = render(<MuseReplyBlocks text={text} messageId="m" isStreaming showCursor showBlockMenus={false} />);
    const writing = shown();
    expect(writing).toHaveLength(1);
    expect(document.querySelectorAll('[data-agent-streaming-cursor="true"]')).toHaveLength(1);
    rerender(<MuseReplyBlocks text={text} messageId="m" isStreaming={false} showCursor={false} showBlockMenus={false} />);
    expect(shown()).toEqual(writing);
  });

  it("keeps a visible row of actions for touch and screen readers", () => {
    const css = readFileSync("app/globals.css", "utf8");
    const rule = css.indexOf('[data-muse-block-actions="true"]');
    expect(css.lastIndexOf("@media (hover: hover) and (pointer: fine) and (min-width: 640px)", rule)).toBeGreaterThan(css.lastIndexOf("\n}\n", rule));
    expect(css).not.toMatch(/data-message-status\][^{]*data-agent-response-actions="inline"\][^{]*\{\s*display: none/);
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
    const reopenedGroup = screen.getByRole("group", { name: "Actions for your message" });
    fireEvent.click(within(reopenedGroup).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledWith("muse-user-1");
  });
});
