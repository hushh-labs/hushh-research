import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import { AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT, loadAgentPkmAutoSavePolicy } from "@/lib/agent/agent-pkm-auto-save-policy";
import { measureMemoryOperation, recordMemoryCheck } from "@/lib/agent/memory-autowriter-telemetry";
import { hasWikiCredential } from "@/lib/files/wiki/canonical-autowriter";
import { syncMemoryDocumentToPod } from "@/lib/services/pod-memory-document-sync";
import { asksBeforeSavingMemory, loadOlderNotesSource, replaceChatMarkdownMemory } from "./markdown-memory";
import { parseMemoryV2 } from "./memory-v2";
import { mergeOlderNotes } from "./memory-v3";

type Source = NonNullable<Awaited<ReturnType<typeof loadOlderNotesSource>>>;
type CurrentSession = () => ChatMemorySession | null;

/** Data only. A Pod can propose reviewed fact lines, never page markers or instructions to delete. */
export async function mergePodAdditions(base: Source, facts: readonly string[]) {
  if (!facts.length || facts.length > 128 || facts.some(fact =>
    typeof fact !== "string" || !fact.trim() || fact.length > 1024 || /[\r\n\u2028\u2029]|<!--|-->|^\s*(?:#|[-*+]\s|~~~|```)/u.test(fact)
    || hasWikiCredential(fact))) return null;
  const parsed = parseMemoryV2(base.current);
  if (!parsed.ok) return null;
  const destination = parsed.pages.find(page => page.slug === "pod-updates");
  if (destination && (destination.owner || destination.folder !== "notes")) return null;
  const result = await mergeOlderNotes({
    current: base.current, deletedFactLabels: base.deletedFactLabels, revisions: base.revisions, index: base.index,
    older: [{ target: "wiki", title: "Pod updates", folder: "notes", text: facts.map(f => `- ${f.trim()}`).join("\n") }],
  });
  return result.added.length ? result.markdown : null;
}

/** Called off the answer path on unlock and resume. A later echo, never delivery, acknowledges a fact. */
export async function exchangeReviewedPodFacts(getSession: CurrentSession): Promise<void> {
  const session = getSession();
  if (!session) return;
  const { userId, vaultKey, vaultOwnerToken } = session;
  const current = () => {
    const live = getSession();
    return live?.userId === userId && live.vaultKey === vaultKey ? live : null;
  };
  const base = await loadOlderNotesSource({ userId, vaultKey, vaultOwnerToken });
  if (!base || !current()) return;
  const allowed = async () => {
    const live = current();
    return Boolean(live && !asksBeforeSavingMemory(userId)
      && (await loadAgentPkmAutoSavePolicy({ userId, vaultKey, vaultOwnerToken: live.vaultOwnerToken })).enabled);
  };
  const enabled = (await allowed()) && !asksBeforeSavingMemory(userId);
  if (!current()) return;
  await syncMemoryDocumentToPod({
    userId, markdown: base.current, updatedAt: base.updatedAt, provenance: base.provenance,
    pageSensitivity: base.pageSensitivity,
    exchange: enabled && (async facts => {
      const markdown = await measureMemoryOperation(
        "compile",
        "import",
        facts.length,
        () => mergePodAdditions(base, facts),
        (merged) => (merged ? "prepared" : "unchanged"),
      );
      if (!markdown) return;
      if (!await allowed()) {
        recordMemoryCheck("import", facts.length, current() && asksBeforeSavingMemory(userId) ? "held" : "rejected");
        return;
      }
      const live = current();
      if (!live || asksBeforeSavingMemory(userId)) {
        recordMemoryCheck("import", facts.length, live && asksBeforeSavingMemory(userId) ? "held" : "rejected");
        return;
      }
      const saved = await measureMemoryOperation(
        "commit",
        "import",
        facts.length,
        () => replaceChatMarkdownMemory({
          ...live, expectedPersisted: true, expectedMarkdown: base.current, markdown,
          expectedCheckpoint: base.checkpoint, checkpoint: base.checkpoint, revisionReason: "pod_background",
          confirmation: { authorizationMode: "product_default_auto_save_policy", surface: "chat",
            source: "agent_chat_product_default_auto_save", autoSavePolicyVersion: 1,
            productDefaultEffectiveAt: AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT },
          beforeEffect: async () => {
            if (!current() || asksBeforeSavingMemory(userId)) throw new DOMException("Memory session changed.", "AbortError");
          },
        }),
        (result) => (result.conflict ? "conflict" : result.success ? "saved" : "failed"),
      );
      if (!saved.success || saved.conflict || !current()) return;
      const [{ clearAgentPkmContext }, { showMemorySaved }] = await Promise.all([
        import("@/lib/agent/agent-pkm-memory"), import("@/lib/agent/memory-save-receipt"),
      ]);
      if (!current()) return;
      clearAgentPkmContext(userId, { preserveMarkdown: true });
      showMemorySaved({ getSession: current, previousMarkdown: base.current, markdown });
    }),
  });
}
