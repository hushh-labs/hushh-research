"use client";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { SecureDurableResourceService, type DurableVersion } from "@/lib/services/secure-durable-resource-service";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { loadMarkdownMemory, replaceChatMarkdownMemory, type ChatMemoryCheckpoint } from "@/lib/pkm/markdown-memory";
import { omitCredentialsFromMemory } from "@/lib/pkm/secret-span-guard";
import { AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT } from "./agent-pkm-auto-save-policy";
import { hasExplicitMemoryAsk } from "@/lib/files/wiki/canonical-autowriter";
import { emptyMemoryV2, isMemoryV2Markdown, validateMemoryV2Rewrite, type MemoryV2OwnerRequest, type MemoryV2UpdateMode } from "@/lib/pkm/memory-v2";

export type ChatMemoryMessage = {
  id: string; conversationId: string; role: "user" | "assistant"; content: string;
  /** A whole invocation that used somebody else's grant is ineligible. */
  consentDerived?: boolean;
};
export type ChatMemorySession = {
  userId: string; vaultKey: string; vaultOwnerToken: string; isCurrent?: () => boolean;
};
export type ChatMemoryTrigger = "tokens" | "remember" | "idle" | "new_chat" | "switch";
export type ChatMemoryRewriteInput = {
  currentMarkdown: string; messages: ChatMemoryMessage[]; maxTokens: number;
  signal?: AbortSignal;
  format?: "v1" | "v2";
  mode?: MemoryV2UpdateMode;
};
export type ChatMemoryFormat = "v1" | "v2";
export type ChatMemoryRewrite = { markdown: string; ownerRequests?: MemoryV2OwnerRequest[] };
/** Memory updates after this many tokens of new, not yet saved chat messages. */
export const CHAT_MEMORY_TOKEN_THRESHOLD = 4_000;
/** About four UTF-8 bytes per token; bytes keep non-Latin text from being undercounted. */
const approximateTokens = (text: string) => Math.ceil(new TextEncoder().encode(text).length / 4);
type Pending = {
  version: 1; editGeneration: number; messages: ChatMemoryMessage[];
  requests: Array<{ requestId: string; inputTokens: number }>;
  /** Source windows withdrawn by an owner edit cannot be reoffered by a snapshot. */
  withdrawn: string[];
};
const RESOURCE = "one_chat_memory_pending.v1";
const MAX_BATCH_CHARS = 192_000;
const MAX_BATCH_MESSAGES = 2048;
const MAX_PENDING_CHARS = 1_000_000;
const MAX_REJECTED_RUNS = 3;
const MAX_RETRY_MS = 60 * 60_000;
const key = (message: Pick<ChatMemoryMessage, "conversationId" | "id">) => JSON.stringify([message.conversationId, message.id]);
const emptyCheckpoint = (): ChatMemoryCheckpoint => ({ version: 1, editGeneration: 0, conversations: {}, requests: [] });
const emptyPending = (): Pending => ({ version: 1, editGeneration: 0, messages: [], requests: [], withdrawn: [] });

const PURE_EPHEMERAL_ACK_RE =
  /^(?:hi|hello|hey|yo|ok|okay|k|thanks|thank you|thx|ty|got it|sounds good|cool|great|nice|awesome|continue|go ahead|yes|yep|yeah|no|nope|stop|cancel|retry|try again)[.!?]*$/i;

const TRANSIENT_CONNECTOR_OR_BROWSER_QUERY_RE =
  /^(?:what(?:'s|\s+is)\s+on\s+my\s+calendar|check\s+my\s+(?:calendar|mail|email|gmail|drive|schedule|inbox)|show\s+(?:me\s+)?my\s+(?:calendar|schedule|emails?|inbox)|is\s+(?:my\s+|our\s+)?(?:gmail|calendar|drive|plaid|stripe)\s+connected|can\s+i\s+add\s+(?:one\s+more|another)\s+account|(?:let'?s\s+)?connect\s+(?:to\s+)?(?:gmail|calendar|drive|plaid|stripe)|(?:let'?s\s+)?(?:open|go\s+to)\s+[a-z0-9.-]+\.[a-z]{2,})[?.!\s]*$/i;

export const EXPLICIT_MEMORY_DELETE_CUE_RE =
  /\b(?:forget|(?:delete|remove|erase)(?: [\w'-]+){0,6} (?:from (?:my |your )?(?:memory|memories|wiki|notes|profile)|(?:memory|memories|fact|facts|note|notes|preference|preferences|detail|details|profile|wiki|record|records|entry|entries)|that i |what you (?:know|saved|remember))|(?:delete|remove|erase) (?:that|this|it|my (?:saved |stored )?[\w'-]+)|clear(?: [\w'-]+){0,4} (?:memory|memories|saved|stored|fact|facts|note|notes|preference|preferences|profile|wiki|history|everything|from (?:my |your )?(?:memory|memories|profile|wiki|notes)))\b/i;

export function hasExplicitMemoryOrDeleteAsk(text: string): boolean {
  return hasExplicitMemoryAsk(text) || EXPLICIT_MEMORY_DELETE_CUE_RE.test(text);
}

function isEphemeralZeroFactBatch(messages: readonly ChatMemoryMessage[]): boolean {
  const userMessages = messages.filter((m) => m.role === "user");
  if (userMessages.length === 0) return true;
  return userMessages.every((msg) => {
    const text = msg.content.trim();
    if (!text) return true;
    if (hasExplicitMemoryOrDeleteAsk(text)) return false;
    if (PURE_EPHEMERAL_ACK_RE.test(text)) return true;
    if (text.length <= 96 && TRANSIENT_CONNECTOR_OR_BROWSER_QUERY_RE.test(text)) return true;
    return false;
  });
}

/** Exact fragments; the id retains their common source and incomplete-source order. */
function sourceParts(message: ChatMemoryMessage, content: string): ChatMemoryMessage[] {
  if (content.length > MAX_PENDING_CHARS) throw new Error("A memory source exceeds the pending storage limit.");
  const parts: string[] = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(content.length, start + MAX_BATCH_CHARS);
    // Keep a Unicode character whole when the UTF-16 boundary meets a pair.
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end -= 1;
    parts.push(content.slice(start, end)); start = end;
  }
  return parts.map((part, index) => ({ id: parts.length === 1 ? message.id : `${message.id}:part:${index + 1}/${parts.length}`,
    conversationId: message.conversationId, role: message.role, content: part }));
}

/** One instance per unlocked owner. clear() retires effects and aborts owned preparation. */
export function createChatMemoryRuntime(deps: {
  getSession: () => ChatMemorySession | null;
  rewrite: (input: ChatMemoryRewriteInput) => Promise<ChatMemoryRewrite>;
  /** When an owner has graduated to wiki_primary, consolidates directly to Personal Wiki and retires classic rewrite. */
  consolidateDirect?: (input: {
    messages: readonly ChatMemoryMessage[];
    reason: ChatMemoryTrigger;
    signal?: AbortSignal;
  }) => Promise<boolean | "pending">;
  onConsolidated?: (input: {
    messages: readonly ChatMemoryMessage[];
    markdown: string;
    previousMarkdown: string;
    reason: ChatMemoryTrigger;
  }) => Promise<void>;
  onWithdrawn?: (input: { conversationId: string }) => Promise<void>;
  /**
   * v2 selects the single paged memory.md (Confidential Sandbox). Absent or v1
   * keeps the classic document and every existing mirror unchanged. Null means
   * it could not be read: the messages wait, encrypted, until it can.
   */
  memoryFormat?: () => Promise<ChatMemoryFormat | null>;
  /** v2: a batch was given up on after repeated unusable rewrites; the document is unchanged. */
  onV2Dropped?: (reason: string) => void;
  /** After a validated v2 document is saved (style sync, cache refresh). */
  onV2Saved?: (input: { previousMarkdown: string; markdown: string; changedPages: readonly string[] }) => Promise<void>;
  tokenThreshold?: number; idleMs?: number; maxTokens?: number;
}) {
  let pending = emptyPending();
  let bound: { session: ChatMemorySession; epoch: number; generation: number } | null = null;
  let generation = 0;
  let loaded = false;
  let version: DurableVersion = { generation: 0, revision: 0 };
  let serial: Promise<unknown> = Promise.resolve();
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rerun = false;
  let pendingReason: ChatMemoryTrigger = "idle";
  let disposed = false;
  // A failed v2 rewrite resends the whole document, so each failure waits longer.
  let failures = 0;
  let retryAt = 0;
  let rejectedRuns = 0;
  let backsOff = false;
  let rewriteAbort: AbortController | null = null;
  let inFlightConversations = new Set<string>();
  const withdrawnConversations = new Set<string>();

  const mergeReason = (currentReason: ChatMemoryTrigger, incoming: ChatMemoryTrigger): ChatMemoryTrigger =>
    currentReason === "remember" || incoming === "remember" ? "remember" : incoming;

  const activeSession = (): ChatMemorySession | null => {
    if (disposed || !bound || bound.generation !== generation) return null;
    if (snapshotValidatedAuthSessionOwner()?.userId !== bound.session.userId) return null;
    if (!isVaultSessionEpochCurrent(bound.epoch)) return null;
    const live = deps.getSession();
    if (!live || live.userId !== bound.session.userId || live.vaultKey !== bound.session.vaultKey || !live.vaultOwnerToken) {
      return null;
    }
    if (!(live.isCurrent?.() ?? bound.session.isCurrent?.() ?? true)) return null;
    return live;
  };
  const current = () => activeSession() !== null;
  const assertCurrent = async () => {
    if (!current()) throw new DOMException("Memory session changed.", "AbortError");
  };
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const retry = async () => {
      for (let attempt = 0; ; attempt += 1) {
        try { return await work(); }
        catch (error) {
          if (!(error instanceof DurableResourceError) || error.code !== "stale_version" || attempt >= 2) throw error;
          loaded = false;
        }
      }
    };
    const next = serial.catch(() => undefined).then(retry);
    serial = next;
    return next;
  };
  const writePending = async () => {
    const session = activeSession();
    if (!session) throw new DOMException("Memory session changed.", "AbortError");
    // Snapshot before encryption; concurrent arrivals are serialized separately.
    version = await SecureDurableResourceService.write({ ...session, resourceKey: RESOURCE,
      value: structuredClone(pending), expected: version, isCurrent: current });
    await assertCurrent();
  };
  const initialize = async () => {
    if (disposed) throw new DOMException("Memory runtime retired.", "AbortError");
    if (!bound) {
      const session = deps.getSession();
      if (!session) throw new DOMException("Unlock memory first.", "AbortError");
      bound = { session, epoch: snapshotVaultSessionEpoch(), generation };
    }
    const session = activeSession();
    if (!session) throw new DOMException("Memory session changed.", "AbortError");
    if (loaded) return;
    const stored = await SecureDurableResourceService.read<Pending>(session.userId, RESOURCE, session.vaultKey, current);
    await assertCurrent();
    if (stored) {
      const value = stored.value;
      if (value.version !== 1 || !Array.isArray(value.messages) || !Array.isArray(value.requests) ||
        !Array.isArray(value.withdrawn) || !Number.isSafeInteger(value.editGeneration))
        throw new Error("Encrypted memory checkpoint is invalid.");
      pending = value;
      if (withdrawnConversations.size > 0) {
        const removed = pending.messages.filter(m => withdrawnConversations.has(m.conversationId));
        if (removed.length > 0) {
          pending.withdrawn = [...new Set([...pending.withdrawn, ...removed.map(key)])];
          pending.messages = pending.messages.filter(m => !withdrawnConversations.has(m.conversationId));
        }
      }
      version = { generation: stored.generation, revision: stored.revision };
    } else version = await SecureDurableResourceService.version(session.userId, RESOURCE);
    loaded = true;
    if (pending.messages.length > 0 && !timer && !running) {
      const hasExplicit = pending.messages.some(
        (message) => message.role === "user" && !message.consentDerived && hasExplicitMemoryOrDeleteAsk(message.content),
      );
      if (hasExplicit) {
        void trigger("remember").catch(() => undefined);
      } else {
        scheduleIdle();
      }
    }
  };
  const loadMemory = async (forceRefresh = false) => {
    const session = activeSession();
    if (!session) throw new DOMException("Memory session changed.", "AbortError");
    const memory = await loadMarkdownMemory({ ...session, forceRefresh });
    await assertCurrent();
    if (!memory) throw new Error("Private memory is unavailable.");
    return memory;
  };
  const reconcile = (checkpoint: ChatMemoryCheckpoint) => {
    const messageCount = pending.messages.length, requestCount = pending.requests.length;
    const previousGeneration = pending.editGeneration;
    if (pending.editGeneration !== checkpoint.editGeneration) {
      pending.withdrawn = [...new Set([...pending.withdrawn, ...pending.messages.map(key)])];
      pending.messages = [];
      pending.editGeneration = checkpoint.editGeneration;
    }
    pending.messages = pending.messages.filter(message =>
      !checkpoint.conversations[message.conversationId]?.includes(message.id));
    pending.requests = pending.requests.filter(request => !checkpoint.requests.includes(request.requestId));
    return previousGeneration !== pending.editGeneration || messageCount !== pending.messages.length || requestCount !== pending.requests.length;
  };
  // v2 counts only the new messages. v1 (Private Pod) keeps its provider-usage accounting.
  const tokenCount = (format: ChatMemoryFormat) => format === "v2"
    ? pending.messages.reduce((sum, message) => sum + approximateTokens(message.content), 0)
    : pending.requests.reduce((sum, request) => sum + request.inputTokens, 0);
  const scheduleIdle = (delayMs = deps.idleMs ?? 60_000) => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    // Semantic post-turn cadence: 60s default idle (down from 5 min) so durable
    // facts land smoothly in encrypted wiki memory without waiting for long chats.
    timer = setTimeout(() => { timer = undefined; void trigger("idle").catch(() => undefined); }, delayMs);
  };

  async function registerSnapshot(input: { conversationId: string; messages: readonly ChatMemoryMessage[] }): Promise<void> {
    if (!input.conversationId || withdrawnConversations.has(input.conversationId)) return;
    const added = await enqueue(async () => {
      await initialize();
      if (withdrawnConversations.has(input.conversationId)) return false;
      const memory = await loadMemory();
      const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
      const reconciled = reconcile(checkpoint);
      const seen = new Set([...pending.withdrawn, ...pending.messages.map(key)]);
      const messages = [...pending.messages];
      const previousCount = messages.length;
      for (const message of input.messages) {
        if (message.conversationId !== input.conversationId || withdrawnConversations.has(message.conversationId) ||
          !message.id || message.consentDerived ||
          (message.role !== "user" && message.role !== "assistant") ||
          checkpoint.conversations[message.conversationId]?.includes(message.id) || seen.has(key(message))) continue;
        const content = omitCredentialsFromMemory(message.content).trim();
        if (!content) continue;
        for (const part of sourceParts(message, content)) {
          if (seen.has(key(part)) || checkpoint.conversations[part.conversationId]?.includes(part.id)) continue;
          messages.push(part); seen.add(key(part));
        }
      }
      if (messages.reduce((sum, message) => sum + message.content.length, 0) > MAX_PENDING_CHARS)
        throw new Error("Pending memory is full. Let the current update finish.");
      pending.messages = messages;
      if (messages.length > previousCount || reconciled) await writePending();
      return messages.length > previousCount;
    });
    if (added) {
      const explicitAsk = input.messages.some(
        (message) =>
          message.role === "user" &&
          !message.consentDerived &&
          hasExplicitMemoryOrDeleteAsk(message.content),
      );
      if (explicitAsk) {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        void trigger("remember").catch(() => undefined);
      } else {
        scheduleIdle();
        if (tokenCount(await resolveFormat()) >= (deps.tokenThreshold ?? CHAT_MEMORY_TOKEN_THRESHOLD)) void trigger("tokens").catch(() => undefined);
      }
    }
  }

  async function withdrawConversation(conversationId: string): Promise<void> {
    if (!conversationId || disposed) return;
    withdrawnConversations.add(conversationId);
    const immediateRemoved = pending.messages.filter(message => message.conversationId === conversationId);
    if (immediateRemoved.length > 0) {
      pending.withdrawn = [...new Set([...pending.withdrawn, ...immediateRemoved.map(key)])];
      pending.messages = pending.messages.filter(message => message.conversationId !== conversationId);
      if (pending.messages.length === 0 && timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
    if (inFlightConversations.has(conversationId)) {
      rerun = pending.messages.length > 0;
      rewriteAbort?.abort();
    }
    await enqueue(async () => {
      await initialize();
      const hydratedRemoved = pending.messages.filter(message => message.conversationId === conversationId);
      if (hydratedRemoved.length > 0) {
        pending.withdrawn = [...new Set([...pending.withdrawn, ...hydratedRemoved.map(key)])];
        pending.messages = pending.messages.filter(message => message.conversationId !== conversationId);
      }
      if (immediateRemoved.length > 0 || hydratedRemoved.length > 0) {
        await writePending();
      }
      if (pending.messages.length === 0 && timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (deps.onWithdrawn && current()) {
        await deps.onWithdrawn({ conversationId }).catch(() => undefined);
      }
    });
  }

  function peekPendingMessages(excludeConversationId?: string): readonly ChatMemoryMessage[] {
    if (!current()) return [];
    return pending.messages.filter(message =>
      !withdrawnConversations.has(message.conversationId) &&
      (!excludeConversationId || message.conversationId !== excludeConversationId),
    );
  }

  async function recordUsage(input: { requestId: string; inputTokens: number }): Promise<void> {
    if (!input.requestId || !Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0) return;
    if ((await resolveFormat()) === "v2") return;
    await enqueue(async () => {
      await initialize();
      const memory = await loadMemory();
      const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
      const reconciled = reconcile(checkpoint);
      if (checkpoint.requests.includes(input.requestId)) { if (reconciled) await writePending(); return; }
      const prior = pending.requests.find(request => request.requestId === input.requestId);
      if (prior?.inputTokens === input.inputTokens && !reconciled) return;
      if (prior) prior.inputTokens = input.inputTokens;
      else pending.requests.push({ ...input });
      await writePending();
    });
    if (tokenCount("v1") >= (deps.tokenThreshold ?? 12_000)) void trigger("tokens").catch(() => undefined);
  }

  const resolveFormat = async (): Promise<ChatMemoryFormat> =>
    (deps.memoryFormat ? await deps.memoryFormat().catch((): ChatMemoryFormat => "v1") : null) ?? "v1";

  /**
   * Edit memory / Import .md: the owner's instruction (or file) plus the whole
   * current memory go through the same v2 rewrite, safety check and encrypted
   * save as chat consolidation. No chat reply is produced.
   */
  async function applyOwnerInstruction(input: { mode: "edit" | "import"; text: string; signal?: AbortSignal }):
    Promise<{ ok: true; changedPages: string[]; restoredPages: string[] } | { ok: false; reason: string }> {
    if ((await resolveFormat()) !== "v2") return { ok: false, reason: "unsupported_memory_format" };
    const text = omitCredentialsFromMemory(input.text).trim();
    if (!text) return { ok: false, reason: "empty_instruction" };
    if (text.length > MAX_BATCH_CHARS) return { ok: false, reason: "instruction_too_long" };
    const message: ChatMemoryMessage = { id: `owner-${input.mode}-${crypto.randomUUID()}`,
      conversationId: `owner-${input.mode}`, role: "user", content: text };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await enqueue(initialize);
      const memory = await enqueue(() => loadMemory(true));
      const currentMarkdown = isMemoryV2Markdown(memory.markdown) ? memory.markdown : emptyMemoryV2();
      const proposed = await deps.rewrite({ currentMarkdown, messages: [message], maxTokens: deps.maxTokens ?? 24_000,
        signal: input.signal, format: "v2", mode: input.mode });
      await assertCurrent();
      const verdict = validateMemoryV2Rewrite({ previous: currentMarkdown, proposed: proposed?.markdown ?? "",
        mode: input.mode, ownerText: [text], ownerRequests: proposed?.ownerRequests });
      if (!verdict.ok) {
        console.warn(`[ChatMemory] v2_${input.mode}_rejected reason=${verdict.reason.split(":")[0]}`);
        return { ok: false, reason: verdict.reason };
      }
      const { changedPages, restoredPages } = verdict;
      if (!changedPages.length) return { ok: true, changedPages, restoredPages };
      const session = activeSession();
      if (!session) throw new DOMException("Memory session changed.", "AbortError");
      const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
      const result = await replaceChatMarkdownMemory({ ...session, markdown: verdict.markdown,
        expectedMarkdown: memory.markdown, expectedPersisted: memory.persisted,
        expectedCheckpoint: checkpoint, checkpoint, revisionReason: `owner_${input.mode}`,
        confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
        beforeEffect: assertCurrent });
      await assertCurrent();
      if (result.conflict) continue;
      if (!result.success) return { ok: false, reason: result.message ?? "save_failed" };
      await deps.onV2Saved?.({ previousMarkdown: currentMarkdown, markdown: verdict.markdown,
        changedPages }).catch(() => undefined);
      return { ok: true, changedPages, restoredPages };
    }
    return { ok: false, reason: "conflict" };
  }

  async function consolidate(reason: ChatMemoryTrigger): Promise<boolean> {
    const format = deps.memoryFormat ? await deps.memoryFormat().catch(() => null) : "v1";
    backsOff = format !== "v1";
    if (!format) throw new Error("Memory format is not known yet.");
    let v2Rejections = 0;
    // Each retry runs the model against the latest exact document. No stale append.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await enqueue(async () => {
        await initialize();
        const memory = await loadMemory(true);
        const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
        if (reconcile(checkpoint)) await writePending();
        let chars = 0;
        const messages: ChatMemoryMessage[] = [];
        for (const message of pending.messages) {
          if (messages.length >= MAX_BATCH_MESSAGES || chars + message.content.length > MAX_BATCH_CHARS) break;
          messages.push({ ...message }); chars += message.content.length;
        }
        return { memory, checkpoint: structuredClone(checkpoint), messages,
          requests: structuredClone(pending.requests), coversWindow: messages.length === pending.messages.length };
      });
      if (!snapshot.messages.length) return false;
      // Fast zero-token short-circuit: skip 24k-token LLM rewrite and wiki round-trips
      // when every pending user turn is a pure greeting, ack, or transient status/read command.
      if (reason !== "remember" && isEphemeralZeroFactBatch(snapshot.messages)) {
        await enqueue(async () => {
          const consumedIds = new Set(snapshot.messages.map(key));
          pending.messages = pending.messages.filter((m) => !consumedIds.has(key(m)));
          if (snapshot.coversWindow) {
            const consumedReqs = new Set(snapshot.requests.map((r) => r.requestId));
            pending.requests = pending.requests.filter((r) => !consumedReqs.has(r.requestId));
          }
          await writePending();
        });
        rerun ||= !snapshot.coversWindow;
        return false;
      }
      const currentAbort = new AbortController();
      rewriteAbort = currentAbort;
      inFlightConversations = new Set(snapshot.messages.map(message => message.conversationId));
      if (deps.consolidateDirect && format !== "v2") {
        let handledDirect: boolean | "pending" | undefined;
        try {
          handledDirect = await deps.consolidateDirect({
            messages: snapshot.messages,
            reason,
            signal: currentAbort.signal,
          });
        } finally {
          if (handledDirect !== false) {
            rewriteAbort = null;
            inFlightConversations = new Set();
          }
        }
        // False selects classic memory. An unsettled wiki write keeps its
        // encrypted batch for the next trigger without falling back.
        if (handledDirect === "pending") return false;
        if (handledDirect) {
          await assertCurrent();
          if (snapshot.messages.some(message => withdrawnConversations.has(message.conversationId))) {
            continue;
          }
          await enqueue(async () => {
            const consumedIds = new Set(snapshot.messages.map(key));
            pending.messages = pending.messages.filter(m => !consumedIds.has(key(m)));
            if (snapshot.coversWindow) {
              const consumedReqs = new Set(snapshot.requests.map(r => r.requestId));
              pending.requests = pending.requests.filter(r => !consumedReqs.has(r.requestId));
            }
            await writePending();
          });
          rerun ||= !snapshot.coversWindow;
          return true;
        }
      }
      const currentMarkdown = format === "v2" && !isMemoryV2Markdown(snapshot.memory.markdown)
        ? emptyMemoryV2()
        : snapshot.memory.markdown;
      let proposed: ChatMemoryRewrite;
      try {
        proposed = await deps.rewrite({ currentMarkdown,
          messages: snapshot.messages, maxTokens: deps.maxTokens ?? 24_000, signal: currentAbort.signal,
          ...(format === "v2" ? { format: "v2" as const, mode: "chat" as const } : {}) });
      } finally {
        rewriteAbort = null;
        inFlightConversations = new Set();
      }
      await assertCurrent();
      if (snapshot.messages.some(message => withdrawnConversations.has(message.conversationId))) {
        continue;
      }
      if (!proposed || typeof proposed.markdown !== "string" || !proposed.markdown.trim())
        throw new Error("Memory preparation returned no document.");
      let nextMarkdown = proposed.markdown;
      let changedPages: readonly string[] = [];
      let dropped: string | null = null;
      if (format === "v2") {
        const verdict = validateMemoryV2Rewrite({ previous: currentMarkdown, proposed: proposed.markdown, mode: "chat",
          ownerRequests: proposed.ownerRequests,
          ownerText: snapshot.messages.filter(message => message.role === "user").map(message => message.content) });
        if (!verdict.ok) {
          console.warn(`[ChatMemory] v2_rewrite_rejected reason=${verdict.reason.split(":")[0]}`);
          v2Rejections += 1;
          // One fresh attempt now, then two later runs with growing waits. Only
          // then is the batch given up, so it cannot hold back newer messages.
          if (v2Rejections < 2) continue;
          rejectedRuns += 1;
          if (rejectedRuns < MAX_REJECTED_RUNS) throw new Error("Memory rewrite was not usable.");
          nextMarkdown = currentMarkdown;
          dropped = verdict.reason;
        } else {
          nextMarkdown = verdict.markdown;
          changedPages = verdict.changedPages;
        }
      }
      const checkpoint = structuredClone(snapshot.checkpoint);
      for (const message of snapshot.messages) checkpoint.conversations[message.conversationId] =
        [...new Set([...(checkpoint.conversations[message.conversationId] ?? []), message.id])];
      // Token progress covers only this successful source batch. If another
      // source batch remains, retain its accounting until it is processed too.
      if (snapshot.coversWindow) checkpoint.requests = [...new Set([...checkpoint.requests, ...snapshot.requests.map(request => request.requestId)])];
      const session = activeSession();
      if (!session) throw new DOMException("Memory session changed.", "AbortError");
      const result = await replaceChatMarkdownMemory({ ...session, markdown: nextMarkdown,
        expectedMarkdown: snapshot.memory.markdown, expectedPersisted: snapshot.memory.persisted,
        expectedCheckpoint: snapshot.checkpoint, checkpoint, revisionReason: `chat_${reason}`,
        confirmation: { authorizationMode: "product_default_auto_save_policy", surface: "chat",
          source: "agent_chat_product_default_auto_save", autoSavePolicyVersion: 1,
          productDefaultEffectiveAt: AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT },
        beforeEffect: assertCurrent });
      await assertCurrent();
      if (result.conflict) continue;
      if (!result.success) return false;
      rejectedRuns = 0;
      if (dropped) deps.onV2Dropped?.(dropped);
      const markdownChanged = nextMarkdown.trim() !== snapshot.memory.markdown.trim();
      if (format === "v2") {
        if (markdownChanged && deps.onV2Saved) {
          await deps.onV2Saved({ previousMarkdown: currentMarkdown, markdown: nextMarkdown, changedPages })
            .catch(() => undefined);
        }
      } else if (deps.onConsolidated && (markdownChanged || reason === "remember")) {
        try {
          await deps.onConsolidated({
            messages: snapshot.messages,
            markdown: proposed.markdown,
            previousMarkdown: snapshot.memory.markdown,
            reason,
          });
        } catch {
          // Optional Personal Wiki mirror must never fail classic chat memory consolidation.
        }
      }
      await enqueue(async () => {
        const latest = await loadMemory(true);
        reconcile(latest.chatMemoryCheckpoint ?? emptyCheckpoint());
        await writePending();
      });
      // Bounded prefixes drain without another UI or timer trigger.
      rerun ||= !snapshot.coversWindow;
      return true;
    }
    return false;
  }

  function trigger(reason: ChatMemoryTrigger): Promise<boolean> {
    if (timer) clearTimeout(timer);
    timer = undefined;
    // "Remember this" always tries now; automatic saves wait out a failure.
    if (!running && reason !== "remember" && Date.now() < retryAt) { scheduleIdle(retryAt - Date.now()); return Promise.resolve(false); }
    pendingReason = running ? mergeReason(pendingReason, reason) : reason;
    if (running) { rerun = true; return running; }
    running = (async () => {
      let wrote = false;
      do {
        rerun = false;
        const activeReason = pendingReason;
        pendingReason = "idle";
        try {
          const cycleWrote = await consolidate(activeReason);
          wrote = cycleWrote || wrote;
        } catch (error) {
          if (activeReason === "remember") {
            pendingReason = mergeReason(pendingReason, "remember");
          }
          throw error;
        }
      } while (rerun && current());
      failures = 0; retryAt = 0;
      return wrote;
    })().catch((error: unknown) => {
      if (backsOff) {
        failures += 1;
        retryAt = Date.now() + Math.min(MAX_RETRY_MS, (deps.idleMs ?? 60_000) * 2 ** (failures - 1));
      }
      if (current()) console.warn("[ChatMemory] rewrite_not_committed");
      throw error;
    }).finally(() => {
      running = null;
      // A failed explicit/token run must not consume its one idle retry.
      if (current() && pending.messages.length && !timer) scheduleIdle(Math.max(deps.idleMs ?? 60_000, retryAt - Date.now()));
    });
    return running;
  }

  async function hydrateAndFlush(): Promise<boolean> {
    if (disposed) return false;
    await enqueue(initialize);
    if (!current() || pending.messages.length === 0) return false;
    const hasExplicit = pending.messages.some(
      (message) => message.role === "user" && !message.consentDerived && hasExplicitMemoryOrDeleteAsk(message.content),
    );
    return trigger(hasExplicit ? "remember" : "switch");
  }

  async function flush(reason: ChatMemoryTrigger = "remember"): Promise<boolean> {
    if (disposed) return false;
    await serial.catch(() => undefined);
    if (running) {
      await running.catch(() => undefined);
    }
    if (!current()) return false;
    if (pending.messages.length === 0) return false;
    return trigger(reason);
  }

  async function waitForCommit(): Promise<void> {
    await serial.catch(() => undefined);
    while (running) {
      await running.catch(() => undefined);
      await serial.catch(() => undefined);
    }
  }

  function clear(): void {
    disposed = true;
    rewriteAbort?.abort(); rewriteAbort = null;
    inFlightConversations = new Set();
    withdrawnConversations.clear();
    generation += 1;
    if (timer) clearTimeout(timer);
    timer = undefined; bound = null; loaded = false; pending = emptyPending(); rerun = false; pendingReason = "idle";
  }
  return { registerSnapshot, withdrawConversation, peekPendingMessages, recordUsage, trigger, activity: () => scheduleIdle(), clear,
    applyOwnerInstruction, hydrateAndFlush, flush, waitForCommit };
}
