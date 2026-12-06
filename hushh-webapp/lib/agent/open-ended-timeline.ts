// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Chronological rolling-timeline bucketing for incoming owner-deferred
 * open-ended requests and their in-place settled / revoked receipts.
 *
 * Places every request beside its true creation timestamp in Main Chat instead
 * of pinning a sticky stack above older conversation history.
 */

export type TimestampedOpenEndedItem = {
  requestId: string;
  createdAt?: string | null;
};

export type TimestampedChatMessage = {
  id: string;
  sentAtMs?: number | null;
};

export type OpenEndedTimelineBuckets<T extends TimestampedOpenEndedItem> = {
  /** Requests rendered immediately BEFORE the keyed chat message. */
  itemsBeforeMessage: ReadonlyMap<string, readonly T[]>;
  /** Requests newer than the latest timestamped message (or when history is empty). */
  trailingItems: readonly T[];
};

export function parseOpenEndedTimestampMs(iso?: string | null): number | null {
  if (!iso || typeof iso !== "string") return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export function bucketOpenEndedTimelineItems<T extends TimestampedOpenEndedItem>(
  items: readonly T[],
  visibleMessages: readonly TimestampedChatMessage[],
): OpenEndedTimelineBuckets<T> {
  if (items.length === 0) {
    return { itemsBeforeMessage: new Map(), trailingItems: [] };
  }

  const ordered = [...items].sort((a, b) => {
    const am = parseOpenEndedTimestampMs(a.createdAt) ?? Number.MAX_SAFE_INTEGER;
    const bm = parseOpenEndedTimestampMs(b.createdAt) ?? Number.MAX_SAFE_INTEGER;
    if (am !== bm) return am - bm;
    return a.requestId.localeCompare(b.requestId);
  });

  // Build monotonic message timestamps so messages without sentAtMs don't jump backward.
  const timedMessages: Array<{ id: string; atMs: number }> = [];
  let lastMs = 0;
  for (const msg of visibleMessages) {
    const raw = typeof msg.sentAtMs === "number" && Number.isFinite(msg.sentAtMs) && msg.sentAtMs > 0
      ? msg.sentAtMs
      : null;
    if (raw !== null) {
      lastMs = Math.max(lastMs, raw);
      timedMessages.push({ id: msg.id, atMs: lastMs });
    }
  }

  const itemsBeforeMessage = new Map<string, T[]>();
  const trailingItems: T[] = [];

  for (const item of ordered) {
    const reqMs = parseOpenEndedTimestampMs(item.createdAt);
    if (reqMs === null || timedMessages.length === 0) {
      trailingItems.push(item);
      continue;
    }
    const nextMsg = timedMessages.find((m) => m.atMs > reqMs);
    if (!nextMsg) {
      trailingItems.push(item);
      continue;
    }
    const bucket = itemsBeforeMessage.get(nextMsg.id) ?? [];
    bucket.push(item);
    itemsBeforeMessage.set(nextMsg.id, bucket);
  }

  return { itemsBeforeMessage, trailingItems };
}
