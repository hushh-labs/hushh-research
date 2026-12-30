"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, subscribeAuthSessionGeneration, getAuthSessionGeneration, type AuthSessionOwnerSnapshot } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { DirectMessagesService, type DirectMessage, type DirectMessageConversation, type DirectMessageInboxFilter } from "@/lib/services/direct-messages-service";
import { trackCacheResourceResolved } from "@/lib/observability/client";
import { subscribeToDirectMessagesUpdated } from "./direct-message-events";
import {
  type ChatPreferencePatch,
  getChatPreferenceVersion,
  overlayPendingChatPreferences,
  reconcileChatPreferenceReadList,
  snapshotChatPreferenceReadSeq,
  subscribeChatPreferences,
  syncConfirmedChatPreferencesFromReadList,
} from "./chat-preference-queue";

export type DirectMessageInboxPreview = DirectMessageConversation & { latestMessageRemoval?: { messageId: string } };
const EMPTY_ITEMS: DirectMessageInboxPreview[] = [];

function matchesInboxFilter(filter: DirectMessageInboxFilter, item: DirectMessageInboxPreview): boolean {
  if (filter === "all") return true;
  if (item.archivedAt) return false;
  if (filter === "favorites") return item.favorite !== false;
  return true;
}

function patchFilteredPreferenceItems(
  targetFilter: DirectMessageInboxFilter,
  items: DirectMessageInboxPreview[],
  conversationId: string,
  patch: ChatPreferencePatch,
): { items: DirectMessageInboxPreview[]; changed: boolean } {
  let changed = false;
  const next: DirectMessageInboxPreview[] = [];
  for (const item of items) {
    if (item.id !== conversationId) {
      next.push(item);
      continue;
    }
    const updated: DirectMessageInboxPreview = {
      ...item,
      ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
      ...(patch.archivedAt !== undefined ? { archivedAt: patch.archivedAt } : {}),
      ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
      ...(patch.favorite !== undefined ? { favorite: patch.favorite } : {}),
    };
    changed = true;
    if (matchesInboxFilter(targetFilter, updated)) {
      next.push(updated);
    }
  }
  return changed ? { items: next, changed: true } : { items, changed: false };
}

type View = {
  scope: object;
  items: DirectMessageInboxPreview[];
  nextCursor: string | null;
  pending: boolean;
  hydrated: boolean;
  error: string | null;
};
type Lifetime = {
  scope: object;
  owner: AuthSessionOwnerSnapshot;
  epoch: number;
  live: boolean;
  request: AbortController | null;
  cursors: Set<string>;
  removedIds: Set<string>;
  refreshQueued: boolean;
};

type CachedFilterPage = {
  ownerId: string;
  credentialScope: object;
  authGeneration: number | null;
  epoch: number;
  items: DirectMessageInboxPreview[];
  nextCursor: string | null;
};

/** Separate filtered collections never overwrite All or its warm thread snapshots. */
export function useFilteredMessageInbox({ ownerId, credentialScope, filter, enabled, getIdToken, seedItems, seedComplete = false }: {
  ownerId: string | null;
  credentialScope: object;
  filter: DirectMessageInboxFilter;
  enabled: boolean;
  getIdToken: () => Promise<string>;
  seedItems?: DirectMessageInboxPreview[];
  seedComplete?: boolean;
}) {
  const [retryRevision, setRetryRevision] = useState(0);
  const scope = useMemo(() => ({ ownerId, credentialScope, filter, enabled, retryRevision }), [ownerId, credentialScope, filter, enabled, retryRevision]);
  const latestScope = useRef(scope); latestScope.current = scope;
  const token = useRef(getIdToken); token.current = getIdToken;
  const seedRef = useRef({ items: seedItems, complete: seedComplete });
  seedRef.current = { items: seedItems, complete: seedComplete };
  const lifetime = useRef<Lifetime | null>(null);
  const warmCache = useRef<Map<DirectMessageInboxFilter, CachedFilterPage>>(new Map());
  const readWarm = useCallback((targetFilter: DirectMessageInboxFilter): CachedFilterPage | null => {
    const entry = warmCache.current.get(targetFilter);
    if (!entry) return null;
    if (
      entry.ownerId !== ownerId ||
      entry.credentialScope !== credentialScope ||
      entry.authGeneration !== getAuthSessionGeneration() ||
      entry.epoch !== snapshotVaultSessionEpoch()
    ) {
      warmCache.current.delete(targetFilter);
      return null;
    }
    return entry;
  }, [ownerId, credentialScope]);
  const [state, setState] = useState<View>({ scope, items: [], nextCursor: null, pending: enabled, hydrated: false, error: null });
  const snapshot = useRef(state); snapshot.current = state;
  const publish = useCallback((value: View) => { snapshot.current = value; setState(value); }, []);
  const request = useCallback(async (more = false): Promise<void> => {
    const life = lifetime.current;
    if (!life || life.scope !== scope || !life.live) return;
    if (life.request) { if (!more) life.refreshQueued = true; return; }
    const admitted = () => lifetime.current === life && life.live && latestScope.current === scope
      && isValidatedAuthSessionOwnerCurrent(life.owner) && isVaultSessionEpochCurrent(life.epoch);
    if (!admitted()) return;
    const warm = !more ? readWarm(filter) : null;
    const seeded = seedRef.current;
    const fallbackItems = warm ? warm.items : (seeded.items ?? EMPTY_ITEMS);
    const fallbackHydrated = Boolean(warm || (seeded.items && (seeded.items.length > 0 || seeded.complete)));
    const previous = snapshot.current.scope === scope
      ? snapshot.current
      : { scope, items: fallbackItems, nextCursor: warm?.nextCursor ?? null, pending: false, hydrated: fallbackHydrated, error: null };
    const cursor = more ? previous.nextCursor : null;
    if (more && !cursor) return;
    const controller = new AbortController(); life.request = controller;
    const current = () => admitted() && life.request === controller;
    const startedAt = performance.now();
    publish({ ...previous, pending: true, error: null });
    try {
      const readSeq = snapshotChatPreferenceReadSeq(ownerId);
      const idToken = await token.current();
      if (!current()) return;
      const page = await DirectMessagesService.listConversations({ idToken, filter,
        ...(cursor ? { cursor } : {}), signal: controller.signal, isCurrent: current });
      if (!current()) return;
      if (page.nextCursor && (page.nextCursor === cursor || more && life.cursors.has(page.nextCursor))) {
        throw new Error("Repeated chat cursor");
      }
      if (!more) {
        life.cursors.clear();
        life.removedIds.clear();
      }
      if (cursor) life.cursors.add(cursor);
      const reconciledPageItems = reconcileChatPreferenceReadList(ownerId, readSeq, page.items);
      syncConfirmedChatPreferencesFromReadList(ownerId, readSeq, reconciledPageItems);
      const filteredPageItems = reconciledPageItems.filter(item => matchesInboxFilter(filter, item));
      const latestBase = snapshot.current.scope === scope ? snapshot.current.items : previous.items;
      const nextItems = more
        ? [
            ...latestBase,
            ...filteredPageItems.filter(
              item => !latestBase.some(existing => existing.id === item.id) && !life.removedIds.has(item.id),
            ),
          ]
        : filteredPageItems;
      const latestCursor = more
        ? page.nextCursor
        : page.nextCursor;
      if (ownerId) {
        warmCache.current.set(filter, {
          ownerId,
          credentialScope,
          authGeneration: getAuthSessionGeneration(),
          epoch: life.epoch,
          items: nextItems,
          nextCursor: latestCursor,
        });
      }
      trackCacheResourceResolved({
        routeId: "one_messages",
        result: "success",
        resourceClass: "realtime_stream",
        cacheTier: warm ? "memory" : "network",
        freshness: warm ? "stale" : "missing",
        durationMs: Math.max(0, performance.now() - startedAt),
      });
      publish({ scope, items: nextItems,
        nextCursor: latestCursor, pending: false, hydrated: true, error: null });
    } catch {
      if (current()) {
        trackCacheResourceResolved({
          routeId: "one_messages",
          result: "error",
          resourceClass: "realtime_stream",
          cacheTier: warm ? "memory" : "network",
          freshness: warm ? "stale" : "missing",
          durationMs: Math.max(0, performance.now() - startedAt),
        });
        const latest = snapshot.current.scope === scope ? snapshot.current : previous;
        publish({ ...latest, pending: false, error: "Chats could not be refreshed. Try again." });
      }
    } finally {
      if (life.request === controller) {
        life.request = null;
        if (life.refreshQueued && admitted()) {
          life.refreshQueued = false;
          queueMicrotask(() => { void request(); });
        }
      }
    }
  }, [scope, filter, ownerId, credentialScope, readWarm, publish]);

  useEffect(() => {
    if (!enabled || filter === "all" || !ownerId) return;
    const owner = snapshotValidatedAuthSessionOwner();
    if (!owner || owner.userId !== ownerId) {
      warmCache.current.clear();
      publish({ scope, items: [], nextCursor: null, pending: false, hydrated: false, error: "Chat list unavailable. Sign in and try again." });
      return;
    }
    const life: Lifetime = { scope, owner, epoch: snapshotVaultSessionEpoch(), live: true, request: null, cursors: new Set(), removedIds: new Set(), refreshQueued: false };
    lifetime.current = life;
    const retire = () => {
      life.live = false; life.request?.abort(); life.request = null;
      warmCache.current.clear();
      publish({ scope, items: [], nextCursor: null, pending: false, hydrated: false, error: "Chat list unavailable. Unlock and try again." });
    };
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    const stopMessages = subscribeToDirectMessagesUpdated(detail => {
      if (detail.userId === ownerId) void request();
    });
    const onFocus = () => { void request(); };
    window.addEventListener("focus", onFocus);
    void request();
    return () => {
      stopAuth(); stopVault(); stopMessages(); window.removeEventListener("focus", onFocus);
      life.live = false; life.request?.abort();
      if (lifetime.current === life) lifetime.current = null;
    };
  }, [enabled, filter, ownerId, scope, request, publish]);

  const projectConfirmed = useCallback((change: (items: DirectMessageInboxPreview[]) => DirectMessageInboxPreview[]) => {
    const life = lifetime.current, previous = snapshot.current;
    if (life?.scope === scope && life.live && latestScope.current === scope && previous.scope === scope
        && isValidatedAuthSessionOwnerCurrent(life.owner) && isVaultSessionEpochCurrent(life.epoch)) {
      life.request?.abort(); life.request = null; life.refreshQueued = false;
      const nextItems = change(previous.items);
      if (ownerId) {
        warmCache.current.set(filter, {
          ownerId,
          credentialScope,
          authGeneration: getAuthSessionGeneration(),
          epoch: life.epoch,
          items: nextItems,
          nextCursor: previous.nextCursor,
        });
      }
      publish({ ...previous, pending: false, hydrated: true, error: null, items: nextItems });
    }
  }, [scope, filter, ownerId, credentialScope, publish]);
  /**
   * Apply a server-confirmed preference change to active and cached filtered
   * rows without aborting any in-flight reads.
   */
  const applyConfirmedPreference = useCallback((conversationId: string, patch: ChatPreferencePatch) => {
    const activeLife = lifetime.current;
    const owner = ownerId ?? activeLife?.owner.userId ?? null;
    if (!owner) return;
    if (activeLife && (!isValidatedAuthSessionOwnerCurrent(activeLife.owner) || !isVaultSessionEpochCurrent(activeLife.epoch))) {
      return;
    }
    const authGen = getAuthSessionGeneration();
    const epoch = snapshotVaultSessionEpoch();
    for (const [entryFilter, entry] of warmCache.current.entries()) {
      if (
        entry.ownerId !== owner ||
        entry.credentialScope !== credentialScope ||
        entry.authGeneration !== authGen ||
        entry.epoch !== epoch
      ) {
        warmCache.current.delete(entryFilter);
        continue;
      }
      const patched = patchFilteredPreferenceItems(entryFilter, entry.items, conversationId, patch);
      if (patched.changed) {
        warmCache.current.set(entryFilter, { ...entry, items: patched.items });
      }
    }
    const activeScope = latestScope.current;
    const current = snapshot.current;
    if (current.scope === activeScope && filter !== "all") {
      const patched = patchFilteredPreferenceItems(filter, current.items, conversationId, patch);
      if (patched.changed) {
        if (activeLife && activeLife.scope === activeScope && !patched.items.some(item => item.id === conversationId)) {
          activeLife.removedIds.add(conversationId);
        }
        publish({ ...current, items: patched.items });
      }
    }
  }, [ownerId, credentialScope, filter, publish]);
  const forget = useCallback((id: string) => projectConfirmed(items => items.filter(item => item.id !== id)), [projectConfirmed]);
  const invalidateFilter = useCallback((target: DirectMessageInboxFilter) => {
    warmCache.current.delete(target);
  }, []);
  const markRemoved = useCallback((conversationId: string, messageId: string, replacement: DirectMessage | null) => {
    projectConfirmed(items => items.map(item => item.id === conversationId && item.latestMessage?.id === messageId
      ? { ...item, latestMessage: replacement, latestMessageRemoval: { messageId } } : item));
  }, [projectConfirmed]);
  const preferenceVersion = useSyncExternalStore(
    subscribeChatPreferences,
    getChatPreferenceVersion,
    () => 0,
  );
  const refresh = useCallback((): Promise<void> => {
    const owner = snapshotValidatedAuthSessionOwner();
    if (enabled && filter !== "all" && ownerId && owner?.userId === ownerId && latestScope.current === scope
        && (!lifetime.current || !lifetime.current.live)) {
      // An explicit retry starts a fresh admitted episode. Never revive the
      // old owner/vault lease or let its held response settle the new view.
      setRetryRevision(value => value + 1);
      return Promise.resolve();
    }
    return request();
  }, [enabled, filter, ownerId, scope, request]);
  const loadMore = useCallback(() => request(true), [request]);
  const warmView = state.scope !== scope && enabled && filter !== "all" ? readWarm(filter) : null;
  const seedHydrated = Boolean(seedItems && (seedItems.length > 0 || seedComplete));
  const baseView = state.scope === scope
    ? state
    : warmView
      ? { scope, items: warmView.items, nextCursor: warmView.nextCursor, pending: false, hydrated: true, error: null }
      : { scope, items: seedItems ?? EMPTY_ITEMS, nextCursor: null, pending: enabled, hydrated: seedHydrated, error: null };
  // Overlay pending preference choices only at display time so confirmed caches
  // and in-flight filter fetches are never polluted or aborted.
  const displayItems = useMemo(
    () => overlayPendingChatPreferences(ownerId, baseView.items),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ownerId, baseView.items, preferenceVersion],
  );
  return { ...baseView, items: displayItems, refresh, loadMore, forget, invalidateFilter, markRemoved, applyConfirmedPreference };
}
