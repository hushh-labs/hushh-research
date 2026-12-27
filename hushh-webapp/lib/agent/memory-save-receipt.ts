/**
 * What the owner sees when One changes their memory from a chat: a quiet note
 * with Undo, or a question first when they turned on "Ask before saving memory".
 * Neither holds up the conversation.
 */
import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import { singleMemoryItem, undoMemoryItem } from "./memory-item-undo";
import { parseMemoryV2 } from "@/lib/pkm/memory-v2";
import { factKeyOf, pageStatements } from "@/lib/pkm/memory-v3";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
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

const statementsOf = (markdown: string): string[] => {
  const parsed = parseMemoryV2(markdown);
  return parsed.ok ? parsed.pages.flatMap((page) => pageStatements(page.body)) : [];
};

function changeLines(previousMarkdown: string, markdown: string, correctionBudget?: number): string[] {
  const item = singleMemoryItem(previousMarkdown, markdown);
  if (item?.before && item.after) {
    const text = (line: string) => line.replace(/^[-*+]\s+/, "").trim();
    const [from, to] = [text(item.before), text(item.after)];
    if (!correctionBudget) return [`${from} → ${to}`];
    const room = correctionBudget - " → ".length;
    const left = clipAtWord(from, Math.max(Math.floor(room / 2), room - to.length));
    return [`${left} → ${clipAtWord(to, room - left.length)}`];
  }
  const [before, after] = [statementsOf(previousMarkdown), statementsOf(markdown)];
  const keys = (facts: readonly string[]) => new Set(facts.map(factKeyOf));
  const [had, has] = [keys(before), keys(after)];
  const added = after.filter((fact) => !had.has(factKeyOf(fact)));
  const removed = before.filter((fact) => !has.has(factKeyOf(fact)));
  return [...added, ...removed.map((fact) => `Removes: ${fact}`)];
}

function clipAtWord(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const room = Math.max(1, maxChars - 3);
  const cut = clean.slice(0, room + 1);
  const boundary = cut.lastIndexOf(" ");
  const head = boundary >= Math.floor(room * 0.5) ? cut.slice(0, boundary) : clean.slice(0, room);
  return `${head.replace(/[.,;:!?]+$/, "")}...`;
}

/** The facts a change adds and removes, in the owner's words. */
export function memoryChangeSummary(previousMarkdown: string, markdown: string, limit = MAX_SHOWN): string {
  const lines = changeLines(previousMarkdown, markdown);
  if (!lines.length) return "Tidies the wording of a page.";
  const rest = lines.length - limit;
  return [...lines.slice(0, limit), ...(rest > 0 ? [`and ${rest} more`] : [])].join("\n");
}

/** Single-block toast title that stays within the two-line phone ceiling alongside action buttons. */
export function memoryToastTitle(
  mode: "ask" | "saved",
  previousMarkdown: string,
  markdown: string,
): string {
  // No personal facts in an unsolicited notification. The opt-in review still shows the proposed edit.
  if (mode === "saved") return "Saved to Wiki";
  const prefix = "Save to memory? ";
  const lines = changeLines(previousMarkdown, markdown, TITLE_BUDGET - prefix.length)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) {
    return "Save wording update to memory?";
  }
  const suffixFor = (rest: number) => (rest > 0 ? ` (+${rest} more)` : "");
  const firstSuffix = suffixFor(lines.length - 1);
  const picked = [clipAtWord(lines[0]!, TITLE_BUDGET - prefix.length - firstSuffix.length)];
  for (let i = 1; i < lines.length; i += 1) {
    const candidate = [...picked, lines[i]!];
    const next = `${prefix}${candidate.join("; ")}${suffixFor(lines.length - candidate.length)}`;
    if (next.length > TITLE_BUDGET) break;
    picked.push(lines[i]!);
  }
  return `${prefix}${picked.join("; ")}${suffixFor(lines.length - picked.length)}`;
}

const toaster = () => import("sonner").then(({ toast }) => toast);
/** Two choices wrap cleanly below the clamped two-line title on narrow screens. */
const QUESTION = {
  toast: "flex-wrap!",
  content: "basis-full!",
  cancelButton: "m-0! flex-1! justify-center!",
  actionButton: "m-0! flex-1! justify-center!",
};

/** Ask first. Closing the question without an answer saves nothing; it returns with the next change. */
export function askToSaveMemory(change: {
  previousMarkdown: string; markdown: string; answer: (save: boolean) => void;
}): () => void {
  let open = true;
  const id = `memory-question-${(questions += 1)}`;
  void toaster().then((toast) => {
    if (!open) return;
    toast(memoryToastTitle("ask", change.previousMarkdown, change.markdown), {
      id, position: MEMORY_POSITION, duration: Number.POSITIVE_INFINITY, classNames: QUESTION,
      action: { label: "Save", onClick: () => change.answer(true) },
      cancel: { label: "Don't save", onClick: () => change.answer(false) },
    });
  });
  return () => {
    open = false;
    void toaster().then((toast) => toast.dismiss(id));
  };
}

type Receipt = {
  getSession: () => ChatMemorySession | null;
  previousMarkdown: string;
  markdown: string;
};

/** Specific user-initiated Undo confirmation naming the restored or reversed item when unambiguous. */
export function memoryUndoneToastTitle(previousMarkdown: string, markdown: string): string {
  const item = singleMemoryItem(previousMarkdown, markdown);
  const stripBullet = (line: string) => line.replace(/^[-*+]\s+/, "").trim();
  if (item?.before && item.after) {
    const prefix = "Undone: back to ";
    const restored = clipAtWord(stripBullet(item.before), TITLE_BUDGET - prefix.length - 1);
    return `${prefix}${restored}.`;
  }
  if (!item?.before && item?.after) {
    const prefix = "Undone: removed ";
    const removed = clipAtWord(stripBullet(item.after), TITLE_BUDGET - prefix.length - 1);
    return `${prefix}${removed}.`;
  }
  if (item?.before && !item?.after) {
    const prefix = "Undone: restored ";
    const restored = clipAtWord(stripBullet(item.before), TITLE_BUDGET - prefix.length - 1);
    return `${prefix}${restored}.`;
  }
  return "Memory change undone.";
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
      toast.success(memoryUndoneToastTitle(params.previousMarkdown, params.markdown), SAVED_TOAST);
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
  clearCoreAgentMarkdownCache(userId);
  clearAgentPkmContext(userId, { preserveMarkdown: true });
  await syncStyleFromMemoryV2({ userId, vaultKey, vaultOwnerToken, previousMarkdown: latest.markdown,
    markdown: saved.markdown ?? markdown, changedPages: ["identity", "soul", "style"] });
  return true;
}
