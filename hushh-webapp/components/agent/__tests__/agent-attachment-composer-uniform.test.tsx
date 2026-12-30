// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  mobile: false,
  native: false,
  platform: "web" as "web" | "ios" | "android",
  filesList: vi.fn(async () => ({
    entries: [
      {
        id: "f".repeat(32),
        name: "roadmap.pdf",
        originalName: "roadmap.pdf",
        parent: "root",
        kind: "file" as const,
        size: 12000,
        received: 12000,
        receivedHash: "abc",
        state: "ready" as const,
        revision: 1,
      },
    ],
    cursor: "",
    chunkBytes: 1024,
  })),
  withUnlockedFilesConnection: vi.fn(
    async (_params: unknown, run: (hosting: "shared" | "pod") => Promise<unknown>) => run("pod"),
  ),
  activeFilesAccess: vi.fn(() => null),
}));

// The classic wiki picker belongs to Private Pod owners.
const memoryFormat = vi.hoisted(() => ({ value: "v1" as "v1" | "v2" }));
vi.mock("@/lib/pkm/memory-format", () => ({
  resolveMemoryFormat: async () => memoryFormat.value,
  peekMemoryFormat: () => memoryFormat.value,
}));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => runtime.mobile,
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => runtime.native,
      getPlatform: () => runtime.platform,
    },
  };
});

vi.mock("@/lib/files/connection", () => ({
  activeFilesAccess: () => runtime.activeFilesAccess(),
}));

vi.mock("@/lib/files/service", () => ({
  FilesService: {
    list: (...args: unknown[]) => runtime.filesList(...args),
    wikiOverview: vi.fn(async () => ({
      pages: [
        {
          pageId: "wpg_0123456789abcdef",
          title: "Founder Notes",
          tldr: "Key priorities",
          folder: "Personal Wiki",
          updatedAt: "2026-12-16T00:00:00Z",
        },
      ],
    })),
    wikiPage: vi.fn(async () => ({
      pageId: "wpg_0123456789abcdef",
      title: "Founder Notes",
      tldr: "Key priorities",
      body: "Ship 2-beat onboarding.",
      folder: "Personal Wiki",
      updatedAt: "2026-12-16T00:00:00Z",
    })),
  },
}));

vi.mock("@/lib/files/use-files-connection", () => ({
  withUnlockedFilesConnection: (
    params: unknown,
    run: (hosting: "shared" | "pod") => Promise<unknown>,
  ) => runtime.withUnlockedFilesConnection(params, run),
}));

import * as AttachmentComposerModule from "@/components/agent/agent-attachment-composer";
import {
  AgentAttachmentDraftTray,
  AgentAttachmentLeadingControls,
} from "@/components/agent/agent-attachment-composer";
import { AgentMessageAttachments } from "@/components/agent/agent-message-attachments";
import { validDockEvent, type DockAction } from "@/lib/capacitor/native-dock";

describe("Modular uniform + add menu, floating horizontal tray, and native tri-flow contracts", () => {
  beforeEach(() => {
    runtime.mobile = false;
    runtime.native = false;
    runtime.platform = "web";
    runtime.filesList.mockClear();
    runtime.withUnlockedFilesConnection.mockClear();
    runtime.activeFilesAccess.mockReset();
    runtime.activeFilesAccess.mockReturnValue(null);
  });

  it("renders frosted blur backdrop on desktop web and hides native-only Camera/Photos sources", async () => {
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        ownerId="owner-1"
        vaultKey="vk-1"
        vaultOwnerToken="vot-1"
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
    expect(popover.className).not.toContain("backdrop-blur-xl");
    expect(popover.className).toContain("[contain:layout_style_paint]");
    expect(document.querySelector('[data-slot="popover-scrim"]')).toBeNull();
    expect(screen.queryByTestId("attach-source-camera")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-photos")).not.toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toHaveTextContent("Photos & files");
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-browser")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-google-drive")).not.toBeInTheDocument();

    // Opening One Files from Chat binds an unlocked Files session when none is mounted yet.
    fireEvent.click(screen.getByTestId("attach-source-one-files"));
    expect(await screen.findByText("roadmap.pdf")).toBeInTheDocument();
    expect(runtime.withUnlockedFilesConnection).toHaveBeenCalledTimes(1);
    expect(runtime.filesList).toHaveBeenCalledTimes(1);
  });

  it("opens a bottom Sheet on native devices with strictly the 4 core native sources (Camera, Photos, Files, One Files)", async () => {
    runtime.mobile = true;
    runtime.native = true;
    runtime.platform = "ios";
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        ownerId="owner-1"
        vaultKey="vk-1"
        vaultOwnerToken="vot-1"
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("agent-chat-quick-camera")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));

    const sheet = await screen.findByTestId("agent-chat-attach-sheet");
    expect(sheet.className).not.toContain("backdrop-blur-xl");
    expect(sheet.className).toContain("[contain:layout_style_paint]");
    expect(sheet.querySelector('[data-ui-role="grouped-card"]')).not.toBeNull();
    expect(screen.getByTestId("attach-source-camera")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-photos")).toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toHaveTextContent("Files");
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-browser")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-google-drive")).not.toBeInTheDocument();
  });

  it("hides native Camera/Photos on mobile web and keeps Photos & files + One Files", async () => {
    runtime.mobile = true;
    runtime.native = false;
    runtime.platform = "web";
    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        attachmentCount={0}
        onSelectLocalFiles={vi.fn()}
        onSelectOneFile={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));
    const sheet = await screen.findByTestId("agent-chat-attach-sheet");
    // Phone width gets the bottom sheet, not a popover hanging off the button.
    expect(sheet).toHaveAttribute("data-sheet-side", "bottom");
    expect(sheet.className).not.toContain("backdrop-blur-xl");
    expect(sheet.className).toContain("[contain:layout_style_paint]");
    expect(screen.queryByTestId("attach-source-camera")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attach-source-photos")).not.toBeInTheDocument();
    expect(screen.getByTestId("attach-source-device")).toHaveTextContent("Photos & files");
    expect(screen.getByTestId("attach-source-one-files")).toBeInTheDocument();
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
    expect(within(draftChips[1]!).getByText("Waking One")).toBeInTheDocument();
    expect(draftChips[2]).toHaveTextContent("Encrypted 90d");
    await waitFor(() => expect(draftChips[0]?.className).toContain("rounded-[14px]"));
    expect(driveChip.className).toContain("rounded-[14px]");

    fireEvent.click(screen.getByTestId("agent-draft-attachment-save-to-files"));
    expect(onPromote).toHaveBeenCalledWith("att-3");
  });

  it("wires native dock attach UIMenu actions without rendering a duplicate trigger", async () => {
    runtime.mobile = true;
    runtime.native = true;
    runtime.platform = "ios";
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

  it("emits 0ms native hussh://core and hussh://wiki reference pointers without chunk uploads and renders clickable viewer links", async () => {
    const onSelectLocalFiles = vi.fn();
    const onSelectOneFile = vi.fn();

    render(
      <AgentAttachmentLeadingControls
        vaultUnlocked={true}
        ownerId="owner-1"
        vaultKey="vk-1"
        vaultOwnerToken="vot-1"
        attachmentCount={0}
        onSelectLocalFiles={onSelectLocalFiles}
        onSelectOneFile={onSelectOneFile}
      />,
    );

    fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));
    fireEvent.click(await screen.findByTestId("attach-source-personal-wiki"));

    // Pick a Personal Wiki page: emits a 0ms ready reference pointer, zero synthetic File upload.
    const wikiBtn = await screen.findByTestId("attach-wiki-page-wpg_0123456789abcdef");
    // Rows are named in plain words, and never show a line of what a page says.
    expect(wikiBtn).toHaveTextContent("Founder Notes");
    expect(wikiBtn).not.toHaveTextContent("Key priorities");
    for (const [file, label] of [["memory.md", "Memory"], ["identity.md", "Identity"], ["soul.md", "Soul"], ["style.md", "Style"]] as const) {
      const row = screen.getByTestId(`attach-wiki-core-${file}`);
      expect(row).toHaveTextContent(label);
      expect(row).not.toHaveTextContent(file);
    }
    fireEvent.click(wikiBtn);
    await waitFor(() => expect(onSelectOneFile).toHaveBeenCalledTimes(1));
    expect(onSelectLocalFiles).not.toHaveBeenCalled();

    const emitted = onSelectOneFile.mock.calls[0]![0];
    expect(emitted).toMatchObject({
      fileId: "hussh://wiki/wpg_0123456789abcdef",
      name: "Founder Notes",
      lane: "workspace",
      source: "one_files",
      referenceUri: "hussh://wiki/wpg_0123456789abcdef",
      referenceHref: "/one/files?folder=personal-wiki&page=wpg_0123456789abcdef",
    });
    expect(emitted.inlineText).toContain("Ship 2-beat onboarding.");

    render(
      <>
        <AgentAttachmentDraftTray
          attachments={[
            {
              localId: "one-hussh://core/memory.md",
              fileId: "hussh://core/memory.md",
              name: "memory.md",
              mimeType: "text/markdown",
              byteSize: 120,
              lane: "workspace",
              source: "one_files",
              status: "ready",
              progress: 100,
              promoted: true,
              referenceUri: "hussh://core/memory.md",
              referenceHref: "/one/files?folder=personal-wiki&doc=memory.md",
              inlineText: "# Memory\n",
            },
          ]}
          onRemove={vi.fn()}
        />
        <AgentMessageAttachments
          mediaAttachments={[emitted]}
        />
      </>,
    );

    const draftLink = screen.getByTestId("agent-draft-attachment-reference-link");
    expect(draftLink).toHaveAttribute(
      "href",
      "/one/files?folder=personal-wiki&doc=memory.md",
    );

    const sentLink = screen.getByTestId("agent-message-media-attachment");
    expect(sentLink).toHaveAttribute(
      "href",
      "/one/files?folder=personal-wiki&page=wpg_0123456789abcdef",
    );
    expect(sentLink).toHaveTextContent("Personal Wiki");
  });

  it("filters Personal Wiki options inline without probing body text and offers Upload from device in empty One Files", async () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    try {
      render(
        <AgentAttachmentLeadingControls
          vaultUnlocked={true}
          ownerId="owner-1"
          vaultKey="vk-1"
          vaultOwnerToken="vot-1"
          attachmentCount={0}
          onSelectLocalFiles={vi.fn()}
          onSelectOneFile={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId("agent-chat-attach-trigger"));
      expect(screen.getByTestId("attach-source-personal-wiki")).toHaveTextContent("Memory and wiki notes");
      expect(screen.getByTestId("attach-source-one-files")).toHaveTextContent("Your encrypted Files library");

      fireEvent.click(screen.getByTestId("attach-source-personal-wiki"));
      const searchInput = await screen.findByTestId("attach-wiki-search-input");
      fireEvent.change(searchInput, { target: { value: "Founder" } });
      expect(screen.getByTestId("attach-wiki-page-wpg_0123456789abcdef")).toBeInTheDocument();
      expect(screen.queryByTestId("attach-wiki-core-memory.md")).not.toBeInTheDocument();

      // Body text ("Ship 2-beat onboarding") must not match picker search.
      fireEvent.change(searchInput, { target: { value: "onboarding" } });
      expect(screen.getByText(/No wiki notes match/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(screen.getByTestId("attach-wiki-core-memory.md")).toBeInTheDocument();

      // Back to sources -> open One Files empty state -> click Upload from device.
      runtime.filesList.mockResolvedValueOnce({ entries: [], cursor: "", chunkBytes: 1024 });
      fireEvent.click(screen.getByRole("button", { name: "Back to attachment sources" }));
      fireEvent.click(screen.getByTestId("attach-source-one-files"));
      const uploadCta = await screen.findByTestId("attach-one-files-upload-cta");
      expect(uploadCta).toHaveTextContent("Upload from device");
      fireEvent.click(uploadCta);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
    }
  });
});
