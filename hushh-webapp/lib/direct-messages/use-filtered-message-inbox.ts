"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, subscribeAuthSessionGeneration, type AuthSessionOwnerSnapshot } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { DirectMessagesService, type DirectMessage, type DirectMessageConversation, type DirectMessageInboxFilter } from "@/lib/services/direct-messages-service";
import { subscribeToDirectMessagesUpdated } from "./direct-message-events";

export type DirectMessageInboxPreview = DirectMessageConversation & { latestMessageRemoval?: { messageId: string } };
const EMPTY_ITEMS: DirectMessageInboxPreview[] = [];
type View = {
  scope: object;
  items: DirectMessageInboxPreview[];
  nextCursor: string | null;
  pending: boolean;
  error: string | null;
};
type Lifetime = {
  scope: object;
  owner: AuthSessionOwnerSnapshot;
  epoch: number;
  live: boolean;
  request: AbortController | null;
  cursors: Set<string>;
  refreshQueued: boolean;
};

/** Separate filtered collections never overwrite All or its warm thread snapshots. */
export function useFilteredMessageInbox({ ownerId, credentialScope, filter, enabled, getIdToken }: {
  ownerId: string | null;
  credentialScope: object;
  filter: DirectMessageInboxFilter;
  enabled: boolean;
  getIdToken: () => Promise<string>;
}) {
  const [retryRevision, setRetryRevision] = useState(0);
  const scope = useMemo(() => ({ ownerId, credentialScope, filter, enabled, retryRevision }), [ownerId, credentialScope, filter, enabled, retryRevision]);
  const latestScope = useRef(scope); latestScope.current = scope;
  const token = useRef(getIdToken); token.current = getIdToken;
  const lifetime = useRef<Lifetime | null>(null);
  const [state, setState] = useState<View>({ scope, items: [], nextCursor: null, pending: enabled, error: null });
  const snapshot = useRef(state); snapshot.current = state;
  const publish = useCallback((value: View) => { snapshot.current = value; setState(value); }, []);
  const request = useCallback(async (more = false): Promise<void> => {
    const life = lifetime.current;
    if (!life || life.scope !== scope || !life.live) return;
    if (life.request) { if (!more) life.refreshQueued = true; return; }
    const admitted = () => lifetime.current === life && life.live && latestScope.current === scope
      && isValidatedAuthSessionOwnerCurrent(life.owner) && isVaultSessionEpochCurrent(life.epoch);
    if (!admitted()) return;
    const previous = snapshot.current.scope === scope ? snapshot.current : { scope, items: [], nextCursor: null, pending: false, error: null };
    const cursor = more ? previous.nextCursor : null;
    if (more && !cursor) return;
    const controller = new AbortController(); life.request = controller;
    const current = () => admitted() && life.request === controller;
    publish({ ...previous, pending: true, error: null });
    try {
      const idToken = await token.current();
      if (!current()) return;
      const page = await DirectMessagesService.listConversations({ idToken, filter,
        ...(cursor ? { cursor } : {}), signal: controller.signal, isCurrent: current });
      if (!current()) return;
      if (page.nextCursor && (page.nextCursor === cursor || more && life.cursors.has(page.nextCursor))) {
        throw new Error("Repeated chat cursor");
      }
      if (!more) life.cursors.clear();
      if (cursor) life.cursors.add(cursor);
      publish({ scope, items: more ? [...previous.items, ...page.items.filter(item => !previous.items.some(existing => existing.id === item.id))] : page.items,
        nextCursor: page.nextCursor, pending: false, error: null });
    } catch {
      if (current()) publish({ ...previous, pending: false, error: "Chats could not be refreshed. Try again." });
    } finally {
      if (life.request === controller) {
        life.request = null;
        if (life.refreshQueued && admitted()) {
          life.refreshQueued = false;
          queueMicrotask(() => { void request(); });
        }
      }
    }
  }, [scope, filter, publish]);

  useEffect(() => {
    if (!enabled || filter === "all" || !ownerId) return;
    const owner = snapshotValidatedAuthSessionOwner();
    if (!owner || owner.userId !== ownerId) {
      publish({ scope, items: [], nextCursor: null, pending: false, error: "Chat list unavailable. Sign in and try again." });
      return;
    }
    const life: Lifetime = { scope, owner, epoch: snapshotVaultSessionEpoch(), live: true, request: null, cursors: new Set(), refreshQueued: false };
    lifetime.current = life;
    const retire = () => {
      life.live = false; life.request?.abort(); life.request = null;
      publish({ scope, items: [], nextCursor: null, pending: false, error: "Chat list unavailable. Unlock and try again." });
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
      publish({ ...previous, pending: false, error: null, items: change(previous.items) });
    }
  }, [scope, publish]);
  const forget = useCallback((id: string) => projectConfirmed(items => items.filter(item => item.id !== id)), [projectConfirmed]);
  const markRemoved = useCallback((conversationId: string, messageId: string, replacement: DirectMessage | null) => {
    projectConfirmed(items => items.map(item => item.id === conversationId && item.latestMessage?.id === messageId
      ? { ...item, latestMessage: replacement, latestMessageRemoval: { messageId } } : item));
  }, [projectConfirmed]);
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
  const view = state.scope === scope ? state : { scope, items: EMPTY_ITEMS, nextCursor: null, pending: enabled, error: null };
  return { ...view, refresh, loadMore, forget, markRemoved };
}
