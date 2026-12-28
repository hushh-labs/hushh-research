import {
  classifyWikiProjectionError,
  recordWikiProjectionSync,
} from "@/lib/agent/memory-autowriter-telemetry";
import { loadMarkdownMemory, peekMarkdownMemory, subscribeMarkdownMemory } from "./markdown-memory";
import { isMemoryV2Markdown } from "./memory-v2";
import { publishProjectionStatus } from "./wiki-projection-status";

type Session = { userId: string; vaultKey: string; vaultOwnerToken: string; isCurrent: () => boolean };
type Change = {
  markdown: string;
  previousMarkdown?: string;
  changedPages?: readonly string[];
  explicitChatSave?: boolean;
  surface?: "chat" | "web";
};
type QueuedChange = Change & { trigger: "saved" | "backfill" };

function isAbortLike(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Owned by the unlocked runtime. Keep only the newest waiting snapshot in RAM.
 * A gap in the diff chain (including a failed write) requires full reconciliation. */
export function createWikiProjectionQueue(owner: string, getSession: () => Session | null) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let last: string | undefined;
  let pending: QueuedChange | undefined;
  let running = false;
  // Cache notifications may fire during the cold read. Only a fresh read or
  // a confirmed write can establish this runtime's first baseline.
  let hasBaseline = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function drain() {
    running = true;
    try {
      while (pending && !signal.aborted) {
        const change = pending;
        pending = undefined;
        if (last === change.markdown) continue;
        const session = getSession();
        if (!session || session.userId !== owner) return;
        publishProjectionStatus(owner, "compiling");
        const started = performance.now();
        try {
          const { syncWikiPageProjections } = await import("./wiki-page-projection");
          const check = () => {
            if (signal.aborted || !session.isCurrent()) throw new DOMException("Locked", "AbortError");
          };
          check();
          const delta = last !== undefined && change.previousMarkdown === last;
          const counts = await syncWikiPageProjections({
            owner, vaultKey: session.vaultKey, ownerToken: session.vaultOwnerToken, check,
          }, {
            ...change, signal, surface: change.surface ?? "web",
            previousMarkdown: delta ? last : undefined,
            changedPages: delta ? change.changedPages : undefined,
          });
          check();
          last = change.markdown;
          publishProjectionStatus(owner, "idle", true);
          const materializedCount = counts?.materializedCount ?? 0;
          const candidateCount = counts?.candidateCount ?? 0;
          const conflictedCount = counts?.conflictedCount ?? 0;
          const retractedCount = counts?.retractedCount ?? 0;
          const touched =
            materializedCount + candidateCount + conflictedCount + retractedCount;
          recordWikiProjectionSync({
            trigger: change.trigger,
            outcome: touched > 0 ? "synced" : "unchanged",
            materializedCount,
            candidateCount,
            conflictedCount,
            retractedCount,
            elapsedMs: performance.now() - started,
          });
        } catch (error) {
          last = undefined;
          if (!signal.aborted) publishProjectionStatus(owner, "error");
          if (!signal.aborted && session.isCurrent() && !isAbortLike(error)) {
            recordWikiProjectionSync({
              trigger: change.trigger,
              outcome: "error",
              errorCode: classifyWikiProjectionError(error),
              elapsedMs: performance.now() - started,
            });
          }
        }
      }
    } finally {
      running = false;
    }
  }

  function enqueue(change: QueuedChange) {
    if (signal.aborted || !isMemoryV2Markdown(change.markdown)) return;
    generation++;
    hasBaseline = true;
    pending = change;
    if (!running) void drain();
  }

  function saved(change: Change) {
    enqueue({ ...change, trigger: "saved" });
  }

  // Also cover restores, direct page edits and other-device changes. Let the
  // richer onV2Saved event win over a cache notification from the same save.
  function observe() {
    if (signal.aborted || !hasBaseline || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const doc = peekMarkdownMemory(owner);
      if (!doc?.persisted || (doc.syncStatus && doc.syncStatus !== "synced")) return;
      if (pending?.markdown !== doc.markdown) saved({ markdown: doc.markdown });
    }, 0);
  }

  const unsubscribe = subscribeMarkdownMemory(owner, observe);
  async function backfill() {
    const session = getSession();
    if (!session || session.userId !== owner || signal.aborted) return;
    const started = ++generation;
    const startedAt = performance.now();
    const current = () => started === generation && !signal.aborted && session.isCurrent();
    try {
      const doc = await loadMarkdownMemory({ ...session, forceRefresh: true });
      if (!current()) return;
      if (!doc) {
        publishProjectionStatus(owner, "error");
        recordWikiProjectionSync({
          trigger: "backfill",
          outcome: "error",
          errorCode: "WIKI_PKM_LOAD_FAILED",
          elapsedMs: performance.now() - startedAt,
        });
        return;
      }
      hasBaseline = true;
      if (doc.persisted && (!doc.syncStatus || doc.syncStatus === "synced")) {
        enqueue({ markdown: doc.markdown, trigger: "backfill" });
      }
    } catch {
      if (current()) {
        publishProjectionStatus(owner, "error");
        recordWikiProjectionSync({
          trigger: "backfill",
          outcome: "error",
          errorCode: "WIKI_PKM_LOAD_FAILED",
          elapsedMs: performance.now() - startedAt,
        });
      }
    }
  }
  return {
    saved, backfill,
    dispose() {
      lifetime.abort();
      unsubscribe();
      clearTimeout(timer);
      last = pending = undefined;
      publishProjectionStatus(owner);
    },
  };
}
