// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { FilesEntryRow } from "@/components/files/files-entry-row";
import type { FileEntry } from "@/lib/files/service";

vi.mock("@/lib/files/download-store", () => ({
  useFilesDownloads: () => ({}),
  deleteDownloadCheckpoint: vi.fn(),
  saveDownloadCheckpoint: vi.fn(),
}));

vi.mock("@/lib/services/pod-scheduled-tasks", () => ({
  areScheduledTasksAvailable: () => false,
}));

describe("FilesEntryRow", () => {
  it("renders decimal size, upload date, and opens ready PDF files on row click", () => {
    const onOpen = vi.fn();
    const entry: FileEntry = {
      id: "file-pdf-1",
      name: "Chat-claims-verified-18-dec-2026.pdf",
      originalName: "Chat-claims-verified-18-dec-2026.pdf",
      parent: "root",
      kind: "file",
      size: 4_890_000,
      received: 4_890_000,
      receivedHash: "abc",
      state: "ready",
      revision: 1,
      updatedAt: new Date(2026, 11, 18, 12).getTime(),
    };

    render(
      <FilesEntryRow
        entry={entry}
        busy={false}
        trash={false}
        signal={new AbortController().signal}
        settings={null}
        ancestorExcluded={false}
        act={vi.fn(async () => undefined)}
        onOpen={onOpen}
        onResume={vi.fn()}
        setEdit={vi.fn()}
        rename={null}
        onRenameChange={vi.fn()}
        onRenameSave={vi.fn()}
        onRenameCancel={vi.fn()}
      />,
    );

    const openButton = screen.getByRole("button", {
      name: "Chat-claims-verified-18-dec-2026.pdf",
    });
    fireEvent.click(openButton);
    expect(onOpen).toHaveBeenCalledWith(entry);
    expect(screen.getAllByText(/4\.9 MB/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
  });
});
