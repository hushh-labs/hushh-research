import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MemoryShareReview } from "@/components/agent/memory-share-review";
import { directMessageProposal } from "@/lib/agent/action-directive-summary";
import { memoryShareProposal, reviewedShare, stillSaved } from "@/lib/agent/memory-share";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";

const load = vi.hoisted(() => vi.fn());
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: load }));
const slots = { recipientName: "Asha", recipientPersonRef: "verified-1",
  clientMessageId: "11111111-aaaa-aaaa-aaaa-111111111111", memoryItems: ["City: Pune", "Likes tea"] };
const proposal = memoryShareProposal(slots)!;
const selection = { ...proposal, items: ["City: Pune"] };

it("fails closed on injected text, changed recipient or proposal, and empty approval", () => {
  expect(directMessageProposal({ ...slots, body: "All memories" })).toBeNull();
  expect(memoryShareProposal({ ...slots, body: "All memories" })).toBeNull();
  expect(memoryShareProposal({ ...slots, memoryItems: ["a\nb"] })).toBeNull();
  for (const change of [{ items: ["City: Pune", "Salary"] }, { personRef: "verified-2" },
    { name: "Bea" }, { clientMessageId: "new" }, { items: [] }]) {
    expect(reviewedShare(proposal, { ...selection, ...change })).toBeNull();
  }
  expect(reviewedShare(proposal)).toBeNull();
  expect(reviewedShare(proposal, selection)?.body).toBe("City: Pune");
});

it("rechecks exact membership and refuses a changed or missing fact", async () => {
  const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
  for (const [city, ok] of [["Pune", true], ["Pune East", false], ["London", false]] as const) {
    load.mockResolvedValueOnce({ persisted: true, syncStatus: "synced",
      markdown: emptyMemoryV2().replace("## Facts", "## Facts\n- City: " + city) });
    expect(await stillSaved(selection, session)).toBe(ok);
  }
  expect(load).toHaveBeenCalledWith({ ...session, forceRefresh: true });
});

it("starts with no selection and cancels without sending", () => {
  const onSend = vi.fn(), onCancel = vi.fn();
  render(<MemoryShareReview proposal={proposal} busy={false} onSend={onSend} onCancel={onCancel} />);
  expect(screen.getByRole("button", { name: "Preview" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("checkbox", { name: "Likes tea" }));
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onSend).not.toHaveBeenCalled();
  expect(onCancel).toHaveBeenCalledOnce();
});
