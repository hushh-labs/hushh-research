import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const edits = vi.hoisted(() => ({ propose: vi.fn(), save: vi.fn(), wiki: vi.fn() }));
vi.mock("@/lib/agent/memory-edit", () => ({
  MemoryEditError: class extends Error {},
  proposeMemoryEdit: edits.propose,
  saveMemoryEdit: edits.save,
  applyMemoryEditToWiki: edits.wiki,
}));
import { EditMemorySheet } from "@/components/files/edit-memory-sheet";

const onSaved = vi.fn(async () => undefined);
const open = () =>
  render(<EditMemorySheet open onOpenChange={() => undefined} ownerId="owner" vaultKey="key" getToken={() => "token"} onSaved={onSaved} />);
const ask = (text: string) => {
  const box = screen.getByRole("textbox", { name: "Describe what you want to change in your memory" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};
const proposal = (changes: unknown[]) => ({ changes, uncheckedFiles: 0, credentialsOmitted: false });
const remove = (before: string) => ({ kind: "remove", before });

beforeEach(() => {
  vi.clearAllMocks();
  edits.propose.mockReset();
  edits.save.mockReset().mockResolvedValue({ wiki: true });
  edits.wiki.mockResolvedValue({ uncheckedFiles: 0, unlisted: [] });
});

describe("EditMemorySheet", () => {
  it("says the memory is already empty when there is nothing to forget", async () => {
    edits.propose.mockResolvedValue({ ...proposal([]), alreadyEmpty: true });
    open(); ask("delete all my memory");
    expect(await screen.findByText("Your memory is already empty, so there's nothing to delete.")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
  });

  it("saves an addition straight away and refreshes the files", async () => {
    edits.propose.mockResolvedValue(proposal([{ kind: "add", text: "Likes tea", section: "Food" }]));
    open(); ask("I like tea");
    expect(await screen.findByText("Added 1 fact.")).toBeInTheDocument();
    expect(edits.save).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("asks before removing, and saves only the ticked facts", async () => {
    edits.propose.mockResolvedValue(proposal([remove("Lives in Delhi"), remove("Likes tea")]));
    open(); ask("forget delhi");
    expect(await screen.findByText("Remove these 2 facts?")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("checkbox")[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Removed 1 fact.")).toBeInTheDocument();
    expect(edits.save).toHaveBeenCalledWith(expect.anything(), [remove("Lives in Delhi")]);
  });

  it("changes nothing on Cancel", async () => {
    edits.propose.mockResolvedValue(proposal([remove("Lives in Delhi")]));
    open(); ask("forget delhi");
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Okay, nothing changed.")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
  });

  it("leaves the wiki alone for owners who only have memory.md", async () => {
    edits.save.mockResolvedValue({ wiki: false });
    edits.propose.mockResolvedValue(proposal([{ kind: "add", text: "Likes tea", section: "Food" }]));
    open(); ask("I like tea");
    expect(await screen.findByText("Added 1 fact.")).toBeInTheDocument();
    expect(edits.wiki).not.toHaveBeenCalled();
  });

  it("says when only memory.md was updated and retries just the wiki", async () => {
    edits.propose.mockResolvedValue(proposal([{ kind: "add", text: "Likes tea", section: "Food" }]));
    edits.wiki.mockRejectedValueOnce(new Error("503"));
    open(); ask("I like tea");
    expect(await screen.findByText("memory.md is updated, but the wiki files aren't yet.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Added 1 fact.")).toBeInTheDocument();
    expect(edits.save).toHaveBeenCalledTimes(1);
  });
});
