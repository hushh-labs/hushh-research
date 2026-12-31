import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { CACHE_KEYS, CacheService } from "./cache-service";
import type { DirectMessage, DirectMessageConversation } from "./direct-messages-service";

export type DirectMessageSelection = { kind: "conversation" | "person"; ref: string };
export type DirectMessageThread = {
  conversation: DirectMessageConversation | null;
  peerPersonRef: string | null;
  peerDisplayName: string | null;
  peerPhotoUrl: string | null;
  canSend: boolean;
  disconnectedNotice: string | null;
  nextBefore: string | null;
};
type ThreadSnapshot = { selection: string; thread: DirectMessageThread; messages: DirectMessage[]; savedAt: number };
type InboxSnapshot = { items: DirectMessageConversation[]; nextCursor: string | null; savedAt: number };
// Separate JSON resources so a badge update never republishes message history.
// Aliases are lookup keys on a single record, including after a JSON round trip.
type StoredThread = ThreadSnapshot & { aliases: string[]; presentationOnly?: true };
type ThreadWindow = { owner: string; threads: StoredThread[] };
const MAX_THREADS = 8;
const MAX_MESSAGES = 40;
export type DirectMessagesSnapshot = {
  owner: string;
  unreadCount?: number;
  inbox: InboxSnapshot | null;
};
type RouteSnapshot = DirectMessageSelection & { token: string; savedAt: number };
const TTL = 5 * 60_000;
const cache = () => CacheService.getInstance();

// A lock or key change also retires outstanding writers. Token renewal
// within the same unlock is not a change of owner.
let generation = snapshotVaultUnlockGeneration();
subscribeVaultSessionEpoch(() => {
  const next = snapshotVaultUnlockGeneration();
  if (next === generation) {
    cache().invalidatePattern("direct_message_session_");
    cache().invalidatePattern("direct_message_route_session_");
    return;
  }
  generation = next;
  cache().invalidatePattern("direct_message_");
});

/**
 * The shared device store seals inbox previews and bounded message bodies
 * with the vault key. Route tokens, credentials and send authority stay out.
 */
export class DirectMessagesResourceService {
  /** A purge invalidates outstanding writers as well as stored snapshots. */
  static beginRequest(owner: string): object {
    const key = CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner);
    const existing = cache().get<object>(key);
    if (existing) return existing;
    const session = {};
    cache().set(key, session, TTL);
    return session;
  }

  /** Route-token writers survive message mutations and are fenced by sign-out, lock, revocation and cache clear. */
  static beginRouteRequest(owner: string): object {
    const key = CACHE_KEYS.DIRECT_MESSAGE_ROUTE_SESSION(owner);
    const existing = cache().get<object>(key);
    if (existing) return existing;
    const session = {};
    cache().set(key, session, TTL);
    return session;
  }

  static revoke(owner: string): void {
    cache().invalidateMany([
      CACHE_KEYS.DIRECT_MESSAGE_INBOX(owner),
      CACHE_KEYS.DIRECT_MESSAGE_THREADS(owner),
      CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner),
      CACHE_KEYS.DIRECT_MESSAGE_ROUTES(owner),
      CACHE_KEYS.DIRECT_MESSAGE_ROUTE_SESSION(owner),
    ]);
  }

  static peek(owner: string): DirectMessagesSnapshot | null {
    const copy = cache().peek<DirectMessagesSnapshot>(CACHE_KEYS.DIRECT_MESSAGE_INBOX(owner))?.data;
    return copy?.owner === owner ? copy : null;
  }

  static writeUnreadCount(owner: string, session: object, count: number): void {
    if (cache().get(CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner)) !== session) return;
    const inbox = this.readInbox(owner);
    cache().set(CACHE_KEYS.DIRECT_MESSAGE_INBOX(owner), { owner, inbox, unreadCount: count }, TTL);
  }

  static readInbox(owner: string): InboxSnapshot | null {
    return this.peek(owner)?.inbox ?? null;
  }

  static writeInbox(
    owner: string,
    session: object,
    inbox: { items: DirectMessageConversation[]; nextCursor: string | null },
  ): void {
    if (cache().get(CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner)) !== session) return;
    const unreadCount = this.peek(owner)?.unreadCount;
    cache().set(
      CACHE_KEYS.DIRECT_MESSAGE_INBOX(owner),
      { owner, unreadCount, inbox: { items: inbox.items, nextCursor: inbox.nextCursor, savedAt: Date.now() } },
      TTL,
    );
  }

  private static threadWindow(owner: string, mode: "peek" | "fresh" | "retain"): StoredThread[] {
    const entry = cache().peek<ThreadWindow>(CACHE_KEYS.DIRECT_MESSAGE_THREADS(owner));
    if (!entry || entry.data.owner !== owner) return [];
    const { threads } = entry.data;
    if (mode === "peek") return threads;
    // A restored window can be stale even if savedAt is recent. Republishing
    // one live thread must not make its restored neighbours fresh.
    if (mode === "retain") return entry.isFresh ? threads : threads.map(row => ({ ...row, presentationOnly: true }));
    if (!entry.isFresh) return [];
    const now = Date.now();
    return threads.filter(item => !item.presentationOnly && now - item.savedAt <= TTL);
  }

  private static lookup(owner: string, selection: string, freshOnly: boolean): ThreadSnapshot | null {
    const item = this.threadWindow(owner, freshOnly ? "fresh" : "peek").find(
      row => row.selection === selection || row.aliases.includes(selection),
    );
    return item ? { selection, thread: item.thread, messages: item.messages, savedAt: item.savedAt } : null;
  }

  static readThread(owner: string, selection: string): ThreadSnapshot | null {
    return this.lookup(owner, selection, true);
  }

  static peekThread(owner: string, selection: string): ThreadSnapshot | null {
    return this.lookup(owner, selection, false);
  }

  static readAllThreads(owner: string): ThreadSnapshot[] {
    return this.threadWindow(owner, "fresh");
  }

  static writeThread(owner: string, session: object, selection: string, thread: DirectMessageThread, messages: DirectMessage[]): void {
    if (cache().get(CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner)) !== session) return;
    const canonical = thread.conversation ? `conversation:${thread.conversation.id}` : selection;
    const peer = thread.peerPersonRef ?? thread.conversation?.peerPersonRef;
    const keys = new Set([canonical, selection]);
    if (peer) keys.add(`person:${peer}`);
    const previous = this.threadWindow(owner, "retain").filter(
      row => !keys.has(row.selection) && !row.aliases.some(alias => keys.has(alias)),
    );
    const window = messages.slice(-MAX_MESSAGES);
    const snapshot: StoredThread = {
      selection: canonical,
      aliases: [...keys].filter(key => key !== canonical),
      savedAt: Date.now(),
      messages: window,
      // A server cursor belongs to the original page. A shortened preview
      // waits for fresh history rather than guessing a cursor from a row ID.
      thread: { ...thread, canSend: false, nextBefore: messages.length > window.length ? null : thread.nextBefore },
    };
    const threads = [...previous, snapshot].slice(-MAX_THREADS);
    cache().set<ThreadWindow>(CACHE_KEYS.DIRECT_MESSAGE_THREADS(owner), { owner, threads }, TTL);
  }

  static readRoute(owner: string, token: string): DirectMessageSelection | null {
    const entry = this.peekRoute(owner, token);
    return entry && Date.now() - entry.savedAt <= TTL ? { kind: entry.kind, ref: entry.ref } : null;
  }

  static peekRoute(owner: string, token: string): RouteSnapshot | null {
    return cache().peek<RouteSnapshot[]>(CACHE_KEYS.DIRECT_MESSAGE_ROUTES(owner))
      ?.data.find((item) => item.token === token) ?? null;
  }

  static writeRoute(owner: string, session: object, route: DirectMessageSelection & { token: string }): void {
    const routeSession = cache().get(CACHE_KEYS.DIRECT_MESSAGE_ROUTE_SESSION(owner));
    const messageSession = cache().get(CACHE_KEYS.DIRECT_MESSAGE_SESSION(owner));
    if (routeSession !== session && messageSession !== session) return;
    const key = CACHE_KEYS.DIRECT_MESSAGE_ROUTES(owner);
    const previous = cache().peek<RouteSnapshot[]>(key)?.data ?? [];
    cache().set(key, [...previous.filter((item) => item.token !== route.token),
      { ...route, savedAt: Date.now() }].slice(-64), TTL);
  }
}
