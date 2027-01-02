"use client";

import { afterFrame } from "@/lib/perf/idle-scheduler";
import {
  getAgentChatHistory,
  listAgentChatConversations,
  type AgentChatConversation,
  type AgentChatConversationList,
  type AgentChatHistoryList,
  type AgentChatMessage,
} from "@/lib/services/agent-chat-client";
import {
  trackCacheResourceResolved,
  trackWarmupCompleted,
} from "@/lib/observability/client";
import { forgetOtherChatCardLedgers, rememberAnsweredChatCards } from "@/lib/agent/chat-card-ledger";
import { AGENT_CHAT_HISTORY_INVALIDATED_EVENT } from "@/lib/agent/agent-chat-history-events";
import {
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import {
  canSealOwnerUiCache,
  deleteEncryptedOwnerUiRecords,
  deleteEncryptedOwnerUiRecordsExceptOwner,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000;
const CONVERSATION_LIMIT = 20;
const MESSAGE_LIMIT = 30;
const PERSISTED_MESSAGE_CAP = MESSAGE_LIMIT * 2;
const CHAT_HISTORY_IDB_NAMESPACE = "chat-history:v1";
const PLACEHOLDER_CHAT_TITLE = "new chat";

function isPlaceholderChatTitle(title: string | null | undefined): boolean {
  const normalized = typeof title === "string" ? title.trim().toLowerCase() : "";
  return !normalized || normalized === PLACEHOLDER_CHAT_TITLE;
}

type ConversationPaginationState = {
  hasMore: boolean;
  oldestCursor: string | null;
};

type AgentChatHistoryCacheEntry = {
  conversations: AgentChatConversation[];
  totalFocusedCount?: number;
  messagesByConversation: Map<string, AgentChatMessage[]>;
  paginationByConversation?: Map<string, ConversationPaginationState>;
  locationRepliesByConversation?: Map<string, AgentChatMessage[]>;
  cachedAt: number;
};

type PersistedAgentChatHistoryEntry = {
  conversations: AgentChatConversation[];
  totalFocusedCount?: number;
  messagesByConversation: Record<string, AgentChatMessage[]>;
  paginationByConversation?: Record<string, ConversationPaginationState>;
  locationRepliesByConversation?: Record<string, AgentChatMessage[]>;
};

export type AgentChatHistorySnapshot = {
  ownerId: string;
  cacheGeneration: string;
  conversations: AgentChatConversation[];
  totalFocusedCount?: number;
  latestConversationId: string | null;
  latestMessages: AgentChatMessage[];
  isFresh: boolean;
};

const entriesByUser = new Map<string, AgentChatHistoryCacheEntry>();
type HistoryWarmupInput = {
  userId: string;
  vaultOwnerToken: string;
  /** Unlocked vault key; only its derived chat key is sent. */
  vaultKey: string;
  force?: boolean;
};

type HistoryWarmup = {
  promise: Promise<AgentChatHistorySnapshot>;
  refresh: (input: HistoryWarmupInput) => void;
};

const warmupsByUser = new Map<string, HistoryWarmup>();
const hydrationsByUser = new Map<string, Promise<AgentChatHistorySnapshot | null>>();
const historyLoadsByKey = new Map<string, Promise<AgentChatMessage[]>>();
const generationByUser = new Map<string, number>();
const MAX_TITLE_MUTATION_VERSIONS_PER_USER = 256;
const titleMutationVersionsByUser = new Map<string, Map<string, number>>();
let globalGeneration = 0;

function bumpTitleMutationVersion(userId: string, conversationId: string): void {
  if (!userId || !conversationId) return;
  let versions = titleMutationVersionsByUser.get(userId);
  if (!versions) {
    versions = new Map<string, number>();
    titleMutationVersionsByUser.set(userId, versions);
  }
  const nextVersion = (versions.get(conversationId) ?? 0) + 1;
  versions.delete(conversationId);
  versions.set(conversationId, nextVersion);
  while (versions.size > MAX_TITLE_MUTATION_VERSIONS_PER_USER) {
    const oldest = versions.keys().next().value;
    if (oldest === undefined) break;
    versions.delete(oldest);
  }
}

function snapshotTitleMutationVersions(userId: string): Map<string, number> {
  const versions = titleMutationVersionsByUser.get(userId);
  return versions ? new Map(versions) : new Map();
}

if (typeof window !== "undefined") {
  window.addEventListener(AGENT_CHAT_HISTORY_INVALIDATED_EVENT, (event) => {
    const detail = (event as CustomEvent<{ userId?: unknown }>).detail;
    const userId = typeof detail?.userId === "string" ? detail.userId : "";
    if (userId) clearAgentChatHistoryCache(userId, { includeDevice: false });
  });
  subscribeAuthSessionGeneration(() => {
    const owner = snapshotValidatedAuthSessionOwner();
    if (!owner?.userId) {
      // Pending auth or reload before principal validation clears only RAM.
      clearAgentChatHistoryCache(undefined, { includeDevice: false });
      return;
    }
    const staleOwners = new Set([
      ...entriesByUser.keys(),
      ...warmupsByUser.keys(),
      ...hydrationsByUser.keys(),
    ]);
    for (const userId of staleOwners) {
      if (userId !== owner.userId) {
        clearAgentChatHistoryCache(userId, { includeDevice: true });
      }
    }
    void deleteEncryptedOwnerUiRecordsExceptOwner(owner.userId);
    forgetOtherChatCardLedgers(owner.userId);
  });
}

function generationFor(userId: string): string {
  return `${globalGeneration}:${generationByUser.get(userId) || 0}`;
}

/** The cache was cleared during a read. The chat is intact, so the caller may read again. */
export class AgentChatHistoryInvalidatedError extends Error {
  constructor() {
    super("Agent chat history cache was invalidated.");
    this.name = "AgentChatHistoryInvalidatedError";
  }
}

function assertCurrentGeneration(userId: string, generation: string): void {
  if (generationFor(userId) !== generation) {
    throw new AgentChatHistoryInvalidatedError();
  }
}

function snapshot(entry: AgentChatHistoryCacheEntry, userId: string): AgentChatHistorySnapshot {
  const latestConversationId =
    entry.conversations.find((item) => item?.is_main_chat === true)?.id ??
    entry.conversations[0]?.id ??
    null;
  return {
    ownerId: userId,
    cacheGeneration: generationFor(userId),
    conversations: [...entry.conversations],
    ...(typeof entry.totalFocusedCount === "number"
      ? { totalFocusedCount: entry.totalFocusedCount }
      : {}),
    latestConversationId,
    latestMessages: latestConversationId
      ? [...(entry.messagesByConversation.get(latestConversationId) || [])]
      : [],
    isFresh: Date.now() - entry.cachedAt <= HISTORY_CACHE_TTL_MS,
  };
}

function persistedEntry(entry: AgentChatHistoryCacheEntry): PersistedAgentChatHistoryEntry {
  const boundedConversations = entry.conversations.slice(0, CONVERSATION_LIMIT);
  const main = entry.conversations.find(item => item.is_main_chat === true);
  if (main && !boundedConversations.includes(main)) boundedConversations[CONVERSATION_LIMIT - 1] = main;
  const allowedIds = new Set(boundedConversations.map((item) => item.id));
  const messagesByConversation: Record<string, AgentChatMessage[]> = {};
  for (const [convId, msgs] of entry.messagesByConversation.entries()) {
    if (!allowedIds.has(convId) && boundedConversations.length > 0) continue;
    messagesByConversation[convId] = msgs.slice(-PERSISTED_MESSAGE_CAP);
  }
  const paginationByConversation: Record<string, ConversationPaginationState> = {};
  if (entry.paginationByConversation) {
    for (const [convId, state] of entry.paginationByConversation.entries()) {
      if (convId in messagesByConversation) {
        paginationByConversation[convId] = state;
      }
    }
  }
  return {
    conversations: boundedConversations,
    ...(typeof entry.totalFocusedCount === "number"
      ? { totalFocusedCount: entry.totalFocusedCount }
      : {}),
    messagesByConversation,
    paginationByConversation,
    ...(entry.locationRepliesByConversation?.size ? { locationRepliesByConversation: Object.fromEntries(
      [...entry.locationRepliesByConversation].filter(([id]) => allowedIds.has(id)).slice(0, CONVERSATION_LIMIT),
    ) } : {}),
  };
}

function persistEntryToEncryptedCache(
  userId: string,
  vaultKey: string | undefined,
  entry: AgentChatHistoryCacheEntry,
  options?: { immediate?: boolean },
): void {
  if (!userId || !canSealOwnerUiCache(vaultKey)) return;
  const generation = generationFor(userId);
  if (options?.immediate) {
    void writeEncryptedOwnerUiRecord({
      ownerId: userId,
      vaultKey,
      namespace: CHAT_HISTORY_IDB_NAMESPACE,
      value: persistedEntry(entry),
      updatedAt: entry.cachedAt,
    });
    return;
  }
  void writeEncryptedOwnerUiRecord({
    ownerId: userId,
    vaultKey,
    namespace: CHAT_HISTORY_IDB_NAMESPACE,
    // Built when the page is idle: opening a chat never waits for this save,
    // and a lock or clear before then drops it.
    buildValue: () => generationFor(userId) === generation ? persistedEntry(entry) : null,
    updatedAt: entry.cachedAt,
  });
}

export function hydrateAgentChatHistoryFromEncryptedCache(input: {
  userId: string;
  vaultKey: string;
}): Promise<AgentChatHistorySnapshot | null> {
  const existingMem = entriesByUser.get(input.userId);
  if (existingMem) {
    return Promise.resolve(snapshot(existingMem, input.userId));
  }
  if (!input.userId || !canSealOwnerUiCache(input.vaultKey)) {
    return Promise.resolve(null);
  }
  const inFlight = hydrationsByUser.get(input.userId);
  if (inFlight) return inFlight;

  const generation = generationFor(input.userId);
  // Reserve the flight immediately, but let the unlock surface paint before
  // opening storage or deriving keys. A lock during that frame cancels the read.
  const task = new Promise<void>(afterFrame)
    .then(() => {
      if (generationFor(input.userId) !== generation) return null;
      return readEncryptedOwnerUiRecord<PersistedAgentChatHistoryEntry>({
        ownerId: input.userId,
        vaultKey: input.vaultKey,
        namespace: CHAT_HISTORY_IDB_NAMESPACE,
      });
    })
    .then((stored) => {
      if (generationFor(input.userId) !== generation) {
        return peekAgentChatHistoryCache(input.userId);
      }
      const alreadyWarm = entriesByUser.get(input.userId);
      if (alreadyWarm) {
        return snapshot(alreadyWarm, input.userId);
      }
      if (!stored?.value || !Array.isArray(stored.value.conversations)) {
        return null;
      }
      const messagesMap = new Map<string, AgentChatMessage[]>();
      const rawMessages = stored.value.messagesByConversation ?? {};
      for (const [convId, msgs] of Object.entries(rawMessages)) {
        if (Array.isArray(msgs)) {
          messagesMap.set(convId, msgs);
        }
      }
      const paginationMap = new Map<string, ConversationPaginationState>();
      const rawPagination = stored.value.paginationByConversation ?? {};
      for (const [convId, pageState] of Object.entries(rawPagination)) {
        if (pageState && typeof pageState.hasMore === "boolean") {
          paginationMap.set(convId, pageState);
        }
      }
      const hydrated: AgentChatHistoryCacheEntry = {
        conversations: stored.value.conversations,
        ...(typeof stored.value.totalFocusedCount === "number" &&
        Number.isFinite(stored.value.totalFocusedCount)
          ? { totalFocusedCount: Math.max(0, Math.trunc(stored.value.totalFocusedCount)) }
          : {}),
        messagesByConversation: messagesMap,
        paginationByConversation: paginationMap,
        locationRepliesByConversation: new Map(Object.entries(stored.value.locationRepliesByConversation ?? {})
          .filter(([id, rows]) => messagesMap.has(id) && Array.isArray(rows))
          .map(([id, rows]) => [id, collectLocationReplies(id, [], rows)])),
        // Mark hydrated replica stale so UI renders in <10ms while background
        // pod revalidation silently reconciles any new turns or proactive briefs.
        cachedAt: 0,
      };
      entriesByUser.set(input.userId, hydrated);
      return snapshot(hydrated, input.userId);
    })
    .finally(() => {
      if (hydrationsByUser.get(input.userId) === task) {
        hydrationsByUser.delete(input.userId);
      }
    });

  hydrationsByUser.set(input.userId, task);
  return task;
}

export function peekAgentChatHistoryCache(
  userId: string,
): AgentChatHistorySnapshot | null {
  const entry = entriesByUser.get(userId);
  return entry ? snapshot(entry, userId) : null;
}

export function peekAgentChatConversationMessages(
  userId: string,
  conversationId: string,
): AgentChatMessage[] | null {
  const messages = entriesByUser.get(userId)?.messagesByConversation.get(conversationId);
  return messages ? [...messages] : null;
}

export function upsertAgentChatHistoryConversation(input: {
  userId: string;
  conversationId: string;
  messages: AgentChatMessage[];
  title?: string;
  isMainChat?: boolean;
  vaultKey?: string;
}): void {
  const existing = entriesByUser.get(input.userId) ?? {
    conversations: [],
    messagesByConversation: new Map<string, AgentChatMessage[]>(),
    cachedAt: Date.now(),
  };
  const nowIso = new Date().toISOString();
  const prior = existing.conversations.find((item) => item.id === input.conversationId);
  const safeMessages = Array.isArray(input.messages) ? input.messages : [];
  const normalizedInputTitle =
    typeof input.title === "string" ? input.title.trim() : "";
  const resolvedTitle =
    normalizedInputTitle &&
    (!isPlaceholderChatTitle(normalizedInputTitle) || isPlaceholderChatTitle(prior?.title))
      ? normalizedInputTitle
      : prior?.title?.trim() || normalizedInputTitle || "New chat";
  const priorTrimmedTitle = prior?.title?.trim() ?? "";
  if (!isPlaceholderChatTitle(resolvedTitle) && resolvedTitle !== priorTrimmedTitle) {
    bumpTitleMutationVersion(input.userId, input.conversationId);
  }
  const updated: AgentChatConversation = {
    ...prior,
    is_main_chat: prior ? prior.is_main_chat : input.isMainChat,
    id: input.conversationId,
    title: resolvedTitle,
    status: prior?.status || "active",
    model: prior?.model ?? null,
    message_count: safeMessages.length,
    created_at: prior?.created_at ?? nowIso,
    updated_at: nowIso,
    last_message_at: nowIso,
  };
  const nextConversations = [
    updated,
    ...existing.conversations.filter((item) => item.id !== input.conversationId),
  ];
  const nextMessagesByConversation = new Map(existing.messagesByConversation);
  nextMessagesByConversation.set(input.conversationId, [...safeMessages]);
  const locationRepliesByConversation = new Map(existing.locationRepliesByConversation);
  const replies = collectLocationReplies(input.conversationId, locationRepliesByConversation.get(input.conversationId) ?? [], safeMessages);
  if (replies.length) locationRepliesByConversation.set(input.conversationId, replies);
  const nextTotalFocusedCount =
    typeof existing.totalFocusedCount === "number"
      ? !prior && updated.is_main_chat !== true
        ? existing.totalFocusedCount + 1
        : existing.totalFocusedCount
      : undefined;
  const nextEntry: AgentChatHistoryCacheEntry = {
    conversations: nextConversations,
    ...(typeof nextTotalFocusedCount === "number"
      ? { totalFocusedCount: nextTotalFocusedCount }
      : {}),
    messagesByConversation: nextMessagesByConversation,
    locationRepliesByConversation,
    paginationByConversation: existing.paginationByConversation,
    cachedAt: Date.now(),
  };
  entriesByUser.set(input.userId, nextEntry);
  persistEntryToEncryptedCache(input.userId, input.vaultKey, nextEntry, {
    immediate: replies.length > 0,
  });
}

export function patchAgentChatHistoryConversation(input: {
  userId: string;
  conversation: AgentChatConversation;
  vaultKey?: string;
  /** Explicit owner undo or server-confirmed reset may intentionally restore "New chat". */
  allowPlaceholderTitle?: boolean;
}): void {
  const existing = entriesByUser.get(input.userId);
  if (!existing) return;
  const targetId = input.conversation.id;
  if (!targetId) return;
  const index = existing.conversations.findIndex((item) => item.id === targetId);
  if (index < 0) return;
  const prior = existing.conversations[index]!;
  const incomingTitle =
    typeof input.conversation.title === "string" ? input.conversation.title.trim() : "";
  const keepPriorTitle =
    !input.allowPlaceholderTitle &&
    (!incomingTitle ||
      (isPlaceholderChatTitle(incomingTitle) && !isPlaceholderChatTitle(prior.title)));
  const resolvedTitle = input.allowPlaceholderTitle
    ? incomingTitle || "New chat"
    : keepPriorTitle
      ? prior.title?.trim() || incomingTitle || "New chat"
      : incomingTitle;
  let merged: AgentChatConversation;
  if (keepPriorTitle) {
    const {
      title_revision: _ignoredRevision,
      undoable: _ignoredUndoable,
      ...incomingWithoutTitleMeta
    } = input.conversation;
    merged = {
      ...prior,
      ...incomingWithoutTitleMeta,
      title: resolvedTitle,
    };
  } else {
    merged = {
      ...prior,
      ...input.conversation,
      title: resolvedTitle,
    };
  }
  const titleTupleChanged =
    merged.title !== prior.title ||
    merged.title_revision !== prior.title_revision ||
    merged.undoable !== prior.undoable;
  if (input.allowPlaceholderTitle || (!keepPriorTitle && titleTupleChanged)) {
    bumpTitleMutationVersion(input.userId, targetId);
  }
  const nextConversations = [...existing.conversations];
  nextConversations[index] = merged;
  const nextEntry: AgentChatHistoryCacheEntry = {
    ...existing,
    conversations: nextConversations,
  };
  entriesByUser.set(input.userId, nextEntry);
  persistEntryToEncryptedCache(input.userId, input.vaultKey, nextEntry);
}

/** Presentation liveness only; cached history never grants request authority. */
export function isAgentChatHistorySnapshotCurrent(userId: string, value: AgentChatHistorySnapshot): boolean {
  return value.ownerId === userId && value.cacheGeneration === generationFor(userId);
}

export function clearAgentChatHistoryCache(
  userId?: string,
  options?: { includeDevice?: boolean },
): void {
  const includeDevice = options?.includeDevice !== false;
  if (userId) {
    generationByUser.set(userId, (generationByUser.get(userId) || 0) + 1);
    titleMutationVersionsByUser.delete(userId);
    entriesByUser.delete(userId);
    warmupsByUser.delete(userId);
    hydrationsByUser.delete(userId);
    for (const key of historyLoadsByKey.keys()) {
      if (key.startsWith(`${userId}:`)) historyLoadsByKey.delete(key);
    }
    if (includeDevice) {
      void deleteEncryptedOwnerUiRecords(userId, "chat-history:");
    }
    return;
  }
  globalGeneration += 1;
  titleMutationVersionsByUser.clear();
  entriesByUser.clear();
  warmupsByUser.clear();
  hydrationsByUser.clear();
  historyLoadsByKey.clear();
  if (includeDevice) {
    void deleteEncryptedOwnerUiRecords(undefined, "chat-history:");
  }
}

/** Test-only helper simulating tab reload by dropping RAM maps without wiping encrypted storage. */
export function evictInMemoryAgentChatHistoryForTests(userId?: string): void {
  if (userId) {
    titleMutationVersionsByUser.delete(userId);
    entriesByUser.delete(userId);
    warmupsByUser.delete(userId);
    hydrationsByUser.delete(userId);
    return;
  }
  titleMutationVersionsByUser.clear();
  entriesByUser.clear();
  warmupsByUser.clear();
  hydrationsByUser.clear();
}

/** Join an existing owner list read without scheduling a refresh. */
export function pendingAgentChatHistoryWarmup(
  userId: string,
): Promise<AgentChatHistorySnapshot> | undefined {
  return warmupsByUser.get(userId)?.promise;
}

export function warmAgentChatHistoryCache(input: HistoryWarmupInput): Promise<AgentChatHistorySnapshot> {
  const existing = warmupsByUser.get(input.userId);
  if (existing) {
    if (input.force) existing.refresh(input);
    return existing.promise;
  }

  const cached = entriesByUser.get(input.userId);
  if (!input.force && cached && snapshot(cached, input.userId).isFresh) {
    trackCacheResourceResolved({
      result: "success",
      resourceClass: "realtime_stream",
      cacheTier: "memory",
      freshness: "fresh",
      durationMs: 0,
    });
    return Promise.resolve(snapshot(cached, input.userId));
  }

  const startedAt = Date.now();
  const generation = generationFor(input.userId);
  const hydrationPromise =
    !entriesByUser.has(input.userId) && canSealOwnerUiCache(input.vaultKey)
      ? hydrateAgentChatHistoryFromEncryptedCache({
          userId: input.userId,
          vaultKey: input.vaultKey,
        }).catch(() => null)
      : Promise.resolve(null);
  // Synchronous forced callers share a batch. After dispatch, a mutation
  // needs a newer list. Keep just one trailing read and never publish its
  // predecessor to RAM, encrypted storage, prefetch, or any waiting caller.
  let dispatched = false;
  let batching = !!input.force;
  if (batching) queueMicrotask(() => { batching = false; });
  let pending: HistoryWarmupInput | undefined;
  const refresh = (next: HistoryWarmupInput) => {
    if (!dispatched) input = next;
    else if (!batching) pending = next;
  };

  const run = async () => {
    try {
      // A stale device snapshot triggers a forced workspace revalidation.
      // Let it join this warmup before dispatch instead of queuing a second GET.
      if (!input.force) {
        await hydrationPromise;
        await new Promise<void>(afterFrame);
        assertCurrentGeneration(input.userId, generation);
      }
      dispatched = true;
      let conversations: AgentChatConversationList;
      let fetchTitleVersions = snapshotTitleMutationVersions(input.userId);
      for (;;) {
        fetchTitleVersions = snapshotTitleMutationVersions(input.userId);
        try {
          conversations = await listAgentChatConversations({
            userId: input.userId,
            vaultOwnerToken: input.vaultOwnerToken,
            vaultKey: input.vaultKey,
            limit: CONVERSATION_LIMIT,
          });
          await hydrationPromise;
          assertCurrentGeneration(input.userId, generation);
          if (!pending) break;
        } catch (error) {
          if (!pending) throw error;
          assertCurrentGeneration(input.userId, generation);
        }
        input = pending;
        pending = undefined;
      }
      const previous = entriesByUser.get(input.userId);
      const liveTitleVersions = titleMutationVersionsByUser.get(input.userId);
      const mergedConversations =
        previous && liveTitleVersions && liveTitleVersions.size > 0
          ? (() => {
              const priorById = new Map(previous.conversations.map((item) => [item.id, item]));
              return conversations.map((row) => {
                const fetchedVersion = fetchTitleVersions.get(row.id) ?? 0;
                const liveVersion = liveTitleVersions.get(row.id) ?? 0;
                if (liveVersion > fetchedVersion) {
                  const prior = priorById.get(row.id);
                  if (prior) {
                    const {
                      title_revision: _staleRevision,
                      undoable: _staleUndoable,
                      ...rowWithoutTitleMeta
                    } = row;
                    return {
                      ...rowWithoutTitleMeta,
                      title: prior.title,
                      ...(prior.title_revision !== undefined
                        ? { title_revision: prior.title_revision }
                        : {}),
                      ...(prior.undoable !== undefined ? { undoable: prior.undoable } : {}),
                    };
                  }
                }
                return row;
              });
            })()
          : conversations;
      const messagesByConversation = new Map(previous?.messagesByConversation || []);
      const validIds = new Set(mergedConversations.map((conversation) => conversation.id));
      for (const conversationId of messagesByConversation.keys()) {
        if (!validIds.has(conversationId)) messagesByConversation.delete(conversationId);
      }

      const fetchedFocusedCount = conversations._countMeta?.focusedCount;
      const next: AgentChatHistoryCacheEntry = {
        conversations: mergedConversations,
        ...(typeof fetchedFocusedCount === "number"
          ? { totalFocusedCount: fetchedFocusedCount }
          : {}),
        messagesByConversation,
        paginationByConversation: previous?.paginationByConversation,
        locationRepliesByConversation: new Map([...previous?.locationRepliesByConversation ?? []].filter(([id]) => validIds.has(id))),
        cachedAt: Date.now(),
      };
      entriesByUser.set(input.userId, next);
      persistEntryToEncryptedCache(input.userId, input.vaultKey, next);
      trackWarmupCompleted({
        result: "success",
        resourceClass: "realtime_stream",
        cacheTier: "memory",
        warmPriority: "agent_chat_history",
        durationMs: Date.now() - startedAt,
      });
      // Prefetch at most the single primary conversation on cold cache only.
      // Force-refreshes (for example after a settled turn) must never fire
      // parallel GET /history storms against a single-worker personal pod.
      const result = snapshot(next, input.userId);
      if (result.latestConversationId && !messagesByConversation.has(result.latestConversationId)) {
        // The list is usable as soon as it arrives. Slow transcripts must not
        // hold the entire sidebar in its loading state.
        void loadAgentChatConversationHistory({
          userId: input.userId,
          conversationId: result.latestConversationId,
          vaultOwnerToken: input.vaultOwnerToken,
          vaultKey: input.vaultKey,
          force: false,
        }).catch(() => undefined);
      }
      return result;
    } catch (error) {
      trackWarmupCompleted({
        result: "error",
        resourceClass: "realtime_stream",
        cacheTier: "memory",
        warmPriority: "agent_chat_history",
        durationMs: Date.now() - startedAt,
        footprintBucket: "none",
      });
      throw error;
    } finally {
      if (warmupsByUser.get(input.userId)?.refresh === refresh) {
        warmupsByUser.delete(input.userId);
      }
    }
  };

  const promise = run();
  warmupsByUser.set(input.userId, { promise, refresh });
  return promise;
}

// Local approvals have no server message ID. Retain a bounded, encrypted
// presentation beside the loaded page, never as a source of execution authority.
function collectLocationReplies(conversationId: string, previous: AgentChatMessage[], latest: AgentChatMessage[]) {
  const retained = new Map<string, AgentChatMessage>();
  for (const row of [...previous, ...latest]) {
    const origin = row.metadata?.locationChatProposal;
    const reply = row.metadata?.locationReplyFor;
    const isLocalConversationText = Boolean(row.metadata?.locationConversationText);
    const settlement = row.metadata?.locationSettlement?.status?.trim()
      ? {
          ...(row.metadata.locationSettlement.title?.trim()
            ? { title: row.metadata.locationSettlement.title.trim() }
            : {}),
          status: row.metadata.locationSettlement.status.trim(),
        }
      : undefined;
    if (row.conversation_id !== conversationId || row.metadata?.consentAccessEnded ||
        (!reply && !isLocalConversationText && !settlement)) continue;
    const key = origin ? `origin:${origin.id}` : row.id;
    const existing = retained.get(key);
    const keepExistingContent = Boolean(
      !isLocalConversationText && existing?.metadata?.locationConversationText,
    );
    retained.set(key, {
      id: row.id,
      conversation_id: conversationId,
      role: row.role,
      status: row.status,
      content: keepExistingContent ? existing!.content : row.content,
      ...(row.created_at ? { created_at: row.created_at } : {}), ...(row.completed_at ? { completed_at: row.completed_at } : {}),
      metadata: {
        ...(origin ? { locationChatProposal: origin } : {}),
        ...(Array.isArray(row.metadata?.locationChatProposals) && row.metadata.locationChatProposals.length
          ? { locationChatProposals: row.metadata.locationChatProposals }
          : {}),
        ...(reply ? { locationReplyFor: reply } : {}),
        ...(isLocalConversationText || existing?.metadata?.locationConversationText
          ? { locationConversationText: true }
          : {}),
        ...(settlement ?? existing?.metadata?.locationSettlement
          ? { locationSettlement: settlement ?? existing?.metadata?.locationSettlement }
          : {}),
      },
    });
  }
  return [...retained.values()].slice(-PERSISTED_MESSAGE_CAP);
}

// Device permissions and encrypted Location writes settle on the owner's device.
// Preserve its transcript only while this exact proposal still exists in the
// authoritative conversation. Removed or redacted server turns stay removed.
function restoreLocationReplies(server: AgentChatMessage[], local: AgentChatMessage[]) {
  const reviewsByProposalId = new Map(local.flatMap(message => message.metadata?.locationConversationText &&
    message.metadata.locationChatProposal ? [[message.metadata.locationChatProposal.id, message] as const] : []));
  const settlementsByProposalId = new Map(local.flatMap(message => message.metadata?.locationSettlement?.status &&
    message.metadata.locationChatProposal ? [[message.metadata.locationChatProposal.id, message.metadata.locationSettlement] as const] : []));
  const repliesByProposalId = new Map<string, AgentChatMessage[]>();
  for (const row of local) {
    const replyFor = row.metadata?.locationReplyFor;
    if (!replyFor) continue;
    const bucket = repliesByProposalId.get(replyFor) ?? [];
    bucket.push(row);
    repliesByProposalId.set(replyFor, bucket);
  }
  const reviewsByMessageId = new Map(local.flatMap(message => message.metadata?.locationConversationText &&
    !message.metadata.locationChatProposal && !message.metadata.locationReplyFor ? [[message.id, message] as const] : []));
  if (
    !reviewsByProposalId.size &&
    !settlementsByProposalId.size &&
    !repliesByProposalId.size &&
    !reviewsByMessageId.size
  ) {
    return server;
  }
  return server.flatMap(message => {
    if (message.role !== "assistant" || message.metadata?.consentAccessEnded) return [message];
    const proposalIds: string[] = [];
    if (message.metadata?.locationChatProposal?.id) {
      proposalIds.push(message.metadata.locationChatProposal.id);
    }
    if (Array.isArray(message.metadata?.locationChatProposals)) {
      for (const prop of message.metadata.locationChatProposals) {
        if (prop?.id && !proposalIds.includes(prop.id)) {
          proposalIds.push(prop.id);
        }
      }
    }
    const primaryId = proposalIds[0];
    const proposalReview = primaryId ? reviewsByProposalId.get(primaryId) : undefined;
    const proposalSettlement = proposalIds
      .map((id) => settlementsByProposalId.get(id))
      .find((item): item is { title?: string; status: string } => Boolean(item));
    const replies = proposalIds.flatMap((id) =>
      (repliesByProposalId.get(id) ?? []).filter(
        (reply) => reply.conversation_id === message.conversation_id,
      ),
    );
    if (proposalReview || proposalSettlement || replies.length > 0) {
      const updatedOrigin: AgentChatMessage = {
        ...message,
        ...(proposalReview ? { content: proposalReview.content } : {}),
        metadata: {
          ...message.metadata,
          ...(proposalReview ? { locationConversationText: true } : {}),
          ...(proposalSettlement ? { locationSettlement: proposalSettlement } : {}),
        },
      };
      return [updatedOrigin, ...replies];
    }
    const messageReview = reviewsByMessageId.get(message.id);
    if (messageReview) {
      return [{ ...message, content: messageReview.content, metadata: { ...message.metadata, locationConversationText: true } }];
    }
    return [message];
  });
}

function discardRedactedLocationReplies(local: AgentChatMessage[], page: AgentChatMessage[]) {
  const redactedIds = new Set(page.filter(row => row.metadata?.consentAccessEnded).map(row => row.id));
  if (!redactedIds.size) return local;
  const origins = new Set(local.flatMap(row => redactedIds.has(row.id) && row.metadata?.locationChatProposal
    ? [row.metadata.locationChatProposal.id] : []));
  for (const row of page) {
    if (redactedIds.has(row.id) && row.metadata?.locationChatProposal) origins.add(row.metadata.locationChatProposal.id);
  }
  return local.filter(row => !origins.has(row.metadata?.locationChatProposal?.id ?? row.metadata?.locationReplyFor ?? ""));
}

export async function loadAgentChatConversationHistory(input: {
  userId: string;
  conversationId: string;
  vaultOwnerToken: string;
  /** Unlocked vault key; only its derived chat key is sent. */
  vaultKey: string;
  force?: boolean;
}): Promise<AgentChatMessage[]> {
  const entry = entriesByUser.get(input.userId);
  const cached = entry?.messagesByConversation.get(input.conversationId);
  if (!input.force && cached) return [...cached];

  const loadKey = `${input.userId}:${input.conversationId}`;
  const existing = historyLoadsByKey.get(loadKey);
  if (existing) return existing;

  const generation = generationFor(input.userId);
  // A direct transcript open can beat drawer hydration after a reload. Join
  // the device read before publishing so a partial entry cannot shadow the list.
  const hydration = !entry && canSealOwnerUiCache(input.vaultKey)
    ? hydrateAgentChatHistoryFromEncryptedCache(input).catch(() => null)
    : null;
  const fetchPage = () => getAgentChatHistory({
    conversationId: input.conversationId,
    vaultOwnerToken: input.vaultOwnerToken,
    vaultKey: input.vaultKey,
    limit: MESSAGE_LIMIT,
  });
  // A switch sets the opening placeholder immediately. Give it a paint
  // before starting cold work. List prefetch and warm reads already yielded.
  const page = input.force && !cached
    ? new Promise<void>(afterFrame).then(() => {
        assertCurrentGeneration(input.userId, generation);
        return fetchPage();
      })
    : fetchPage();
  const request = page
    .then(async (messages: AgentChatHistoryList) => {
      if (hydration) await hydration;
      assertCurrentGeneration(input.userId, generation);
      rememberAnsweredChatCards(input.userId, messages._answeredCards ?? []);
      const current = entriesByUser.get(input.userId) || {
        conversations: [],
        messagesByConversation: new Map<string, AgentChatMessage[]>(),
        paginationByConversation: new Map<string, ConversationPaginationState>(),
        // Only a list response can establish an authoritative empty list.
        cachedAt: 0,
      };
      const overlays = current.locationRepliesByConversation ?? new Map<string, AgentChatMessage[]>();
      const local = discardRedactedLocationReplies(collectLocationReplies(input.conversationId,
        overlays.get(input.conversationId) ?? [], current.messagesByConversation.get(input.conversationId) ?? []), messages);
      const transcript = restoreLocationReplies(messages, local);
      current.messagesByConversation.set(input.conversationId, transcript);
      const pageMeta = messages._pageMeta ?? null;
      const paginationMap =
        current.paginationByConversation ?? new Map<string, ConversationPaginationState>();
      paginationMap.set(
        input.conversationId,
        pageMeta ?? {
          hasMore: messages.length >= MESSAGE_LIMIT,
          oldestCursor: messages[0]?.id ?? null,
        },
      );
      current.paginationByConversation = paginationMap;
      const hasOlder = paginationMap.get(input.conversationId)?.hasMore;
      overlays.set(input.conversationId, hasOlder ? local : collectLocationReplies(input.conversationId, [], transcript));
      current.locationRepliesByConversation = overlays;
      entriesByUser.set(input.userId, current);
      persistEntryToEncryptedCache(input.userId, input.vaultKey, current);
      return [...transcript];
    })
    .finally(() => {
      if (historyLoadsByKey.get(loadKey) === request) historyLoadsByKey.delete(loadKey);
    });
  historyLoadsByKey.set(loadKey, request);
  return request;
}

export function peekAgentChatConversationHasMore(
  userId: string,
  conversationId: string,
): boolean {
  const entry = entriesByUser.get(userId);
  const state = entry?.paginationByConversation?.get(conversationId);
  return Boolean(state?.hasMore && state?.oldestCursor);
}

export async function loadOlderAgentChatConversationHistory(input: {
  userId: string;
  conversationId: string;
  vaultOwnerToken: string;
  vaultKey: string;
  limit?: number;
}): Promise<AgentChatMessage[]> {
  const entry = entriesByUser.get(input.userId);
  const pagination = entry?.paginationByConversation?.get(input.conversationId);
  if (!pagination?.hasMore || !pagination.oldestCursor) {
    return [];
  }
  const before = pagination.oldestCursor;
  const loadKey = `${input.userId}:${input.conversationId}:before:${before}`;
  const existing = historyLoadsByKey.get(loadKey);
  if (existing) return existing;

  const generation = generationFor(input.userId);
  const request = getAgentChatHistory({
    conversationId: input.conversationId,
    vaultOwnerToken: input.vaultOwnerToken,
    vaultKey: input.vaultKey,
    limit: Math.min(100, Math.max(1, input.limit ?? MESSAGE_LIMIT)),
    before,
  })
    .then((older: AgentChatHistoryList) => {
      assertCurrentGeneration(input.userId, generation);
      rememberAnsweredChatCards(input.userId, older._answeredCards ?? []);
      const current = entriesByUser.get(input.userId);
      if (!current) return [];
      const existingMessages = current.messagesByConversation.get(input.conversationId) || [];
      const seenIds = new Set(existingMessages.map((m) => m.id));
      const local = discardRedactedLocationReplies(current.locationRepliesByConversation?.get(input.conversationId) ?? [], older);
      current.locationRepliesByConversation?.set(input.conversationId, local);
      const restored = restoreLocationReplies(older, local);
      const uniqueOlder = restored.filter((m) => !seenIds.has(m.id));
      const combined = [...uniqueOlder, ...existingMessages];
      current.messagesByConversation.set(input.conversationId, combined);

      const pageMeta = older._pageMeta ?? null;
      const paginationMap =
        current.paginationByConversation ?? new Map<string, ConversationPaginationState>();
      paginationMap.set(
        input.conversationId,
        uniqueOlder.length === 0
          ? { hasMore: false, oldestCursor: null }
          : (pageMeta ?? {
              hasMore: older.length >= MESSAGE_LIMIT,
              oldestCursor: uniqueOlder[0]?.id ?? null,
            }),
      );
      current.paginationByConversation = paginationMap;
      if (!paginationMap.get(input.conversationId)?.hasMore) {
        current.locationRepliesByConversation?.set(input.conversationId, collectLocationReplies(input.conversationId, [], combined));
      }
      entriesByUser.set(input.userId, current);
      persistEntryToEncryptedCache(input.userId, input.vaultKey, current);
      return uniqueOlder;
    })
    .finally(() => {
      if (historyLoadsByKey.get(loadKey) === request) historyLoadsByKey.delete(loadKey);
    });
  historyLoadsByKey.set(loadKey, request);
  return request;
}
