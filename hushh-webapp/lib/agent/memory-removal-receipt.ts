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

export type MemoryRemovalNote = { conversationId: string; text: string; failed: boolean; isCurrent: () => boolean };
let openChat: ((note: MemoryRemovalNote) => boolean) | null = null;
const latest = new Map<string, string>();

// What the header shows. Two removals can overlap in one chat, so each has its own entry.
const running = new Set<{ conversationId: string }>();
const runningListeners = new Set<() => void>();
const runningChanged = () => runningListeners.forEach((listener) => listener());

/** A removal is being carried out in this chat, until the returned function is called. */
export function startMemoryRemoval(conversationId: string): () => void {
  const removal = { conversationId };
  running.add(removal);
  runningChanged();
  return () => { if (running.delete(removal)) runningChanged(); };
}
export const isMemoryRemovalRunning = (conversationId: string | null) =>
  [...running].some((removal) => removal.conversationId === conversationId);
export function subscribeMemoryRemovalRunning(listener: () => void): () => void {
  runningListeners.add(listener);
  return () => { runningListeners.delete(listener); };
}

/** The open chat shows the line. It answers false for a conversation it is not showing. */
export function sayMemoryRemovalsInChat(say: (note: MemoryRemovalNote) => boolean): () => void {
  openChat = say;
  return () => { if (openChat === say) openChat = null; };
}

/** Outside that chat, so that a failed removal is never silent. The reason would not fit a toast's two lines at 390px. */
export async function toastMemoryRemoval({ text, failed, isCurrent }: MemoryRemovalNote): Promise<void> {
  const { toast } = await import("sonner");
  if (!isCurrent()) return;
  if (failed) toast.error("One couldn't update your memory. You can change it yourself in Memory.");
  else toast(text);
}

/** The line is not part of the conversation, so One's next turn is told what the owner read. */
export function memoryRemovalForAgent(conversationId: string | null): string {
  const text = conversationId && latest.get(conversationId);
  if (!text) return "";
  return `LATEST MEMORY REMOVAL RESULT (the app already told the person this, in your voice): "${text}" ` +
    "If they ask about that removal, answer from this. For what is saved now, go by the saved memory.";
}

const WHY = {
  offline: "This device couldn't reach your private agent. Check your internet connection.",
  agent_unreachable: "Your private agent didn't answer.",
  ai_key_refused: "Your AI provider refused your key. Check it in your AI settings.",
  ai_quota: "Your AI provider says your key is out of quota for now.",
  ai_no_answer: "The AI that updates your memory didn't answer.",
  memory_full: "Your memory is full.",
  unsafe_update: "The update didn't pass the safety check that protects your other facts, so nothing was changed.",
  changed_elsewhere: "Your memory was being changed somewhere else at the same time.",
  not_saved: "The change couldn't be saved.",
  unknown: "Something went wrong.",
} as const;

function whyNot(code: string): keyof typeof WHY {
  if (code === "POD_DEVICE_OFFLINE" || (typeof navigator !== "undefined" && navigator.onLine === false)) return "offline";
  if (code === "OWNER_AI_KEY_REFUSED") return "ai_key_refused";
  if (code === "OWNER_AI_QUOTA_EXCEEDED") return "ai_quota";
  if (code === "MEMORY_REWRITE_UNAVAILABLE" || /^MEMORY_REWRITE_FAILED_5/.test(code)) return "ai_no_answer";
  if (code === "MEMORY_REWRITE_REJECTED:too_large") return "memory_full";
  if (code.startsWith("MEMORY_REWRITE_REJECTED")) return "unsafe_update";
  if (code === "MEMORY_CHANGED_ELSEWHERE") return "changed_elsewhere";
  if (code === "MEMORY_NOT_SAVED") return "not_saved";
  // The browser's own words for a request that got no answer, and the direct connection's codes.
  if (/^(?:POD_(?:NOT_REACHED|WAKE_TIMEOUT|(?:ADMISSION|CHALLENGE)_REFUSED:5\d\d)|ENDPOINT_|BINDING_)|^(?:Failed to fetch|Load failed|NetworkError)/.test(code)) return "agent_unreachable";
  return "unknown";
}

/**
 * One only says it is removing a fact. This says what happened, in One's voice, and
 * never more than is known.
 */
export async function reportMemoryRemoval(
  userId: string, result: MemoryRemovalResult, isCurrent: () => boolean,
): Promise<void> {
  let text: string;
  if (result.markdown === null) {
    const why = whyNot(result.failure?.code ?? "");
    console.warn(`[ChatMemory] removal_failed reason=${why}`);
    // "Delete my address" may not have been about memory.
    text = `I couldn't ${result.clear ? "remove that" : "update your memory"}. ${WHY[why]} ` + (result.failure?.retrying
      ? "I'll try again soon."
      : `I've stopped trying, but you can ${result.clear ? "remove" : "change"} it yourself in Memory.`);
  } else {
    const went = whatWent({ ...result, markdown: result.markdown });
    if (went !== "asked") {
      if (!result.clear) return;
      text = went === "nothing"
        ? "I didn't remove anything. You can see what I have saved in Memory."
        : "I updated your memory, but I can't tell if that was removed. You can check in Memory.";
    } else {
      const [{ peekMarkdownMemory }, { syncMemoryDocumentToPod }] = await Promise.all([
        import("@/lib/pkm/markdown-memory"),
        import("@/lib/services/pod-memory-document-sync"),
      ]);
      const saved = peekMarkdownMemory(userId);
      text = saved && await syncMemoryDocumentToPod({ userId, markdown: saved.markdown, updatedAt: saved.updatedAt })
        ? "Done, I've removed that from your memory."
        : "I've removed that, but your private agent hasn't confirmed it yet. I may still mention it.";
    }
  }
  // Waiting can outlast the unlocked vault.
  if (!isCurrent()) return;
  latest.set(result.conversationId, text);
  const note = { conversationId: result.conversationId, text, failed: result.markdown === null, isCurrent };
  if (!openChat?.(note)) await toastMemoryRemoval(note);
}
