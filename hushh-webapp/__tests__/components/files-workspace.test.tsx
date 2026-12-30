import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attempts, files, fileEntry, session, filesReady, chooseFilesOption } from "../fixtures/files-workspace";
import { FilesWorkspace } from "@/components/files/files-workspace";
import type { FileEntry } from "@/lib/files/service";
import { FilesLocalError } from "@/lib/files/local-error";
import { toast } from "sonner";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import {
  evictInMemoryFilesCacheForTests,
  setFilesHostingCache,
  setFilesListCache,
} from "@/lib/files/files-cache";
import {
  deleteEncryptedOwnerUiRecords,
  flushEncryptedOwnerUiWritesForTests,
  inspectRawMemoryUiCacheForTests,
} from "@/lib/storage/encrypted-owner-ui-cache";

describe("Files form submission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.list.mockReset();
    files.list.mockResolvedValue({ entries: [], cursor: "" });
    files.mutate.mockResolvedValue({});
    files.upload.mockReset();
    files.organize.mockReset();
    files.settings.mockResolvedValue({
      revision: 1,
      analysis: false,
      automatic: false,
      excluded: [],
    });
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });
  it("opens the replacement owner's library without using its Firebase UID as storage ownership", async () => {
    session.ownerId = "acct_" + "a".repeat(32);
    publishValidatedAuthSessionPrincipal({ firebaseUid: "synthetic-owner", ownerId: session.ownerId, accountGeneration: 1 });
    render(<FilesWorkspace />);
    await waitFor(() => expect(files.list).toHaveBeenCalled());
    await filesReady();
    expect(screen.queryByTestId("files-recent")).toBeNull();
  });

  it("waits for the initial library read before enabling file actions", async () => {
    let completeRead!: (value: {
      entries: FileEntry[];
      cursor: string;
    }) => void;
    files.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeRead = resolve;
        }),
    );
    render(<FilesWorkspace />);
    const create = await screen.findByRole("button", { name: "Upload", exact: true });
    expect(create).toBeDisabled();
    fireEvent.click(create);
    expect(files.createFolder).not.toHaveBeenCalled();
    await waitFor(() => expect(files.list).toHaveBeenCalled());
    completeRead({ entries: [], cursor: "" });
    await waitFor(() => expect(create).toBeEnabled());
  });
  it("serializes the two initial reads for a one-slot owner pod", async () => {
    let completeRead!: (value: {
      entries: FileEntry[];
      cursor: string;
    }) => void;
    files.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeRead = resolve;
        }),
    );
    render(<FilesWorkspace />);
    expect(files.settings).not.toHaveBeenCalled();
    await waitFor(() => expect(files.list).toHaveBeenCalled());
    completeRead({ entries: [], cursor: "" });
    await waitFor(() => expect(files.settings).toHaveBeenCalledTimes(1));
  });
  it("recovers one failed cold library read without changing pod authority", async () => {
    files.list.mockRejectedValueOnce(new TypeError("Connection interrupted"));
    render(<FilesWorkspace />);
    await waitFor(() => expect(files.list).toHaveBeenCalledTimes(2));
    await filesReady();
    expect(
      screen.queryByText(/Couldn't reach Files right now/),
    ).toBeNull();
  });
  it("shows the clean non-jargon retry card after bounded transient retries fail", async () => {
    files.list.mockRejectedValue(new TypeError("Cold connection"));
    render(<FilesWorkspace />);
    await screen.findByText(
      /Couldn't reach Files right now/,
      {},
      { timeout: 5000 },
    );
    expect(files.list).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.getByRole("link", { name: "Hosting" })).toHaveAttribute(
      "href",
      "/one/profile/hosting",
    );
    expect(screen.queryByText(/Reconnect pod/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Upload", exact: true })).toBeDisabled();
  });
  it("ends the Files loading state when the library read never settles", async () => {
    vi.useFakeTimers();
    try {
      files.list.mockImplementation(() => new Promise(() => {}));
      render(<FilesWorkspace />);
      await act(async () => {});
      expect(files.list).toHaveBeenCalled();
      const signal = files.list.mock.calls.at(-1)?.[3] as AbortSignal;
      expect(signal.aborted).toBe(false);

      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });

      expect(signal.aborted).toBe(true);
      expect(screen.getByText("Couldn't reach Files right now.")).toBeVisible();
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
      expect(screen.queryByText("Opening Files")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("silently wakes a sleeping sandbox with a calm warming state and loads entries without error UI", async () => {
    files.list
      .mockRejectedValueOnce(new Error("SANDBOX_WAKING"))
      .mockRejectedValueOnce(new Error("POD_CHALLENGE_REFUSED:SANDBOX_WAKING"))
      .mockResolvedValueOnce({
        entries: [fileEntry({ id: "doc-1", name: "Roadmap.md" })],
        cursor: "",
      });
    render(<FilesWorkspace wakeRetryDelaysMs={[10, 10, 0]} />);
    await screen.findByTestId("files-warming-status");
    expect(screen.getByText("Waking your private library")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't reach Files right now/)).toBeNull();
    expect(screen.queryByText(/Reconnect pod/i)).toBeNull();
    await screen.findByText("Roadmap.md");
    expect(screen.queryByTestId("files-warming-status")).toBeNull();
  });
  it("keeps cached encrypted entries visible while the sandbox wakes in the background", async () => {
    setFilesHostingCache(session.ownerId, session.vaultKey, "pod");
    setFilesListCache(session.ownerId, "root", "", false, {
      entries: [fileEntry({ id: "cached-1", name: "CachedBrief.pdf" })],
      cursor: "",
      chunkBytes: 1024,
    });
    files.list
      .mockRejectedValueOnce(new Error("SANDBOX_WAKING"))
      .mockResolvedValueOnce({
        entries: [fileEntry({ id: "cached-1", name: "CachedBrief.pdf" })],
        cursor: "",
      });
    render(<FilesWorkspace wakeRetryDelaysMs={[10, 0]} />);
    expect(screen.getByText("CachedBrief.pdf")).toBeInTheDocument();
    expect(screen.queryByTestId("files-warming-status")).toBeNull();
    expect(screen.queryByText(/Couldn't reach Files right now/)).toBeNull();
    await waitFor(() => expect(files.list).toHaveBeenCalledTimes(2));
    evictInMemoryFilesCacheForTests();
  });
  it("does not retry an authorization refusal", async () => {
    files.list.mockRejectedValueOnce(new Error("POD_DIRECT_OWNER_MISMATCH"));
    render(<FilesWorkspace />);
    await screen.findByText(/Couldn't reach Files right now/);
    expect(files.list).toHaveBeenCalledTimes(1);
  });
  it("explains when an existing pod has not enabled Files", async () => {
    files.list.mockRejectedValueOnce(new Error("FILES_NOT_ENABLED"));
    render(<FilesWorkspace />);
    await screen.findByText(
      "Files is not enabled yet. Review setup below.",
    );
    expect(files.list).toHaveBeenCalledTimes(1);
  });
  it("submits a new folder from Save using the shared button's real behavior", async () => {
    render(<FilesWorkspace />);
    await filesReady();
    await chooseFilesOption("New folder");
    fireEvent.change(
      screen.getByRole("textbox", { name: "Name", exact: true }),
      {
        target: { value: "Synthetic folder" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save", exact: true }));
    await waitFor(() =>
      expect(files.createFolder).toHaveBeenCalledExactlyOnceWith(
        "Synthetic folder",
        "root",
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Name", exact: true }),
      ).toBeNull(),
    );
  });

  it("moves into a nested folder discovered after an empty cursor page", async () => {
    const source: FileEntry = fileEntry({
      id: "source-file",
      name: "source.txt",
      receivedHash: "synthetic-hash",
      revision: 3,
    });
    const later: FileEntry = fileEntry({
      ...source,
      id: "later-folder",
      name: "Later",
      originalName: "Later",
      kind: "folder",
      size: 0,
      received: 0,
    });
    const nested: FileEntry = fileEntry({
      ...later,
      id: "nested-folder",
      name: "Nested",
      originalName: "Nested",
      parent: later.id,
    });
    files.list
      .mockResolvedValueOnce({ entries: [source], cursor: "" })
      .mockResolvedValueOnce({ entries: [], cursor: "next-page" })
      .mockResolvedValueOnce({ entries: [later], cursor: "" })
      .mockResolvedValueOnce({ entries: [nested], cursor: "" })
      .mockResolvedValueOnce({ entries: [], cursor: "" });

    render(<FilesWorkspace />);
    const actions = await screen.findByRole("button", {
      name: "Actions for source.txt",
    });
    fireEvent.keyDown(actions, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move" }));
    const more = await screen.findByRole("button", {
      name: "Load more folders",
    });
    expect(screen.getByRole("button", { name: "Move here" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Open Later" })).toBeNull();
    fireEvent.click(more);
    fireEvent.click(await screen.findByRole("button", { name: "Open Later" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open Nested" }));
    const moveHere = screen.getByRole("button", { name: "Move here" });
    await waitFor(() => expect(moveHere).toBeEnabled());
    fireEvent.click(moveHere);

    await waitFor(() =>
      expect(files.mutate).toHaveBeenCalledExactlyOnceWith(
        source,
        "move",
        { parent: nested.id },
        expect.any(AbortSignal),
      ),
    );
    expect(files.list).toHaveBeenCalledWith(
      "root",
      "next-page",
      false,
      expect.any(AbortSignal),
    );
    expect(files.list).toHaveBeenCalledWith(
      later.id,
      "",
      false,
      expect.any(AbortSignal),
    );
    expect(files.list).toHaveBeenCalledWith(
      nested.id,
      "",
      false,
      expect.any(AbortSignal),
    );
  });

  it.each([
    ["completed", "Organization already finished"],
    ["cancelled", "Cancellation requested"],
  ])(
    "reports the server's %s result after organization cancellation",
    async (state, message) => {
      const entry: FileEntry = fileEntry({
        id: "synthetic-job",
        name: "notes.txt",
        receivedHash: "synthetic-hash",
        organization: { state: "queued" },
      });
      files.list.mockResolvedValue({ entries: [entry], cursor: "" });
      files.organize.mockResolvedValue({ id: entry.id, state });
      render(<FilesWorkspace />);
      const cancel = await screen.findByRole("button", {
        name: "Cancel organization",
      });
      await waitFor(() => expect(cancel).toBeEnabled());
      fireEvent.click(cancel);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith(message));
      expect(files.organize).toHaveBeenCalledExactlyOnceWith(
        entry.id,
        true,
        expect.any(AbortSignal),
      );
      expect(toast.success).not.toHaveBeenCalledWith("Organization cancelled");
    },
  );

  // QA 18 Dec F13: Upload is a primary flow commit; it uses the 40px
  // prominent button height, the same as its 40px toolbar icon siblings.
  it("sizes Upload as the 40px prominent primary button", async () => {
    render(<FilesWorkspace />);
    const upload = await screen.findByRole("button", { name: "Upload", exact: true });
    expect(upload.className).toContain("h-10");
    expect(upload.className).not.toContain("h-[50px]");
    expect(upload.className).not.toContain("h-9");
  });

  // QA 18 Dec F15: Files and Personal wiki are two folders of one workspace,
  // so their switch is the compact secondary strip, not the hub tab strip.
  it("puts both tabs in one swipe area and keeps the saved files beside the wiki", async () => {
    const saved = { entries: [fileEntry({ id: "kept", name: "Kept.pdf" })], cursor: "" };
    setFilesHostingCache(session.ownerId, session.vaultKey, "pod");
    setFilesListCache(session.ownerId, "root", "", false, { ...saved, chunkBytes: 1024 });
    files.list.mockResolvedValue(saved);
    render(<FilesWorkspace />);
    await screen.findByText("Kept.pdf");
    const tablist = within(await screen.findByTestId("files-section-switcher")).getByRole("tablist");
    fireEvent.click(within(tablist).getByRole("tab", { name: "Personal wiki" }));
    await screen.findByTestId("files-personal-wiki-view");
    expect(screen.getByText("Kept.pdf").closest('[role="tabpanel"]')).toHaveAttribute("aria-hidden", "true");
    evictInMemoryFilesCacheForTests();
  });

  it("keeps every opened page when the list refreshes", async () => {
    files.list.mockImplementation((async (_parent?: string, cursor?: string) =>
      cursor
        ? { entries: [fileEntry({ id: "two", name: "Two.pdf" })], cursor: "" }
        : { entries: [fileEntry({ id: "one", name: "One.pdf" })], cursor: "next" }) as typeof files.list);
    render(<FilesWorkspace />);
    await screen.findByText("One.pdf");
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await screen.findByText("Two.pdf");
    await filesReady();
    const reads = files.list.mock.calls.length;
    await chooseFilesOption("Refresh");
    await waitFor(() => expect(files.list.mock.calls.length).toBe(reads + 2));
    expect(screen.getByText("Two.pdf")).toBeInTheDocument();
  });

  it("keeps the Files upload link and picker out of Personal wiki", async () => {
    render(<FilesWorkspace initialFolder="personal-wiki" initialAction="upload" />);
    await screen.findByTestId("files-personal-wiki-view");
    expect(screen.queryByLabelText("Choose a file to upload")).toBeNull();
    expect(screen.queryByTestId("files-link-notice")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(await screen.findByLabelText("Choose a file to upload")).toBeInTheDocument();
    expect(screen.getByTestId("files-link-notice")).toHaveAttribute("data-notice", "upload");
    expect(files.upload).not.toHaveBeenCalled();
  });

  // QA 18 Dec Fx1: the label read 100% while the bar was nearly empty. Both
  // now come from one value, and a failure keeps the last real percent.
  it("draws the upload bar and its label from the same percent", async () => {
    let report: (received: number) => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    files.upload.mockImplementation(
      (_file: File, _parent: string, onProgress: (received: number) => void) => {
        report = onProgress;
        return new Promise((_resolve, reject) => { fail = reject; });
      },
    );
    render(<FilesWorkspace />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Upload", exact: true })).toBeEnabled(),
    );
    fireEvent.change(screen.getByLabelText("Choose a file to upload"), {
      target: { files: [new File(["0123456789"], "notes.txt")] },
    });
    await waitFor(() => expect(files.upload).toHaveBeenCalled());
    await act(async () => { report(4); });
    const bar = await screen.findByRole("progressbar", { name: "Upload progress for notes.txt" });
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("Uploading 40%")).toBeInTheDocument();
    expect(screen.getByTestId("files-upload-progress-fill").style.transform).toBe("scaleX(0.4)");
    await act(async () => { report(10); });
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText("Uploading 100%")).toBeInTheDocument();
    expect(screen.getByTestId("files-upload-progress-fill").style.transform).toBe("scaleX(1)");
    await act(async () => { fail(new TypeError("Connection interrupted")); });
    await waitFor(() =>
      expect(screen.getByRole("progressbar", { name: "Upload progress for notes.txt" }))
        .toHaveAttribute("aria-valuenow", "100"),
    );
  });

  it("keeps a committed upload distinct from unconfirmed organization", async () => {
    files.upload.mockResolvedValue(fileEntry({
      size: 9, received: 9, organization: { state: "unconfirmed" },
    }));
    render(<FilesWorkspace />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Upload", exact: true }),
      ).toBeEnabled(),
    );
    fireEvent.change(screen.getByLabelText("Choose a file to upload"), {
      target: { files: [new File(["synthetic"], "notes.txt")] },
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Upload complete; organization could not be confirmed",
      ),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(attempts.capture).toHaveBeenCalledExactlyOnceWith("files.upload", "synthetic-owner");
    expect(attempts.started).toHaveBeenCalledOnce();
    expect(attempts.settled).toHaveBeenCalledExactlyOnceWith("returned");
  });

  it.each([
    new TypeError("Connection interrupted"),
    new FilesLocalError("Upload paused. Select the same file to resume."),
  ])(
    "discovers an interrupted upload and resumes its retained file identity (%s)",
    async (failure) => {
      const entry: FileEntry = fileEntry({
        id: "synthetic-file",
        name: "upload.txt",
        received: 4,
        receivedHash: "synthetic-hash",
        state: "uploading",
        revision: 2,
      });
      files.upload
        .mockImplementationOnce(async () => {
          files.list.mockResolvedValue({ entries: [entry], cursor: "" });
          throw failure;
        })
        .mockResolvedValueOnce({ ...entry, received: entry.size, state: "ready" });
      render(<FilesWorkspace />);
      await waitFor(() => expect(files.list).toHaveBeenCalled());
      const input = screen.getByLabelText("Choose a file to upload");
      const file = new File(["12345678"], "upload.txt");
      fireEvent.change(input, { target: { files: [file] } });
      const resume = await screen.findByRole("button", {
        name: "Resume upload",
        exact: true,
      });
      await waitFor(() => expect(resume).not.toBeDisabled());
      expect(attempts.started).toHaveBeenCalledOnce();
      expect(attempts.settled).not.toHaveBeenCalled();
      if (failure instanceof FilesLocalError)
        expect(toast.error).toHaveBeenCalledWith(failure.message);
      fireEvent.click(resume);
      fireEvent.change(input, { target: { files: [file] } });
      await waitFor(() => expect(files.upload).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(attempts.settled).toHaveBeenCalledExactlyOnceWith("returned"));
      expect(attempts.started).toHaveBeenCalledTimes(2);
      expect(files.upload.mock.calls[1][4]).toEqual(entry);
      expect(files.createFolder).not.toHaveBeenCalled();
    },
  );

  it("hydrates root and nested folders from encrypted IDB offline without skeleton hangs or wiping hosting cache", async () => {
    await deleteEncryptedOwnerUiRecords();
    const realVaultKey = "d4".repeat(32);
    session.vaultKey = realVaultKey;
    publishValidatedAuthSessionPrincipal({
      firebaseUid: "synthetic-owner",
      ownerId: "synthetic-owner",
      accountGeneration: 0,
    });

    const folderEntry = fileEntry({
      id: "folder-1",
      name: "Projects",
      originalName: "Projects",
      kind: "folder",
      size: 0,
      received: 0,
    });
    const rootFile = fileEntry({
      id: "root-file-1",
      name: "root-notes.txt",
      originalName: "root-notes.txt",
    });
    const nestedFile = fileEntry({
      id: "nested-file-1",
      name: "project-brief.md",
      originalName: "project-brief.md",
      parent: "folder-1",
    });

    setFilesHostingCache("synthetic-owner", realVaultKey, "pod");
    setFilesListCache("synthetic-owner", "root", "", false, {
      entries: [folderEntry, rootFile],
      cursor: "",
    });
    setFilesListCache("synthetic-owner", "folder-1", "", false, {
      entries: [nestedFile],
      cursor: "",
    });
    await flushEncryptedOwnerUiWritesForTests();

    evictInMemoryFilesCacheForTests("synthetic-owner");
    vi.mocked(ApiService.getPersonalAgentStatus).mockRejectedValue(
      new TypeError("Hub offline"),
    );
    files.list.mockRejectedValue(new TypeError("Pod waking"));

    try {
      render(<FilesWorkspace />);
      expect(await screen.findByText("root-notes.txt")).toBeInTheDocument();
      expect(screen.queryByText(/Checking your Files connection/)).toBeNull();
      expect(screen.queryByTestId("files-cold-skeleton")).toBeNull();
      expect(
        inspectRawMemoryUiCacheForTests().has("synthetic-owner::files:hosting:v1"),
      ).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Projects" }));
      expect(await screen.findByText("project-brief.md")).toBeInTheDocument();
      expect(screen.queryByTestId("files-cold-skeleton")).toBeNull();
    } finally {
      await deleteEncryptedOwnerUiRecords();
      session.vaultKey = "synthetic-memory-only";
    }
  });

  it("anchors the bulk action bar with bottom-2 without duplicating scroll-root bottom clearance", async () => {
    files.list.mockResolvedValue({
      entries: [fileEntry({ id: "pick-1", name: "Pick.pdf" })],
      cursor: "",
    });
    render(<FilesWorkspace />);
    await screen.findByText("Pick.pdf");
    await filesReady();

    await chooseFilesOption("Select");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Pick.pdf" }));

    const bar = await screen.findByTestId("files-bulk-action-bar");
    expect(bar).toHaveTextContent("1 selected");
    expect(bar.className).toContain("sticky");
    expect(bar.className).toContain("bottom-2");
    expect(bar.className).not.toContain("--app-bottom-content-clearance");
  });
});
