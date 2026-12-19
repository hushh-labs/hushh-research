import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  getIdToken: vi.fn(),
  listLiveFileGrants: vi.fn(),
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdToken: state.getIdToken },
}));

vi.mock("@/lib/services/answer-request-service", () => ({
  AnswerRequestService: { listLiveFileGrants: state.listLiveFileGrants },
}));

import { FilesShareAccessDialog } from "@/components/files/files-share-access-dialog";
import type { FileEntry } from "@/lib/files/service";

const ENTRY: FileEntry = {
  id: "file-abc-123",
  kind: "file",
  name: "Q4-Summary.pdf",
  parentId: "root",
  state: "ready",
  size: 2048,
  mimeType: "application/pdf",
  updatedAt: "2026-12-17T00:00:00Z",
};

describe("FilesShareAccessDialog", () => {
  beforeEach(() => {
    state.getIdToken.mockReset().mockResolvedValue("firebase-token");
    state.listLiveFileGrants.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it("shows a private empty state and sharing links when nobody else has access", async () => {
    const onOpenChange = vi.fn();
    render(<FilesShareAccessDialog entry={ENTRY} open onOpenChange={onOpenChange} />);

    expect(await screen.findByText("Only you have access to this file right now.")).toBeInTheDocument();
    expect(state.listLiveFileGrants).toHaveBeenCalledWith("firebase-token", "file-abc-123");
    expect(screen.getByRole("link", { name: "Share in Messages" })).toHaveAttribute("href", "/one/messages");
    expect(screen.getByRole("link", { name: "Open Consent Center" })).toHaveAttribute("href", "/one/consent");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("lists active shared grants with plain version labels and Manage links", async () => {
    state.listLiveFileGrants.mockResolvedValueOnce([
      {
        grantId: "grant-1",
        requestId: "req-1",
        ownerUserId: "owner-1",
        recipientUserId: "recipient-1",
        sourceFileId: "file-abc-123",
        mode: "live",
        currentRevision: 2,
        dekEpoch: 1,
        needsDekRotation: false,
        status: "active",
        expiresAt: "2026-12-31T00:00:00Z",
      },
      {
        grantId: "grant-revoked",
        requestId: "req-2",
        ownerUserId: "owner-1",
        recipientUserId: "recipient-2",
        sourceFileId: "file-abc-123",
        mode: "live",
        currentRevision: 1,
        dekEpoch: 1,
        needsDekRotation: false,
        status: "revoked",
      },
    ]);

    render(<FilesShareAccessDialog entry={ENTRY} open onOpenChange={vi.fn()} />);

    expect(await screen.findByText("Live shared access")).toBeInTheDocument();
    expect(screen.getByText(/Active · Version 2/)).toBeInTheDocument();
    const manageLinks = screen.getAllByRole("link", { name: "Manage" });
    expect(manageLinks).toHaveLength(1);
    expect(manageLinks[0]?.getAttribute("href")).toContain("req-1");
  });

  it("offers Retry when loading the access list fails", async () => {
    state.listLiveFileGrants
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce([]);

    render(<FilesShareAccessDialog entry={ENTRY} open onOpenChange={vi.fn()} />);

    expect(await screen.findByText("Couldn’t load access list right now.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByText("Only you have access to this file right now.")).toBeInTheDocument(),
    );
  });
});
