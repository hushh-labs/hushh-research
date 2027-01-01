// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";

import type { ChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import type { LocalAgentBridge, LocalChatSummary, LocalSearchResult } from "@/lib/desktop/agent";
import type { AgentChatConversation } from "@/lib/services/agent-chat-client";

const TYPING_PAUSE = 180;
const nothing = () => {};

/** A chat on this computer, as the web's chat list shows it. */
export function asConversation({ id, title, updatedAt }: LocalChatSummary): AgentChatConversation {
  return {
    id,
    title,
    updated_at: updatedAt,
    status: "active",
    message_count: 0,
    is_main_chat: false,
    chat_origin: "local",
  };
}

/** The web's chat search, answered from the vault. */
export function useLocalChatSearch(agent: LocalAgentBridge): ChatHistorySearch {
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [found, setFound] = useState<{ query: string; results: LocalSearchResult[] | null }>();
  const wanted = query.trim();
  const answered = found?.query === wanted ? found : undefined;

  useEffect(() => {
    if (!wanted) return;
    let current = true;
    const answer = (results: LocalSearchResult[] | null) => {
      if (current) setFound({ query: wanted, results });
    };
    const timer = setTimeout(
      () => void agent.searchChats(wanted).then(answer, () => answer(null)),
      TYPING_PAUSE,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [agent, attempt, wanted]);

  return {
    query,
    setQuery,
    results: (answered?.results ?? []).map(({ chat, ...result }) => ({
      ...result,
      conversation: asConversation(chat),
    })),
    pending: Boolean(wanted) && !answered,
    error: answered?.results === null,
    incomplete: false,
    hasMore: false,
    limited: false,
    more: nothing,
    retry: () => {
      setFound(undefined);
      setAttempt(attempt + 1);
    },
  };
}
