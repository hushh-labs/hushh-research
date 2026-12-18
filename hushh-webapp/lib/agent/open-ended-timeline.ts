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
  updatedAt?: string | null;
  timelineAt?: string | null;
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
  /**
   * Static compact scrollback receipts left at original `createdAt` when an active
   * request rolls forward to a newer timestamp (`timelineAt` / `updatedAt`).
   */
  rolledReceiptsBeforeMessage: ReadonlyMap<string, readonly T[]>;
};

export function parseOpenEndedTimestampMs(iso?: string | null): number | null {
  if (!iso || typeof iso !== "string") return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/** When an item belongs in the timeline: its latest movement, else its creation. */
export function resolveEffectiveTimelineMs(item: TimestampedOpenEndedItem): number | null {
  return (
    parseOpenEndedTimestampMs(item.timelineAt) ??
    parseOpenEndedTimestampMs(item.updatedAt) ??
    parseOpenEndedTimestampMs(item.createdAt)
  );
}

export function bucketOpenEndedTimelineItems<T extends TimestampedOpenEndedItem>(
  items: readonly T[],
  visibleMessages: readonly TimestampedChatMessage[],
): OpenEndedTimelineBuckets<T> {
  if (items.length === 0) {
    return {
      itemsBeforeMessage: new Map(),
      trailingItems: [],
      rolledReceiptsBeforeMessage: new Map(),
    };
  }

  const ordered = [...items].sort((a, b) => {
    const am = resolveEffectiveTimelineMs(a) ?? Number.MAX_SAFE_INTEGER;
    const bm = resolveEffectiveTimelineMs(b) ?? Number.MAX_SAFE_INTEGER;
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
  const rolledReceiptsBeforeMessage = new Map<string, T[]>();

  for (const item of ordered) {
    const effectiveMs = resolveEffectiveTimelineMs(item);
    const createdMs = parseOpenEndedTimestampMs(item.createdAt);
    if (effectiveMs === null || timedMessages.length === 0) {
      trailingItems.push(item);
      continue;
    }
    const nextMsg = timedMessages.find((m) => m.atMs > effectiveMs);
    if (createdMs !== null && effectiveMs > createdMs) {
      const createdSlotMsg = timedMessages.find((m) => m.atMs > createdMs);
      if (createdSlotMsg && createdSlotMsg.id !== nextMsg?.id) {
        const receiptBucket = rolledReceiptsBeforeMessage.get(createdSlotMsg.id) ?? [];
        receiptBucket.push(item);
        rolledReceiptsBeforeMessage.set(createdSlotMsg.id, receiptBucket);
      }
    }
    if (!nextMsg) {
      trailingItems.push(item);
      continue;
    }
    const bucket = itemsBeforeMessage.get(nextMsg.id) ?? [];
    bucket.push(item);
    itemsBeforeMessage.set(nextMsg.id, bucket);
  }

  return { itemsBeforeMessage, trailingItems, rolledReceiptsBeforeMessage };
}
