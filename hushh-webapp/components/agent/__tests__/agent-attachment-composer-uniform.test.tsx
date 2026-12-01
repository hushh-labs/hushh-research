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
import { validDockEvent, type DockAction } from "@/lib/capacitor/native-dock";

describe("Modular uniform + add menu, floating horizontal tray, and native tri-flow contracts", () => {
  beforeEach(() => {
    viewport.mobile = false;
  });

  it("renders a symmetric 44x44 circle + trigger without harsh border and hides Camera/Browser/Drive on desktop web", async () => {
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId("agent-chat-attach-trigger");
    expect(trigger).toBeInTheDocument();
    expect(trigger.className).toContain("size-11");
    expect(trigger.className).toContain("!border-0");
    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();

    fireEvent.click(trigger);

    const popover = await screen.findByTestId("agent-chat-attach-popover");
    expect(popover).toHaveAttribute("data-slot", "popover-content");
    expect(screen.queryByTestId("attach-source-camera")).not.toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toHaveTextContent("Files");
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-browser")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-google-drive")).not.toBeInTheDocument();
  });

  it("opens a bottom Sheet on mobile with strictly the 4 core sources (Camera, Photos, Files, One Files)", async () => {
    viewport.mobile = true;
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));

    const sheet = await screen.findByTestId("agent-chat-attach-sheet");
    expect(sheet.querySelector('[data-ui-role="grouped-card"]')).not.toBeNull();
    expect(screen.getByTestId("attach-source-camera")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toHaveTextContent("Files");
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-browser")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-google-drive")).not.toBeInTheDocument();
  });

  it("renders a floating horizontal non-wrapping attachment strip with waking, progress, and Save-to-Files states", async () => {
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
    const onPromote = vi.fn();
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
            {
              localId: "att-2",
              name: "whiteboard.png",
              mimeType: "image/png",
              byteSize: 8192,
              lane: "perception",
              source: "photos",
              status: "waking",
              progress: 10,
            },
            {
              localId: "att-3",
              fileId: "b".repeat(32),
              name: "contract.pdf",
              mimeType: "application/pdf",
              byteSize: 16384,
              lane: "perception",
              source: "device",
              status: "ready",
              progress: 100,
              promoted: false,
            },
          ]}
          onRemove={vi.fn()}
          onPromote={onPromote}
        />
      </>,
    );

    const tray = screen.getByTestId("agent-chat-attachment-tray");
    expect(tray.className).toContain("flex-nowrap");
    expect(tray.className).toContain("overflow-x-auto");

    const driveChip = screen.getByLabelText("Selected Drive file");
    expect(driveChip).toHaveTextContent("Q3 Investor Deck.pdf");
    expect(driveChip.querySelector('[data-connector-brand="drive"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove selected Drive file" }));
    expect(onRemoveDrive).toHaveBeenCalledTimes(1);

    const draftChips = screen.getAllByTestId("agent-chat-draft-attachment");
    expect(draftChips).toHaveLength(3);
    expect(draftChips[0]).toHaveTextContent("cap-table.csv");
    expect(draftChips[0]).toHaveTextContent("64%");
    expect(draftChips[0]?.className).toContain("shrink-0");
    expect(draftChips[1]).toHaveTextContent("Waking One...");
    expect(draftChips[2]).toHaveTextContent("Encrypted 90d");
    await waitFor(() => expect(draftChips[0]?.className).toContain("rounded-[14px]"));
    expect(driveChip.className).toContain("rounded-[14px]");

    fireEvent.click(screen.getByTestId("agent-draft-attachment-save-to-files"));
    expect(onPromote).toHaveBeenCalledWith("att-3");
  });

  it("wires native dock attach UIMenu actions without rendering a duplicate trigger", async () => {
    viewport.mobile = true;
    const { rerender } = render(
      <AgentAttachmentLeadingControls
        hideTrigger
        nativeAttachRequest={null}
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("agent-chat-attach-trigger")).not.toBeInTheDocument();
    expect(screen.queryByTestId("agent-chat-attach-sheet")).not.toBeInTheDocument();

    rerender(
      <AgentAttachmentLeadingControls
        hideTrigger
        nativeAttachRequest={{ seq: 1, kind: "menu" }}
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("agent-chat-attach-sheet")).toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-google-drive")).not.toBeInTheDocument();

    for (const action of [
      "attach",
      "attach-camera",
      "attach-photos",
      "attach-files",
      "attach-one-files",
    ] satisfies DockAction[]) {
      expect(
        validDockEvent({
          documentId: "doc-1",
          ownerEpoch: "epoch-1",
          revision: 1,
          updateSequence: 1,
          sequence: 1,
          editRevision: 0,
          editorRevision: 0,
          privacyGeneration: 0,
          context: "conv-1",
          kind: "action",
          action,
          text: "",
          selectionStart: 0,
          selectionEnd: 0,
        }),
      ).toBe(true);
    }
  });
});
