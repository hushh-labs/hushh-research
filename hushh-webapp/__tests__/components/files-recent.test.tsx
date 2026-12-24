import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, fileEntry } from "../fixtures/files-workspace";
import { FilesWorkspace } from "@/components/files/files-workspace";
import { ApiService } from "@/lib/services/api-service";

const overview = vi.hoisted(() => ({ pages: [] as unknown[] }));
vi.mock("@/lib/files/files-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/files/files-cache")>()),
  peekFilesWikiOverviewCache: () => overview,
}));

const recent = vi.fn();

describe("Recent on the first Files screen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(files, { recent });
    files.list.mockResolvedValue({ entries: [], cursor: "" });
    overview.pages = [
      { pageId: "p1", title: "Health", folder: "", tldr: "", revision: 1, updatedAt: 2_000 },
    ];
    recent.mockResolvedValue([
      { ...fileEntry({ id: "a".repeat(32), name: "lease.pdf" }), updatedAt: 3_000 },
      { ...fileEntry({ id: "b".repeat(32), name: "old.txt" }), updatedAt: 1_000 },
    ]);
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });

  it("mixes recent files from any folder with labelled wiki pages, newest first", async () => {
    render(<FilesWorkspace />);
    await waitFor(() => {
      const section = screen.getByTestId("files-recent");
      const rows = within(section).getAllByRole("button").map((row) => row.textContent);
      expect(rows).toEqual(["lease.pdf", "HealthWiki page", "old.txt"]);
    });
  });

  it("hides Recent while searching", async () => {
    render(<FilesWorkspace />);
    // Cached wiki rows can render before the pod's Recent response.
    await waitFor(() => {
      expect(within(screen.getByTestId("files-recent")).getByText("lease.pdf")).toBeInTheDocument();
    });
    const search = screen.getByRole("textbox", { name: "Search files and wiki" });
    fireEvent.change(search, { target: { value: "lease" } });
    expect(search).toHaveValue("lease");
    expect(screen.queryByTestId("files-recent")).toBeNull();

    fireEvent.change(search, { target: { value: "" } });
    expect(within(screen.getByTestId("files-recent")).getByText("lease.pdf")).toBeInTheDocument();
  });
});
