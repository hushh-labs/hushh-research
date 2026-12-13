// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const attachmentMocks = vi.hoisted(() => ({
  promote: vi.fn(async () => ({ fileId: "a".repeat(32), promoted: true, alreadyPromoted: false })),
  unpromote: vi.fn(async () => ({ fileId: "a".repeat(32), promoted: false, alreadyUnpromoted: false })),
  fetchBytes: vi.fn(async () => ({
    bytes: new TextEncoder().encode("ticker,shares\nAAPL,42\n"),
    mimeType: "text/csv",
  })),
  download: vi.fn(async () => undefined),
}));

vi.mock("@/lib/agent/chat-attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/chat-attachments")>();
  return {
    ...actual,
    promoteChatAttachmentToFiles: attachmentMocks.promote,
    unpromoteChatAttachmentFromFiles: attachmentMocks.unpromote,
    fetchChatAttachmentBytes: attachmentMocks.fetchBytes,
    downloadChatAttachment: attachmentMocks.download,
  };
});

import { AgentAttachmentDraftTray } from "@/components/agent/agent-attachment-composer";
import { AgentMessageAttachments } from "@/components/agent/agent-message-attachments";
import { computeSendRevealScrollTop } from "@/lib/agent/agent-chat-transcript-scroll";

describe("Chat attachment reversible Save-to-Files undo, preview, and send glide", () => {
  it("allows undoing Save to Files and triggering preview from draft chips", () => {
    const onRemove = vi.fn();
    const onPromote = vi.fn();
    const onUnpromote = vi.fn();
    const onPreview = vi.fn();
    const file = new File(["a,b\n1,2\n"], "portfolio.csv", { type: "text/csv" });

    const { rerender } = render(
      <AgentAttachmentDraftTray
        attachments={[
          {
            localId: "att-1",
            fileId: "a".repeat(32),
            name: "portfolio.csv",
            mimeType: "text/csv",
            byteSize: 12,
            lane: "workspace",
            source: "device",
            status: "ready",
            progress: 100,
            promoted: false,
            file,
          },
        ]}
        onRemove={onRemove}
        onPromote={onPromote}
        onUnpromote={onUnpromote}
        onPreview={onPreview}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview portfolio.csv" }));
    expect(onPreview).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("agent-draft-attachment-save-to-files"));
    expect(onPromote).toHaveBeenCalledWith("att-1");

    rerender(
      <AgentAttachmentDraftTray
        attachments={[
          {
            localId: "att-1",
            fileId: "a".repeat(32),
            name: "portfolio.csv",
            mimeType: "text/csv",
            byteSize: 12,
            lane: "workspace",
            source: "device",
            status: "ready",
            progress: 100,
            promoted: true,
            file,
          },
        ]}
        onRemove={onRemove}
        onPromote={onPromote}
        onUnpromote={onUnpromote}
        onPreview={onPreview}
      />,
    );

    const savedBtn = screen.getByTestId("agent-draft-attachment-save-to-files");
    expect(savedBtn).not.toBeDisabled();
    fireEvent.click(savedBtn);
    expect(onUnpromote).toHaveBeenCalledWith("att-1");
  });

  it("supports reversible Save-to-Files toggle and in-app preview on sent attachment chips", async () => {
    attachmentMocks.promote.mockClear();
    attachmentMocks.unpromote.mockClear();
    attachmentMocks.fetchBytes.mockClear();

    render(
      <AgentMessageAttachments
        conversationId="thread-1"
        messageId="msg-1"
        mediaAttachments={[
          {
            fileId: "a".repeat(32),
            name: "holdings.csv",
            mimeType: "text/csv",
            byteSize: 24,
            lane: "workspace",
            source: "device",
            promoted: false,
          },
        ]}
      />,
    );

    const saveBtn = screen.getByTestId("agent-attachment-save-to-files");
    fireEvent.click(saveBtn);
    await waitFor(() => expect(attachmentMocks.promote).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(saveBtn).toHaveAttribute("aria-label", "Undo saving holdings.csv to Files"),
    );

    fireEvent.click(saveBtn);
    await waitFor(() => expect(attachmentMocks.unpromote).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(saveBtn).toHaveAttribute("aria-label", "Save holdings.csv to Files"),
    );

    fireEvent.click(screen.getByTestId("agent-attachment-preview"));
    await waitFor(() => expect(attachmentMocks.fetchBytes).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("files-media-preview-sheet")).toBeInTheDocument(),
    );
    expect(screen.getByText("AAPL")).toBeInTheDocument();
  });

  it("computes send-reveal scrollTop covering both user bubble and incoming assistant anchor", () => {
    const transcript = document.createElement("div");
    const userRow = document.createElement("div");
    userRow.dataset.messageRole = "user";
    const assistantRow = document.createElement("div");
    assistantRow.dataset.messageRole = "assistant";
    assistantRow.dataset.messageStatus = "streaming";
    const end = document.createElement("div");
    transcript.append(userRow, assistantRow, end);

    Object.defineProperty(transcript, "scrollTop", { value: 200, writable: true });
    Object.defineProperty(transcript, "scrollHeight", { value: 1400 });
    Object.defineProperty(transcript, "clientHeight", { value: 600 });

    transcript.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
    userRow.getBoundingClientRect = () =>
      ({ top: 480, bottom: 540, height: 60 }) as DOMRect;
    assistantRow.getBoundingClientRect = () =>
      ({ top: 552, bottom: 612, height: 60 }) as DOMRect;
    end.getBoundingClientRect = () =>
      ({ top: 620, bottom: 624, height: 4 }) as DOMRect;
    const overlay = {
      getBoundingClientRect: () => ({ top: 500, bottom: 600, height: 100 }) as DOMRect,
    };

    // Visible band is [64..484]; assistantRow ends at 612 (128px below bandBottom),
    // so scrollTop advances by 128px (200 -> 328), keeping userRow top at 352 (>= 64).
    expect(computeSendRevealScrollTop(transcript, end, overlay, 48)).toBe(328);
  });
});
