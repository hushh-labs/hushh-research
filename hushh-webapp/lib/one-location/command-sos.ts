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
