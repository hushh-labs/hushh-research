"use client";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { SecureDurableResourceService, type DurableVersion } from "@/lib/services/secure-durable-resource-service";
import { DurableResourceError } from "@/lib/services/durable-resource-error";
import { loadMarkdownMemory, replaceChatMarkdownMemory, type ChatMemoryCheckpoint } from "@/lib/pkm/markdown-memory";
import { AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT } from "./agent-pkm-auto-save-policy";
import { measureMemoryOperation, recordMemoryCheck } from "./memory-autowriter-telemetry";
import { hasExplicitMemoryAsk, hasWikiCredential, wikiChatSource } from "@/lib/files/wiki/canonical-autowriter";
import { addsInvalidMemoryDate, INVALID_MEMORY_DATE } from "@/lib/pkm/memory-date";
import { forgetRequest } from "@/lib/pkm/forget-request";
import { removesFromDraft } from "./action-lifecycle";
import {
  applyPendingMemoryConflictResolution,
  emptyMemoryV2,
  isMemoryV2Markdown,
  memoryFactTombstoneId,
  readMemoryV2Page,
  refreshStalePendingConflict,
  validateMemoryV2Rewrite,
  type MemoryV2OwnerRequest,
  type MemoryV2PendingConflict,
  type MemoryV2UpdateMode,
} from "@/lib/pkm/memory-v2";
import { fitMemoryIndex } from "@/lib/pkm/memory-v3";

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
  /** The Feed page backfill calls the writer directly, never through this runtime. */
  mode?: Exclude<MemoryV2UpdateMode, "feed">;
};
export type ChatMemoryFormat = "v1" | "v2";
export type ChatMemoryRewrite = {
  markdown: string;
  ownerRequests?: MemoryV2OwnerRequest[];
  pendingConflicts?: MemoryV2PendingConflict[];
  pendingOverflowCount?: number;
};
/** Memory updates after this many tokens of new, not yet saved chat messages. */
export const CHAT_MEMORY_TOKEN_THRESHOLD = 4_000;
/** About four UTF-8 bytes per token; bytes keep non-Latin text from being undercounted. */
const approximateTokens = (text: string) => Math.ceil(new TextEncoder().encode(text).length / 4);
type Pending = {
  version: 1; editGeneration: number; messages: ChatMemoryMessage[];
  requests: Array<{ requestId: string; inputTokens: number }>;
  /** Source windows withdrawn by an owner edit cannot be reoffered by a snapshot. */
  withdrawn: string[];
  /** Owner-scoped, revision-bound unconfirmed replacements/conflicts waiting for explicit answer. */
  conflicts?: MemoryV2PendingConflict[];
  /** Non-reversible tombstone hashes for statements forgotten while conflicts existed (zero plaintext). */
  forgottenTombstones?: string[];
};
const RESOURCE = "one_chat_memory_pending.v1";
const MAX_BATCH_CHARS = 192_000;
const MAX_BATCH_MESSAGES = 2048;
const MAX_PENDING_CHARS = 1_000_000;
const MAX_REJECTED_RUNS = 3;
const MAX_RETRY_MS = 60 * 60_000;
/** Completed ordinary turns share a short quiet window. Partial turns and retries keep their longer delay. */
export const COMPLETED_CHAT_MEMORY_IDLE_MS = 4_000;
export const DEFAULT_CHAT_MEMORY_IDLE_MS = 60_000;
/** Base backoff after a failed v2 rewrite so provider outages do not spin rapidly. */
const DEFAULT_CHAT_MEMORY_RETRY_BACKOFF_MS = 60_000;
const key = (message: Pick<ChatMemoryMessage, "conversationId" | "id">) => JSON.stringify([message.conversationId, message.id]);
const emptyCheckpoint = (): ChatMemoryCheckpoint => ({ version: 1, editGeneration: 0, conversations: {}, requests: [] });
const emptyPending = (): Pending => ({ version: 1, editGeneration: 0, messages: [], requests: [], withdrawn: [] });

const PURE_EPHEMERAL_ACK_RE =
  /^(?:hi|hello|hey|yo|ok|okay|k|thanks|thank you|thx|ty|got it|sounds good|cool|great|nice|awesome|continue|go ahead|yes|yep|yeah|no|nope|stop|cancel|retry|try again)[.!?]*$/i;

const TRANSIENT_CONNECTOR_OR_BROWSER_QUERY_RE =
  /^(?:what(?:'s|\s+is)\s+on\s+my\s+calendar|check\s+my\s+(?:calendar|mail|email|gmail|drive|schedule|inbox)|show\s+(?:me\s+)?my\s+(?:calendar|schedule|emails?|inbox)|is\s+(?:my\s+|our\s+)?(?:gmail|calendar|drive|plaid|stripe)\s+connected|can\s+i\s+add\s+(?:one\s+more|another)\s+account|(?:let'?s\s+)?connect\s+(?:to\s+)?(?:gmail|calendar|drive|plaid|stripe)|(?:let'?s\s+)?(?:open|go\s+to)\s+[a-z0-9.-]+\.[a-z]{2,})[?.!\s]*$/i;

export const MULTILINGUAL_MEMORY_MUTATION_CUE_RE =
  /\byaad\s+rakh(?:na|o|le|lena)?\b/i;

const CORRECTION_OR_REPLACEMENT_CUE_RE =
  /\b(?:not\s+[\w'’-]+|instead\s+of|changed\s+to|moved\s+to|updated\s+to|actually\b|no\s+longer|correction\b)\b/i;

const PERSONAL_OWNER_SUBJECT_RE =
  /\b(?:i|i'm|i’m|i've|i’ve|my|mine|me|meri|mera|mere|main|mujhe)\b/i;

const QUESTION_LEAD_RE =
  /^(?:what|who|when|where|why|how|which|is|are|do|does|did|can|could|would|should)\b/i;

// The same reading as `_owner_facts` in `hushh_mcp/one_adk/action_lifecycle.py`.
const ABOUT_OWNER_RE = new RegExp([
  String.raw`\b(?:my|our) (?:[\w'’.-]+,? ){0,6}(?:is|are|was|were|has|had|will be|moved to|changed to|lives?|works?|likes?|loves?|hates?)\b`,
  String.raw`\b(?:birthday|anniversary) is\b|\bfavou?rite [\w'’-]+ is\b`,
  String.raw`\bi(?:['’]ve)? (?:(?:also|really|still|now|usually|always|never|just|recently|do not|don['’]t|can['’]?t|cannot) )*(?:have|had|live|work|moved to|prefer|love|like|hate|enjoy|speak|teach|study|studied|graduated|completed|finished|grew up|was born|got married|eat|drink|drive|own|play|suffer|avoid)\b(?! to\b)`,
  String.raw`\bi(?:['’]?m| am) (?:(?:not|also|very|severely|really|quite) )*(?:(?:a|an) (?!bit|little|few)|(?:\w+ )?(?:allergic|intolerant|vegetarian|vegan|diabetic|coeliac|celiac)\b|(?:from|based|married|single|divorced|pregnant|retired|deaf|blind)\b)`,
  String.raw`\b(?:meri|mera|mere) (?:[\w'’.-]+ ){0,4}(?:hai|hain)\b`,
].join("|"), "i");
const ASK_VERBS =
  "(?:e-?mail|mail|message|text|write|reply|forward|send|draft|tell|ask|let|inform|remind|call|ping|book|schedule|reschedule|meet|set|add|remove|drop|skip|invite|share|connect|cancel|move|make|change|find|check|show|create|put|say)";
const LEAD = "(?:(?:and|so|then|also|now|please|pls|can you|could you|just|hey|hi|ok|okay|one)[, ]+)*";
const ASKS_RE = new RegExp(
  `^${LEAD}${ASK_VERBS}\\b|\\b(?:batao|bata do|bhejo|bhej do|karo|kar do|bolo|bol do|likho|hata do)\\b`, "i");
/** Where a request starts inside a sentence that opened with a fact. */
const THEN_ASKS_RE = new RegExp(
  `(?:\\s*[,;:]\\s*|\\s+[-\u2013\u2014]\\s+|\\s+(?=(?:and|so|then|please|pls)\\b))${LEAD}${ASK_VERBS}\\b.*$`, "is");
/** "My meeting with Giri is at 5" is the unfinished request again, not a fact about the owner. */
const ABOUT_THE_TASK_RE =
  /\b(?:my|our|a|an|the|another) (?:[\w'’.-]+ ){0,2}(?:meetings?|events?|calls?|invit(?:e|ation)s?|e-?mails?|drafts?|appointments?)\b/i;

const sentences = (text: string) =>
  text.replace(/([.!?।])\s+/g, "$1\n").split(/\n+/).map(part => part.trim()).filter(Boolean);

// Scheduling only. A standing instruction does not authorize external actions,
// bypass ask-first, or grant permission to project a new fact.
const STANDING_DIRECTIVE = /^(?:please\s+)?(?:always\s+\S|(?:edit|change|update|set|revise)\s+(?:my\s+)?style\.md\b|style\.md\s*:)/i;
const standingDirective = (sentence: string) =>
  !sentence.endsWith("?") && STANDING_DIRECTIVE.test(sentence);

const asks = (sentence: string) =>
  sentence.endsWith("?") || QUESTION_LEAD_RE.test(sentence) || (ASKS_RE.test(sentence) && !standingDirective(sentence));

const FORGETS_RE = new RegExp(
  `^${LEAD}(?:forget|drop|remove|delete|erase|clear|purge|wipe|get rid of|take|stop|quit|never|do not|don['’]?t)\\b|\\b(?:hata|mita)\\s+do\\b`, "i");
/** "Drop my address from what you know" is for memory itself, so no answer can turn it into a draft. */
const asksOnlyToForget = (sentence: string) =>
  FORGETS_RE.test(sentence) && forgetRequest(sentence) === "clear";

/** Whether the message also asks One for something, so all of it is not a fact to keep. */
export function asksForSomething(text: string): boolean {
  return sentences(text).some(sentence =>
    (asks(sentence) && !asksOnlyToForget(sentence)) || THEN_ASKS_RE.test(sentence));
}

/** What the owner said about themselves, or asked to remember, without the request beside it. */
export function ownerFacts(text: string): string {
  return sentences(text).flatMap(sentence => {
    const fact = sentence.replace(THEN_ASKS_RE, "");
    if (asksToRemember(sentence) || standingDirective(sentence)) return [fact];
    return !asks(sentence) && ABOUT_OWNER_RE.test(fact) && !ABOUT_THE_TASK_RE.test(fact) ? [fact] : [];
  }).join(" ");
}

const SAVE_CUE_RE =
  /\b(?:remember|memorize|save (?:this|that|my|these|it|into|to)|add (?:this|that|these|it) to (?:my )?(?:wiki|memory|notes|profile)|(?:create|make|build|organize)(?: [\w-]+){0,4} (?:wiki|scope|scopes|memory)|in a wiki format|keep (?:this|that) in mind)\b/i;

/** The owner asked One to remember or forget this, so what they attached is part of it. */
export const asksToRemember = (text: string) =>
  SAVE_CUE_RE.test(text) || hasExplicitMemoryAsk(text) || /\b(?:yaad\s+rakh|bhool\s+ja)/i.test(text) ||
  (forgetRequest(text) !== null && !removesFromDraft(text));

export function hasExplicitMemoryOrDeleteAsk(text: string): boolean {
  return hasExplicitMemoryAsk(text) || forgetRequest(text) !== null;
}

/** What became of an owner's request to forget something. Null markdown: it was not saved. */
export type MemoryRemovalResult = {
  /** The chat that asked. */
  conversationId: string;
  clear: boolean;
  /** The owner's words that asked for it, and the pages the rewrite says they were about. */
  request: string; removalPages: readonly string[];
  previousMarkdown: string; markdown: string | null;
  /** Why it was not saved: a code, never shown as it is. */
  failure?: { code: string; retrying: boolean };
};

const asksToForget = (message: ChatMemoryMessage) =>
  message.role === "user" && forgetRequest(message.content) !== null;
const byConversation = (messages: readonly ChatMemoryMessage[]) =>
  [...new Set(messages.map(message => message.conversationId))].map(id => messages.filter(message => message.conversationId === id));
const asksExplicitly = (message: ChatMemoryMessage) =>
  message.role === "user" && hasExplicitMemoryOrDeleteAsk(message.content);
const clearlyAsksToForget = (message: ChatMemoryMessage) =>
  message.role === "user" && forgetRequest(message.content) === "clear";

/**
 * Whether the owner's words hold something to keep even when the request around them was
 * never finished: an explicit remember or forget, or a plain statement about themselves.
 */
export function statesLastingFact(text: string): boolean {
  return ownerFacts(text) !== "";
}

/**
 * Detects personal memory mutations that should trigger immediate background
 * consolidation instead of waiting for idle debounce: explicit remember/forget,
 * multilingual Hinglish memory requests, factual corrections/replacements, and
 * direct declarative personal updates.
 */
export function hasImmediateMemoryMutationCue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (hasExplicitMemoryOrDeleteAsk(trimmed)) return true;
  if (MULTILINGUAL_MEMORY_MUTATION_CUE_RE.test(trimmed)) return true;
  if (CORRECTION_OR_REPLACEMENT_CUE_RE.test(trimmed) && PERSONAL_OWNER_SUBJECT_RE.test(trimmed)) {
    return true;
  }
  return ownerFacts(trimmed) !== "";
}

const isImmediateMutation = (message: ChatMemoryMessage) =>
  message.role === "user" && !message.consentDerived && hasImmediateMemoryMutationCue(message.content);

function isEphemeralZeroFactBatch(messages: readonly ChatMemoryMessage[]): boolean {
  const userMessages = messages.filter((m) => m.role === "user");
  if (userMessages.length === 0) return true;
  return userMessages.every((msg) => {
    const text = msg.content.trim();
    if (!text) return true;
    if (hasImmediateMemoryMutationCue(text)) return false;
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
  onV2Saved?: (input: { previousMarkdown: string; markdown: string; changedPages: readonly string[];
    explicitChatSave?: boolean; surface?: "web" | "chat";
    /** Saved from chat without being asked about, and not a request to forget. */
    reviewed?: boolean; quietly?: boolean }) => Promise<void>;
  /** v2: the owner wants to see a change before it is saved. "Remember" and "forget" are already an answer. */
  askBeforeSaving?: () => boolean;
  /** v2: show a held change and call `answer` once. Returns what takes the question away. */
  onV2Held?: (input: { previousMarkdown: string; markdown: string; answer: (save: boolean) => void }) => () => void;
  /** v2: show a staged Pending replacement/conflict bound to its exact base revision. */
  onV2Conflict?: (input: {
    conflict: MemoryV2PendingConflict;
    onResolve: (decision: "replace" | "keep_existing") => Promise<boolean>;
  }) => () => void;
  /** v2: tell the person how many extra pending changes were left out past the 24-question cap. */
  onV2ConflictOverflow?: (leftOutCount: number) => void;
  /** v2: the owner asked One to forget something, and this is what became of it. */
  onV2Removal?: (result: MemoryRemovalResult) => Promise<void>;
  /** v2: a clear request to forget is being carried out in this chat. Returns what ends it. */
  onV2RemovalStarted?: (conversationId: string) => () => void;
  tokenThreshold?: number; idleMs?: number; maxTokens?: number;
}) {
  let pending = emptyPending();
  function compileMemory(request: ChatMemoryRewriteInput) {
    return measureMemoryOperation("compile", request.mode ?? "chat", request.messages.length, async () => {
      if (request.messages.some(message => hasWikiCredential(message.content))) throw new Error("MEMORY_SECRET_REFUSED");
      const proposal = await deps.rewrite(request);
      if (!proposal?.markdown?.trim()) throw new Error("Memory preparation returned no document.");
      if (hasWikiCredential(proposal.markdown)) throw new Error("MEMORY_SECRET_REFUSED");
      return proposal;
    }, () => "prepared");
  }

  function commitMemory(source: Exclude<MemoryV2UpdateMode, "feed">, count: number, write: Parameters<typeof replaceChatMarkdownMemory>[0]) {
    return measureMemoryOperation("commit", source, count, () => replaceChatMarkdownMemory(write),
      result => result.conflict ? "conflict" : !result.success ? "failed"
        : write.markdown.trim() === write.expectedMarkdown.trim() ? "unchanged" : "saved");
  }

  let bound: { session: ChatMemorySession; epoch: number; generation: number } | null = null;
  let generation = 0;
  let loaded = false;
  let version: DurableVersion = { generation: 0, revision: 0 };
  let serial: Promise<unknown> = Promise.resolve();
  // The screen hashes source identities before enqueueing the encrypted snapshot.
  // Readers in another chat must see that work even before it reaches serial.
  const registrations = new Set<Promise<unknown>>();
  function trackRegistration(work: Promise<unknown>) {
    registrations.add(work);
    const done = () => { registrations.delete(work); };
    void work.then(done, done);
  }
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let completedTurnQueued = false;
  let rerun = false;
  let pendingReason: ChatMemoryTrigger = "idle";
  let disposed = false;
  // A failed v2 rewrite resends the whole document, so each failure waits longer.
  let failures = 0;
  let retryAt = 0;
  let rejectedRuns = 0;
  let backsOff = false;
  /** The rewrite was paid for, but memory refused it. It waits like a thrown failure. */
  let refusedSave = false;
  // Removals not to report as failed: saved already, or reported once and still being retried.
  const settledRemovals = new Set<string>();
  /** Told "will try again", so they are owed the outcome. */
  const promisedRetries = new Set<string>();
  /** Removals the chat shows as running, until the owner is told or nothing more will be said. */
  const shownRemovals = new Set<{ conversationId: string; end: () => void; reporting: boolean }>();
  const shownConflicts = new Map<string, () => void>();
  function dropShownConflicts(filter?: (id: string) => boolean): void {
    for (const [id, dismiss] of [...shownConflicts.entries()]) {
      if (!filter || filter(id)) {
        shownConflicts.delete(id);
        if (typeof dismiss === "function") dismiss();
      }
    }
  }
  function surfaceConflict(conflict: MemoryV2PendingConflict): void {
    if (!deps.onV2Conflict || !current() || shownConflicts.has(conflict.id)) return;
    const dismiss = deps.onV2Conflict({
      conflict,
      onResolve: async (decision) => {
        const res = await resolvePendingConflict(conflict.id, decision);
        return res.ok;
      },
    });
    shownConflicts.set(conflict.id, dismiss);
  }
  async function stagePendingConflicts(
    incoming: readonly MemoryV2PendingConflict[],
    ownerUserId: string,
    extraLeftOut = 0,
  ): Promise<void> {
    if (!incoming.length && extraLeftOut <= 0) return;
    const normalized = incoming.map((c) => ({ ...c, ownerUserId: c.ownerUserId ?? ownerUserId }));
    let totalLeftOut = Math.max(0, extraLeftOut);
    let keptIncoming: MemoryV2PendingConflict[] = [];
    if (normalized.length > 0) {
      await enqueue(async () => {
        const existing = pending.conflicts ?? [];
        const byId = new Map(existing.map((c) => [c.id, c]));
        for (const c of normalized) byId.set(c.id, c);
        const all = [...byId.values()];
        if (all.length > 24) {
          totalLeftOut += all.length - 24;
        }
        pending.conflicts = all.slice(0, 24);
        const keptIds = new Set(pending.conflicts.map((c) => c.id));
        keptIncoming = normalized.filter((c) => keptIds.has(c.id));
        await writePending();
      });
      for (const c of keptIncoming) surfaceConflict(c);
    }
    if (totalLeftOut > 0 && current()) {
      deps.onV2ConflictOverflow?.(totalLeftOut);
    }
  }
  function purgeConflictsOnForget(previousMarkdown: string, nextMarkdown: string): void {
    const prevLines = new Set(previousMarkdown.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("<!--")));
    const nextLines = new Set(nextMarkdown.split("\n").map((l) => l.trim()));
    const goneTombstones = [...prevLines].filter((l) => !nextLines.has(l)).map((l) => memoryFactTombstoneId(l));
    if (goneTombstones.length > 0) {
      pending.forgottenTombstones = [...new Set([...(pending.forgottenTombstones ?? []), ...goneTombstones])].slice(-128);
    }
    const tombstoneSet = new Set(pending.forgottenTombstones ?? []);
    const before = pending.conflicts ?? [];
    // Purge ONLY when the conflict's own page was removed or its own existing/proposed statement was forgotten;
    // forgetting an unrelated sibling statement on the same surviving page never drops unrelated Pending questions.
    const kept = before.filter((c) => {
      const pageRemoved = !readMemoryV2Page(nextMarkdown, c.page);
      const drop =
        pageRemoved ||
        tombstoneSet.has(memoryFactTombstoneId(c.existing)) ||
        tombstoneSet.has(memoryFactTombstoneId(c.proposed));
      if (drop) dropShownConflicts((id) => id === c.id);
      return !drop;
    });
    if (kept.length !== before.length) pending.conflicts = kept;
  }
  async function resolvePendingConflict(
    conflictId: string,
    decision: "replace" | "keep_existing",
  ): Promise<{ ok: true; applied: boolean } | { ok: false; reason: string }> {
    const session = activeSession();
    if (!session) return { ok: false, reason: "no_session" };
    await enqueue(initialize);
    const conflict = (pending.conflicts ?? []).find((c) => c.id === conflictId);
    if (!conflict) return { ok: false, reason: "conflict_not_found" };
    if (conflict.ownerUserId && conflict.ownerUserId !== session.userId) {
      return { ok: false, reason: "wrong_owner" };
    }
    const memory = await enqueue(() => loadMemory(true));
    const resolved = applyPendingMemoryConflictResolution({
      currentMarkdown: memory.markdown,
      conflict,
      decision,
      ownerUserId: session.userId,
      forgottenTombstones: pending.forgottenTombstones,
    });
    if (!resolved.ok) {
      if (resolved.reason === "stale_revision" && decision === "replace") {
        // Target statement changed in place: never overwrite silently; ask again with the current line when identifiable.
        const refreshed = refreshStalePendingConflict({
          currentMarkdown: memory.markdown,
          conflict,
          forgottenTombstones: pending.forgottenTombstones,
        });
        dropShownConflicts((id) => id === conflictId);
        await enqueue(async () => {
          const rest = (pending.conflicts ?? []).filter((c) => c.id !== conflictId);
          pending.conflicts = refreshed ? [...rest.filter((c) => c.id !== refreshed.id), refreshed].slice(-24) : rest;
          await writePending();
        });
        if (refreshed) surfaceConflict(refreshed);
        return { ok: false, reason: resolved.reason };
      }
      // Remove only when permanently obsolete (forgotten, missing page, or obsolete stale keep_existing);
      // never mutate memory and never discard a conflict due to transient save failures.
      if (resolved.reason === "forgotten_statement" || resolved.reason === "page_missing" || resolved.reason === "stale_revision") {
        dropShownConflicts((id) => id === conflictId);
        await enqueue(async () => {
          pending.conflicts = (pending.conflicts ?? []).filter((c) => c.id !== conflictId);
          await writePending();
        });
      }
      return { ok: false, reason: resolved.reason };
    }
    if (decision === "keep_existing" || resolved.markdown === memory.markdown) {
      dropShownConflicts((id) => id === conflictId);
      await enqueue(async () => {
        pending.conflicts = (pending.conflicts ?? []).filter((c) => c.id !== conflictId);
        await writePending();
      });
      return { ok: true, applied: false };
    }
    const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
    const committed = await commitMemory("edit", 1, {
      ...session,
      markdown: resolved.markdown,
      expectedMarkdown: memory.markdown,
      expectedPersisted: memory.persisted,
      expectedCheckpoint: checkpoint,
      checkpoint,
      revisionReason: "owner_pending_conflict_resolved",
      forget: false,
      confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
      beforeEffect: assertCurrent,
    });
    if (!committed.success || committed.conflict) {
      // Save failed or raced: KEEP the question in both in-memory and durable Pending so the answer is never lost!
      return { ok: false, reason: committed.conflict ? "stale_revision" : (committed.message ?? "save_failed") };
    }
    // Remove Pending ONLY AFTER the save succeeded!
    dropShownConflicts((id) => id === conflictId);
    await enqueue(async () => {
      pending.conflicts = (pending.conflicts ?? []).filter((c) => c.id !== conflictId);
      await writePending();
    });
    await deps.onV2Saved?.({
      previousMarkdown: memory.markdown,
      markdown: resolved.markdown,
      changedPages: [conflict.page],
      surface: "chat",
      reviewed: true,
    }).catch(() => undefined);
    return { ok: true, applied: true };
  }
  const peekPendingConflicts = (): readonly MemoryV2PendingConflict[] =>
    (pending.conflicts ?? []).map((c) => ({ ...c }));
  let rewriteAbort: AbortController | null = null;
  let inFlightConversations = new Set<string>();
  let runningReason: ChatMemoryTrigger = "idle";
  /** What the current run has picked up. Null until it has, so it will still see everything waiting. */
  let pickedUp: Set<string> | null = null;
  const withdrawnConversations = new Set<string>();
  /** Deletion invalidates the current attempt even if the same words are registered again. */
  const deletedSources = new Set<string>();
  /** The change on screen waiting for the owner. Its messages stay in the encrypted queue. */
  let held: {
    ids: Set<string>;
    base: string;
    markdown: string;
    changedPages: readonly string[];
    removalPages: readonly string[];
    pendingConflicts: readonly MemoryV2PendingConflict[];
    pendingOverflowCount: number;
    approved: boolean;
    dismiss: () => void;
  } | null = null;
  const isHeld = (message: ChatMemoryMessage) => held !== null && !held.approved && held.ids.has(key(message));
  const dropHeld = () => { const { dismiss } = held ?? {}; held = null; dismiss?.(); };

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
      // Scrub any legacy verbatim forgottenStatements hydrated from earlier checkpoints into non-reversible tombstones.
      const legacyRecord = pending as unknown as Record<string, unknown>;
      if (Array.isArray(legacyRecord.forgottenStatements)) {
        const migrated = legacyRecord.forgottenStatements
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => memoryFactTombstoneId(item));
        if (migrated.length > 0) {
          pending.forgottenTombstones = [...new Set([...(pending.forgottenTombstones ?? []), ...migrated])].slice(-128);
        }
        delete legacyRecord.forgottenStatements;
      }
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
    // Validate durable Pending conflicts against the live memory document & editGeneration BEFORE
    // surfacing any UI card: drop any stored question whose exact line/hash is gone.
    if ((pending.conflicts ?? []).length > 0) {
      const currentMem = await loadMemory(false).catch(() => null);
      if (currentMem && isMemoryV2Markdown(currentMem.markdown)) {
        const reconciledEdit = reconcile(currentMem.chatMemoryCheckpoint ?? emptyCheckpoint());
        const nextConflicts: MemoryV2PendingConflict[] = [];
        let conflictsChanged = false;
        for (const conflict of pending.conflicts ?? []) {
          if (conflict.ownerUserId && conflict.ownerUserId !== session.userId) {
            nextConflicts.push(conflict);
            continue;
          }
          const valid = applyPendingMemoryConflictResolution({
            currentMarkdown: currentMem.markdown,
            conflict,
            decision: "keep_existing",
            ownerUserId: session.userId,
            forgottenTombstones: pending.forgottenTombstones,
          });
          if (valid.ok) {
            nextConflicts.push(conflict);
          } else {
            conflictsChanged = true;
          }
        }
        if (conflictsChanged) {
          pending.conflicts = nextConflicts.slice(0, 24);
        }
        if (conflictsChanged || reconciledEdit) {
          await writePending().catch(() => undefined);
        }
      }
    }
    for (const conflict of pending.conflicts ?? []) {
      if (!conflict.ownerUserId || conflict.ownerUserId === session.userId) {
        surfaceConflict(conflict);
      }
    }
    if (pending.messages.length > 0 && !timer && !running) {
      if (pending.messages.some(isImmediateMutation)) {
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
      // The owner edited memory by hand, so nothing waiting is tried again.
      reportFailedRemoval(pending.messages.filter(message =>
        !checkpoint.conversations[message.conversationId]?.includes(message.id) &&
        (promisedRetries.has(key(message)) || !settledRemovals.has(key(message)))), "MEMORY_EDITED_BY_OWNER", false);
      dropHeld();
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
  function cancelIdle() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    completedTurnQueued = false;
  }
  // activity() and an assistant-only snapshot may reset the clock, but must
  // not turn a completed turn's short delay into the partial-turn fallback.
  const scheduleIdle = (delayMs = deps.idleMs ??
    (completedTurnQueued ? COMPLETED_CHAT_MEMORY_IDLE_MS : DEFAULT_CHAT_MEMORY_IDLE_MS)) => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void trigger("idle").catch(() => undefined); }, delayMs);
  };

  async function registerSnapshot(input: { conversationId: string; messages: readonly ChatMemoryMessage[]; turnComplete?: boolean }): Promise<void> {
    if (!input.conversationId || withdrawnConversations.has(input.conversationId)) return;
    const added = await enqueue(async () => {
      await initialize();
      if (withdrawnConversations.has(input.conversationId)) return [];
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
        const content = wikiChatSource(message.content);
        if (!content) continue;
        for (const part of sourceParts(message, content)) {
          if (seen.has(key(part)) || checkpoint.conversations[part.conversationId]?.includes(part.id)) continue;
          messages.push(part); seen.add(key(part));
        }
      }
      if (held && !held.approved && messages.reduce((sum, message) => sum + message.content.length, 0) > MAX_PENDING_CHARS) {
        // Never answered, so never saved: it must not stop newer messages.
        const { ids } = held;
        dropHeld();
        withdrawMessages(ids);
        messages.splice(0, messages.length, ...messages.filter(message => !ids.has(key(message))));
      }
      if (messages.reduce((sum, message) => sum + message.content.length, 0) > MAX_PENDING_CHARS)
        throw new Error("Pending memory is full. Let the current update finish.");
      pending.messages = messages;
      if (messages.length > previousCount || reconciled) await writePending();
      return messages.slice(previousCount);
    });
    if (added.length) {
      // Only what is new: an earlier request must not pay for a rewrite at every later message.
      if (added.some(isImmediateMutation)) {
        void trigger("remember").catch(() => undefined);
      } else if (input.turnComplete && !isEphemeralZeroFactBatch(added)) {
        completedTurnQueued = true;
        scheduleIdle();
      } else {
        scheduleIdle();
        if (tokenCount(await resolveFormat()) >= (deps.tokenThreshold ?? CHAT_MEMORY_TOKEN_THRESHOLD)) void trigger("tokens").catch(() => undefined);
      }
    }
  }

  async function withdrawConversation(conversationId: string): Promise<void> {
    if (!conversationId || disposed) return;
    withdrawnConversations.add(conversationId);
    // The change on screen came partly from the deleted chat; prepare it again without it.
    if (pending.messages.some(message => message.conversationId === conversationId && held?.ids.has(key(message)))) dropHeld();
    const immediateRemoved = pending.messages.filter(message => message.conversationId === conversationId);
    if (immediateRemoved.length > 0) {
      pending.withdrawn = [...new Set([...pending.withdrawn, ...immediateRemoved.map(key)])];
      pending.messages = pending.messages.filter(message => message.conversationId !== conversationId);
      if (!pending.messages.length) cancelIdle();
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
      if (!pending.messages.length) cancelIdle();
      if (deps.onWithdrawn && current()) {
        await deps.onWithdrawn({ conversationId }).catch(() => undefined);
      }
    });
  }

  /**
   * Messages the owner deleted before memory read them are never read. Saved memory is not touched,
   * and typing the same words again later is a new message, so nothing is barred for good.
   */
  async function withdrawSources(conversationId: string, ids: readonly string[]): Promise<void> {
    if (!conversationId || !ids.length || disposed) return;
    const isDeleted = (message: ChatMemoryMessage) => message.conversationId === conversationId &&
      ids.some(id => message.id === id || message.id.startsWith(`${id}:part:`));
    const drop = () => {
      const deleted = pending.messages.filter(isDeleted);
      if (deleted.some(message => held?.ids.has(key(message)))) dropHeld();
      deleted.forEach(message => deletedSources.add(key(message)));
      pending.messages = pending.messages.filter(message => !isDeleted(message));
      if (!pending.messages.length) cancelIdle();
      return deleted.length > 0;
    };
    if (drop() && inFlightConversations.has(conversationId)) {
      rerun = pending.messages.length > 0;
      rewriteAbort?.abort();
    }
    await enqueue(async () => {
      await initialize();
      drop();
      await writePending();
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
   * Edit memory / Upload: the owner's instruction (or file) plus the whole
   * current memory go through the same v2 rewrite, safety check and encrypted
   * save as chat consolidation. No chat reply is produced.
   */
  async function applyOwnerInstruction(input: { mode: "edit" | "import"; text: string; fileName?: string; signal?: AbortSignal }):
    Promise<{ ok: true; changedPages: string[]; restoredPages: string[]; pendingConflicts?: MemoryV2PendingConflict[]; pendingOverflowCount?: number } | { ok: false; reason: string }> {
    if ((await resolveFormat()) !== "v2") return { ok: false, reason: "unsupported_memory_format" };
    if (hasWikiCredential(input.text) || (input.fileName && hasWikiCredential(input.fileName))) {
      recordMemoryCheck(input.mode, 1, "rejected");
      return { ok: false, reason: "MEMORY_SECRET_REFUSED" };
    }
    const text = input.text.trim();
    if (!text) return { ok: false, reason: "empty_instruction" };
    if (text.length > MAX_BATCH_CHARS) return { ok: false, reason: "instruction_too_long" };
    const message: ChatMemoryMessage = { id: `owner-${input.mode}-${crypto.randomUUID()}`,
      conversationId: `owner-${input.mode}`, role: "user", content: text };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await enqueue(initialize);
      const memory = await enqueue(() => loadMemory(true));
      const currentMarkdown = isMemoryV2Markdown(memory.markdown) ? memory.markdown : emptyMemoryV2();
      const proposed = await compileMemory({ currentMarkdown, messages: [message], maxTokens: deps.maxTokens ?? 24_000,
        signal: input.signal, format: "v2", mode: input.mode });
      await assertCurrent();
      const verdict = validateMemoryV2Rewrite({ previous: currentMarkdown, proposed: proposed?.markdown ?? "",
        mode: input.mode, ownerText: [text], ownerRequests: proposed?.ownerRequests });
      if (!verdict.ok) {
        console.warn(`[ChatMemory] v2_${input.mode}_rejected reason=${verdict.reason.split(":")[0]}`);
        recordMemoryCheck(input.mode, 1, "rejected");
        return { ok: false, reason: verdict.reason };
      }
      if (addsInvalidMemoryDate(currentMarkdown, verdict.markdown)) {
        recordMemoryCheck(input.mode, 1, "rejected");
        return { ok: false, reason: INVALID_MEMORY_DATE };
      }
      const { restoredPages } = verdict;
      const mergedConflicts: MemoryV2PendingConflict[] = [
        ...(proposed?.pendingConflicts ?? []),
        ...(verdict.pendingConflicts ?? []),
      ];
      const mergedOverflow = (proposed?.pendingOverflowCount ?? 0) + (verdict.pendingOverflowCount ?? 0);
      const session = activeSession();
      if (!session) throw new DOMException("Memory session changed.", "AbortError");
      if (mergedConflicts.length > 0 || mergedOverflow > 0) {
        await stagePendingConflicts(mergedConflicts, session.userId, mergedOverflow);
      }
      if (!verdict.changedPages.length) {
        return {
          ok: true,
          changedPages: [],
          restoredPages,
          ...(mergedConflicts.length > 0 ? { pendingConflicts: mergedConflicts } : {}),
          ...(mergedOverflow > 0 ? { pendingOverflowCount: mergedOverflow } : {}),
        };
      }
      const { markdown, changedPages } = shortIndex(verdict, input.mode === "import" ? currentMarkdown : undefined);
      const checkpoint = memory.chatMemoryCheckpoint ?? emptyCheckpoint();
      const result = await commitMemory(input.mode, 1, { ...session, markdown,
        ...(input.mode === "import" ? { upload: { name: input.fileName?.trim() || "Uploaded file", text } } : {}),
        expectedMarkdown: memory.markdown, expectedPersisted: memory.persisted,
        expectedCheckpoint: checkpoint, checkpoint, revisionReason: `owner_${input.mode}`,
        forget: verdict.removalPages.length > 0,
        confirmation: { confirmedByUser: true, surface: "web", source: "pkm_memory_edited_button" },
        beforeEffect: assertCurrent });
      await assertCurrent();
      if (result.conflict) continue;
      if (!result.success) return { ok: false, reason: result.message ?? "save_failed" };
      if (verdict.removalPages.length > 0) {
        await enqueue(async () => {
          purgeConflictsOnForget(currentMarkdown, markdown);
          await writePending();
        });
      }
      await deps.onV2Saved?.({ previousMarkdown: currentMarkdown, markdown, changedPages, surface: "web" }).catch(() => undefined);
      return {
        ok: true,
        changedPages,
        restoredPages,
        ...(mergedConflicts.length > 0 ? { pendingConflicts: mergedConflicts } : {}),
        ...(mergedOverflow > 0 ? { pendingOverflowCount: mergedOverflow } : {}),
      };
    }
    return { ok: false, reason: "conflict" };
  }

  /** A change that is being saved anyway also keeps memory.md short. */
  function shortIndex(change: { markdown: string; changedPages: string[] }, previous?: string): { markdown: string; changedPages: string[] } {
    if (!change.changedPages.length) return change;
    const fitted = fitMemoryIndex(change.markdown, undefined, previous);
    return { markdown: fitted.markdown, changedPages: [...new Set([...change.changedPages, ...fitted.changedPages])] };
  }

  /** Not for "maybe", which may not be about memory, nor for a retry, which may end without a word. */
  function showRemovals(messages: readonly ChatMemoryMessage[]): void {
    const asks = messages.filter(message => clearlyAsksToForget(message) && !settledRemovals.has(key(message)));
    for (const conversationId of new Set(asks.map(message => message.conversationId))) {
      if ([...shownRemovals].some(shown => shown.conversationId === conversationId && !shown.reporting)) continue;
      const end = deps.onV2RemovalStarted?.(conversationId);
      if (end) shownRemovals.add({ conversationId, end, reporting: false });
    }
  }
  function endShownRemovals(which: (shown: { reporting: boolean }) => boolean = () => true): void {
    for (const shown of [...shownRemovals].filter(which)) { shownRemovals.delete(shown); shown.end(); }
  }
  /** Not awaited: the next message must not wait for the private agent to answer. */
  function reportRemoval(result: MemoryRemovalResult): void {
    const shown = [...shownRemovals].find(item => item.conversationId === result.conversationId && !item.reporting);
    if (shown) shown.reporting = true;
    void Promise.resolve(deps.onV2Removal?.(result)).catch(() => undefined)
      .finally(() => endShownRemovals(item => item === shown));
  }

  /** Requests to forget that did not reach the saved memory. True when the owner is told. */
  function reportFailedRemoval(messages: readonly ChatMemoryMessage[], code: string, retrying = true): boolean {
    // The owner was told it would be tried again, so giving up is news.
    const untold = messages.filter(message => asksToForget(message) && !(retrying && settledRemovals.has(key(message))));
    if (!untold.length || !backsOff || !current()) return false;
    for (const message of untold) {
      settledRemovals.add(key(message));
      if (retrying) promisedRetries.add(key(message)); else promisedRetries.delete(key(message));
    }
    for (const asks of byConversation(untold))
      reportRemoval({ conversationId: asks[0]!.conversationId, clear: asks.some(clearlyAsksToForget),
        request: asks.map(message => message.content).join("\n"), removalPages: [], previousMarkdown: "", markdown: null, failure: { code, retrying } });
    return true;
  }

  /** Set a change aside for the owner to answer. Nothing waits for it: chat and "remember" go on. */
  function hold(
    messages: readonly ChatMemoryMessage[],
    base: string,
    markdown: string,
    changedPages: readonly string[],
    removalPages: readonly string[],
    pendingConflicts: readonly MemoryV2PendingConflict[],
    pendingOverflowCount = 0,
  ): void {
    dropHeld();
    const mine: NonNullable<typeof held> = {
      ids: new Set(messages.map(key)),
      base,
      markdown,
      changedPages,
      removalPages,
      pendingConflicts,
      pendingOverflowCount,
      approved: false,
      dismiss: () => undefined,
    };
    held = mine;
    mine.dismiss = deps.onV2Held!({ previousMarkdown: base, markdown, answer: (save) => {
      if (held !== mine || mine.approved || !current()) return;
      if (save) {
        mine.approved = true;
        // A run already under way has chosen its messages, so this one follows it.
        if (running) { pendingReason = "remember"; rerun = true; }
        else void trigger("remember").catch(() => undefined);
        return;
      }
      held = null;
      recordMemoryCheck("chat", mine.ids.size, "declined");
      void enqueue(async () => { withdrawMessages(mine.ids); await writePending(); }).catch(() => undefined);
    } });
  }
  function withdrawMessages(ids: ReadonlySet<string>): void {
    pending.withdrawn = [...new Set([...pending.withdrawn, ...ids])];
    pending.messages = pending.messages.filter(message => !ids.has(key(message)));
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
        // "Remember this" must not also save the change the owner has not answered yet.
        const waiting = pending.messages.filter(message => !isHeld(message));
        const approved = held?.approved ? held : null;
        // Under ask-first, a direct request authorizes only its own message.
        // The next pass prepares the remaining captures for separate review.
        const explicit = waiting.filter(asksExplicitly);
        const candidates = approved ? pending.messages.filter(message => approved.ids.has(key(message)))
          : explicit.length && format === "v2" && deps.askBeforeSaving?.() ? explicit
          : explicit.length || isEphemeralZeroFactBatch(waiting) ? waiting : pending.messages;
        for (const message of candidates) {
          if (messages.length >= MAX_BATCH_MESSAGES || chars + message.content.length > MAX_BATCH_CHARS) break;
          messages.push({ ...message }); chars += message.content.length;
        }
        deletedSources.clear();
        pickedUp = new Set(messages.map(key));
        if (approved) held = null;
        return { memory, approved, shown: held, checkpoint: structuredClone(checkpoint), messages,
          requests: structuredClone(pending.requests), coversWindow: messages.length === pending.messages.length };
      });
      if (!snapshot.messages.length) return false;
      const withdrawn = () => snapshot.messages.some(message =>
        withdrawnConversations.has(message.conversationId) || deletedSources.has(key(message)));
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
      if (format === "v2") showRemovals(snapshot.messages);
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
          if (withdrawn()) {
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
      // Save exactly what the owner saw. If memory changed meanwhile, prepare it again and ask again.
      const agreed = format === "v2" && snapshot.approved?.base === currentMarkdown ? snapshot.approved : null;
      let proposed: ChatMemoryRewrite;
      try {
        proposed = agreed ? { markdown: agreed.markdown } : await compileMemory({ currentMarkdown,
          messages: snapshot.messages, maxTokens: deps.maxTokens ?? 24_000, signal: currentAbort.signal,
          ...(format === "v2" ? { format: "v2" as const, mode: "chat" as const } : {}) });
      } finally {
        rewriteAbort = null;
        inFlightConversations = new Set();
      }
      await assertCurrent();
      if (withdrawn()) {
        continue;
      }
      let nextMarkdown = proposed.markdown;
      let changedPages: readonly string[] = [];
      let removalPages: readonly string[] = [];
      let stagedPendingConflicts: MemoryV2PendingConflict[] = [...(proposed.pendingConflicts ?? [])];
      let stagedPendingOverflow = proposed.pendingOverflowCount ?? 0;
      let dropped: string | null = null;
      if (agreed) {
        changedPages = agreed.changedPages;
        removalPages = agreed.removalPages;
        stagedPendingConflicts = [...agreed.pendingConflicts];
        stagedPendingOverflow = agreed.pendingOverflowCount;
      }
      else if (format === "v2") {
        const verdict = validateMemoryV2Rewrite({ previous: currentMarkdown, proposed: proposed.markdown, mode: "chat",
          ownerRequests: proposed.ownerRequests,
          ownerText: snapshot.messages.filter(message => message.role === "user").map(message => message.content) });
        if (!verdict.ok) {
          console.warn(`[ChatMemory] v2_rewrite_rejected reason=${verdict.reason.split(":")[0]}`);
          recordMemoryCheck("chat", snapshot.messages.length, "rejected");
          v2Rejections += 1;
          // One fresh attempt now, then two later runs with growing waits. Only
          // then is the batch given up, so it cannot hold back newer messages.
          if (v2Rejections < 2) continue;
          rejectedRuns += 1;
          if (rejectedRuns < MAX_REJECTED_RUNS) throw new Error(`MEMORY_REWRITE_REJECTED:${verdict.reason.split(":")[0]}`);
          nextMarkdown = currentMarkdown;
          dropped = verdict.reason;
        } else if (addsInvalidMemoryDate(currentMarkdown, verdict.markdown)) {
          // Consume the rejected source once without publishing or asking to approve invalid data.
          recordMemoryCheck("chat", snapshot.messages.length, "rejected");
          nextMarkdown = currentMarkdown;
          dropped = "invalid_date";
        } else {
          if (verdict.pendingConflicts?.length) {
            stagedPendingConflicts = [...stagedPendingConflicts, ...verdict.pendingConflicts];
          }
          if (verdict.pendingOverflowCount) {
            stagedPendingOverflow += verdict.pendingOverflowCount;
          }
          ({ markdown: nextMarkdown, changedPages } = shortIndex(verdict, currentMarkdown));
          removalPages = verdict.removalPages;
          if (deps.onV2Held && deps.askBeforeSaving?.() && nextMarkdown.trim() !== currentMarkdown.trim() &&
            !snapshot.messages.every(asksExplicitly)) {
            // The owner answered the earlier question while this was being prepared; act on that first.
            if (snapshot.shown && (held !== snapshot.shown || snapshot.shown.approved)) continue;
            hold(snapshot.messages, currentMarkdown, nextMarkdown, changedPages, removalPages, stagedPendingConflicts, stagedPendingOverflow);
            recordMemoryCheck("chat", snapshot.messages.length, "held");
            return false;
          }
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
      // Domain writes can wait behind another save. Recheck the sources at each effect.
      const cancelled = new DOMException("Memory source withdrawn.", "AbortError");
      const result = await commitMemory("chat", snapshot.messages.length, { ...session, markdown: nextMarkdown,
        expectedMarkdown: snapshot.memory.markdown, expectedPersisted: snapshot.memory.persisted,
        expectedCheckpoint: snapshot.checkpoint, checkpoint, revisionReason: `chat_${reason}`,
        forget: String(reason).includes("forget") || removalPages.length > 0,
        confirmation: { authorizationMode: "product_default_auto_save_policy", surface: "chat",
          source: "agent_chat_product_default_auto_save", autoSavePolicyVersion: 1,
          productDefaultEffectiveAt: AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT },
        beforeEffect: async () => {
          await assertCurrent();
          if (withdrawn()) throw cancelled;
        } }).catch(error => {
          if (error === cancelled) return null;
          throw error;
        });
      await assertCurrent();
      // The coordinator can also return a failed result for an aborted effect.
      if (!result || withdrawn() || result.conflict) continue;
      if (!result.success) { refusedSave = true; reportFailedRemoval(pending.messages, "MEMORY_NOT_SAVED"); return false; }
      rejectedRuns = 0;
      if (dropped) {
        // Its notice says "say remember to try again", which is the wrong advice after a request to forget.
        if (!reportFailedRemoval(snapshot.messages, `MEMORY_REWRITE_REJECTED:${dropped.split(":")[0]}`, false))
          deps.onV2Dropped?.(dropped);
      } else {
        for (const message of snapshot.messages.filter(asksToForget)) settledRemovals.add(key(message));
      }
      const markdownChanged = nextMarkdown.trim() !== snapshot.memory.markdown.trim();
      if (format === "v2") {
        if (markdownChanged && deps.onV2Saved) {
          await deps.onV2Saved({ previousMarkdown: currentMarkdown, markdown: nextMarkdown, changedPages,
            surface: "chat",
            // A fast consolidation trigger is not permission to project every fact.
            explicitChatSave: !snapshot.messages.some(asksToForget) &&
              (Boolean(agreed) || (snapshot.messages.length > 0 && snapshot.messages.every(asksExplicitly))),
            reviewed: Boolean(agreed) && !snapshot.messages.some(asksToForget),
            quietly: !agreed && !snapshot.messages.some(asksToForget) })
            .catch(() => undefined);
        }
        const chats = byConversation(snapshot.messages.filter(asksToForget));
        if (!dropped) for (const asks of chats)
          reportRemoval({ conversationId: asks[0]!.conversationId, clear: asks.some(message => promisedRetries.delete(key(message)) || clearlyAsksToForget(message)),
            // The rewrite does not say which chat a page was about, so with two chats it vouches for neither.
            request: asks.map(message => message.content).join("\n"), removalPages: chats.length === 1 ? removalPages : [],
            previousMarkdown: currentMarkdown, markdown: nextMarkdown });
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
      if (format === "v2" && (stagedPendingConflicts.length > 0 || stagedPendingOverflow > 0) && !dropped) {
        await stagePendingConflicts(stagedPendingConflicts, session.userId, stagedPendingOverflow);
      }
      await enqueue(async () => {
        const latest = await loadMemory(true);
        reconcile(latest.chatMemoryCheckpoint ?? emptyCheckpoint());
        if (format === "v2" && (String(reason).includes("forget") || removalPages.length > 0)) {
          purgeConflictsOnForget(currentMarkdown, nextMarkdown);
        }
        await writePending();
      });
      // Bounded prefixes drain without another UI or timer trigger.
      rerun ||= !snapshot.coversWindow;
      return true;
    }
    refusedSave = true;
    reportFailedRemoval(pending.messages, "MEMORY_CHANGED_ELSEWHERE");
    return false;
  }

  function backOff(unsupported = false): void {
    if (!backsOff) return;
    failures += 1;
    const backoffBaseMs = Math.max(deps.idleMs ?? 0, DEFAULT_CHAT_MEMORY_RETRY_BACKOFF_MS);
    // Replaying the same incompatible payload cannot fix an old Pod.
    // Keep the encrypted batch for an upgrade or an explicit owner retry.
    retryAt = Date.now() + (unsupported ? MAX_RETRY_MS
      : Math.min(MAX_RETRY_MS, backoffBaseMs * 2 ** (failures - 1)));
  }

  function trigger(reason: ChatMemoryTrigger): Promise<boolean> {
    cancelIdle();
    // "Remember this" always tries now; automatic saves wait out a failure.
    if (!running && reason !== "remember" && Date.now() < retryAt) { scheduleIdle(retryAt - Date.now()); return Promise.resolve(false); }
    if (running) {
      // The chat screen asks twice for one message. Without anything new, a second
      // run would only pay to rewrite One's reply to it.
      const covered = pickedUp === null || pending.messages.every(message => pickedUp?.has(key(message)));
      if (covered && (reason !== "remember" || runningReason === "remember")) return running;
      pendingReason = mergeReason(pendingReason, reason);
      rerun = true;
      return running;
    }
    pendingReason = reason;
    running = (async () => {
      let wrote = false;
      do {
        rerun = false;
        refusedSave = false;
        const activeReason = pendingReason;
        runningReason = activeReason;
        pickedUp = null;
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
      if (refusedSave) backOff();
      else { failures = 0; retryAt = 0; }
      return wrote;
    })().catch((error: unknown) => {
      backOff(error instanceof Error && error.message === "POD_MEMORY_FORMAT_UNSUPPORTED");
      if (current()) console.warn("[ChatMemory] rewrite_not_committed");
      reportFailedRemoval(pending.messages, error instanceof Error ? error.message : "");
      throw error;
    }).finally(() => {
      running = null;
      endShownRemovals(shown => !shown.reporting);
      // A failed explicit/token run must not consume its one idle retry.
      if (current() && pending.messages.some(message => !isHeld(message)) && !timer) {
        scheduleIdle(Math.max(deps.idleMs ?? DEFAULT_CHAT_MEMORY_IDLE_MS, retryAt - Date.now()));
      }
    });
    return running;
  }

  async function hydrateAndFlush(): Promise<boolean> {
    if (disposed) return false;
    await enqueue(initialize);
    if (!current() || pending.messages.length === 0) return false;
    return trigger(pending.messages.some(isImmediateMutation) ? "remember" : "switch");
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

  /**
   * Join registration and the automatic writer under one reader deadline.
   * Partial turns and pending owner review never require a new rewrite here.
   */
  async function awaitSettled(maxWaitMs = 12_000, scope: "all" | "mutations" = "all"): Promise<boolean> {
    if (disposed) return true;
    const waitBounded = async (work: Promise<unknown>, remainingMs: number): Promise<boolean> => {
      if (remainingMs <= 0) return false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work.then(() => true, () => false),
          new Promise<boolean>((resolve) => {
            timeoutId = setTimeout(() => resolve(false), remainingMs);
          }),
        ]);
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    };
    const deadline = Date.now() + Math.max(0, maxWaitMs);
    // One failed registration must not release the reader ahead of a sibling save.
    if (registrations.size && !(await waitBounded(Promise.allSettled(registrations), deadline - Date.now()))) return false;
    if (!(await waitBounded(serial, deadline - Date.now()))) return false;
    if (disposed || !current()) return true;
    const unclaimed = (message: ChatMemoryMessage) =>
      !message.consentDerived && !isHeld(message) && !(running && pickedUp?.has(key(message)));
    // A reader must not bypass backoff or reopen review. Explicit owner
    // remember/forget requests still get their promised retry.
    if (Date.now() < retryAt && !running &&
        !pending.messages.some(message => unclaimed(message) && asksExplicitly(message))) return false;
    if (timer && pending.messages.length > 0) {
      const hasImmediateMutation = pending.messages.some(message => unclaimed(message) && isImmediateMutation(message));
      if (pendingReason === "remember" || hasImmediateMutation) {
        void trigger("remember").catch(() => undefined);
      }
    }
    // Only skip an ordinary rewrite AFTER registration and the encrypted
    // queue have settled. Include the active snapshot as well as a mutation
    // queued behind it. Approved review writes also run as "remember".
    if (scope === "mutations" && running && runningReason !== "remember" && pendingReason !== "remember" &&
        !pending.messages.some(message => !isHeld(message) && isImmediateMutation(message))) return true;
    while (running && !disposed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (!(await waitBounded(running, remaining))) return false;
      if (!(await waitBounded(serial, deadline - Date.now()))) return false;
    }
    return true;
  }

  function clear(): void {
    disposed = true;
    dropHeld();
    dropShownConflicts();
    endShownRemovals();
    rewriteAbort?.abort(); rewriteAbort = null;
    inFlightConversations = new Set();
    registrations.clear();
    withdrawnConversations.clear();
    generation += 1;
    cancelIdle();
    bound = null; loaded = false; pending = emptyPending(); rerun = false; pendingReason = "idle";
  }
  return { registerSnapshot, trackRegistration, withdrawConversation, withdrawSources, peekPendingMessages, peekPendingConflicts, resolvePendingConflict, recordUsage, trigger, activity: () => scheduleIdle(), clear,
    // Edits and imports compile outside the chat writer. Register the whole
    // operation before its first async continuation, without serializing it
    // behind its own queue work.
    applyOwnerInstruction(input: Parameters<typeof applyOwnerInstruction>[0]) {
      const work = applyOwnerInstruction(input);
      trackRegistration(work);
      return work;
    },
    hydrateAndFlush, flush, waitForCommit, awaitSettled };
}
