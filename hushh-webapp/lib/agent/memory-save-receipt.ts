/**
 * What the owner sees when One changes their memory from a chat: a quiet note
 * with Undo, or a question first when they turned on "Ask before saving memory".
 * Neither holds up the conversation.
 */
import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import { parseMemoryV2 } from "@/lib/pkm/memory-v2";
import { factKeyOf, pageStatements } from "@/lib/pkm/memory-v3";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

const SAVED_TOAST = "memory-saved";
/** A new id each time: a closing toast would take a new one with the same id with it. */
let questions = 0;
const MAX_SHOWN = 3;

const statementsOf = (markdown: string): string[] => {
  const parsed = parseMemoryV2(markdown);
  return parsed.ok ? parsed.pages.flatMap((page) => pageStatements(page.body)) : [];
};

/** The facts a change adds and removes, in the owner's words. */
export function memoryChangeSummary(previousMarkdown: string, markdown: string, limit = MAX_SHOWN): string {
  const [before, after] = [statementsOf(previousMarkdown), statementsOf(markdown)];
  const keys = (facts: readonly string[]) => new Set(facts.map(factKeyOf));
  const [had, has] = [keys(before), keys(after)];
  const added = after.filter((fact) => !had.has(factKeyOf(fact)));
  const removed = before.filter((fact) => !has.has(factKeyOf(fact)));
  const lines = [...added, ...removed.map((fact) => `Removes: ${fact}`)];
  if (!lines.length) return "Tidies the wording of a page.";
  const rest = lines.length - limit;
  return [...lines.slice(0, limit), ...(rest > 0 ? [`and ${rest} more`] : [])].join("\n");
}

const toaster = () => import("sonner").then(({ toast }) => toast);
const MULTILINE = "whitespace-pre-line";
/** A question shows every fact in full, with its buttons below. Notices are otherwise clamped to a glance. */
const QUESTION = {
  toast: "flex-wrap!",
  content: "basis-full! pt-2!",
  description: `${MULTILINE} line-clamp-none! max-h-40 overflow-y-auto!`,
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
    toast("Save this to memory?", {
      id, duration: Number.POSITIVE_INFINITY,
      description: memoryChangeSummary(change.previousMarkdown, change.markdown, Number.POSITIVE_INFINITY), classNames: QUESTION,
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
    toast("Saved to memory", {
      id: SAVED_TOAST,
      description: memoryChangeSummary(params.previousMarkdown, params.markdown), descriptionClassName: MULTILINE,
      action: { label: "Undo", onClick: () => { void undo(); } },
    });
    const undo = async () => {
      const session = params.getSession();
      const undone = session && isVaultSessionEpochCurrent(epoch)
        ? await undoMemorySave({ ...session, previousMarkdown: params.previousMarkdown, markdown: params.markdown }).catch(() => false)
        : false;
      if (undone) toast.success("Undone. That isn't in your memory.", { id: SAVED_TOAST });
      else toast.error("Your memory has changed since. Open History in your Personal wiki to go back.", { id: SAVED_TOAST });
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
