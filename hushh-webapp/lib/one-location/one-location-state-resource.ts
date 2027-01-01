import type {
  OneLocationAutoApprovePreference,
  OneLocationAccessRequest,
  OneLocationGrant,
  OneLocationReplacedGrant,
  OneLocationState,
} from "@/lib/one-location/types";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import {
  CACHE_KEYS,
  CACHE_TTL,
  CacheService,
  type CacheSnapshot,
} from "@/lib/services/cache-service";

const inFlightByUser = new Map<
  string,
  { revision: number; authGeneration: number | null; vaultEpoch: number; request: Promise<OneLocationState> }
>();
const revisionByUser = new Map<string, number>();
const presentationByUser = new Map<string, OneLocationState>();

function revisionFor(userId: string): number {
  return revisionByUser.get(userId) ?? 0;
}

/**
 * A memory-only presentation snapshot for the Location workspace.
 *
 * This is deliberately not a durable cache: it never holds a vault owner
 * token, decrypted points, device coordinates, or other local secrets. It
 * gives a same-session route re-entry a usable server-state snapshot while the
 * workspace refreshes its authorization-sensitive state in the background.
 */
export const OneLocationStateResource = {
  currentRevision(userId: string): number {
    return revisionFor(userId);
  },

  key(userId: string): string {
    return CACHE_KEYS.ONE_LOCATION_STATE(userId);
  },

  peek(userId: string): CacheSnapshot<OneLocationState> | null {
    return CacheService.getInstance().peek<OneLocationState>(this.key(userId));
  },

  /**
   * Last state that was safe to present during this unlocked app session.
   *
   * `invalidate()` is a freshness fence, not a request to blank the screen.
   * Keeping this small second pointer lets a mutation reject an older request
   * while the Location viewport continues to render the last confirmed state.
   * Nothing is serialized: auth sign-out and vault-boundary changes call
   * `discard()` and remove it synchronously.
   */
  readPresentation(userId: string): OneLocationState | null {
    const cached = this.peek(userId)?.data;
    if (cached) {
      presentationByUser.set(userId, cached);
      return cached;
    }
    return presentationByUser.get(userId) ?? null;
  },

  write(userId: string, state: OneLocationState): void {
    presentationByUser.set(userId, state);
    CacheService.getInstance().set(this.key(userId), state, CACHE_TTL.SHORT);
  },

  /**
   * Commit the authoritative auto-approve PATCH result before any background
   * reconciliation. Invalidating first rejects a state request that began
   * before this privacy-sensitive preference changed.
   */
  mergeAutoApprovePreference(
    userId: string,
    preference: OneLocationAutoApprovePreference,
    fallbackState?: OneLocationState,
  ): boolean {
    const current = this.readPresentation(userId) ?? fallbackState;
    if (!current) return false;
    this.invalidate(userId);
    this.write(userId, {
      ...current,
      autoApprovePreference: preference,
    });
    return true;
  },

  replaceSmsContactUserIds(userId: string, userIds: string[]): boolean {
    const current = this.readPresentation(userId);
    if (!current) return false;

    const smsContactUserIds = Array.from(
      new Set(
        userIds.map((value) => String(value || "").trim()).filter(Boolean),
      ),
    );
    // Invalidate first so a slower pre-mutation state request cannot overwrite
    // the authoritative membership returned by the Add/Remove API.
    this.invalidate(userId);
    this.write(userId, {
      ...current,
      smsContactUserIds,
    });
    return true;
  },

  /**
   * Publish an authoritative grant mutation without discarding identity fields
   * added by the state projection.
   *
   * Duration endpoints can return only the mutable grant columns at runtime.
   * Invalidating before the write also fences off a state load that began
   * before the mutation, so it cannot later restore the old duration.
   */
  mergeOwnerGrant(
    userId: string,
    grant: Pick<OneLocationGrant, "id"> & Partial<OneLocationGrant>,
    fallbackState?: OneLocationState,
  ): boolean {
    const current = this.readPresentation(userId) ?? fallbackState;
    if (!current) return false;

    let matched = false;
    const ownerGrants = current.ownerGrants.map((row) => {
      if (row.id !== grant.id) return row;
      matched = true;
      return {
        ...row,
        ...grant,
        // Duration PATCHes return the grant table row, not the identity joins
        // used by list_state. `_grant_payload` therefore includes these keys
        // as null. Null is "not projected by this response" here, not an
        // instruction to erase the name/photo already on screen.
        ownerDisplayName: grant.ownerDisplayName ?? row.ownerDisplayName,
        ownerPhotoUrl: grant.ownerPhotoUrl ?? row.ownerPhotoUrl,
        ownerMaskedPhone: grant.ownerMaskedPhone ?? row.ownerMaskedPhone,
        recipientDisplayName:
          grant.recipientDisplayName ?? row.recipientDisplayName,
        recipientPhotoUrl: grant.recipientPhotoUrl ?? row.recipientPhotoUrl,
        recipientMaskedPhone:
          grant.recipientMaskedPhone ?? row.recipientMaskedPhone,
      };
    });
    if (!matched) return false;

    this.invalidate(userId);
    this.write(userId, { ...current, ownerGrants });
    return true;
  },

  /** Mark confirmed revoked public links immediately so Now/Links stay in sync with Stop all. */
  mergeRevokedPublicInvites(
    userId: string,
    inviteIds: readonly string[],
    fallbackState?: OneLocationState,
  ): boolean {
    const revokedSet = new Set(
      inviteIds.map((id) => String(id || "").trim()).filter(Boolean),
    );
    if (!revokedSet.size) return false;
    const current = this.readPresentation(userId) ?? fallbackState;
    if (!current || !Array.isArray(current.publicInvites)) return false;

    let matched = false;
    const publicInvites = current.publicInvites.map((invite) => {
      if (!revokedSet.has(invite.id)) return invite;
      matched = true;
      return { ...invite, status: "revoked" as const };
    });
    if (!matched) return false;

    this.invalidate(userId);
    this.write(userId, { ...current, publicInvites });
    return true;
  },

  /** Apply one server-confirmed replacement atomically, without guessing by peer. */
  applyCreatedOwnerGrant(
    userId: string,
    grant: OneLocationGrant,
    replacedGrants: OneLocationReplacedGrant[],
    fallbackState?: OneLocationState,
    expectedRevision?: number,
  ): boolean {
    if (expectedRevision !== undefined && expectedRevision !== revisionFor(userId)) return false;
    const current = this.readPresentation(userId) ?? fallbackState;
    if (!current || grant.ownerUserId !== userId) return false;
    // A missing predecessor may itself have replaced a card still in this
    // snapshot. Reconcile that gap instead of publishing two Active cards.
    if (replacedGrants.some(row => !current.ownerGrants.some(known => known.id === row.id))) return false;
    if (replacedGrants.some(row => row.id === grant.id || row.status !== "revoked" ||
      !row.id || !Number.isFinite(Date.parse(row.revokedAt)) || !Number.isFinite(Date.parse(row.updatedAt)))) return false;
    const replacements = new Map(replacedGrants.map((row) => [row.id, row]));
    const existing = current.ownerGrants.find((row) => row.id === grant.id);
    const keepExisting = existing && (existing.status !== "active" || (
      existing.updatedAt && (!grant.updatedAt || Date.parse(existing.updatedAt) > Date.parse(grant.updatedAt))
    ));
    const confirmed = keepExisting ? existing : existing ? {
      ...existing, ...grant,
      ownerDisplayName: grant.ownerDisplayName ?? existing.ownerDisplayName,
      ownerPhotoUrl: grant.ownerPhotoUrl ?? existing.ownerPhotoUrl,
      ownerMaskedPhone: grant.ownerMaskedPhone ?? existing.ownerMaskedPhone,
      recipientDisplayName: grant.recipientDisplayName ?? existing.recipientDisplayName,
      recipientPhotoUrl: grant.recipientPhotoUrl ?? existing.recipientPhotoUrl,
      recipientMaskedPhone: grant.recipientMaskedPhone ?? existing.recipientMaskedPhone,
    } : grant;
    const ownerGrants = current.ownerGrants.map((row) => {
      if (row.id === grant.id) return confirmed;
      const replaced = replacements.get(row.id);
      // The receipt only narrows already-known grants belonging to this owner.
      // Unknown IDs never become invented history rows.
      return replaced && row.ownerUserId === userId ? { ...row, ...replaced } : row;
    });
    if (!existing) ownerGrants.unshift(confirmed);
    this.invalidate(userId);
    this.write(userId, { ...current, ownerGrants });
    return true;
  },

  /** Either party may stop; patch only that actor's already-known exact grant. */
  mergeStoppedGrant(userId: string, grant: OneLocationGrant): boolean {
    const current = this.readPresentation(userId);
    if (!current || grant.status !== "revoked") return false;
    let matched = false;
    const patch = (row: OneLocationGrant) => {
      if (row.id !== grant.id || row.ownerUserId !== grant.ownerUserId ||
        row.recipientUserId !== grant.recipientUserId) return row;
      matched = true;
      return { ...row, ...grant,
        ownerDisplayName: grant.ownerDisplayName ?? row.ownerDisplayName,
        ownerPhotoUrl: grant.ownerPhotoUrl ?? row.ownerPhotoUrl,
        ownerMaskedPhone: grant.ownerMaskedPhone ?? row.ownerMaskedPhone,
        recipientDisplayName: grant.recipientDisplayName ?? row.recipientDisplayName,
        recipientPhotoUrl: grant.recipientPhotoUrl ?? row.recipientPhotoUrl,
        recipientMaskedPhone: grant.recipientMaskedPhone ?? row.recipientMaskedPhone,
      };
    };
    const ownerGrants = current.ownerGrants.map(row => row.ownerUserId === userId ? patch(row) : row);
    const receivedGrants = current.receivedGrants.map(row => row.recipientUserId === userId ? patch(row) : row);
    if (!matched) return false;
    this.invalidate(userId);
    this.write(userId, { ...current, ownerGrants, receivedGrants });
    return true;
  },

  /**
   * Publish a request-status outcome (denied / withdrawn / approved) without
   * waiting for the next full state reload.
   *
   * The counterpart's device learns of a decision by push, and the handler
   * used to answer it by discarding the whole cached snapshot and re-running
   * `list_state`'s ~25 queries -- 10+ seconds to move one request from
   * "pending" to "denied". The FCM payload already carries the request id and
   * the outcome, so patch the matching row in place; the full reload behind
   * it still runs in the background and reconciles anything this cannot
   * express (e.g. the new grant an approval creates).
   */
  mergeRequestStatus(
    userId: string,
    request: Pick<OneLocationAccessRequest, "id"> &
      Partial<OneLocationAccessRequest>,
    fallbackState?: OneLocationState,
  ): boolean {
    const current = this.readPresentation(userId) ?? fallbackState;
    if (!current) return false;

    let matched = false;
    const requests = current.requests.map((row) => {
      if (row.id !== request.id) return row;
      matched = true;
      return { ...row, ...request };
    });
    if (!matched) return false;

    this.invalidate(userId);
    this.write(userId, { ...current, requests });
    return true;
  },

  /**
   * Publish a confirmed outgoing request before background reconciliation.
   * A later privacy/state mutation wins over an older in-flight response.
   */
  mergeCreatedRequest(
    userId: string,
    request: OneLocationAccessRequest,
    expectedRevision: number,
    expectedOwnerUserId: string,
  ): boolean {
    if (
      !request || typeof request.id !== "string" || !request.id.trim() ||
      request.requesterUserId !== userId || typeof request.ownerUserId !== "string" || !request.ownerUserId.trim() ||
      request.ownerUserId === userId || request.ownerUserId !== expectedOwnerUserId ||
      !["pending", "approved", "denied", "cancelled", "expired"].includes(request.status) ||
      revisionFor(userId) !== expectedRevision
    ) return false;
    const current = this.readPresentation(userId);
    if (!current || !Array.isArray(current.requests)) return false;
    const previous = current.requests.find((row) => row.id === request.id);
    // A delayed creation response must not resurrect an already resolved ask.
    if (previous && previous.status !== "pending" && request.status === "pending") return false;
    if (
      previous && typeof previous.requestRevision === "number" &&
      typeof request.requestRevision === "number" &&
      previous.requestRevision > request.requestRevision
    ) return false;
    const requests = previous
      ? current.requests.map((row) => row.id === request.id ? { ...row, ...request } : row)
      : [request, ...current.requests];
    this.invalidate(userId);
    this.write(userId, { ...current, requests });
    return true;
  },

  load(
    userId: string,
    loader: () => Promise<OneLocationState>,
  ): Promise<OneLocationState> {
    const revision = revisionFor(userId);
    const authGeneration = getAuthSessionGeneration();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const existing = inFlightByUser.get(userId);
    if (existing?.revision === revision && existing.authGeneration === authGeneration && existing.vaultEpoch === vaultEpoch) return existing.request;

    const request = loader()
      .then((state) => {
        if (revisionFor(userId) === revision && getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch)) this.write(userId, state);
        return state;
      })
      .finally(() => {
        if (inFlightByUser.get(userId)?.request === request) {
          inFlightByUser.delete(userId);
        }
      });
    inFlightByUser.set(userId, { revision, authGeneration, vaultEpoch, request });
    return request;
  },

  invalidate(userId: string): void {
    revisionByUser.set(userId, revisionFor(userId) + 1);
    inFlightByUser.delete(userId);
    CacheService.getInstance().invalidate(this.key(userId));
  },

  /**
   * Cross a privacy boundary: cancel stale writes and remove presentation data.
   * Ordinary mutations use `invalidate()` so stale-while-revalidate remains
   * visible; vault lock/sign-out use this stronger operation.
   */
  discard(userId: string): void {
    revisionByUser.set(userId, revisionFor(userId) + 1);
    inFlightByUser.delete(userId);
    presentationByUser.delete(userId);
    CacheService.getInstance().invalidate(this.key(userId));
  },

  discardAll(): void {
    const users = new Set([
      ...revisionByUser.keys(),
      ...inFlightByUser.keys(),
      ...presentationByUser.keys(),
    ]);
    for (const userId of users) {
      revisionByUser.set(userId, revisionFor(userId) + 1);
    }
    inFlightByUser.clear();
    presentationByUser.clear();
    const cache = CacheService.getInstance();
    for (const userId of users) cache.invalidate(this.key(userId));
  },
};
