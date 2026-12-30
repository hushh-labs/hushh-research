"use client";

import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

export type ChatPreferencePatch = {
  pinnedAt?: string | null;
  archivedAt?: string | null;
  muted?: boolean;
  favorite?: boolean;
};

type ChatPreferenceField = keyof ChatPreferencePatch;

const PREFERENCE_FIELDS: readonly ChatPreferenceField[] = [
  "pinnedAt",
  "archivedAt",
  "muted",
  "favorite",
];

type PendingEntry = {
  value: string | boolean | null;
  seq: number;
  callerToken?: object;
};

type OwnerStore = {
  globalSeq: number;
  queues: Map<string, Promise<void>>;
  pending: Map<string, Partial<Record<ChatPreferenceField, PendingEntry>>>;
  confirmed: Map<string, ChatPreferencePatch>;
  settledSeq: Map<string, Partial<Record<ChatPreferenceField, number>>>;
};

const stores = new Map<string, OwnerStore>();
const listeners = new Set<() => void>();
let version = 0;
let subscribed = false;

function ensureBoundarySubscriptions() {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  const clearAll = () => {
    stores.clear();
    notify();
  };
  subscribeAuthSessionGeneration(clearAll);
  subscribeVaultSessionEpoch(clearAll);
}

function getStore(ownerId: string): OwnerStore {
  ensureBoundarySubscriptions();
  let store = stores.get(ownerId);
  if (!store) {
    store = {
      globalSeq: 0,
      queues: new Map(),
      pending: new Map(),
      confirmed: new Map(),
      settledSeq: new Map(),
    };
    stores.set(ownerId, store);
  }
  return store;
}

function notify() {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeChatPreferences(listener: () => void): () => void {
  ensureBoundarySubscriptions();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getChatPreferenceVersion(): number {
  return version;
}

/** Snapshot before starting any inbox, filtered-list, thread-history, or preferences GET read. */
export function snapshotChatPreferenceReadSeq(ownerId: string | null): number {
  if (!ownerId) return 0;
  ensureBoundarySubscriptions();
  return stores.get(ownerId)?.globalSeq ?? 0;
}

/**
 * Remove pending optimistic entries created by a retiring caller (e.g. unmount)
 * without touching newer entries from a remounted caller.
 */
export function clearChatPreferenceCallerPending(
  ownerId: string | null,
  callerToken: object,
): void {
  if (!ownerId) return;
  const store = stores.get(ownerId);
  if (!store || store.pending.size === 0) return;
  let changed = false;
  for (const [conversationId, pending] of store.pending.entries()) {
    for (const field of PREFERENCE_FIELDS) {
      if (pending[field]?.callerToken === callerToken) {
        delete pending[field];
        changed = true;
      }
    }
    if (Object.keys(pending).length === 0) {
      store.pending.delete(conversationId);
    }
  }
  if (changed) notify();
}

/**
 * Seed confirmed preference values from a server read only for fields that do
 * not already have a confirmed entry. Does not advance settledSeq so newer
 * writes always win reconciliation.
 */
export function seedConfirmedChatPreferences(
  ownerId: string | null,
  conversationId: string,
  patch: ChatPreferencePatch,
): void {
  if (!ownerId) return;
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== ownerId) return;
  const store = getStore(ownerId);
  const confirmed = store.confirmed.get(conversationId) ?? {};
  let touched = false;
  for (const field of PREFERENCE_FIELDS) {
    const value = patch[field];
    if (value !== undefined && confirmed[field] === undefined) {
      confirmed[field] = value as never;
      touched = true;
    }
  }
  if (touched) {
    store.confirmed.set(conversationId, confirmed);
  }
}

/**
 * Reject stale server read values for fields settled by a newer confirmed write
 * after `readSeq` was captured, even if the write queue has already drained.
 */
export function reconcileChatPreferenceRead<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  readSeq: number,
  item: T,
): T {
  if (!ownerId) return item;
  const store = stores.get(ownerId);
  if (!store) return item;
  const settled = store.settledSeq.get(item.id);
  const confirmed = store.confirmed.get(item.id);
  if (!settled || !confirmed) return item;
  let next: T | null = null;
  for (const field of PREFERENCE_FIELDS) {
    const fieldSettledSeq = settled[field] ?? 0;
    if (fieldSettledSeq > readSeq && confirmed[field] !== undefined) {
      if (next === null) next = { ...item };
      (next as ChatPreferencePatch)[field] = confirmed[field] as never;
    }
  }
  return next ?? item;
}

/**
 * Update confirmed preference values from an authoritative inbox or preferences
 * GET response (including explicit `null`/`false` clears) for fields whose last
 * local write settled at or before `readSeq`. Never call for thread-history
 * responses, which omit preference columns and normalize them to defaults.
 */
export function syncConfirmedChatPreferencesFromRead<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  readSeq: number,
  item: T,
): void {
  if (!ownerId) return;
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== ownerId) return;
  const store = getStore(ownerId);
  const settled = store.settledSeq.get(item.id);
  const confirmed = store.confirmed.get(item.id) ?? {};
  let touched = false;
  for (const field of PREFERENCE_FIELDS) {
    const value = item[field];
    if (value === undefined) continue;
    const fieldSettledSeq = settled?.[field] ?? 0;
    if (fieldSettledSeq <= readSeq && confirmed[field] !== value) {
      confirmed[field] = value as never;
      touched = true;
    }
  }
  if (touched) {
    store.confirmed.set(item.id, confirmed);
  }
}

export function syncConfirmedChatPreferencesFromReadList<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  readSeq: number,
  items: T[],
): void {
  if (!ownerId || items.length === 0) return;
  for (const item of items) {
    syncConfirmedChatPreferencesFromRead(ownerId, readSeq, item);
  }
}

/**
 * Reconcile a thread history conversation payload. Thread history responses
 * omit preference columns and normalize missing fields to `null`/`false`, so
 * keep any confirmed preference value stored for this conversation regardless
 * of `readSeq`. Explicit clears arrive via authoritative inbox/preferences reads.
 */
export function reconcileThreadConversationRead<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  _readSeq: number,
  conversation: T,
): T {
  if (!ownerId) return conversation;
  const store = stores.get(ownerId);
  if (!store) return conversation;
  const confirmed = store.confirmed.get(conversation.id);
  if (!confirmed) return conversation;
  let next: T | null = null;
  for (const field of PREFERENCE_FIELDS) {
    const confirmedValue = confirmed[field];
    if (confirmedValue === undefined) continue;
    if (conversation[field] !== confirmedValue) {
      if (next === null) next = { ...conversation };
      (next as ChatPreferencePatch)[field] = confirmedValue as never;
    }
  }
  return next ?? conversation;
}

export function reconcileChatPreferenceReadList<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  readSeq: number,
  items: T[],
): T[] {
  if (!ownerId || items.length === 0) return items;
  const store = stores.get(ownerId);
  if (!store || store.settledSeq.size === 0) return items;
  let changed = false;
  const mapped = items.map((item) => {
    const reconciled = reconcileChatPreferenceRead(ownerId, readSeq, item);
    if (reconciled !== item) changed = true;
    return reconciled;
  });
  return changed ? mapped : items;
}

/**
 * Overlay in-flight optimistic preference choices strictly for display without
 * mutating confirmed inbox or filtered-cache state.
 */
export function overlayPendingChatPreference<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  item: T,
): T {
  if (!ownerId) return item;
  const pending = stores.get(ownerId)?.pending.get(item.id);
  if (!pending) return item;
  let next: T | null = null;
  for (const field of PREFERENCE_FIELDS) {
    const entry = pending[field];
    if (entry !== undefined) {
      if (next === null) next = { ...item };
      (next as ChatPreferencePatch)[field] = entry.value as never;
    }
  }
  return next ?? item;
}

export function overlayPendingChatPreferences<T extends { id: string } & ChatPreferencePatch>(
  ownerId: string | null,
  items: T[],
): T[] {
  if (!ownerId || items.length === 0) return items;
  const pendingMap = stores.get(ownerId)?.pending;
  if (!pendingMap || pendingMap.size === 0) return items;
  let changed = false;
  const mapped = items.map((item) => {
    const overlaid = overlayPendingChatPreference(ownerId, item);
    if (overlaid !== item) changed = true;
    return overlaid;
  });
  return changed ? mapped : items;
}

export function getConfirmedChatPreference(
  ownerId: string | null,
  conversationId: string,
): ChatPreferencePatch | undefined {
  if (!ownerId) return undefined;
  return stores.get(ownerId)?.confirmed.get(conversationId);
}

export function enqueueChatPreferenceTask<T>(input: {
  ownerId: string;
  conversationId: string;
  optimisticPatch?: ChatPreferencePatch;
  callerToken?: object;
  isCallerActive: () => boolean;
  run: (ctx: {
    isCurrent: () => boolean;
    commitConfirmed: (patch: ChatPreferencePatch) => void;
  }) => Promise<T>;
  onError?: (error: unknown) => void;
}): Promise<T | undefined> {
  const owner = snapshotValidatedAuthSessionOwner();
  if (!owner || owner.userId !== input.ownerId) {
    return Promise.resolve(undefined);
  }
  const epoch = snapshotVaultSessionEpoch();
  const store = getStore(input.ownerId);
  const ownedSeqs: Partial<Record<ChatPreferenceField, number>> = {};

  if (input.optimisticPatch) {
    const pending = store.pending.get(input.conversationId) ?? {};
    let touched = false;
    for (const field of PREFERENCE_FIELDS) {
      const value = input.optimisticPatch[field];
      if (value !== undefined) {
        const seq = ++store.globalSeq;
        ownedSeqs[field] = seq;
        pending[field] = {
          value: value as string | boolean | null,
          seq,
          ...(input.callerToken ? { callerToken: input.callerToken } : {}),
        };
        touched = true;
      }
    }
    if (touched) {
      store.pending.set(input.conversationId, pending);
      notify();
    }
  }

  const clearOwnedPending = () => {
    const pending = store.pending.get(input.conversationId);
    if (!pending) return;
    let changed = false;
    for (const field of PREFERENCE_FIELDS) {
      const seq = ownedSeqs[field];
      if (seq !== undefined && pending[field]?.seq === seq) {
        delete pending[field];
        changed = true;
      }
    }
    if (Object.keys(pending).length === 0) {
      store.pending.delete(input.conversationId);
    }
    if (changed) notify();
  };

  const isCurrent = () =>
    stores.get(input.ownerId) === store &&
    isValidatedAuthSessionOwnerCurrent(owner) &&
    isVaultSessionEpochCurrent(epoch) &&
    input.isCallerActive();

  const commitConfirmed = (patch: ChatPreferencePatch) => {
    if (!isCurrent()) return;
    const confirmed = store.confirmed.get(input.conversationId) ?? {};
    const settled = store.settledSeq.get(input.conversationId) ?? {};
    const pending = store.pending.get(input.conversationId);
    let touched = false;
    for (const field of PREFERENCE_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      confirmed[field] = value as never;
      settled[field] = ++store.globalSeq;
      const ownedSeq = ownedSeqs[field];
      if (pending && ownedSeq !== undefined && pending[field]?.seq === ownedSeq) {
        delete pending[field];
      }
      touched = true;
    }
    if (!touched) return;
    store.confirmed.set(input.conversationId, confirmed);
    store.settledSeq.set(input.conversationId, settled);
    if (pending && Object.keys(pending).length === 0) {
      store.pending.delete(input.conversationId);
    }
    notify();
  };

  const previous = store.queues.get(input.conversationId) ?? Promise.resolve();
  let result: T | undefined;
  const queued = previous
    .catch(() => undefined)
    .then(async () => {
      if (!isCurrent()) {
        clearOwnedPending();
        return;
      }
      try {
        result = await input.run({ isCurrent, commitConfirmed });
      } catch (error) {
        if (isCurrent()) {
          input.onError?.(error);
        }
      } finally {
        clearOwnedPending();
      }
    })
    .finally(() => {
      if (stores.get(input.ownerId) === store && store.queues.get(input.conversationId) === queued) {
        store.queues.delete(input.conversationId);
      }
    });

  store.queues.set(input.conversationId, queued);
  return queued.then(() => result);
}
