import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, fileEntry } from "../fixtures/files-workspace";
import { DeleteForeverDialog } from "@/components/files/files-delete-forever";
import { FilesWorkspace } from "@/components/files/files-workspace";
import { ApiService } from "@/lib/services/api-service";
import type { FileEntry } from "@/lib/files/service";

const purge = vi.fn(async () => ({ operation: "purge", files: 1, folders: 0 }));
const trashed = [
  fileEntry({ id: "a".repeat(32), name: "old-notes.txt", state: "trashed", revision: 3 }),
  fileEntry({ id: "b".repeat(32), name: "draft.md", state: "trashed", revision: 2 }),
];

async function openTrash() {
  render(<FilesWorkspace />);
  const options = await screen.findByRole("button", { name: "Files options" });
  await waitFor(() => expect(options).toBeEnabled());
  fireEvent.keyDown(options, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Trash" }));
  await screen.findByRole("button", { name: "Actions for old-notes.txt" });
}

describe("Delete forever and Empty trash", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (files as unknown as { purge: typeof purge }).purge = purge;
    files.list.mockImplementation(
      async (_parent?: string, _cursor?: string, trash?: boolean) => ({
        entries: trash ? trashed : ([] as FileEntry[]),
        cursor: "",
      }),
    );
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });

  it("deletes one trashed file only after a confirmation that names it", async () => {
    await openTrash();
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for old-notes.txt" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete forever" }));
    const dialog = await screen.findByTestId("files-delete-forever-dialog");
    expect(dialog.textContent).toContain("Delete “old-notes.txt” forever?");
    expect(dialog.textContent).toContain("This cannot be undone.");
    expect(dialog.textContent).not.toMatch(/days/i);
    expect(purge).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete forever" }));
    await waitFor(() => expect(purge).toHaveBeenCalledTimes(1));
    expect(purge).toHaveBeenCalledWith(trashed[0], expect.any(AbortSignal));
  });

  it("keeps the file when the person backs out", async () => {
    await openTrash();
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for old-notes.txt" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete forever" }));
    const dialog = await screen.findByTestId("files-delete-forever-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep in Trash" }));
    expect(purge).not.toHaveBeenCalled();
  });

  it("empties Trash after one confirmation that states the count", async () => {
    await openTrash();
    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    const dialog = await screen.findByTestId("files-delete-forever-dialog");
    expect(dialog.textContent).toContain("Delete 2 items forever?");
    expect(dialog.textContent).not.toContain("Everything inside");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete forever" }));
    await waitFor(() => expect(purge).toHaveBeenCalledTimes(2));
  });

  it("says that a folder takes its contents with it", () => {
    render(
      <DeleteForeverDialog
        open
        onOpenChange={() => {}}
        subject="“Trips”"
        includesFolder
        busy={false}
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByTestId("files-delete-forever-dialog").textContent).toContain(
      "Everything inside a folder is deleted too. This cannot be undone.",
    );
  });

  it("offers neither control outside Trash", async () => {
    render(<FilesWorkspace />);
    await waitFor(() => expect(files.list).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Empty trash" })).toBeNull();
  });
});
