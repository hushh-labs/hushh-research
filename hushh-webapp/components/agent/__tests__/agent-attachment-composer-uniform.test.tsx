// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => viewport.mobile,
}));

import * as AttachmentComposerModule from "@/components/agent/agent-attachment-composer";
import {
  AgentAttachmentDraftTray,
  AgentAttachmentLeadingControls,
} from "@/components/agent/agent-attachment-composer";

describe("Modular uniform + add menu and ComposerAttachmentChip", () => {
  beforeEach(() => {
    viewport.mobile = false;
  });

  it("never renders an outside quick-camera button beside + and opens an anchored Popover on desktop", async () => {
    const onDrive = vi.fn();
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
        onOpenGoogleDrive={onDrive}
      />,
    );

    expect(screen.getByTestId("agent-chat-attach-trigger")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));

    const popover = await screen.findByTestId("agent-chat-attach-popover");
    expect(popover).toHaveAttribute("data-slot", "popover-content");
    expect(screen.getByTestId("attach-source-camera")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    const driveRow = screen.getByTestId("attach-source-google-drive");
    expect(driveRow).toBeInTheDocument();
    expect(driveRow.querySelector('[data-connector-brand="drive"]')).not.toBeNull();
  });

  it("opens a bottom Sheet with grouped-card rows on mobile", async () => {
    viewport.mobile = true;
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
        onOpenGoogleDrive={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));

    const sheet = await screen.findByTestId("agent-chat-attach-sheet");
    expect(sheet.querySelector('[data-ui-role="grouped-card"]')).not.toBeNull();
    expect(screen.getByTestId("attach-source-camera")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-google-drive")).toBeInTheDocument();
  });

  it("exports uniform ComposerAttachmentChip used by both Drive selections and staged attachments", async () => {
    const ComposerAttachmentChip = (
      AttachmentComposerModule as Record<string, unknown>
    ).ComposerAttachmentChip as React.ComponentType<{
      title: string;
      subtitle?: React.ReactNode;
      brand?: "drive";
      removeLabel: string;
      onRemove: () => void;
      ariaLabel?: string;
    }>;

    expect(typeof ComposerAttachmentChip).toBe("function");

    const onRemoveDrive = vi.fn();
    render(
      <>
        <ComposerAttachmentChip
          ariaLabel="Selected Drive file"
          title="Q3 Investor Deck.pdf"
          subtitle="Google Drive"
          brand="drive"
          removeLabel="Remove selected Drive file"
          onRemove={onRemoveDrive}
        />
        <AgentAttachmentDraftTray
          attachments={[
            {
              localId: "att-1",
              fileId: "a".repeat(32),
              name: "cap-table.csv",
              mimeType: "text/csv",
              byteSize: 4096,
              lane: "workspace",
              source: "device",
              status: "uploading",
              progress: 64,
            },
          ]}
          onRemove={vi.fn()}
        />
      </>,
    );

    const driveChip = screen.getByLabelText("Selected Drive file");
    expect(driveChip).toHaveTextContent("Q3 Investor Deck.pdf");
    expect(driveChip.querySelector('[data-connector-brand="drive"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove selected Drive file" }));
    expect(onRemoveDrive).toHaveBeenCalledTimes(1);

    const draftChip = screen.getByTestId("agent-chat-draft-attachment");
    expect(draftChip).toHaveTextContent("cap-table.csv");
    expect(draftChip).toHaveTextContent("64%");
    await waitFor(() => expect(draftChip.className).toContain("rounded-[14px]"));
    expect(driveChip.className).toContain("rounded-[14px]");
  });
});
