// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0

import type { SharedFilesAccess } from "@/lib/files/shared/store";
import { CURRENT_READABLE_PROJECTION_VERSION } from "@/lib/personal-knowledge-model/upgrade-contracts";
import { SecureResourceCacheService } from "@/lib/services/secure-resource-cache-service";

/** Raise this when placement rules change, so every claim is considered again. */
const PLACEMENT_VERSION = 1;
export const UNPLACED_WIKI_CLAIMS_VERSION = `${PLACEMENT_VERSION}:${CURRENT_READABLE_PROJECTION_VERSION}`;
export const UNPLACED_WIKI_CLAIMS_KEY = "wiki_unplaced_claims";
/** The service can improve without an app release, so no refusal is permanent. */
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;

type Stored = { version: string; claims: Record<string, number> };

/**
 * Wiki facts that preparation already declined to place, so an unlock does not
 * pay to ask again. Sealed with the vault key on this device, and holds claim ids
 * (a hash of the fact), never the text: a changed fact has a new id. Best effort:
 * without it, facts are only prepared again.
 */
export async function loadUnplacedWikiClaims(
  access: SharedFilesAccess, current: { has(claimId: string): boolean },
) {
  const { owner: userId, vaultKey } = access;
  const stored = await SecureResourceCacheService.read<Stored>({
    userId, vaultKey, resourceKey: UNPLACED_WIKI_CLAIMS_KEY,
  });
  const known = Object.entries(stored?.claims ?? {});
  const now = Date.now();
  const claims = new Map(known.filter(([id, at]) => stored?.version === UNPLACED_WIKI_CLAIMS_VERSION &&
    current.has(id) && at <= now && now - at < REMEMBER_MS));
  const save = () => SecureResourceCacheService.write<Stored>({
    userId, vaultKey, resourceKey: UNPLACED_WIKI_CLAIMS_KEY, ttlMs: REMEMBER_MS,
    value: { version: UNPLACED_WIKI_CLAIMS_VERSION, claims: Object.fromEntries(claims) },
  });
  access.check();
  // Forgetting a fact also drops its id.
  if (claims.size !== known.length) await save();
  return {
    has: (claimId: string) => claims.has(claimId),
    async remember(claimIds: readonly string[]) {
      if (!claimIds.length) return;
      for (const id of claimIds) claims.set(id, Date.now());
      await save();
    },
  };
}
