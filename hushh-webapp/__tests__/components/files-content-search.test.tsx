import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, fileEntry } from "../fixtures/files-workspace";
import { FilesWorkspace } from "@/components/files/files-workspace";
import { ApiService } from "@/lib/services/api-service";
import { matchedLine } from "@/lib/files/matched-line";

const search = vi.fn();
const elsewhere = fileEntry({ id: "e".repeat(32), name: "groceries.txt", parent: "f".repeat(32) });

describe("Files screen search inside files", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(files, { search });
    files.list.mockResolvedValue({
      entries: [fileEntry({ id: "a".repeat(32), name: "taxes.pdf" })],
      cursor: "",
    });
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });

  it("shows a file whose words match, with the matching line under its name", async () => {
    search.mockResolvedValue([
      { ...elsewhere, match: "content", matchedLine: "book the dentist on friday" },
    ]);
    render(<FilesWorkspace />);
    await screen.findByText("taxes.pdf");
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: "dentist" } });
    const results = await screen.findByTestId("files-search-results", {}, { timeout: 2000 });
    expect(within(results).getByText("groceries.txt")).toBeInTheDocument();
    expect(within(results).getByText("book the dentist on friday")).toBeInTheDocument();
    expect(search).toHaveBeenCalledWith("dentist", expect.any(AbortSignal));
    expect(screen.queryByText(/No files match/i)).toBeNull();
  });

  it("does not ask the agent for one letter", async () => {
    render(<FilesWorkspace />);
    await screen.findByText("taxes.pdf");
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: "d" } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(search).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId("files-search-results")).toBeNull());
  });
});

describe("matchedLine", () => {
  it("matches the agent's rule: phrase first, then all words", () => {
    expect(matchedLine("a\nPay the RENT today\nb", "rent")).toBe("Pay the RENT today");
    expect(matchedLine("today pay rent", "rent today")).toBe("today pay rent");
    expect(matchedLine("nothing", "rent")).toBeNull();
    expect(matchedLine("x".repeat(400) + " rent", "rent")?.startsWith("…")).toBe(true);
  });
});
