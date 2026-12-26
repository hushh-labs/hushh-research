import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, fileEntry } from "../fixtures/files-workspace";
import { FilesWorkspace } from "@/components/files/files-workspace";
import { ApiService } from "@/lib/services/api-service";
import { classifyFileLinkFailure } from "@/lib/files/file-link";

const FILE_ID = "0123456789abcdef0123456789abcdef";
const readText = vi.fn(async () => "Synthetic note body");

describe("Files links from chat cards and pasted URLs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    files.list.mockResolvedValue({ entries: [], cursor: "" });
    files.entry.mockReset();
    (files as unknown as { readText: typeof readText }).readText = readText;
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });

  it("says a malformed file link could not be found and offers a way on", async () => {
    const cleared = vi.fn();
    render(<FilesWorkspace initialFile="bogus-invalid-123" onLinkCleared={cleared} />);
    expect(await screen.findByText("This file could not be found.")).toBeInTheDocument();
    expect(files.entry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Search files" }));
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("files-link-notice")).toBeNull();
  });

  it("says a well-formed link to a deleted file could not be found", async () => {
    files.entry.mockRejectedValueOnce(new Error("FILES_NOT_FOUND"));
    render(<FilesWorkspace initialFile={FILE_ID} />);
    expect(await screen.findByText("This file could not be found.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Files" })).toBeInTheDocument();
  });

  it("does not claim the file is gone when the library only failed to answer", async () => {
    files.entry
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(fileEntry({ id: FILE_ID, name: "trip.md" }));
    render(<FilesWorkspace initialFile={FILE_ID} />);
    expect(await screen.findByText("Couldn't open this file right now.")).toBeInTheDocument();
    expect(screen.queryByText("This file could not be found.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("files-link-notice")).toBeNull();
  });

  it("opens the linked file in place", async () => {
    files.entry.mockResolvedValueOnce(fileEntry({ id: FILE_ID, name: "trip.md" }));
    render(<FilesWorkspace initialFile={FILE_ID} />);
    await waitFor(() => expect(files.entry).toHaveBeenCalledWith(FILE_ID, expect.anything()));
    await waitFor(() =>
      expect(readText).toHaveBeenCalledWith(
        expect.objectContaining({ id: FILE_ID }),
        expect.anything(),
      ),
    );
    expect(screen.queryByTestId("files-link-notice")).toBeNull();
  });

  it("offers Upload when chat sends the person here to add a file", async () => {
    render(<FilesWorkspace initialAction="upload" />);
    expect(await screen.findByText("Choose a file to save in Files.")).toBeInTheDocument();
    const notice = screen.getByTestId("files-link-notice");
    expect(within(notice).getByRole("button", { name: "Upload" })).toBeInTheDocument();
  });

  it("shows no link notice on an ordinary Files open", async () => {
    render(<FilesWorkspace />);
    await waitFor(() => expect(files.list).toHaveBeenCalled());
    expect(screen.queryByTestId("files-link-notice")).toBeNull();
    expect(files.entry).not.toHaveBeenCalled();
  });

  it("classifies refusals as missing and dropped reads as unavailable", () => {
    expect(classifyFileLinkFailure(new Error("FILES_NOT_FOUND"))).toBe("missing");
    expect(classifyFileLinkFailure(new Error("FILES_UNAVAILABLE:422"))).toBe("missing");
    expect(classifyFileLinkFailure(new Error("SANDBOX_WAKING"))).toBe("unavailable");
    expect(classifyFileLinkFailure(new Error("FILES_STORAGE_UNAVAILABLE"))).toBe("unavailable");
  });
});
