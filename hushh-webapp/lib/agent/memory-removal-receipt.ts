import type { MemoryRemovalResult } from "./chat-memory-runtime";

async function removedSomething(before: string, after: string): Promise<boolean> {
  const { diffMemoryMarkdown, memoryFactKey } = await import("./memory-edit");
  return diffMemoryMarkdown(before, after).some((change) => {
    if (change.kind !== "change") return change.kind === "remove";
    // "Likes roses and lilies" cut to "Likes roses" is a removal. A new wording is not.
    const old = new Set(memoryFactKey(change.before).split(" "));
    const kept = memoryFactKey(change.text).split(" ");
    return kept.length < old.size && kept.every((word) => old.has(word));
  });
}

/**
 * One only says it is removing a fact. This says what happened, once the owner's
 * private agent has answered. Each line must fit a toast's two lines at 390px.
 */
export async function reportMemoryRemoval(userId: string, result: MemoryRemovalResult): Promise<void> {
  const { toast } = await import("sonner");
  if (result.markdown === null) {
    toast.error("One couldn't remove that yet. You can remove it yourself in Memory.");
    return;
  }
  if (!await removedSomething(result.previousMarkdown, result.markdown)) {
    if (result.clear) toast("No saved fact was removed. You can check what is saved in Memory.");
    return;
  }
  const [{ peekMarkdownMemory }, { syncMemoryDocumentToPod }] = await Promise.all([
    import("@/lib/pkm/markdown-memory"),
    import("@/lib/services/pod-memory-document-sync"),
  ]);
  const saved = peekMarkdownMemory(userId);
  if (saved && await syncMemoryDocumentToPod({ userId, markdown: saved.markdown, updatedAt: saved.updatedAt }))
    toast.success("Removed from your memory.");
  else
    toast.warning("Removed here, but not confirmed yet. One may still mention it.");
}
