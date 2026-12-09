// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Read-only derived timeline projection for People Messaging share & request
 * events rendered chronologically inside Main `One` Chat (#10600 Phase 1).
 *
 * Architectural invariants:
 * - Zero passive MicroVM wake-ups: strictly reads existing hub ledgers.
 * - Zero duplicated authorization state: reflects live ledger status directly
 *   so revocations and cancellations appear immediately everywhere.
 * - Zero ordinary human DM plaintext: carries only authoritative resource IDs,
 *   peer labels, lifecycle status, and scope/purpose metadata.
 */

import { ROUTES } from "@/lib/navigation/routes";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";
import type { OneLocationGrant } from "@/lib/one-location/types";

export type PeopleShareTimelineKind = "info_request" | "location_share";
export type PeopleShareTimelineDirection = "outgoing" | "incoming";

export type PeopleShareTimelineStatus =
  | "pending"
  | "active"
  | "granted"
  | "declined"
  | "revoked"
  | "cancelled"
  | "expired";

export type PeopleShareTimelineItem = {
  /** Deterministic key for React rendering & deduplication. */
  id: string;
  kind: PeopleShareTimelineKind;
  direction: PeopleShareTimelineDirection;
  resourceId: string;
  peerName: string;
  peerPersonRef: string | null;
  title: string;
  summary: string | null;
  status: PeopleShareTimelineStatus;
  createdAt: string | null;
  /** Direct link back to the authoritative People or domain surface. */
  primaryHref: string;
  peopleHref: string;
};

export type TimestampedChatRow = {
  id: string;
  sentAtMs?: number | null;
};

export type PeopleShareTimelineBuckets<T extends PeopleShareTimelineItem> = {
  itemsBeforeMessage: ReadonlyMap<string, readonly T[]>;
  trailingItems: readonly T[];
};

export function parseTimelineTimestampMs(value?: string | number | null): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber > 1e12 ? asNumber : asNumber * 1000;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toIsoTimestamp(value?: string | number | null): string | null {
  const ms = parseTimelineTimestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function normalizeConsentStatus(raw: string | null | undefined, active?: boolean, granted?: boolean): PeopleShareTimelineStatus {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "revoked") return "revoked";
  if (value === "cancelled" || value === "canceled") return "cancelled";
  if (value === "denied" || value === "declined" || value === "rejected") return "declined";
  if (value === "expired") return "expired";
  if (value === "approved" || value === "granted" || value === "active" || granted || active) {
    return "granted";
  }
  return "pending";
}

function normalizeLocationStatus(raw: string | null | undefined, expiresAt?: string | null): PeopleShareTimelineStatus {
  const value = String(raw || "").trim().toLowerCase();
  if (value === "revoked" || value === "stopped") return "revoked";
  if (value === "expired") return "expired";
  if (expiresAt) {
    const expMs = parseTimelineTimestampMs(expiresAt);
    if (expMs !== null && expMs <= Date.now()) return "expired";
  }
  return value === "active" ? "active" : "revoked";
}

function cleanLabel(value: string | null | undefined, fallback: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Project authoritative person-to-person Consent Center entries into Main Chat
 * timeline items without duplicating state or waking personal agents.
 */
export function projectConsentEntriesToPeopleTimeline(
  entries: readonly ConsentCenterEntry[],
  direction: PeopleShareTimelineDirection,
  options?: { limit?: number },
): PeopleShareTimelineItem[] {
  const limit = options?.limit ?? 15;
  const byKey = new Map<string, PeopleShareTimelineItem>();

  for (const entry of entries) {
    if (!entry || entry.counterpart_type !== "person") continue;
    // Skip answer_request rows because `openEndedTimeline` already owns them.
    if (String(entry.request_id || entry.id || "").startsWith("answer_request:")) continue;
    const resourceId = (entry.bundle_id || entry.request_id || entry.id || "").trim();
    if (!resourceId) continue;

    const peerName = cleanLabel(entry.counterpart_label, "A connection");
    const status = normalizeConsentStatus(entry.status, entry.active, entry.granted);
    const scopeSummary =
      cleanLabel(entry.bundle_label, "") ||
      cleanLabel(entry.scope_description, "") ||
      cleanLabel(entry.reason, "") ||
      null;
    const createdAt = toIsoTimestamp(entry.issued_at);
    const key = `people-share:info_request:${direction}:${resourceId}`;

    const existing = byKey.get(key);
    const nextItem: PeopleShareTimelineItem = {
      id: key,
      kind: "info_request",
      direction,
      resourceId,
      peerName,
      peerPersonRef: null,
      title:
        direction === "outgoing"
          ? `Information request to ${peerName}`
          : `Information request from ${peerName}`,
      summary: scopeSummary,
      status,
      createdAt,
      primaryHref:
        direction === "incoming" && status === "pending"
          ? `${ROUTES.CONSENTS}?tab=requests`
          : `${ROUTES.CONSENTS}?tab=history`,
      peopleHref: ROUTES.ONE_MESSAGES,
    };

    if (!existing) {
      byKey.set(key, nextItem);
    } else {
      // Preserve revoked/cancelled/declined precedence when multiple bundle items exist.
      const rank = (s: PeopleShareTimelineStatus) =>
        s === "pending" ? 3 : s === "granted" ? 2 : 1;
      if (rank(nextItem.status) > rank(existing.status)) {
        byKey.set(key, nextItem);
      }
    }
  }

  return Array.from(byKey.values())
    .sort((a, b) => {
      const am = parseTimelineTimestampMs(a.createdAt) ?? 0;
      const bm = parseTimelineTimestampMs(b.createdAt) ?? 0;
      return bm - am;
    })
    .slice(0, limit);
}

/**
 * Project authoritative One Location grants (outgoing & incoming) into Main
 * Chat timeline items so active shares and revocations appear cleanly in log.
 */
export function projectLocationGrantsToPeopleTimeline(
  grants: readonly OneLocationGrant[],
  direction: PeopleShareTimelineDirection,
  options?: { limit?: number },
): PeopleShareTimelineItem[] {
  const limit = options?.limit ?? 10;
  const items: PeopleShareTimelineItem[] = [];

  for (const grant of grants) {
    if (!grant || !grant.id) continue;
    const peerName = cleanLabel(
      direction === "outgoing" ? grant.recipientDisplayName : grant.ownerDisplayName,
      "A connection",
    );
    const status = normalizeLocationStatus(grant.status, grant.expiresAt);
    const durationSummary =
      grant.durationMode === "until_stopped"
        ? "Until stopped"
        : typeof grant.durationHours === "number" && grant.durationHours > 0
          ? `${grant.durationHours} ${grant.durationHours === 1 ? "hour" : "hours"}`
          : null;

    items.push({
      id: `people-share:location_share:${direction}:${grant.id}`,
      kind: "location_share",
      direction,
      resourceId: grant.id,
      peerName,
      peerPersonRef: null,
      title:
        direction === "outgoing"
          ? `Shared location with ${peerName}`
          : `${peerName} shared live location`,
      summary: durationSummary,
      status,
      createdAt: toIsoTimestamp(grant.createdAt ?? grant.updatedAt),
      primaryHref: ROUTES.ONE_LOCATION,
      peopleHref: ROUTES.ONE_MESSAGES,
    });
  }

  return items
    .sort((a, b) => {
      const am = parseTimelineTimestampMs(a.createdAt) ?? 0;
      const bm = parseTimelineTimestampMs(b.createdAt) ?? 0;
      return bm - am;
    })
    .slice(0, limit);
}

/**
 * Chronologically bucket People share & request items beside their creation
 * timestamps in the Main `One` Chat transcript.
 */
export function bucketPeopleShareTimelineItems<T extends PeopleShareTimelineItem>(
  items: readonly T[],
  visibleMessages: readonly TimestampedChatRow[],
): PeopleShareTimelineBuckets<T> {
  if (items.length === 0) {
    return { itemsBeforeMessage: new Map(), trailingItems: [] };
  }

  const ordered = [...items].sort((a, b) => {
    const am = parseTimelineTimestampMs(a.createdAt) ?? Number.MAX_SAFE_INTEGER;
    const bm = parseTimelineTimestampMs(b.createdAt) ?? Number.MAX_SAFE_INTEGER;
    if (am !== bm) return am - bm;
    return a.id.localeCompare(b.id);
  });

  const timedMessages: Array<{ id: string; atMs: number }> = [];
  let lastMs = 0;
  for (const msg of visibleMessages) {
    const raw =
      typeof msg.sentAtMs === "number" && Number.isFinite(msg.sentAtMs) && msg.sentAtMs > 0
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
    const itemMs = parseTimelineTimestampMs(item.createdAt);
    if (itemMs === null || timedMessages.length === 0) {
      trailingItems.push(item);
      continue;
    }
    const nextMsg = timedMessages.find((m) => m.atMs > itemMs);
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
