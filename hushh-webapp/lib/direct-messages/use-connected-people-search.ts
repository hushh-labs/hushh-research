"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getAuthSessionGeneration, isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { ConnectionsService, type ConnectionSummaryEntry } from "@/lib/services/connections-service";

const QUERY_LIMIT = 160;
const PAGE_SIZE = 50;
type Snapshot = { scope: string; items: ConnectionSummaryEntry[]; page: number; hasMore: boolean; loading: boolean; error: boolean };

/** Messages searches accepted connections in explicit pages; a result never grants permission to send. */
export function useConnectedPeopleSearch({ user, userId, query, enabled }: {
  user: { getIdToken: () => Promise<string> } | null;
  userId: string | null;
  query: string;
  enabled: boolean;
}) {
  const tooLong = enabled && query.length > QUERY_LIMIT;
  const authGeneration = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const sessionOwner = useMemo(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    return owner && owner.userId === userId && owner.generation === authGeneration ? owner : null;
  }, [authGeneration, userId]);
  const scope = enabled && user && sessionOwner && query && !tooLong ? JSON.stringify([sessionOwner.userId, sessionOwner.generation, query]) : null;
  const currentScope = useRef(scope); currentScope.current = scope;
  const userRef = useRef(user); userRef.current = user;
  const generation = useRef(0);
  const pending = useRef<{ scope: string } | null>(null);
  const retireSearch = useCallback(() => { ++generation.current; pending.current = null; }, []);
  const [stored, setStored] = useState<Snapshot | null>(null);
  const snapshot = scope && stored?.scope === scope ? stored : null;
  const loadPage = useCallback(async (page: number) => {
    const activeUser = userRef.current;
    if (!scope || !activeUser || !userId || !sessionOwner || !isValidatedAuthSessionOwnerCurrent(sessionOwner) || currentScope.current !== scope || pending.current?.scope === scope) return;
    const lease = { scope };
    pending.current = lease;
    const revision = ++generation.current;
    const isCurrentSession = () => isValidatedAuthSessionOwnerCurrent(sessionOwner) && currentScope.current === scope && revision === generation.current;
    const isCurrent = () => isCurrentSession() && pending.current === lease;
    setStored(current => ({ ...(current?.scope === scope ? current : { scope, items: [], page: 0, hasMore: false }), loading: true, error: false }));
    try {
      const idToken = await activeUser.getIdToken();
      if (!isCurrent()) return;
      const result = await ConnectionsService.listConnectionsPage({ idToken, query, page, limit: PAGE_SIZE });
      if (!isCurrent()) return;
      if (result.page !== page || result.items.length > PAGE_SIZE) throw new Error("Connection page could not be verified");
      setStored(current => {
        if (!isCurrentSession()) return current;
        const seenUsers = new Set<string>();
        const seenPeople = new Set<string>();
        const items = [...(page > 1 && current?.scope === scope ? current.items : []), ...result.items].filter(person => {
          if (!person.userId || person.userId === userId || seenUsers.has(person.userId) || person.publicPersonRef && seenPeople.has(person.publicPersonRef)) return false;
          seenUsers.add(person.userId);
          if (person.publicPersonRef) seenPeople.add(person.publicPersonRef);
          return true;
        });
        return { scope, items, page, hasMore: result.hasMore, loading: false, error: false };
      });
    } catch {
      if (isCurrent()) setStored(current => !isCurrentSession() ? current :
        { ...(current?.scope === scope ? current : { scope, items: [], page: 0, hasMore: false }), loading: false, error: true });
    } finally {
      if (pending.current === lease) pending.current = null;
    }
  }, [sessionOwner, scope, query, userId]);
  useEffect(() => {
    if (!scope) return;
    const timer = window.setTimeout(() => void loadPage(1), 180);
    return () => { window.clearTimeout(timer); retireSearch(); };
  }, [scope, loadPage, retireSearch]);
  return {
    items: snapshot?.items ?? [],
    loading: Boolean(scope && (!snapshot || snapshot.loading)),
    error: snapshot?.error ?? false,
    hasMore: snapshot?.hasMore ?? false,
    tooLong,
    loadMore: () => { if (snapshot && !snapshot.loading && (snapshot.hasMore || snapshot.error)) void loadPage(snapshot.page + 1); },
  };
}
