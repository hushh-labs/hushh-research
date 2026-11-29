// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  AgentAttachmentDraftTray,
  AgentAttachmentLeadingControls,
} from "@/components/agent/agent-attachment-composer";
import { AgentMessageAttachments } from "@/components/agent/agent-message-attachments";
import {
  classifyClientAttachmentLane,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  parseDeliverableA2uiIntent,
  validateIncomingChatFiles,
} from "@/lib/agent/chat-attachments";

const promoteMock = vi.fn(async () => ({
  fileId: "a".repeat(32),
  promoted: true,
  alreadyPromoted: false,
}));

vi.mock("@/lib/agent/chat-attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent/chat-attachments")>();
  return {
    ...actual,
    promoteChatAttachmentToFiles: (...args: unknown[]) => promoteMock(...args),
    downloadChatAttachment: vi.fn(async () => undefined),
  };
});

describe("Wave A multimodal Chat + attachment composer & staging contracts", () => {
  it("classifies perception vs workspace lanes and enforces 10-file / 50MB / 100MB limits", () => {
    expect(classifyClientAttachmentLane("image/jpeg", "receipt.jpg")).toBe("perception");
    expect(classifyClientAttachmentLane("application/pdf", "brief.pdf")).toBe("perception");
    expect(classifyClientAttachmentLane("audio/mp4", "memo.m4a")).toBe("perception");
    expect(classifyClientAttachmentLane("text/csv", "holdings.csv")).toBe("workspace");
    expect(classifyClientAttachmentLane("application/octet-stream", "model.xlsx")).toBe("workspace");
    expect(classifyClientAttachmentLane("application/x-msdownload", "bad.exe")).toBeNull();

    const okFile = new File(["hello"], "notes.md", { type: "text/markdown" });
    const hugeFile = { name: "giant.pdf", size: MAX_CHAT_ATTACHMENT_BYTES + 1, type: "application/pdf" } as File;
    const result = validateIncomingChatFiles([okFile, hugeFile], []);
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toMatch(/50 MB/i);

    const tenExisting = Array.from({ length: MAX_CHAT_ATTACHMENTS }, () => ({ byteSize: 100 }));
    const overCount = validateIncomingChatFiles([okFile], tenExisting);
    expect(overCount.accepted).toHaveLength(0);
    expect(overCount.rejected[0]?.reason).toMatch(/10 files/i);
  });

  it("renders leading + trigger, quick mobile Camera when empty, and all 5 attach sources in sheet", async () => {
    const onDrive = vi.fn();
    const { rerender } = render(
      <AgentAttachmentLeadingControls
        showQuickCamera={true}
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
        onOpenGoogleDrive={onDrive}
      />,
    );

    expect(screen.getByTestId("agent-chat-attach-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("agent-chat-quick-camera")).toBeInTheDocument();

    screen.getByTestId("agent-chat-attach-trigger").focus();
    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));
    expect(screen.getByTestId("attach-source-camera")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-google-drive")).toBeInTheDocument();

    // Quick camera collapses as soon as typing begins.
    rerender(
      <AgentAttachmentLeadingControls
        showQuickCamera={false}
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
        onOpenGoogleDrive={onDrive}
      />,
    );
    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("agent-chat-attach-sheet")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("agent-chat-attach-trigger")).toHaveFocus());
  });

  it("renders draft tray progress chips and promotes sent media attachments via Save-to-Files tick", async () => {
    const onRemove = vi.fn();
    render(
      <AgentAttachmentDraftTray
        attachments={[
          {
            localId: "att-1",
            fileId: "a".repeat(32),
            name: "statement.pdf",
            mimeType: "application/pdf",
            byteSize: 204800,
            lane: "perception",
            source: "device",
            status: "ready",
            progress: 100,
          },
        ]}
        onRemove={onRemove}
      />,
    );
    expect(screen.getByTestId("agent-chat-draft-attachment")).toHaveTextContent("statement.pdf");

    render(
      <AgentMessageAttachments
        conversationId="thread-1"
        messageId="msg-1"
        mediaAttachments={[
          {
            fileId: "a".repeat(32),
            name: "statement.pdf",
            mimeType: "application/pdf",
            byteSize: 204800,
            lane: "perception",
            source: "device",
            promoted: false,
          },
        ]}
      />,
    );
    const saveBtn = screen.getByTestId("agent-attachment-save-to-files");
    fireEvent.click(saveBtn);
    await waitFor(() => expect(promoteMock).toHaveBeenCalledTimes(1));
  });

  it("parses validated Morphy-One A2UI deliverable download and save_to_files intents", () => {
    const id = "f".repeat(32);
    expect(parseDeliverableA2uiIntent(`deliverable.download:${id}`)).toEqual({
      action: "download",
      fileId: id,
    });
    expect(parseDeliverableA2uiIntent(`deliverable.save_to_files:${id}`)).toEqual({
      action: "save_to_files",
      fileId: id,
    });
    expect(parseDeliverableA2uiIntent("deliverable.save_to_files:not-a-hex-id")).toBeNull();
  });
});
