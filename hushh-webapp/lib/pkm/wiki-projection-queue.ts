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

/** Owned by the unlocked runtime. Keep only the newest waiting snapshot in RAM.
 * A gap in the diff chain (including a failed write) requires full reconciliation. */
export function createWikiProjectionQueue(owner: string, getSession: () => Session | null) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let last: string | undefined;
  let pending: Change | undefined;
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
        try {
          const { syncWikiPageProjections } = await import("./wiki-page-projection");
          const check = () => {
            if (signal.aborted || !session.isCurrent()) throw new DOMException("Locked", "AbortError");
          };
          check();
          const delta = last !== undefined && change.previousMarkdown === last;
          await syncWikiPageProjections({
            owner, vaultKey: session.vaultKey, ownerToken: session.vaultOwnerToken, check,
          }, {
            ...change, signal, surface: change.surface ?? "web",
            previousMarkdown: delta ? last : undefined,
            changedPages: delta ? change.changedPages : undefined,
          });
          check();
          last = change.markdown;
          publishProjectionStatus(owner, "idle", true);
        } catch {
          last = undefined;
          if (!signal.aborted) publishProjectionStatus(owner, "error");
        }
      }
    } finally {
      running = false;
    }
  }

  function saved(change: Change) {
    if (signal.aborted || !isMemoryV2Markdown(change.markdown)) return;
    generation++;
    hasBaseline = true;
    pending = change;
    if (!running) void drain();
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
    const current = () => started === generation && !signal.aborted && session.isCurrent();
    try {
      const doc = await loadMarkdownMemory({ ...session, forceRefresh: true });
      if (!current()) return;
      if (!doc) {
        publishProjectionStatus(owner, "error");
        return;
      }
      hasBaseline = true;
      if (doc.persisted && (!doc.syncStatus || doc.syncStatus === "synced")) {
        saved({ markdown: doc.markdown });
      }
    } catch {
      if (current()) publishProjectionStatus(owner, "error");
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
