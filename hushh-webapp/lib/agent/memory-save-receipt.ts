/**
 * What the owner sees when One changes their memory from a chat: a quiet note
 * with Undo, or a question first when they turned on "Ask before saving memory".
 * Neither holds up the conversation.
 */
import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import { singleMemoryItem, undoMemoryItem } from "./memory-item-undo";
import { parseMemoryV2, type MemoryV2PendingConflict } from "@/lib/pkm/memory-v2";
import { factKeyOf, pageStatements } from "@/lib/pkm/memory-v3";
import {
  isVaultSessionEpochCurrent, isVaultUnlockGenerationCurrent, snapshotVaultSessionEpoch,
  snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

// Sonner's bottom offset tracks the live shell and safe-area inset.
const MEMORY_POSITION = "bottom-center";
// Sonner merges updates by id. Clear any prior Undo and View change controls
// when the next receipt only reports a status or failure.
export const SAVED_TOAST = {
  id: "memory-saved", position: MEMORY_POSITION, action: undefined, cancel: undefined,
} as const;
/** A new id each time: a closing toast would take a new one with the same id with it. */
let questions = 0;
const MAX_SHOWN = 3;
const TITLE_BUDGET = 72;
const ASK_REVIEW = "Save this to memory?";
const UNDO_REVIEW = "Undone";
const REVIEW_TEXT = "max-h-[40dvh] overflow-y-auto whitespace-pre-wrap break-words";

const statementsOf = (markdown: string): string[] => {
  const parsed = parseMemoryV2(markdown);
  return parsed.ok ? parsed.pages.flatMap((page) => pageStatements(page.body)) : [];
};

function changeLines(previousMarkdown: string, markdown: string): string[] {
  const item = singleMemoryItem(previousMarkdown, markdown);
  if (item?.before && item.after) {
    const text = (line: string) => line.replace(/^[-*+]\s+/, "").trim();
    const [from, to] = [text(item.before), text(item.after)];
    return [`${from} → ${to}`];
  }
  const [before, after] = [statementsOf(previousMarkdown), statementsOf(markdown)];
  const keys = (facts: readonly string[]) => new Set(facts.map(factKeyOf));
  const [had, has] = [keys(before), keys(after)];
  const added = after.filter((fact) => !had.has(factKeyOf(fact)));
  const removed = before.filter((fact) => !has.has(factKeyOf(fact)));
  return [...added, ...removed.map((fact) => `Removes: ${fact}`)];
}

/** The facts a change adds and removes, in the owner's words. */
export function memoryChangeSummary(previousMarkdown: string, markdown: string, limit = MAX_SHOWN): string {
  const lines = changeLines(previousMarkdown, markdown);
  if (!lines.length) return "Tidies the wording of a page.";
  const rest = lines.length - limit;
  return [...lines.slice(0, limit), ...(rest > 0 ? [`and ${rest} more`] : [])].join("\n");
}

/** Keep each fact whole and summarize any extra facts by count. */
export function memoryToastTitle(
  mode: "ask" | "saved",
  previousMarkdown: string,
  markdown: string,
): string {
  // No personal facts in an unsolicited notification. The opt-in review still shows the proposed edit.
  if (mode === "saved") return "Saved to Wiki";
  const prefix = "Save to memory? ";
  const lines = changeLines(previousMarkdown, markdown)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) {
    return "Save wording update to memory?";
  }
  const suffixFor = (rest: number) => (rest > 0 ? ` (+${rest} more)` : "");
  if (prefix.length + lines[0]!.length + suffixFor(lines.length - 1).length > TITLE_BUDGET) return ASK_REVIEW;
  const picked = [lines[0]!];
  for (let i = 1; i < lines.length; i += 1) {
    const candidate = [...picked, lines[i]!];
    const next = `${prefix}${candidate.join("; ")}${suffixFor(lines.length - candidate.length)}`;
    if (next.length > TITLE_BUDGET) break;
    picked.push(lines[i]!);
  }
  return `${prefix}${picked.join("; ")}${suffixFor(lines.length - picked.length)}`;
}

const toaster = () => import("sonner").then(({ toast }) => toast);
/** Two choices wrap cleanly below the question on narrow screens. */
const QUESTION = {
  toast: "flex-wrap!",
  content: "basis-full!",
  description: REVIEW_TEXT,
  cancelButton: "m-0! flex-1! justify-center!",
  actionButton: "m-0! flex-1! justify-center!",
};

/** Ask first. Closing the question without an answer saves nothing; it returns with the next change. */
export function askToSaveMemory(change: {
  previousMarkdown: string; markdown: string; answer: (save: boolean) => void;
}): () => void {
  let open = true;
  const id = `memory-question-${(questions += 1)}`;
  const generation = snapshotVaultUnlockGeneration();
  const current = () => open && isVaultUnlockGenerationCurrent(generation);
  const close = () => {
    open = false;
    unsubscribe();
  };
  const dismiss = () => {
    close();
    void toaster().then((toast) => toast.dismiss(id));
  };
  const unsubscribe = subscribeVaultSessionEpoch(() => {
    if (!current()) dismiss();
  });
  const answer = (save: boolean) => {
    if (!current()) return;
    close();
    change.answer(save);
  };
  void toaster().then((toast) => {
    if (!current()) return;
    const title = memoryToastTitle("ask", change.previousMarkdown, change.markdown);
    const save = { label: "Save", onClick: () => answer(true) };
    const options = {
      id, position: MEMORY_POSITION, duration: Number.POSITIVE_INFINITY, classNames: QUESTION,
      onDismiss: close,
      cancel: { label: "Don't save", onClick: () => answer(false) },
    } as const;
    toast(title, {
      ...options,
      action: title !== ASK_REVIEW ? save : {
        label: "Review",
        onClick: (event) => {
          if (!current()) return;
          event?.preventDefault();
          toast(title, {
            ...options, action: save,
            description: memoryChangeSummary(change.previousMarkdown, change.markdown, Infinity),
          });
        },
      },
    });
  });
  return dismiss;
}

/**
 * Interactive confirmation card for an unconfirmed replacement or conflicting memory alternative.
 * Bound to the active vault unlock generation; closing without answering keeps the prior fact authoritative.
 */
export function askToResolveMemoryConflict(input: {
  conflict: MemoryV2PendingConflict;
  onResolve: (decision: "replace" | "keep_existing") => Promise<boolean> | boolean | void;
}): () => void {
  let open = true;
  let activeToastId = `memory-conflict-${(questions += 1)}`;
  const generation = snapshotVaultUnlockGeneration();
  const current = () => open && isVaultUnlockGenerationCurrent(generation);
  const close = () => {
    open = false;
    unsubscribe();
  };
  const dismiss = () => {
    close();
    void toaster().then((toast) => toast.dismiss(activeToastId));
  };
  const unsubscribe = subscribeVaultSessionEpoch(() => {
    if (!current()) dismiss();
  });
  const show = () => {
    const id = `memory-conflict-${(questions += 1)}`;
    activeToastId = id;
    void toaster().then((toast) => {
      if (!current() || activeToastId !== id) return;
      toast(input.conflict.question, {
        id,
        position: MEMORY_POSITION,
        duration: Number.POSITIVE_INFINITY,
        classNames: QUESTION,
        onDismiss: () => {
          if (activeToastId === id) close();
        },
        action: { label: "Replace", onClick: () => void answer("replace") },
        cancel: { label: "Keep existing", onClick: () => void answer("keep_existing") },
      });
    });
  };
  const answer = async (decision: "replace" | "keep_existing") => {
    if (!current()) return;
    let saved = false;
    try {
      const outcome = await Promise.resolve(input.onResolve(decision));
      saved = outcome !== false;
    } catch {
      saved = false;
    }
    if (!current()) return;
    if (saved) {
      close();
      return;
    }
    // Save failed: tell the person clearly and keep the question visible so the answer is never lost.
    void toaster().then((toast) => {
      if (!current()) return;
      toast.error("Couldn't save that memory update. Please try again.", { position: MEMORY_POSITION });
    });
    show();
  };
  show();
  return dismiss;
}

/** Tell the person how many extra pending changes were left out past the 24-question cap. */
export function notifyPendingConflictOverflow(leftOutCount: number): void {
  if (leftOutCount <= 0) return;
  const generation = snapshotVaultUnlockGeneration();
  const label = leftOutCount === 1
    ? "1 more memory change was left out and did not modify your memory."
    : `${leftOutCount} more memory changes were left out and did not modify your memory.`;
  void toaster().then((toast) => {
    if (!isVaultUnlockGenerationCurrent(generation)) return;
    toast(label, {
      position: MEMORY_POSITION,
      description: "Answer the open questions first, then send any remaining updates.",
    });
  });
}

type Receipt = {
  getSession: () => ChatMemorySession | null;
  previousMarkdown: string;
  markdown: string;
};

/** Specific user-initiated Undo confirmation naming the restored or reversed item when unambiguous. */
export function memoryUndoneToastTitle(previousMarkdown: string, markdown: string): string {
  const item = singleMemoryItem(previousMarkdown, markdown);
  const line = item?.before || item?.after;
  if (!item || !line) return "Memory change undone.";
  const verb = item.before ? (item.after ? "back to" : "restored") : "removed";
  const fact = line.replace(/^[-*+]\s+/, "").replace(/\s+/g, " ").trim();
  const title = `Undone: ${verb} ${fact}.`;
  return title.length <= TITLE_BUDGET ? title : UNDO_REVIEW;
}

export function memoryUndoAction(params: Receipt, onUndone?: () => void) {
  const epoch = snapshotVaultSessionEpoch();
  const owner = params.getSession()?.userId;
  const undo = async () => {
    const session = params.getSession();
    const current = () => isVaultSessionEpochCurrent(epoch) && !!owner &&
      params.getSession()?.userId === owner && (session?.isCurrent?.() ?? true);
    const undone = session && current() && await undoMemorySave({
      ...session, isCurrent: current, previousMarkdown: params.previousMarkdown, markdown: params.markdown,
    }).catch(() => false);
    const toast = await toaster();
    if (undone && current()) {
      onUndone?.();
      if (!current()) return;
      const title = memoryUndoneToastTitle(params.previousMarkdown, params.markdown);
      toast.success(title, title !== UNDO_REVIEW ? SAVED_TOAST : {
        ...SAVED_TOAST,
        action: {
          label: "Review",
          onClick: () => {
            if (!current()) return;
            const id = toast(title, {
              position: MEMORY_POSITION, classNames: { description: REVIEW_TEXT },
              description: memoryChangeSummary(params.markdown, params.previousMarkdown, Infinity),
              onDismiss: () => unsubscribe(), onAutoClose: () => unsubscribe(),
            });
            const unsubscribe = subscribeVaultSessionEpoch(() => {
              unsubscribe();
              toast.dismiss(id);
            });
          },
        },
      });
    } else {
      toast.error("Couldn’t undo this change. Check History in your Personal wiki.", SAVED_TOAST);
    }
  };
  return { label: "Undo", onClick: () => { void undo(); } };
}

export function showMemorySaved(params: Receipt): void {
  const epoch = snapshotVaultSessionEpoch();
  const action = memoryUndoAction(params);
  const owner = params.getSession()?.userId;
  const current = () => !!owner && isVaultSessionEpochCurrent(epoch) && params.getSession()?.userId === owner;
  void toaster().then((toast) => {
    if (!current()) return;
    const item = singleMemoryItem(params.previousMarkdown, params.markdown);
    const view = item?.before && item.after
      ? {
          label: "View change",
          onClick: () => {
            if (!current()) return;
            toast(memoryChangeSummary(params.previousMarkdown, params.markdown), {
              position: MEMORY_POSITION,
              action,
            });
          },
        }
      : {
          label: "View Wiki",
          onClick: () => {
            if (!current()) return;
            requestInternalAppNavigation({ href: `${ROUTES.ONE_FILES}?folder=personal-wiki` });
          },
        };
    toast(memoryToastTitle("saved", params.previousMarkdown, params.markdown), {
      ...SAVED_TOAST,
      action,
      cancel: view,
    });
  });
}

export async function undoMemorySave(params: ChatMemorySession & { previousMarkdown: string; markdown: string }): Promise<boolean> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const epoch = snapshotVaultSessionEpoch();
  const current = () => isVaultSessionEpochCurrent(epoch) && (params.isCurrent?.() ?? true);
  const [{ loadMarkdownMemory, replaceMarkdownMemoryDocument }, { clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 }, { clearAgentPkmContext }] =
    await Promise.all([import("@/lib/pkm/markdown-memory"), import("@/lib/pkm/agent-core-markdown-files"), import("./agent-pkm-memory")]);
  if (!current()) return false;
  const latest = await loadMarkdownMemory({ userId, vaultKey, vaultOwnerToken, forceRefresh: true });
  if (!current() || !latest?.persisted || (latest.syncStatus && latest.syncStatus !== "synced")) return false;
  const markdown = undoMemoryItem(params.previousMarkdown, params.markdown, latest.markdown);
  if (markdown === null || markdown === latest.markdown) return false;
  const saved = await replaceMarkdownMemoryDocument({ userId, vaultKey, vaultOwnerToken,
    markdown, expectedMarkdown: latest.markdown, expectedPersisted: true, revisionReason: "undo",
    beforeEffect: async () => {
      if (!current()) throw new DOMException("Memory session changed before undo", "AbortError");
    } });
  if (!saved.success || !current()) return false;
  const committed = saved.markdown ?? markdown;
  // Never announce Undo success when the deletion fence stripped the restored text back out.
  if (committed === latest.markdown) return false;
  clearCoreAgentMarkdownCache(userId);
  clearAgentPkmContext(userId, { preserveMarkdown: true });
  await syncStyleFromMemoryV2({ userId, vaultKey, vaultOwnerToken, previousMarkdown: latest.markdown,
    markdown: committed, changedPages: ["identity", "soul", "style"] });
  return true;
}
