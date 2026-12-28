"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentChatSearchUnavailableError, searchAgentChatHistory, type AgentChatSearchResult } from "@/lib/services/agent-chat-client";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { AGENT_CHAT_HISTORY_INVALIDATED_EVENT, AGENT_CHAT_TITLES_CHANGED_EVENT } from "./agent-chat-history-events";

export type ChatHistorySearch = {
  titleOnly?: boolean;
  query: string; results: readonly AgentChatSearchResult[]; pending: boolean;
  error: boolean; incomplete: boolean; hasMore: boolean; limited: boolean;
  setQuery: (query: string) => void; more: () => void; retry: () => void;
};

/** One memory-only query owner for React and native presentations. */
export function useChatHistorySearch(input: {
  owner: string | null; epoch: number; enabled: boolean; open: boolean;
  token: () => string | null; vaultKey: string | null;
  titleMatches?: (query: string) => AgentChatSearchResult[];
}): ChatHistorySearch {
  const [draft, setDraft] = useState({ owner: input.owner, epoch: input.epoch, value: "" });
  const query = draft.owner === input.owner && draft.epoch === input.epoch ? draft.value : "";
  const [revision, refresh] = useState(0);
  const [state, setState] = useState<{
    owner: string | null; epoch: number; query: string; results: AgentChatSearchResult[];
    pending: boolean; error: boolean; incomplete: boolean; cursor: string | null; titleOnly?: boolean;
  }>({ owner: input.owner, epoch: input.epoch, query: "", results: [], pending: false,
    error: false, incomplete: false, cursor: null });
  const latest = useRef(input);
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    latest.current = input;
    stateRef.current = state;
  });
  const request = useRef<AbortController | null>(null);
  const nextCursor = useRef<string | null>(null);
  const revalidateTitles = useRef(false);
  const unavailable = useRef<{ owner: string | null; epoch: number } | null>(null);
  const change = useCallback((value: string) => {
    request.current?.abort(); nextCursor.current = null;
    revalidateTitles.current = false;
    setDraft({ owner: latest.current.owner, epoch: latest.current.epoch, value: value.slice(0, 128) });
  }, []);
  const reset = useCallback(() => {
    request.current?.abort(); nextCursor.current = null; unavailable.current = null;
    revalidateTitles.current = false;
    setState(previous => ({ ...previous, query: "", results: [], cursor: null }));
    refresh(value => value + 1);
  }, []);
  useEffect(() => subscribeAuthSessionGeneration(() => { change(""); reset(); }), [change, reset]);
  useEffect(() => {
    const invalidate = (event: Event) => {
      const owner = (event as CustomEvent<{ userId?: string }>).detail?.userId;
      if (!owner || owner === latest.current.owner) reset();
    };
    const updateTitles = (event: Event) => {
      const owner = (event as CustomEvent<{ userId?: string }>).detail?.userId;
      if (!owner || owner !== latest.current.owner || !latest.current.open) return;
      request.current?.abort();
      nextCursor.current = null;
      revalidateTitles.current = true;
      refresh(value => value + 1);
    };
    window.addEventListener(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, invalidate);
    window.addEventListener(AGENT_CHAT_TITLES_CHANGED_EVENT, updateTitles);
    return () => {
      window.removeEventListener(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, invalidate);
      window.removeEventListener(AGENT_CHAT_TITLES_CHANGED_EVENT, updateTitles);
    };
  }, [reset]);
  useEffect(() => {
    const normalized = query.trim();
    if (!input.enabled || !input.open || !normalized) {
      if (!input.enabled || !input.open) { change(""); unavailable.current = null; }
      setState(previous => previous.owner === input.owner && previous.epoch === input.epoch &&
        !previous.query && !previous.results.length && !previous.pending && !previous.error ? previous :
        { owner: input.owner, epoch: input.epoch, query: "", results: [], pending: false,
          error: false, incomplete: false, cursor: null });
      return;
    }
    const auth = snapshotValidatedAuthSessionOwner();
    const owner = input.owner, epoch = input.epoch, key = input.vaultKey;
    if (!auth || auth.userId !== owner || !key) return;
    if (unavailable.current?.owner === owner && unavailable.current.epoch === epoch) {
      setState({ owner, epoch, query: normalized, results: [],
        pending: false, error: false, incomplete: false, cursor: null, titleOnly: true });
      return;
    }
    const controller = new AbortController(); request.current = controller;
    const cursor = nextCursor.current; nextCursor.current = null;
    const preserveResults = revalidateTitles.current;
    revalidateTitles.current = false;
    const current = () => !controller.signal.aborted && isValidatedAuthSessionOwnerCurrent(auth) &&
      isVaultSessionEpochCurrent(epoch) && latest.current.enabled && latest.current.open &&
      latest.current.owner === owner && latest.current.vaultKey === key;
    setState(previous => ({ owner, epoch, query: normalized,
      results: (cursor || preserveResults) && previous.query === normalized ? previous.results : [],
      pending: true, error: false, incomplete: cursor && previous.query === normalized ? previous.incomplete : false,
      cursor: null }));
    const timer = window.setTimeout(() => {
      void (async () => {
        let continuation = cursor;
        let replacePriorResults = preserveResults && !cursor;
        const seenConversations = new Set(
          cursor ? stateRef.current.results.map(row => row.conversation.id) : [],
        );
        do {
          const token = latest.current.token();
          if (!current()) return;
          if (!token) throw new Error("Vault access expired");
          const page = await searchAgentChatHistory({ query: normalized, cursor: continuation ?? undefined,
            vaultOwnerToken: token, vaultKey: key, signal: controller.signal });
          if (!current()) return;
          continuation = page.nextCursor;
          const added: AgentChatSearchResult[] = [];
          for (const row of page.results) {
            if (seenConversations.has(row.conversation.id)) continue;
            seenConversations.add(row.conversation.id);
            added.push(row);
          }
          const replace = replacePriorResults && (added.length > 0 || !continuation);
          if (replace) replacePriorResults = false;
          setState(previous => {
            const base = replace ? [] : previous.results;
            const seen = new Set(base.map(row => row.conversation.id));
            const uniqueNew: AgentChatSearchResult[] = [];
            for (const row of added) {
              if (seen.has(row.conversation.id)) continue;
              seen.add(row.conversation.id);
              uniqueNew.push(row);
            }
            const results = [...base, ...uniqueNew];
            return { ...previous, results: results.slice(0, 200), pending: !!continuation && uniqueNew.length === 0,
              cursor: continuation, incomplete: previous.incomplete || page.incomplete };
          });
          // Empty scan pages (or pages containing only already-matched chats) continue scanning, never a false "no matches".
          if (added.length > 0) break;
        } while (continuation && current());
      })().catch(error => {
        if (!current()) return;
        if (error instanceof AgentChatSearchUnavailableError) {
          unavailable.current = { owner, epoch };
          setState(previous => ({ ...previous, results: [],
            pending: false, error: false, cursor: null, titleOnly: true }));
        } else setState(previous => ({ ...previous, pending: false, error: true }));
      });
    }, cursor ? 0 : 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [input.owner, input.epoch, input.enabled, input.open, input.vaultKey, query, revision, change]);
  const admitted = input.enabled && input.open && state.owner === input.owner && state.epoch === input.epoch && state.query === query.trim();
  const active = !!query.trim() && input.enabled && input.open;
  return { titleOnly: admitted && state.titleOnly, query: input.enabled ? query : "", results: admitted ? state.titleOnly ? input.titleMatches?.(query.trim()) ?? [] : state.results : [],
    pending: active && (!admitted || state.pending), error: admitted && state.error,
    incomplete: admitted && state.incomplete, hasMore: admitted && !!state.cursor && state.results.length < 200,
    limited: admitted && !!state.cursor && state.results.length >= 200,
    setQuery: change, retry: reset,
    more: () => { if (!state.cursor || state.pending || state.results.length >= 200) return; nextCursor.current = state.cursor; refresh(value => value + 1); },
  };
}
