import { meaningfulWords } from "@/lib/files/wiki/word-search";
import { ROUTES } from "@/lib/navigation/routes";
import { meaningfulTokens, parseMemoryV2 } from "@/lib/pkm/memory-v2";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import type { ChatMemorySession, MemoryRemovalResult } from "./chat-memory-runtime";
import { singleMemoryItem } from "./memory-item-undo";
import { memoryUndoAction } from "./memory-save-receipt";

const factLines = (markdown: string) => {
  const parsed = parseMemoryV2(markdown);
  return (parsed.ok ? parsed.pages : []).flatMap(({ slug, body }) => body.split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((text) => ({ slug, text: text.trim(), words: meaningfulWords(text) })));
};

/** What the two documents show: nothing went, something did, or what the owner asked for did. */
function whatWent({ request, removalPages, previousMarkdown, markdown }: MemoryRemovalResult & { markdown: string }): {
  status: "asked" | "other" | "nothing";
  wordMatched: boolean;
  removedLine: string | null;
} {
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
  const wordMatched = lost.some(({ words }) => {
    const shared = words.filter((word) => asked.has(stem(word)));
    return shared.length > 0 && shared.some((word) => !added.has(word));
  });
  const paraphraseMatched = lost.some(({ slug, words }) => {
    const shared = words.filter((word) => asked.has(stem(word)));
    return shared.length === 0 && removalPages.includes(slug);
  });
  const wasAsked = wordMatched || paraphraseMatched;
  // "Likes tea" may be gone although "Mother likes tea" still has its words.
  const kept = new Set(after.map(({ text }) => text));
  const maybeAsked = before.some(({ text, words }) => !kept.has(text) && words.some((word) => asked.has(stem(word))));
  const removedLine = lost.length === 1 ? lost[0]!.text.replace(/^[-*+]\s+/, "").trim() : null;
  const status = wasAsked ? "asked" : lost.length || maybeAsked ? "other" : "nothing";
  return { status, wordMatched, removedLine };
}

/** Every memory page, with search and editing: the fact can be on any of them. */
export const MEMORY_PAGES_HREF = `${ROUTES.ONE_FILES}?folder=personal-wiki`;

export type MemoryRemovalNote = {
  conversationId: string;
  /** Says what it is about, so it reads right anywhere. */
  text: string;
  /** Says "that": only while `request` is the owner's latest message. */
  textRightAfter: string;
  request: string;
  failed: boolean;
  /** Shorter words for a toast, which then has a button to Memory. */
  toastText?: string;
  isCurrent: () => boolean;
};
let openChat: ((note: MemoryRemovalNote) => boolean) | null = null;
const latest = new Map<string, { text: string }>();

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

/** The ids of every message there was when the line was said, and of the last one the owner saw. */
export type MemoryRemovalSpot = { after: ReadonlySet<string | undefined>; last: ReadonlySet<string | undefined> };

/**
 * The message a line goes under: the reply it followed, or the one written in its place.
 * Null when a history reload gave that reply an id this screen never saw.
 */
export function memoryRemovalPlace(
  { after, last }: MemoryRemovalSpot,
  messages: ReadonlyArray<{ id: string; role: string; status?: string }>,
): string | null {
  let at = messages.findLastIndex(({ id }) => after.has(id));
  const found = messages[at];
  if (!found) return null;
  if (found.role === "assistant") return last.has(found.id) ? found.id : null;
  while (messages[at + 1]?.role === "assistant" && messages[at + 1]!.status !== "streaming") at += 1;
  return messages[at]!.id;
}

/** Outside that chat, so that a failed removal is never silent. A long text would not fit a toast's two lines at 390px. */
export async function toastMemoryRemoval({ text, toastText, failed, isCurrent }: MemoryRemovalNote): Promise<void> {
  const { toast } = await import("sonner");
  if (!isCurrent()) return;
  if (!toastText) { toast(text); return; }
  (failed ? toast.error : toast)(toastText, {
    action: { label: "Open Memory", onClick: () => { requestInternalAppNavigation({ href: MEMORY_PAGES_HREF }); } },
  });
}

/** The line is not part of the conversation, so One's next turn is told what the owner read. */
export function memoryRemovalForAgent(conversationId: string | null): string {
  const text = conversationId && latest.get(conversationId)?.text;
  if (!text) return "";
  return `LATEST MEMORY REMOVAL RESULT (the app already told the person this, in your voice): "${text}" ` +
    "If they ask about that removal, answer from this. For what is saved now, go by the saved memory.";
}

const WHY = {
  offline: "This device couldn't reach your private agent. Check your internet connection.",
  agent_update: "Your private agent needs an update to save this memory format.",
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
  if (code === "POD_DEVICE_OFFLINE" || !isNetworkOnline()) return "offline";
  if (code === "POD_MEMORY_FORMAT_UNSUPPORTED") return "agent_update";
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

const THAT = "that";

/**
 * One only says it is removing a fact. This says what happened, in One's voice, and
 * never more than is known.
 */
export async function reportMemoryRemoval(
  userId: string, result: MemoryRemovalResult, isCurrent: () => boolean,
  getSession?: () => ChatMemorySession | null,
): Promise<void> {
  let say: (that: string) => string;
  let canUndo = false;
  let toastText: string | undefined;
  const editedByOwner = result.failure?.code === "MEMORY_EDITED_BY_OWNER";
  if (editedByOwner) {
    // The edit may or may not have removed the fact, so this is true either way.
    say = () => "You edited your memory, so I've stopped trying to remove what you asked me to forget. You can check in Memory.";
    toastText = "You edited your memory, so One stopped its own change.";
  } else if (result.markdown === null) {
    toastText = "One couldn't update your memory.";
    const why = whyNot(result.failure?.code ?? "");
    console.warn(`[ChatMemory] removal_failed reason=${why}`);
    const retry = why === "agent_update" ? "I'll try again later, or" : "I'll try again soon, or";
    // "Delete my address" may not have been about memory.
    say = (that) => `I couldn't ${result.clear ? `remove ${that}` : "update your memory"}. ${WHY[why]} ` +
      `${result.failure?.retrying ? retry : "I've stopped trying, but"} you can ` +
      `${result.clear ? "remove" : "change"} it yourself in Memory.`;
  } else {
    const went = whatWent({ ...result, markdown: result.markdown });
    if (went.status !== "asked") {
      if (!result.clear) return;
      if (went.status === "other") toastText = "One updated your memory. Please check it.";
      say = (that) => went.status === "nothing"
        ? "I didn't remove anything. You can see what I have saved in Memory."
        : `I updated your memory, but I can't tell if ${that} was removed. You can check in Memory.`;
    } else {
      // Only a single removal or a shortened fact. A batch may include unrelated saves.
      if (getSession) {
        const item = singleMemoryItem(result.previousMarkdown, result.markdown);
        if (item?.before) {
          const original = new Set(meaningfulWords(item.before));
          canUndo = !item.after || meaningfulWords(item.after).every(word => original.has(word));
        }
      }
      const [markdownMod, { syncMemoryDocumentToPod }] = await Promise.all([
        import("@/lib/pkm/markdown-memory"),
        import("@/lib/services/pod-memory-document-sync"),
      ]);
      const saved = markdownMod.peekMarkdownMemory(userId);
      const provenance = saved?.provenance ?? (() => {
        try {
          return typeof markdownMod.peekMemoryProvenance === "function"
            ? markdownMod.peekMemoryProvenance(userId)
            : undefined;
        } catch {
          return undefined;
        }
      })();
      const confirmed = saved?.markdown === result.markdown &&
        await syncMemoryDocumentToPod({
          userId,
          markdown: saved.markdown,
          updatedAt: saved.updatedAt,
          ...(provenance ? { provenance } : {}),
          ...(saved.pageSensitivity ? { pageSensitivity: saved.pageSensitivity } : {}),
        }).catch(() => false) &&
        markdownMod.peekMarkdownMemory(userId)?.markdown === result.markdown;
      // When the removal matched by paraphrase (zero direct words in common), explicitly name
      // the exact deleted fact in both the chat receipt and Undo toast so nothing is silent.
      const namedFact = !went.wordMatched && went.removedLine ? went.removedLine : null;
      if (!confirmed) toastText = "Removed, but your private agent hasn't confirmed it yet.";
      else if (namedFact) toastText = `Removed: ${namedFact}`;
      say = (that) => !confirmed
        ? `I've removed ${namedFact ? `"${namedFact}"` : that}, but your private agent hasn't confirmed it yet. I may still mention it.`
        : namedFact
          ? `Done, I've removed "${namedFact}" from your memory.`
          : that === THAT ? "Done, I've removed that from your memory." : `Done, I've removed ${that}.`;
    }
  }
  // Waiting can outlast the unlocked vault.
  if (!isCurrent()) return;
  const text = say("what you asked me to forget");
  const receipt = { text };
  latest.set(result.conversationId, receipt);
  const note = { conversationId: result.conversationId, text, textRightAfter: say(THAT), request: result.request,
    failed: result.markdown === null && !editedByOwner, toastText, isCurrent };
  const shown = openChat?.(note);
  if (!canUndo || !getSession || !result.markdown) {
    if (!shown) await toastMemoryRemoval(note);
    return;
  }
  // Keep the documents out of the chat note. Only the temporary action needs them.
  const session = () => {
    const live = isCurrent() ? getSession() : null;
    return live?.userId === userId ? live : null;
  };
  const { toast } = await import("sonner");
  if (!session()) return;
  const action = memoryUndoAction({
    getSession: session, previousMarkdown: result.previousMarkdown, markdown: result.markdown,
  }, () => {
    if (latest.get(note.conversationId) !== receipt) return;
    const restored = "You undid the removal in your Personal wiki.";
    receipt.text = restored;
    openChat?.({ ...note, text: restored, textRightAfter: restored, toastText: restored });
  });
  toast(toastText ?? "Removed from your Personal wiki.", { action: { ...action, label: "Undo forget" }, position: "bottom-center" });
}
