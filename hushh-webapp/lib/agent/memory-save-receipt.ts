/**
 * What the owner sees when One changes their memory from a chat: a quiet note
 * with Undo, or a question first when they turned on "Ask before saving memory".
 * Neither holds up the conversation.
 */
import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import { parseMemoryV2 } from "@/lib/pkm/memory-v2";
import { factKeyOf, pageStatements } from "@/lib/pkm/memory-v3";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

// Sonner's bottom offset tracks the live shell and safe-area inset.
const MEMORY_POSITION = "bottom-center";
const SAVED_TOAST = { id: "memory-saved", position: MEMORY_POSITION } as const;
/** A new id each time: a closing toast would take a new one with the same id with it. */
let questions = 0;
const MAX_SHOWN = 3;
const TITLE_BUDGET = 72;

const statementsOf = (markdown: string): string[] => {
  const parsed = parseMemoryV2(markdown);
  return parsed.ok ? parsed.pages.flatMap((page) => pageStatements(page.body)) : [];
};

function changeLines(previousMarkdown: string, markdown: string): string[] {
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
  const lines = changeLines(previousMarkdown, markdown)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) {
    return "Save wording update to memory?";
  }
  const prefix = "Save to memory? ";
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

export function showMemorySaved(params: {
  getSession: () => ChatMemorySession | null; previousMarkdown: string; markdown: string;
}): void {
  const epoch = snapshotVaultSessionEpoch();
  void toaster().then((toast) => {
    if (!isVaultSessionEpochCurrent(epoch)) return;
    toast(memoryToastTitle("saved", params.previousMarkdown, params.markdown), {
      ...SAVED_TOAST,
      action: { label: "Undo", onClick: () => { void undo(); } },
      cancel: {
        label: "View Wiki",
        onClick: () => {
          requestInternalAppNavigation({ href: "/one/memory?tab=files" });
        },
      },
    });
    const undo = async () => {
      const session = params.getSession();
      const undone = session && isVaultSessionEpochCurrent(epoch)
        ? await undoMemorySave({ ...session, previousMarkdown: params.previousMarkdown, markdown: params.markdown }).catch(() => false)
        : false;
      if (undone) toast.success("Undone. That isn't in your memory.", SAVED_TOAST);
      else toast.error("Your memory has changed since. Open History in your Personal wiki to go back.", SAVED_TOAST);
    };
  });
}

/** Put back the memory from before one save, only while nothing else has changed it. */
export async function undoMemorySave(params: ChatMemorySession & { previousMarkdown: string; markdown: string }): Promise<boolean> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  const epoch = snapshotVaultSessionEpoch();
  const [{ replaceMarkdownMemoryDocument }, { clearCoreAgentMarkdownCache, syncStyleFromMemoryV2 }, { clearAgentPkmContext }] =
    await Promise.all([import("@/lib/pkm/markdown-memory"), import("@/lib/pkm/agent-core-markdown-files"), import("./agent-pkm-memory")]);
  const saved = await replaceMarkdownMemoryDocument({ userId, vaultKey, vaultOwnerToken,
    markdown: params.previousMarkdown, expectedMarkdown: params.markdown, expectedPersisted: true, revisionReason: "undo",
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch)) throw new DOMException("Vault locked before undo", "AbortError");
    } });
  if (!saved.success) return false;
  clearCoreAgentMarkdownCache(userId);
  clearAgentPkmContext(userId, { preserveMarkdown: true });
  await syncStyleFromMemoryV2({ userId, vaultKey, vaultOwnerToken, previousMarkdown: params.markdown,
    markdown: params.previousMarkdown, changedPages: ["identity", "soul", "style"] });
  return true;
}
