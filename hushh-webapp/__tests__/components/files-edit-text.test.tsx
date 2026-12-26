import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { files, fileEntry } from "../fixtures/files-workspace";
import { toast } from "sonner";
import { FilesWorkspace } from "@/components/files/files-workspace";
import { ApiService } from "@/lib/services/api-service";
import { FILE_SAVE_COPY } from "@/lib/files/use-file-text-save";

const note = fileEntry({ id: "c".repeat(32), name: "notes.txt", revision: 4 });
const readText = vi.fn(async () => "first draft");
const replaceText = vi.fn();

async function openEditor(name = "notes.txt") {
  render(<FilesWorkspace />);
  fireEvent.click(await screen.findByText(name));
  await waitFor(() => expect(readText).toHaveBeenCalled());
  return screen.findByRole("tab", { name: "Edit" }).catch(() => null);
}

describe("Edit an uploaded text file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(files, { readText, replaceText });
    files.list.mockResolvedValue({ entries: [note], cursor: "" });
    vi.mocked(ApiService.getPersonalAgentStatus).mockResolvedValue({
      filesActivationAvailable: false,
      hostingMode: "byoc",
      state: "active",
    });
  });

  it("saves edited text as a new version", async () => {
    replaceText.mockResolvedValueOnce({ ...note, revision: 5 });
    const edit = await openEditor();
    expect(edit).not.toBeNull();
    fireEvent.click(edit!);
    const box = await screen.findByRole("textbox", { name: "notes.txt content" });
    fireEvent.change(box, { target: { value: "second draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes.txt" }));
    await waitFor(() =>
      expect(replaceText).toHaveBeenCalledWith(note, "second draft", undefined),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(FILE_SAVE_COPY.saved, expect.anything()));
  });

  it("keeps the person's text when a newer version exists and says so", async () => {
    replaceText.mockRejectedValueOnce(new Error("FILES_REVISION_CONFLICT"));
    const edit = await openEditor();
    fireEvent.click(edit!);
    const box = await screen.findByRole("textbox", { name: "notes.txt content" });
    fireEvent.change(box, { target: { value: "my careful edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes.txt" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(FILE_SAVE_COPY.conflict, expect.anything()),
    );
    expect(screen.getByRole("textbox", { name: "notes.txt content" })).toHaveValue(
      "my careful edit",
    );
  });

  it("does not offer Edit for files the editor cannot save", async () => {
    files.list.mockResolvedValue({
      entries: [fileEntry({ id: "d".repeat(32), name: "data.json" })],
      cursor: "",
    });
    const edit = await openEditor("data.json");
    expect(edit).toBeNull();
  });
});
