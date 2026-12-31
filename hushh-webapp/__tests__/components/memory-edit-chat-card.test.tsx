import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const edits = vi.hoisted(() => ({ propose: vi.fn(), save: vi.fn(), resolveConflict: vi.fn(), wiki: vi.fn() }));
vi.mock("@/lib/agent/memory-edit", () => ({
  MemoryEditError: class extends Error {},
  proposeMemoryEdit: edits.propose,
  saveMemoryEdit: edits.save,
  resolveMemoryEditConflict: edits.resolveConflict,
  applyMemoryEditToWiki: edits.wiki,
}));
const session = vi.hoisted(() => ({ owner: "owner" as string | null, epochOk: true }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => (session.owner ? { userId: session.owner, generation: 1 } : null),
}));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => 7,
  isVaultSessionEpochCurrent: (epoch: number) => session.epochOk && epoch === 7,
}));
import { MemoryEditChatCard } from "@/components/agent/memory-edit-chat-card";
import { consumeMemoryEdit, requestMemoryEdit, subscribeMemoryEditSaved } from "@/lib/agent/memory-edit-handoff";

const onSaved = vi.fn();
const onDone = vi.fn();
const handoff = { id: "edit-1", ownerId: "owner", vaultEpoch: 7, returnTo: "/one/files" };
const open = () =>
  render(<MemoryEditChatCard handoff={handoff} vaultKey="key" getToken={() => "token"} messagesReady onDone={onDone} />);
const ask = (text: string) => {
  const box = screen.getByRole("textbox", { name: "Describe what you want to change in your memory" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};
const proposal = (changes: unknown[]) => ({ changes, uncheckedFiles: 0, credentialsOmitted: false });
const remove = (before: string) => ({ kind: "remove", before });

beforeEach(() => {
  vi.clearAllMocks();
  session.owner = "owner";
  session.epochOk = true;
  edits.propose.mockReset();
  edits.save.mockReset().mockResolvedValue({ wiki: true });
  edits.resolveConflict.mockReset().mockResolvedValue({ ok: true });
  edits.wiki.mockResolvedValue({ uncheckedFiles: 0, unlisted: [] });
});

describe("memory edit handoff", () => {
  it("opens once, and only for the owner and vault session that asked", () => {
    expect(requestMemoryEdit({ ownerId: "owner", returnTo: "/one/files" })).toBe(true);
    expect(consumeMemoryEdit()).toMatchObject({ ownerId: "owner", returnTo: "/one/files" });
    expect(consumeMemoryEdit()).toBeNull();
    requestMemoryEdit({ ownerId: "owner", returnTo: "/one/files" });
    session.owner = "someone-else";
    expect(consumeMemoryEdit()).toBeNull();
    session.owner = "owner";
    requestMemoryEdit({ ownerId: "owner", returnTo: "/one/files" });
    session.epochOk = false;
    expect(consumeMemoryEdit()).toBeNull();
    expect(requestMemoryEdit({ ownerId: "another", returnTo: "/one/files" })).toBe(false);
  });

  it("never carries a way out of the app", () => {
    for (const returnTo of ["https://example.com", "//example.com", "/\\example.com"]) {
      requestMemoryEdit({ ownerId: "owner", returnTo });
      expect(consumeMemoryEdit()?.returnTo).toBe("/");
    }
  });
});

describe("MemoryEditChatCard", () => {
  it("saves nothing once the vault session that opened it has ended", async () => {
    edits.propose.mockResolvedValue(proposal([remove("Lives in Delhi")]));
    open(); ask("forget delhi");
    const confirm = await screen.findByRole("button", { name: "Confirm" });
    session.epochOk = false;
    fireEvent.click(confirm);
    expect(await screen.findByText("Unlock your vault, then try again.")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
  });

  it("stops an unanswered request when it closes", async () => {
    edits.propose.mockReturnValue(new Promise(() => undefined));
    const view = open(); ask("forget delhi");
    await waitFor(() => expect(edits.propose).toHaveBeenCalled());
    view.unmount();
    expect(edits.propose.mock.calls[0]![0].signal.aborted).toBe(true);
  });

  it("says the memory is already empty when there is nothing to forget", async () => {
    edits.propose.mockResolvedValue({ ...proposal([]), alreadyEmpty: true });
    open(); ask("delete all my memory");
    expect(await screen.findByText("Your memory is already empty, so there's nothing to delete.")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
  });

  it("saves an addition straight away and refreshes the files", async () => {
    edits.propose.mockResolvedValue(proposal([{ kind: "add", text: "Likes tea", section: "Food" }]));
    const stop = subscribeMemoryEditSaved(onSaved);
    open(); ask("I like tea");
    expect(await screen.findByText("Added 1 fact.")).toBeInTheDocument();
    expect(edits.save).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith("owner");
    stop();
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

  it("surfaces Pending conflict questions when a proposal has only pendingConflicts (never falsely saying nothing changed)", async () => {
    const conflict = {
      id: "about:abc:123",
      page: "about",
      existing: "- Has no kids",
      proposed: "- Expecting a baby in June",
      baseRevisionHash: "s1:0123456789abcdef",
      baseUpdated: "2026-12-31",
      question: 'Replace "Has no kids" with "Expecting a baby in June" on About?',
    };
    edits.propose.mockResolvedValue({ ...proposal([]), pendingConflicts: [conflict] });
    open(); ask("We're having a baby in June");
    expect(await screen.findByText(conflict.question)).toBeInTheDocument();
    expect(screen.queryByText("Nothing in your memory needed changing.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(await screen.findByText('Updated "Has no kids" to "Expecting a baby in June".')).toBeInTheDocument();
    expect(edits.resolveConflict).toHaveBeenCalledWith(expect.anything(), conflict);
  });

  it("refreshes a stale Pending conflict card with the current line instead of announcing a false update", async () => {
    const staleConflict = {
      id: "about:abc:123",
      page: "about",
      existing: "- Is 30 years old",
      proposed: "- Is 31 years old",
      baseRevisionHash: "s1:0123456789abcdef",
      baseUpdated: "2026-12-31",
      question: 'Replace "Is 30 years old" with "Is 31 years old" on about?',
    };
    const refreshedConflict = {
      ...staleConflict,
      id: "about:xyz:999",
      existing: "- Is 32 years old",
      question: 'Replace "Is 32 years old" with "Is 31 years old" on about?',
    };
    edits.propose.mockResolvedValue({ ...proposal([]), pendingConflicts: [staleConflict] });
    edits.resolveConflict.mockResolvedValueOnce({ ok: false, reason: "stale_revision", refreshed: refreshedConflict });
    open(); ask("I turned 31");
    expect(await screen.findByText(staleConflict.question)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(await screen.findByText(refreshedConflict.question)).toBeInTheDocument();
    expect(screen.queryByText(/Updated "Is 30 years old"/)).not.toBeInTheDocument();
  });

  it("keeps existing memory intact when Keep existing is clicked on a Pending conflict", async () => {
    const conflict = {
      id: "about:def:456",
      page: "about",
      existing: "- Eats chicken often",
      proposed: "- Is vegetarian",
      baseRevisionHash: "s1:0123456789abcdef",
      baseUpdated: "2026-12-31",
      question: 'Replace "Eats chicken often" with "Is vegetarian" on About?',
    };
    edits.propose.mockResolvedValue({ ...proposal([]), pendingConflicts: [conflict] });
    open(); ask("I am vegetarian now");
    expect(await screen.findByText(conflict.question)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep existing" }));
    expect(await screen.findByText("Okay, kept your existing memory.")).toBeInTheDocument();
    expect(edits.save).not.toHaveBeenCalled();
  });
});
