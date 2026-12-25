import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, session } from "../fixtures/files-workspace";

vi.mock("@/lib/pkm/agent-core-markdown-files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pkm/agent-core-markdown-files")>();
  return {
    ...actual,
    peekCoreAgentMarkdownFile: vi.fn(() => null),
    loadCoreAgentMarkdownFile: vi.fn(async ({ docId }: { docId: "memory.md" | "identity.md" | "soul.md" }) => ({
      id: docId,
      markdown: `# ${docId}\n\nVerified personal notes.`,
      storedMarkdown: `# ${docId}\n\nVerified personal notes.`,
      persisted: true,
      isDefaultTemplate: false,
      updatedAt: "2026-11-18T10:00:00Z",
    })),
    saveCoreAgentMarkdownFile: vi.fn(async ({ docId, markdown }: { docId: "memory.md" | "identity.md" | "soul.md"; markdown: string }) => ({
      success: true,
      document: {
        id: docId,
        markdown,
        storedMarkdown: markdown,
        persisted: true,
        isDefaultTemplate: false,
        updatedAt: "2026-11-18T10:05:00Z",
      },
    })),
  };
});

import { FilesWorkspace } from "@/components/files/files-workspace";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ApiService } from "@/lib/services/api-service";
import {
  evictInMemoryFilesCacheForTests,
  setFilesHostingCache,
  setFilesWikiOverviewCache,
  setFilesWikiPageCache,
} from "@/lib/files/files-cache";
import {
  deleteEncryptedOwnerUiRecords,
  flushEncryptedOwnerUiWritesForTests,
} from "@/lib/storage/encrypted-owner-ui-cache";

describe("PersonalWikiPanel in FilesWorkspace (Phase 5 #9370)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session.vaultKey = "synthetic-memory-only";
    files.list.mockResolvedValue({ entries: [], cursor: "" });
    files.settings.mockResolvedValue({
      revision: 1,
      analysis: false,
      automatic: false,
      excluded: [],
    });
    files.wikiOverview.mockResolvedValue({
      captureOptIn: false,
      migrationState: "wiki_primary_with_v1_rollback",
      migrationRevision: 2,
      pages: [
        {
          pageId: "wpg_1111222233334444",
          title: "Travel Preferences",
          folder: "topics",
          tldr: "Prefers morning flights",
          revision: 3,
          updatedAt: 1_760_000_000_000,
        },
      ],
      candidateReceipts: [
        {
          receiptId: "wpr_aaaa1111bbbb2222",
          pageId: "wpg_1111222233334444",
          claimId: "wcl_1111222233334444",
          domain: "travel",
          statement: "Prefers aisle seats",
          state: "private_candidate",
        },
      ],
    });
    files.wikiPage.mockResolvedValue({
      pageId: "wpg_1111222233334444",
      title: "Travel Preferences",
      folder: "topics",
      tldr: "Prefers morning flights",
      body: "- Prefers morning flights from Austin.",
      revision: 3,
      statusAsOf: "2026-11-15",
      claims: [
        {
          claimId: "wcl_1111222233334444",
          statement: "Prefers morning flights from Austin",
          status: "active",
          observedAt: "2026-11-15",
          origins: ["Conversation · 2026-11-15"],
        },
      ],
    });
  });

  it("manages opt-in, candidate confirmation, unified Markdown sheet editing, Forget confirmation, Back unwind, and vault-lock closure without technical jargon", async () => {
    const view = render(<FilesWorkspace />);
    const wikiFolderButton = await screen.findByRole("tab", {
      name: "Personal wiki",
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "New folder" })).toBeEnabled(),
    );

    fireEvent.click(wikiFolderButton);
    const wikiView = await screen.findByTestId("files-personal-wiki-view");
    await screen.findByText("Travel Preferences");

    // Verify calm consumer copy with zero internal identifier jargon
    expect(wikiView.textContent).not.toMatch(
      /PKM|manifest|wcl_|wsr_|wpr_|visibility_posture/i,
    );

    // 1. Saving is always on: no switch, and an old opt-out is moved back on
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText("Optimize memory")).toBeNull();
    expect(files.wikiSetOptIn).toHaveBeenCalledWith(true);

    // 2. Review the pending update in full before it is saved
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const review = await screen.findByTestId("pending-memory-review");
    expect(review.textContent).toContain("Prefers aisle seats");
    expect(review.textContent).toContain("Goes to Travel.");
    expect(review.textContent).toContain("Only you can see this.");
    expect(files.wikiConfirmCandidate).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(files.wikiConfirmCandidate).toHaveBeenCalledWith(
        "wpr_aaaa1111bbbb2222",
        expect.any(AbortSignal),
      ),
    );

    // 2b. Import ChatGPT / Claude archive into encrypted Files then Personal Wiki
    files.upload.mockResolvedValueOnce({
      id: "f".repeat(32),
      name: "chatgpt-export.zip",
      originalName: "chatgpt-export.zip",
      parent: "root",
      kind: "file",
      size: 1024,
      received: 1024,
      receivedHash: "0".repeat(64),
      state: "ready",
      revision: 1,
    });
    const fileInput = screen.getByLabelText(
      "Choose ChatGPT or Claude export file",
    );
    const archiveFile = new File(["{}"], "chatgpt-export.zip", {
      type: "application/zip",
    });
    fireEvent.change(fileInput, { target: { files: [archiveFile] } });
    await waitFor(() =>
      expect(files.wikiImportArchive).toHaveBeenCalledWith(
        { fileId: "f".repeat(32), sourceProvider: "auto" },
        expect.any(AbortSignal),
      ),
    );

    // 3. Open note -> opens unified FilesMarkdownDocumentSheet in Preview first
    fireEvent.click(
      screen.getByRole("button", { name: "Open Travel Preferences" }),
    );
    await screen.findByTestId("files-markdown-document-sheet");
    expect(
      await screen.findByText(/From Conversation · 2026-11-15/),
    ).toBeInTheDocument();

    // Switch to Edit mode and save note
    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Summary" }), {
      target: { value: "Updated travel summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(files.wikiSavePage).toHaveBeenCalledWith(
        expect.objectContaining({
          pageId: "wpg_1111222233334444",
          expectedRevision: 3,
          tldr: "Updated travel summary",
        }),
        expect.any(AbortSignal),
      ),
    );

    // Destructive Forget requires AlertDialog confirmation
    fireEvent.click(
      screen.getByRole("button", {
        name: "Forget Prefers morning flights from Austin",
      }),
    );
    await screen.findByRole("alertdialog");
    expect(files.wikiForgetClaim).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Forget fact" }));
    await waitFor(() =>
      expect(files.wikiForgetClaim).toHaveBeenCalledWith(
        {
          pageId: "wpg_1111222233334444",
          claimId: "wcl_1111222233334444",
        },
        expect.any(AbortSignal),
      ),
    );

    // Back unwinds the open Markdown document sheet back to Personal wiki folder
    expect(unwindBackLayer("/one/files")).toBe(true);
    await waitFor(() =>
      expect(screen.queryByTestId("files-markdown-document-sheet")).toBeNull(),
    );
    await screen.findByText("Travel Preferences");

    // Vault lock clears Files workspace cleanly with no lingering sheet/dialog
    session.vaultKey = null;
    view.rerender(<FilesWorkspace />);
    await screen.findByText("Unlock your vault to open Files.");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("exposes Personal wiki as a top-level folder inside Files and unwinds Back to root", async () => {
    render(<FilesWorkspace />);
    const wikiFolderButton = await screen.findByRole("tab", {
      name: "Personal wiki",
    });
    fireEvent.click(wikiFolderButton);

    await screen.findByText("Travel Preferences");
    expect(screen.getByTestId("files-personal-wiki-view")).toBeInTheDocument();

    expect(unwindBackLayer("/one/files")).toBe(true);
    await waitFor(() =>
      expect(screen.queryByTestId("files-personal-wiki-view")).toBeNull(),
    );
    expect(
      await screen.findByTestId("files-section-switcher"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("files-personal-wiki-folder")).toBeNull();
  });

  it("drops the Files / Personal wiki switch when Files is opened as the Personal wiki", async () => {
    render(<FilesWorkspace initialFolder="personal-wiki" />);
    await screen.findByText("Travel Preferences");
    expect(screen.getByTestId("files-personal-wiki-view")).toBeInTheDocument();
    expect(screen.queryByTestId("files-section-switcher")).toBeNull();
    expect(screen.queryByRole("tab", { name: "Files" })).toBeNull();
  });

  it("opens initialDoc core markdown sheet and keeps Core agent files usable even when remote wiki overview fails", async () => {
    files.wikiOverview.mockRejectedValueOnce(new Error("POD_UNAVAILABLE"));
    const onConsumed = vi.fn();

    render(
      <FilesWorkspace
        initialFolder="personal-wiki"
        initialDoc="memory.md"
        onInitialSelectionConsumed={onConsumed}
      />,
    );

    const sheet = await screen.findByTestId("files-markdown-document-sheet");
    expect(sheet).toBeInTheDocument();
    expect(sheet).toHaveTextContent("memory.md");

    expect(screen.getByTestId("wiki-core-doc-memory.md")).toBeInTheDocument();
    expect(screen.getByTestId("wiki-core-doc-identity.md")).toBeInTheDocument();
    expect(screen.getByTestId("wiki-core-doc-soul.md")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Edit" }));
    expect(await screen.findByLabelText("memory.md content")).toBeInTheDocument();
    await waitFor(() => expect(onConsumed).toHaveBeenCalled());
  });

  it("searches whole words inside every file and shows the matching line", async () => {
    render(<FilesWorkspace />);
    fireEvent.click(await screen.findByRole("tab", { name: /Personal wiki/i }));
    await screen.findByText("Travel Preferences");
    const search = screen.getByRole("searchbox", { name: "Search words in all files" });

    // "Austin" is only in the page text, never in its title or summary.
    fireEvent.change(search, { target: { value: "austin" } });
    expect(await screen.findByText("Austin", { selector: "mark" })).toBeInTheDocument();
    expect(screen.getByTestId("wiki-matched-line")).toHaveTextContent("Prefers morning flights from Austin.");
    expect(screen.queryByTestId("wiki-core-doc-memory.md")).toBeNull();

    // Part of a word is not a match.
    fireEvent.change(search, { target: { value: "aust" } });
    expect(await screen.findByText(/No file contains that/)).toBeInTheDocument();

    // Core files are searched too.
    fireEvent.change(search, { target: { value: "verified notes" } });
    expect(await screen.findByTestId("wiki-core-doc-soul.md")).toBeInTheDocument();
    expect(screen.queryByText("Travel Preferences")).toBeNull();
  });

  it("opens Edit memory from the toolbar", async () => {
    render(<FilesWorkspace />);
    fireEvent.click(await screen.findByRole("tab", { name: /Personal wiki/i }));
    const button = await screen.findByTestId("wiki-edit-memory-button");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByTestId("edit-memory-sheet")).toBeInTheDocument();
    expect(unwindBackLayer("/one/files")).toBe(true);
    await waitFor(() => expect(screen.queryByTestId("edit-memory-sheet")).toBeNull());
  });

  it("hydrates Personal Wiki overview and note detail from encrypted IDB offline without skeleton hangs", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "e5".repeat(32);
    session.vaultKey = realVaultKey;

    setFilesHostingCache("synthetic-owner", realVaultKey, "pod");
    setFilesWikiOverviewCache("synthetic-owner", {
      captureOptIn: false,
      migrationState: "wiki_primary_with_v1_rollback",
      migrationRevision: 2,
      pages: [
        {
          pageId: "wpg_1111222233334444",
          title: "Travel Preferences",
          folder: "topics",
          tldr: "Prefers morning flights",
          revision: 3,
          updatedAt: 1_760_000_000_000,
        },
      ],
      candidateReceipts: [],
    });
    setFilesWikiPageCache("synthetic-owner", "wpg_1111222233334444", {
      pageId: "wpg_1111222233334444",
      title: "Travel Preferences",
      folder: "topics",
      tldr: "Prefers morning flights",
      body: "- Prefers morning flights from Austin.",
      revision: 3,
      statusAsOf: "2026-11-15",
      claims: [
        {
          claimId: "wcl_1111222233334444",
          statement: "Prefers morning flights from Austin",
          status: "active",
          observedAt: "2026-11-15",
          origins: ["Conversation · 2026-11-15"],
        },
      ],
    });
    await flushEncryptedOwnerUiWritesForTests();

    evictInMemoryFilesCacheForTests("synthetic-owner");
    vi.mocked(ApiService.getPersonalAgentStatus).mockRejectedValue(
      new TypeError("Hub offline"),
    );
    files.wikiOverview.mockRejectedValue(new TypeError("Pod offline"));
    files.wikiPage.mockRejectedValue(new TypeError("Pod offline"));

    try {
      render(<FilesWorkspace initialFolder="personal-wiki" />);
      expect(await screen.findByText("Travel Preferences")).toBeInTheDocument();
      expect(screen.queryByText(/Checking your Personal wiki connection/)).toBeNull();
      expect(screen.queryByTestId("personal-wiki-cold-skeleton")).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: "Open Travel Preferences" }),
      );
      const sheet = await screen.findByTestId("files-markdown-document-sheet");
      expect(sheet).toHaveTextContent("Prefers morning flights from Austin");
      expect(files.wikiPage).not.toHaveBeenCalled();
    } finally {
      await deleteEncryptedOwnerUiRecords();
      session.vaultKey = "synthetic-memory-only";
      vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
        filesActivationAvailable: false,
        hostingMode: "byoc",
        state: "active",
      });
    }
  });

  it("allows opening cached Personal Wiki notes offline even when files:hosting:v1 is missing and unavailable=true", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "f6".repeat(32);
    session.vaultKey = realVaultKey;

    setFilesHostingCache("synthetic-owner", realVaultKey, "pod");
    setFilesWikiOverviewCache("synthetic-owner", {
      captureOptIn: false,
      migrationState: "wiki_primary_with_v1_rollback",
      migrationRevision: 1,
      pages: [
        {
          pageId: "wpg_offline_only",
          title: "Offline Note",
          folder: "topics",
          tldr: "Cached without hosting marker",
          revision: 2,
          updatedAt: 1_760_000_000_000,
        },
      ],
      candidateReceipts: [],
    });
    setFilesWikiPageCache("synthetic-owner", "wpg_offline_only", {
      pageId: "wpg_offline_only",
      title: "Offline Note",
      folder: "topics",
      tldr: "Cached without hosting marker",
      body: "- Readable even while hosting is unavailable.",
      revision: 2,
      statusAsOf: "2026-11-15",
      claims: [],
    });
    await flushEncryptedOwnerUiWritesForTests();
    await deleteEncryptedOwnerUiRecords("synthetic-owner", "files:hosting");

    evictInMemoryFilesCacheForTests("synthetic-owner");
    vi.mocked(ApiService.getPersonalAgentStatus).mockRejectedValue(
      new TypeError("Hub offline"),
    );
    files.wikiOverview.mockRejectedValue(new TypeError("Pod offline"));
    files.wikiPage.mockRejectedValue(new TypeError("Pod offline"));

    try {
      render(<FilesWorkspace initialFolder="personal-wiki" />);
      const openButton = await screen.findByRole("button", {
        name: "Open Offline Note",
      });
      expect(openButton).toBeEnabled();
      fireEvent.click(openButton);
      const sheet = await screen.findByTestId("files-markdown-document-sheet");
      expect(sheet).toHaveTextContent("Readable even while hosting is unavailable.");
      expect(files.wikiPage).not.toHaveBeenCalled();
    } finally {
      await deleteEncryptedOwnerUiRecords();
      session.vaultKey = "synthetic-memory-only";
      vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
        filesActivationAvailable: false,
        hostingMode: "byoc",
        state: "active",
      });
    }
  });

  it("keeps PersonalWikiPanel AbortSignal non-aborted when switching from empty root and aborts its own signal on unwind", async () => {
    files.list.mockResolvedValue({ entries: [], cursor: "" });
    const observedSignals: Array<AbortSignal | undefined> = [];
    const baseOverview = {
      captureOptIn: false,
      migrationState: "wiki_primary_with_v1_rollback" as const,
      migrationRevision: 2,
      pages: [
        {
          pageId: "wpg_1111222233334444",
          title: "Travel Preferences",
          folder: "topics",
          tldr: "Prefers morning flights",
          revision: 3,
          updatedAt: 1_760_000_000_000,
        },
      ],
      candidateReceipts: [],
    };
    files.wikiOverview.mockImplementation(async (signal?: AbortSignal) => {
      observedSignals.push(signal);
      if (signal?.aborted) {
        throw new DOMException("Aborted synchronously", "AbortError");
      }
      // Yield a microtask so any parent effect cleanup would already have aborted a stale ref signal.
      await Promise.resolve();
      if (signal?.aborted) {
        throw new DOMException("Aborted after parent cleanup", "AbortError");
      }
      return baseOverview;
    });

    render(<FilesWorkspace />);
    const wikiFolderButton = await screen.findByRole("tab", {
      name: "Personal wiki",
    });
    fireEvent.click(wikiFolderButton);

    await screen.findByText("Travel Preferences");
    expect(observedSignals.length).toBeGreaterThanOrEqual(1);
    expect(observedSignals.every((sig) => sig !== undefined && !sig.aborted)).toBe(true);

    // Unmounting back to root must abort PersonalWikiPanel's own signal cleanly.
    expect(unwindBackLayer("/one/files")).toBe(true);
    await waitFor(() =>
      expect(screen.queryByTestId("files-personal-wiki-view")).toBeNull(),
    );
    expect(observedSignals[0]?.aborted).toBe(true);
  });
});
