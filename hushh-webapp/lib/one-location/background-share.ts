import type {
  BackgroundShareGrant,
  BackgroundShareSession,
} from "@/lib/capacitor";
import {
  resolvePublishPrecision,
  type LocationPublishPrecision,
} from "@/lib/location/coarsen";
import type {
  OneLocationGrant,
  OneLocationRecipient,
} from "@/lib/one-location/types";
import {
  isFixedLocationGrant,
  isSmsTriggeredGrant,
} from "@/lib/one-location/notifications";

export type BackgroundPublicationContext =
  | "private_background"
  | "private_foreground"
  | "foreground_map_visible";

function normalizeGrantPrecision(
  value: unknown,
): LocationPublishPrecision | null {
  return value === "precise" || value === "approximate" || value === "city"
    ? value
    : null;
}

/**
 * Build the native background-share session from the owner's active grants and
 * known recipients. Mirrors the foreground publish path: for each active grant
 * we resolve the recipient by (userId, keyId) and include it only when both the
 * recipient keyId and public key are present — the exact precondition
 * `publishEnvelope` enforces before encrypting. The result is handed to the
 * native plugin, which reproduces the ECIES envelope (including coarsening and
 * publicationContext) offline.
 */
export function buildBackgroundShareSession(params: {
  activeGrants: OneLocationGrant[];
  recipients: OneLocationRecipient[];
  vaultOwnerToken: string;
  backendBaseUrl: string;
  minMoveMeters: number;
  minIntervalMs: number;
  precision?: LocationPublishPrecision;
  publicationContext?: BackgroundPublicationContext;
}): BackgroundShareSession {
  const grants: BackgroundShareGrant[] = [];
  for (const grant of params.activeGrants) {
    if (grant.status !== "active" || isFixedLocationGrant(grant)) continue;
    const expiresAtMs = grant.expiresAt ? Date.parse(grant.expiresAt) : undefined;
    if (expiresAtMs !== undefined && (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())) continue;
    const recipient = params.recipients.find(
      (candidate) =>
        candidate.userId === grant.recipientUserId &&
        candidate.keyId === grant.recipientKeyId,
    );
    if (!recipient?.keyId || !recipient.publicKeyJwk) continue;
    const overridePrecision = normalizeGrantPrecision(grant.precision);
    const hasExplicitPrecision =
      params.precision !== undefined || overridePrecision !== null;
    const resolvedPrecision = hasExplicitPrecision
      ? resolvePublishPrecision({
          preference: params.precision ?? "precise",
          override: overridePrecision,
          sos: isSmsTriggeredGrant(grant),
        })
      : undefined;
    grants.push({
      grantId: grant.id,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      recipientKeyId: recipient.keyId,
      recipientPublicKeyJwk: recipient.publicKeyJwk,
      ...(resolvedPrecision !== undefined ? { precision: resolvedPrecision } : {}),
      ...(params.publicationContext !== undefined
        ? { publicationContext: params.publicationContext }
        : {}),
    });
  }
  return {
    vaultOwnerToken: params.vaultOwnerToken,
    backendBaseUrl: params.backendBaseUrl,
    minMoveMeters: params.minMoveMeters,
    minIntervalMs: params.minIntervalMs,
    ...(params.precision !== undefined ? { precision: params.precision } : {}),
    ...(params.publicationContext !== undefined
      ? { publicationContext: params.publicationContext }
      : {}),
    grants,
  };
}
