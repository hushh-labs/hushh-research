import { isSmsTriggeredGrant } from "./notifications";
import { OneLocationService } from "./service";
import { mergeSosGrantIds } from "./sos-incident";

/** Synchronous exclusion while an SOS starts/stops, before React paints busy.
 * Owner changes invalidate the old lease; late cleanup cannot release a new one. */
export class OwnerOperationGate {
  private owner: string | null = null;
  private lease: symbol | null = null;
  begin(owner: string): symbol | null {
    if (this.owner !== owner) {
      this.owner = owner;
      this.lease = null;
    }
    if (this.lease) return null;
    return (this.lease = Symbol("sos-operation"));
  }
  finish(owner: string, lease: symbol): boolean {
    if (this.owner !== owner || this.lease !== lease) return false;
    this.lease = null;
    return true;
  }
}

/** Stop only this incident's shares. A failed/lost response remains unresolved;
 * it never removes the incident or claims that a live grant was revoked. */
export async function stopSosShares(input: {
  grantIds: readonly string[];
  signal?: AbortSignal;
  revoke(id: string): Promise<{ id: string; status: string }>;
}) {
  const revoked: string[] = [];
  const unresolved: string[] = [];
  for (const id of new Set(input.grantIds)) {
    if (input.signal?.aborted) {
      unresolved.push(id);
      continue;
    }
    try {
      const grant = await input.revoke(id);
      if (grant.id === id && ["revoked", "expired"].includes(grant.status))
        revoked.push(id);
      else unresolved.push(id);
    } catch {
      unresolved.push(id);
    }
  }
  return { revoked, unresolved };
}

/** Stop every active SOS share, or only `requestedIds` when `scoped`. An id the
 * server does not name is checked against a fresh state read; if that read
 * fails it stays unresolved, so an unverified stop is never claimed. */
export async function stopSosOnServer(
  vaultOwnerToken: string,
  requestedIds: readonly string[],
  scoped = false,
) {
  const stopped = await (scoped
    ? OneLocationService.stopEmergencySos(vaultOwnerToken, { grantIds: requestedIds })
    : OneLocationService.stopEmergencySos(vaultOwnerToken));
  const named = stopped?.revokedGrantIds;
  const revoked = mergeSosGrantIds(null, Array.isArray(named) ? named : []);
  const unmatched = requestedIds.filter((id) => !revoked.includes(id));
  const refreshed = unmatched.length
    ? await OneLocationService.getState(vaultOwnerToken).catch(() => null)
    : null;
  const active = refreshed?.ownerGrants
    .filter((grant) => grant.status === "active" && isSmsTriggeredGrant(grant))
    .map((grant) => grant.id);
  const unresolved = unmatched.filter((id) => !active || active.includes(id));
  const ended = mergeSosGrantIds(null, [...revoked, ...requestedIds])
    .filter((id) => !unresolved.includes(id));
  return { revoked, ended, unresolved, refreshed };
}

// Compatibility name for the SOS owner.
export { OwnerOperationGate as SosOperationGate };
