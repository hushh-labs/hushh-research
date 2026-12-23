import { meaningfulWords } from "@/lib/files/wiki/word-search";
import { meaningfulTokens, parseMemoryV2 } from "@/lib/pkm/memory-v2";
import type { MemoryRemovalResult } from "./chat-memory-runtime";

const factLines = (markdown: string) => {
  const parsed = parseMemoryV2(markdown);
  return (parsed.ok ? parsed.pages : []).flatMap(({ slug, body }) => body.split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((text) => ({ slug, text: text.trim(), words: meaningfulWords(text) })));
};

/** What the two documents show: nothing went, something did, or what the owner asked for did. */
function whatWent({ request, removalPages, previousMarkdown, markdown }: MemoryRemovalResult & { markdown: string }) {
  const before = factLines(previousMarkdown);
  const after = factLines(markdown);
  const known = new Set(before.map(({ text }) => text));
  const added = new Set(after.filter(({ text }) => !known.has(text)).flatMap(({ words }) => words));
  // A fact that was merged, split or put in a new order still has all its words.
  const lost = before.filter(({ words }) => !words.every((word) => added.has(word)) &&
    !after.some((line) => words.every((word) => line.words.includes(word))));
  // "Where I live" is about "Lives in Pune".
  const stem = (word: string) => word.replace(/s$/, "");
  const asked = new Set(meaningfulTokens(request).map(stem));
  const wasAsked = lost.some(({ slug, words }) => {
    const shared = words.filter((word) => asked.has(stem(word)));
    return shared.length ? shared.some((word) => !added.has(word)) : removalPages.includes(slug);
  });
  // "Likes tea" may be gone although "Mother likes tea" still has its words.
  const kept = new Set(after.map(({ text }) => text));
  const maybeAsked = before.some(({ text, words }) => !kept.has(text) && words.some((word) => asked.has(stem(word))));
  return wasAsked ? "asked" : lost.length || maybeAsked ? "other" : "nothing";
}

/**
 * One only says it is removing a fact. This says what happened, and never more than
 * is known. Each line must fit a toast's two lines at 390px.
 */
export async function reportMemoryRemoval(
  userId: string, result: MemoryRemovalResult, isCurrent: () => boolean,
): Promise<void> {
  const { toast } = await import("sonner");
  let show: () => unknown;
  if (result.markdown === null)
    show = () => toast.error("One couldn't remove that yet. You can remove it yourself in Memory.");
  else {
    const went = whatWent({ ...result, markdown: result.markdown });
    if (went !== "asked") {
      if (!result.clear) return;
      show = () => toast(went === "nothing"
        ? "No saved fact was removed. You can check what is saved in Memory."
        : "Your memory was updated. You can check what is saved in Memory.");
    } else {
      const [{ peekMarkdownMemory }, { syncMemoryDocumentToPod }] = await Promise.all([
        import("@/lib/pkm/markdown-memory"),
        import("@/lib/services/pod-memory-document-sync"),
      ]);
      const saved = peekMarkdownMemory(userId);
      show = saved && await syncMemoryDocumentToPod({ userId, markdown: saved.markdown, updatedAt: saved.updatedAt })
        ? () => toast.success("Removed from your memory.")
        : () => toast.warning("Removed here, but not confirmed yet. One may still mention it.");
    }
  }
  // Waiting can outlast the unlocked vault.
  if (isCurrent()) show();
}
