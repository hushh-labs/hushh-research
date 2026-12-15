"use client";

/**
 * Store same-owner SOS grant IDs across overlapping alerts. Remove only
 * confirmed stops. Never persist coordinates.
 *
 * This record is not how to tell an SOS grant from an ordinary one: every
 * grant payload carries `shareKind`, and `isSmsTriggeredGrant` is the single
 * client reader of it. Client and server must agree on that answer for the
 * two-lane replacement rule. This record only holds which grants one send made.
 *
 * Owner scoping ensures a shared device never displays one signed-in user's
 * alert to another user. Replayed sends preserve the earliest startedAt while
 * newly added grants advance it so older server state snapshots cannot prune
 * recently armed grants via reconcileSosIncident.
 */
export type SosIncident = {
  grantIds: string[];
  startedAt: string;
  /** The signed-in user this record belongs to; absent on a legacy record. */
  ownerUserId?: string;
};

const STORAGE_KEY = "one_location_sos_incident_v1";

function readStoredIncident(): SosIncident | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SosIncident> | null;
    if (
      !parsed ||
      !Array.isArray(parsed.grantIds) ||
      typeof parsed.startedAt !== "string"
    ) {
      return null;
    }
    const owner =
      typeof parsed.ownerUserId === "string" && parsed.ownerUserId.trim()
        ? parsed.ownerUserId.trim()
        : null;
    return {
      grantIds: parsed.grantIds.map((id) => String(id)),
      startedAt: parsed.startedAt,
      ...(owner ? { ownerUserId: owner } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The stored incident for `ownerUserId`, or null.
 *
 * - With an owner: only a record written for that same owner is returned. A
 *   record for another owner, or a legacy record with no owner, is a mismatch.
 * - Without an owner (legacy read): only a legacy record with no owner is
 *   returned; an owner-scoped record is never handed to a caller that has not
 *   said who it is.
 */
export function loadSosIncident(
  ownerUserId?: string | null,
): SosIncident | null {
  const stored = readStoredIncident();
  if (!stored) return null;
  const requested = String(ownerUserId ?? "").trim() || null;
  if (requested) {
    return stored.ownerUserId === requested ? stored : null;
  }
  return stored.ownerUserId ? null : stored;
}

function normalizeIncident(incident: SosIncident): SosIncident {
  const owner = String(incident.ownerUserId ?? "").trim();
  return {
    grantIds: mergeSosGrantIds(null, incident.grantIds),
    startedAt: incident.startedAt,
    ...(owner ? { ownerUserId: owner } : {}),
  };
}

function sameOwner(a: SosIncident, b: SosIncident): boolean {
  return (a.ownerUserId ?? "") === (b.ownerUserId ?? "");
}

function laterIsoTimestamp(first: string, second: string): string {
  const firstMs = Date.parse(first);
  const secondMs = Date.parse(second);
  if (Number.isFinite(firstMs) && Number.isFinite(secondMs)) {
    return secondMs >= firstMs ? second : first;
  }
  return Number.isFinite(secondMs) ? second : first;
}

/** Overwrite the stored incident when narrowing after a partial stop or reconciliation. */
export function replaceSosIncident(incident: SosIncident): SosIncident {
  const record = normalizeIncident(incident);
  if (typeof window === "undefined") return record;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    /* storage unavailable — banner degrades to session-only, sharing still works */
  }
  return record;
}

/** Merge same-owner grant ids into any active incident so overlapping alerts keep earlier grants. */
export function saveSosIncident(incident: SosIncident): SosIncident {
  const incoming = normalizeIncident(incident);
  const existing = readStoredIncident();
  if (!existing || !sameOwner(existing, incoming)) {
    return replaceSosIncident(incoming);
  }
  const existingIds = new Set(mergeSosGrantIds(null, existing.grantIds));
  const mergedGrantIds = mergeSosGrantIds(existing, incoming.grantIds);
  const addedGrant = mergedGrantIds.some((id) => !existingIds.has(id));
  const merged: SosIncident = {
    grantIds: mergedGrantIds,
    // Keep startedAt on replay; advance on new grants so older snapshots cannot prune them.
    startedAt: addedGrant
      ? laterIsoTimestamp(existing.startedAt, incoming.startedAt)
      : existing.startedAt,
    ...(incoming.ownerUserId ? { ownerUserId: incoming.ownerUserId } : {}),
  };
  return replaceSosIncident(merged);
}

/** Remove only the grant ids confirmed stopped; preserves newer and unresolved grants. */
export function removeSosIncidentGrants(
  ownerUserId: string | null | undefined,
  revokedGrantIds: readonly string[],
): SosIncident | null {
  const existing = loadSosIncident(ownerUserId);
  if (!existing) return null;
  const revoked = new Set(mergeSosGrantIds(null, revokedGrantIds));
  if (!revoked.size) return existing;
  const remaining = existing.grantIds.filter((id) => !revoked.has(id));
  if (!remaining.length) {
    clearSosIncident();
    return null;
  }
  if (remaining.length === existing.grantIds.length) return existing;
  return replaceSosIncident({ ...existing, grantIds: remaining });
}

export function clearSosIncident(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Whether a server-state snapshot loaded at `stateLoadedAt` (ms since epoch)
 * is recent enough to say which of the incident's grants still exist.
 *
 * - `undefined`: the caller has no freshness information; the snapshot is
 *   taken at face value (the historical behaviour).
 * - `null`: the snapshot is not a fresh load — a memory-only presentation that
 *   outlived an `invalidate()`, or a cache the caller knows to be stale. It
 *   cannot be trusted to list grants created since.
 * - a number: trusted only when it is not older than the incident. A snapshot
 *   read before the alert was armed (Location visited earlier, then armed by
 *   voice from Home) simply does not contain the new grants; pruning against
 *   it would erase the record the publisher bridge just wrote.
 */
export function isSosStateFreshEnough(
  incident: Pick<SosIncident, "startedAt">,
  stateLoadedAt: number | null | undefined,
): boolean {
  if (stateLoadedAt === undefined) return true;
  if (stateLoadedAt === null || !Number.isFinite(stateLoadedAt)) return false;
  const startedAt = Date.parse(incident.startedAt);
  if (!Number.isFinite(startedAt)) return true;
  return stateLoadedAt >= startedAt;
}

/**
 * Keep only grant ids still present in `activeGrantIds`. Returns null when the
 * incident is over (no tracked grants remain active) so callers can drop it.
 *
 * `stateLoadedAt` says when the snapshot behind `activeGrantIds` was loaded
 * (see `isSosStateFreshEnough`); a snapshot that is not fresh enough leaves
 * the incident untouched (same reference) rather than pruning against grants
 * it could not have seen.
 */
export function reconcileSosIncident(
  incident: SosIncident | null,
  activeGrantIds: string[],
  stateLoadedAt?: number | null,
): SosIncident | null {
  if (!incident) return null;
  if (!isSosStateFreshEnough(incident, stateLoadedAt)) return incident;
  const active = new Set(activeGrantIds);
  const grantIds = incident.grantIds.filter((id) => active.has(id));
  if (!grantIds.length) return null;
  if (grantIds.length === incident.grantIds.length) return incident; // unchanged → stable ref
  return { ...incident, grantIds };
}

/**
 * Every grant a stop must revoke: the ids this device recorded for the
 * incident plus every SOS grant the server still holds for the owner
 * (`isSmsTriggeredGrant`), whichever device or voice session created them.
 * Order is the incident's first, then the live grants; duplicates and blank
 * ids are dropped.
 */
export function mergeSosGrantIds(
  incident: Pick<SosIncident, "grantIds"> | null | undefined,
  activeSosGrantIds: readonly string[],
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [...(incident?.grantIds ?? []), ...activeSosGrantIds]) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/**
 * The confirmation after an SMS alert names who was alerted, so the person
 * knows who is coming without opening the panel. Names come from the
 * delivery outcomes; with none known it falls back to the plain sentence.
 */
export function sosAlertSentMessage(
  names: readonly string[],
  options: { lastKnown?: boolean } = {},
): string {
  const people = names.map((name) => name.trim()).filter(Boolean);
  const audience = people.length ? ` to ${new Intl.ListFormat("en").format(people)}` : "";
  const position = options.lastKnown ? " with your last known location" : "";
  return `SMS alert sent${audience}${position}.`;
}

/** Collect confirmed stopped grant IDs across voice and bridge SOS stop payloads. */
export function extractStoppedSosGrantIds(
  result: Record<string, unknown> | null | undefined,
): string[] {
  if (!result) return [];
  const toIds = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
      : [];
  const nestedIds = Array.isArray(result.stopped)
    ? result.stopped
        .map((row) =>
          row && typeof row === "object"
            ? String((row as { grant_id?: unknown }).grant_id ?? "").trim()
            : "",
        )
        .filter(Boolean)
    : [];
  return mergeSosGrantIds(null, [
    ...toIds(result.revoked_grant_ids),
    ...toIds(result.stopped_grant_ids),
    ...nestedIds,
  ]);
}

/**
 * Reconcile requested vs server-revoked SOS grant ids using a refreshed owner
 * state snapshot. If refreshedActiveSosIds is null (refresh failed), unmatched
 * ids remain unresolved so callers never claim an unverified stop succeeded.
 */
export function reconcileSosStopOutcome(input: {
  requestedIds: readonly string[];
  revokedIds: readonly string[];
  refreshedActiveSosIds: readonly string[] | null;
}): { confirmedEnded: string[]; unresolved: string[] } {
  const revoked = mergeSosGrantIds(null, input.revokedIds);
  const revokedSet = new Set(revoked);
  const requested = mergeSosGrantIds(null, input.requestedIds);
  const unmatched = requested.filter((id) => !revokedSet.has(id));
  if (!unmatched.length) {
    return { confirmedEnded: revoked, unresolved: [] };
  }
  if (input.refreshedActiveSosIds === null) {
    return { confirmedEnded: revoked, unresolved: unmatched };
  }
  const activeSet = new Set(input.refreshedActiveSosIds);
  const alreadyEnded = unmatched.filter((id) => !activeSet.has(id));
  const unresolved = unmatched.filter((id) => activeSet.has(id));
  return {
    confirmedEnded: mergeSosGrantIds(null, [...revoked, ...alreadyEnded]),
    unresolved,
  };
}
