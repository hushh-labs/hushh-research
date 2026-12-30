"use client";

/**
 * Writes the Feed page of memory.md once, for an owner whose memory already
 * holds things but has no Feed page yet: everyone who used One before the page
 * existed. From then on the memory writer keeps it current on every save.
 *
 * The writer is asked for that one page. Only it is taken from the answer and
 * put into the saved document, so no other page can change here. Saving goes
 * through the same encrypted write as chat memory, which also refreshes the
 * Private Sandbox's sealed copy that the Feed job reads.
 */
import { AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT } from "@/lib/agent/agent-pkm-auto-save-policy";
import { rewriteChatMemory } from "@/lib/agent/chat-memory-rewrite";
import type { ChatMemorySession } from "@/lib/agent/chat-memory-runtime";
import {
  asksBeforeSavingMemory,
  loadMarkdownMemory,
  replaceChatMarkdownMemory,
} from "@/lib/pkm/markdown-memory";
import { resolveMemoryFormat } from "@/lib/pkm/memory-format";
import {
  isMemoryV2Blank,
  isMemoryV2Markdown,
  MEMORY_V2_FEED_PAGE,
  memoryV2PageHasText,
  readMemoryV2Page,
  spliceMemoryV2FeedPage,
} from "@/lib/pkm/memory-v2";
import { omitCredentialsFromMemory } from "@/lib/pkm/secret-span-guard";

export type FeedPageBackfill =
  | "written"
  /** The page is there already, or the owner wrote it by hand. */
  | "present"
  /** Nothing in memory yet: the Feed asks the owner to talk to One instead. */
  | "blank"
  /** Not the paged memory.md, so not a Private Sandbox owner. */
  | "unsupported"
  /** Tried already in this session or today. */
  | "skipped"
  | "failed";

/** What the app tells the writer. It is a request, never a fact about the owner. */
export const FEED_PAGE_NOTE =
  "App note, not from the owner: write the feed page from what this document already says.";

const tried = new Set<string>();
const DAY_KEY = "hussh.feed.page.tried";

function triedToday(userId: string, today: string): boolean {
  try {
    return window.localStorage.getItem(`${DAY_KEY}:${userId}`) === today;
  } catch {
    return false;
  }
}

function markTried(userId: string, today: string): void {
  try {
    window.localStorage.setItem(`${DAY_KEY}:${userId}`, today);
  } catch {
    // Private mode: the in-memory guard still holds for this session.
  }
}

/** Forget this device's per-day Feed page backfill marker for one user. */
export function forgetFeedPageBackfillState(userId: string): void {
  if (!userId) return;
  tried.delete(userId);
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(`${DAY_KEY}:${userId}`);
  } catch {
    // Browser storage may be unavailable.
  }
}

function assertCurrent(session: ChatMemorySession): void {
  if (session.isCurrent && !session.isCurrent()) throw new DOMException("Memory session changed.", "AbortError");
}

/**
 * At most one try per owner per app session and per day, so an older sandbox
 * that refuses the request, or a model that fails, costs one call and no more.
 */
export async function ensureFeedPage(
  session: ChatMemorySession,
  options: { signal?: AbortSignal; now?: Date } = {},
): Promise<FeedPageBackfill> {
  const today = (options.now ?? new Date()).toISOString().slice(0, 10);
  if (tried.has(session.userId) || triedToday(session.userId, today)) return "skipped";
  if ((await resolveMemoryFormat(session.userId)) !== "v2") return "unsupported";
  const memory = await loadMarkdownMemory({ ...session, forceRefresh: true });
  assertCurrent(session);
  if (!memory || !isMemoryV2Markdown(memory.markdown)) return "unsupported";
  if (isMemoryV2Blank(memory.markdown)) return "blank";
  if (asksBeforeSavingMemory(session.userId)) return "skipped";
  const page = readMemoryV2Page(memory.markdown, MEMORY_V2_FEED_PAGE);
  if (page && (page.owner || memoryV2PageHasText(page.body))) return "present";

  tried.add(session.userId);
  markTried(session.userId, today);
  try {
    const rewritten = await rewriteChatMemory(session, {
      currentMarkdown: memory.markdown,
      messages: [{ id: `app-feed-${crypto.randomUUID()}`, conversationId: "app-feed", role: "user", content: FEED_PAGE_NOTE }],
      maxTokens: 24_000,
      signal: options.signal,
      format: "v2",
      mode: "feed",
    });
    options.signal?.throwIfAborted();
    assertCurrent(session);
    if (asksBeforeSavingMemory(session.userId)) return "skipped";
    const proposed = omitCredentialsFromMemory(rewritten.markdown);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latest = attempt === 0 ? memory : await loadMarkdownMemory({ ...session, forceRefresh: true });
      assertCurrent(session);
      if (!latest || !isMemoryV2Markdown(latest.markdown)) return "failed";
      const splice = spliceMemoryV2FeedPage({ previous: latest.markdown, proposed, now: options.now });
      if (!splice.ok) return splice.reason === "owner_page" ? "present" : "failed";
      if (!splice.changed) return "present";
      const checkpoint = latest.chatMemoryCheckpoint ?? { version: 1 as const, editGeneration: 0, conversations: {}, requests: [] };
      const result = await replaceChatMarkdownMemory({
        userId: session.userId,
        vaultKey: session.vaultKey,
        vaultOwnerToken: session.vaultOwnerToken,
        markdown: splice.markdown,
        expectedMarkdown: latest.markdown,
        expectedPersisted: latest.persisted,
        expectedCheckpoint: checkpoint,
        checkpoint,
        revisionReason: "app_feed",
        confirmation: {
          authorizationMode: "product_default_auto_save_policy",
          surface: "web",
          source: "app_activity_product_default_auto_save",
          autoSavePolicyVersion: 1,
          productDefaultEffectiveAt: AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT,
        },
        beforeEffect: async () => assertCurrent(session),
      });
      if (result.success) return "written";
      if (!result.conflict) return "failed";
    }
    return "failed";
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    // The type only: a provider's message can carry private input.
    console.warn(`[FeedPage] backfill_failed error=${error instanceof Error ? error.name : typeof error}`);
    return "failed";
  }
}

/** Tests only. */
export function resetFeedPageBackfillForTests(): void {
  tried.clear();
}
