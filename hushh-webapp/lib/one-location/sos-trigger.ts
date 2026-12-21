/**
 * Reusable, testable SOS-panic core that is shared between:
 *   - The manual SOS button (app/one/location/page.tsx → handleTriggerSos)
 *   - The upcoming chat-initiated SOS path
 *
 * No React imports — pure async logic that can be unit-tested with vitest/jsdom.
 */

import { OneLocationService } from "@/lib/one-location/service";
import { ApiError, apiErrorCode } from "@/lib/services/api-client";
import {
  saveSosIncident,
  type SosIncident,
} from "@/lib/one-location/sos-incident";
import { ONE_LOCATION_SHARE_NOTE_MAX_LENGTH } from "@/lib/one-location/message-limits";
import type {
  OneLocationEncryptedEnvelope,
  OneLocationGrant,
  OneLocationNetworkConnection,
  OneLocationRecipient,
  PlainLocationPoint,
} from "@/lib/one-location/types";

// ---------------------------------------------------------------------------
// 1. Typed error carrying any partial incident created before a failure
// ---------------------------------------------------------------------------

/**
 * Thrown by `runSosPanic` when the operation fails after at least one (or
 * zero) grants have been created. Callers should check `partialIncident`:
 * if non-null, at least one grant was created and should be surfaced in the
 * UI so the stop flow can revoke it.
 */
export class SosPanicError extends Error {
  partialIncident: SosIncident | null;
  /** Grant ids created during this send only, for fallback email targeting. */
  createdGrantIds: string[];
  delivery: SosDeliveryOutcome[];
  constructor(
    message: string,
    partialIncident: SosIncident | null,
    delivery: SosDeliveryOutcome[] = [],
    createdGrantIds: string[] = partialIncident?.grantIds ?? [],
  ) {
    super(message);
    this.name = "SosPanicError";
    this.partialIncident = partialIncident;
    this.createdGrantIds = [...createdGrantIds];
    this.delivery = delivery;
  }
}

// Match the existing private-share confirmation ceiling. Network timeouts and
// bounded retry counts do not bound wall time while a native WebView sleeps.
export const SOS_SEND_INTENT_MAX_AGE_MS = 10 * 60 * 1_000;
export const SOS_SEND_EXPIRED_MESSAGE = "Alert request expired. Send a new alert if you still need help.";
export type SosSendIntent = Readonly<{ isCurrent: () => boolean }>;

/** Capture at confirmation, before recipient/location preparation begins. */
export function createSosSendIntent(): SosSendIntent {
  const wallStartedAt = Date.now();
  const startedAt = performance.now();
  return {
    isCurrent: () => {
      const wallAge = Date.now() - wallStartedAt;
      const age = performance.now() - startedAt;
      return Number.isFinite(wallAge) && wallAge >= 0 && wallAge <= SOS_SEND_INTENT_MAX_AGE_MS &&
        Number.isFinite(age) && age >= 0 && age <= SOS_SEND_INTENT_MAX_AGE_MS;
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Share-readiness guard (type predicate)
// ---------------------------------------------------------------------------

/**
 * Narrowed recipient type with all three fields required to receive an
 * encrypted location envelope: the
 * canReceiveLocation flag, a keyId, and a JWK.
 */
export type SosShareReadyRecipient = OneLocationRecipient & {
  keyId: string;
  publicKeyJwk: JsonWebKey;
};

/**
 * Type predicate that narrows `OneLocationRecipient` to `SosShareReadyRecipient`.
 * Save My Soul delivers in One, not through a phone number. Its selected
 * Circle membership and active relationship are checked by the server; a
 * phone claim is unrelated to receiving the encrypted location.
 */
export function isSosShareReadyRecipient(
  r: OneLocationRecipient,
): r is SosShareReadyRecipient {
  return Boolean(
    r.canReceiveLocation && r.keyId && r.publicKeyJwk,
  );
}

/**
 * Explain why an SMS alert has no eligible recipient without leaking backend
 * policy wording into the screen or confusing receiving setup with identity.
 */
export function sosRecipientReadinessMessage(
  recipients: OneLocationRecipient[],
): string {
  if (!recipients.length) {
    return "Add at least one SMS contact before sending an alert.";
  }
  return "Couldn't reach your SMS Circle. Alert not sent. Try again.";
}

// ---------------------------------------------------------------------------
// 3. Connection-based recipient filter
// ---------------------------------------------------------------------------

/**
 * Filters `recipients` to only those who are active One Network connections
 * of `myUserId`.
 *
 * SOS alerts only real connections (the seeded trusted-contact network), never
 * the broader phone-verified directory that `recipients` also includes.
 *
 * @param recipients        Full ranked-recipient list from state.
 * @param networkConnections `state.networkConnections` — may be undefined until
 *                          the first load completes.
 * @param myUserId          The authenticated user's id; null when not yet loaded.
 */
export function selectSosConnectedRecipients(
  recipients: OneLocationRecipient[],
  networkConnections: OneLocationNetworkConnection[] | undefined,
  myUserId: string | null,
): OneLocationRecipient[] {
  const connectedIds = new Set<string>();
  for (const connection of networkConnections ?? []) {
    if (connection.status !== "active") continue;
    // Add BOTH sides so the set is correct regardless of whether myUserId is
    // known. Self is excluded below.
    for (const id of [connection.userAId, connection.userBId]) {
      if (id && id !== myUserId) connectedIds.add(id);
    }
  }
  return recipients.filter((r) => connectedIds.has(r.userId));
}

/**
 * Returns the subset of `recipients` that are ready to receive a shared
 * location — i.e. `canReceiveLocation` is true.
 *
 * All five One Location quick actions (SOS, check-in, drive-to, pick-me-up,
 * safe-arrival) use this single connection-scoped list. Recipients are already
 * scoped to the connections graph server-side.
 */
export function selectShareReadyRecipients(
  recipients: OneLocationRecipient[],
): OneLocationRecipient[] {
  return recipients.filter((r) => r.canReceiveLocation === true);
}

/**
 * Fail-closed Save My Soul selection. An empty or unavailable membership list
 * never falls back to every connected person.
 */
export function selectSmsRecipients(
  recipients: OneLocationRecipient[],
  smsContactUserIds: string[] | undefined,
): OneLocationRecipient[] {
  const selectedIds = new Set(smsContactUserIds ?? []);
  if (selectedIds.size === 0) return [];
  return recipients.filter((recipient) => selectedIds.has(recipient.userId));
}

// ---------------------------------------------------------------------------
// 4. Panic execution
// ---------------------------------------------------------------------------

export interface RunSosPanicParams {
  vaultOwnerToken: string;
  /**
   * The signed-in owner the incident record belongs to. When given, the
   * persisted incident is owner-scoped (see `loadSosIncident`); a caller that
   * cannot name the owner writes a legacy, unscoped record.
   */
  ownerUserId?: string | null;
  /** Only share-ready recipients — caller must pre-filter with isSosShareReadyRecipient. */
  recipients: SosShareReadyRecipient[];
  point: PlainLocationPoint;
  /** Optional short message shown in the recipient notification. */
  note?: string | null;
  isStale?: () => boolean;
  /** The original confirmation, including time spent preparing the roster/fix. */
  sendIntent?: SosSendIntent;
  /**
   * Optional envelope builder enabling the single-round-trip atomic
   * `POST /api/one/location/grants/with-envelope` fast path for fresh SOS fixes.
   * When omitted, or when sending a stale last-known fallback fix, `runSosPanic`
   * falls back cleanly to two-step `createGrant` + `publish`.
   */
  prepareEnvelope?: (
    recipient: SosShareReadyRecipient,
    point: PlainLocationPoint,
  ) => Promise<OneLocationEncryptedEnvelope>;
  /**
   * Caller-supplied publish function so the core stays decoupled from the
   * encrypt+store implementation (and is therefore easy to unit-test).
   */
  publish: (
    grant: OneLocationGrant,
    recipient: SosShareReadyRecipient,
    point: PlainLocationPoint,
  ) => Promise<boolean | null | void>;
}

/**
 * Per-recipient outcome for one alert.
 *
 * `alerted` is `true` when the backend queued a push for a device, `false` when the
 * recipient had no device to deliver to (notifications never enabled, or the
 * token was reaped after an uninstall), and `null` when the backend did not
 * report — which must never be shown as a failure.
 */
export type SosDeliveryOutcome = {
  userId: string;
  displayName: string;
  alerted: boolean | null;
  /** Grant creation or encrypted publication failed for this contact. */
  failed?: boolean;
};

/**
 * `SosIncident` plus per-recipient delivery, so a caller can say which contacts
 * were actually reached instead of a blanket "sent". Extends `SosIncident` so
 * existing callers that only persist/read incident fields are unaffected.
 */
export type SosPanicResult = SosIncident & {
  /** Grant ids created during this send only; use for email, not `grantIds`. */
  createdGrantIds: string[];
  delivery: SosDeliveryOutcome[];
};

/**
 * Creates one 8-hour SOS grant per recipient, publishes an encrypted location
 * envelope, persists the incident to localStorage, and returns it.
 *
 * Grant ids are pushed to the partial list BEFORE the corresponding publish
 * call so that a partial incident (publish failure mid-loop) still contains
 * every grant id that was created and can be revoked by handleStopSos.
 *
 * The incident is persisted the moment each grant exists (an idempotent
 * overwrite with the ids so far), so a crash, a reload or a lost tab between
 * one `createGrant` and the next never orphans a live 8-hour share; the final
 * write after the loop is the complete record. Every recipient is attempted.
 * On total failure (no grant created) nothing is persisted and a SosPanicError with
 * partialIncident === null is thrown.
 *
 * @throws {SosPanicError} Always on failure — carries the partial incident
 *   (if any grants were created) or null (if none were).
 */
export async function runSosPanic(
  params: RunSosPanicParams,
): Promise<SosPanicResult> {
  const { vaultOwnerToken, recipients, point, publish, note } = params;
  const sendIntent = params.sendIntent ?? createSosSendIntent();
  const isEffectCurrent = () => !params.isStale?.() && sendIntent.isCurrent();
  const assertSendIntent = () => {
    if (!sendIntent.isCurrent()) throw new Error(SOS_SEND_EXPIRED_MESSAGE);
  };
  const normalizedNote = note?.trim() || null;

  if (
    normalizedNote &&
    normalizedNote.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH
  ) {
    throw new SosPanicError("Message is too long", null);
  }

  if (!recipients.length) {
    throw new SosPanicError("No SMS contacts provided.", null);
  }

  // Capture a single timestamp used for both the success incident and any
  // partial incident — prevents clock skew between the two code paths.
  const startedAt = new Date().toISOString();
  const owner = String(params.ownerUserId ?? "").trim();
  const grantIds: string[] = [];
  const delivery: SosDeliveryOutcome[] = new Array(recipients.length);
  const incidentSoFar = (): SosIncident => ({
    grantIds: [...grantIds],
    startedAt,
    ...(owner ? { ownerUserId: owner } : {}),
  });

  let firstError: unknown;
  let savedIncident: SosIncident | null = null;
  const atomicMaxPointAgeMs = 45_000;
  const capturedMs = Date.parse(point.capturedAt);
  const confirmedMs = Date.parse(startedAt);
  const pointFreshForAtomic =
    Number.isFinite(capturedMs) &&
    Number.isFinite(confirmedMs) &&
    confirmedMs - capturedMs >= -15_000 &&
    confirmedMs - capturedMs <= atomicMaxPointAgeMs;
  const canTryAtomic =
    Boolean(params.prepareEnvelope) &&
    pointFreshForAtomic &&
    typeof OneLocationService.createGrantWithEnvelope === "function";
  const operationPrefix =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  // A slow device/push for one contact must not hold up the rest of the Circle.
  // Bound fan-out while retaining each grant before its first publication.
  let nextRecipient = 0;
  const deliver = async (recipient: SosShareReadyRecipient, index: number) => {
    try {
      assertSendIntent();
      if (canTryAtomic && params.prepareEnvelope) {
        const envelope = await params.prepareEnvelope(recipient, point);
        if (params.isStale?.()) throw new Error("The signed-in account changed.");
        assertSendIntent();
        try {
          const created = await OneLocationService.createGrantWithEnvelope({
            vaultOwnerToken,
            recipientUserId: recipient.userId,
            recipientKeyId: recipient.keyId,
            durationHours: 8,
            reason: normalizedNote || "sos_panic",
            shareKind: "sos",
            clientOperationId: `sos_${operationPrefix}_${index}`,
            confirmedAt: startedAt,
            envelope,
            isEffectCurrent,
          });
          if (created?.grant?.id) {
            grantIds.push(created.grant.id);
            if (params.isStale?.()) throw new Error("The signed-in account changed.");
            const current = incidentSoFar();
            savedIncident = saveSosIncident(current) ?? current;
            delivery[index] = {
              userId: recipient.userId,
              displayName: recipient.displayName,
              alerted:
                typeof created.recipientAlerted === "boolean"
                  ? created.recipientAlerted
                  : null,
            };
            return;
          }
        } catch (atomicError) {
          const fallbackToTwoStep =
            apiErrorCode(atomicError) === "LOCATION_STALE_POSITION" ||
            (atomicError instanceof ApiError &&
              [404, 405, 501].includes(atomicError.status));
          if (!fallbackToTwoStep) throw atomicError;
        }
      }

      assertSendIntent();
      const grant = await OneLocationService.createGrant({
        vaultOwnerToken,
        recipientUserId: recipient.userId,
        recipientKeyId: recipient.keyId,
        durationHours: 8,
        reason: normalizedNote || "sos_panic",
        shareKind: "sos",
        isEffectCurrent,
      });
      // Record the grant id BEFORE publish so it is never orphaned even if
      // publish throws for this or a later recipient, and persist it at once
      // so a crash before the next create leaves a stoppable record behind.
      grantIds.push(grant.id);
      // The backend retains the owner-scoped grant even if this browser
      // switched accounts while creation was in flight.
      if (params.isStale?.()) throw new Error("The signed-in account changed.");
      const current = incidentSoFar();
      savedIncident = saveSosIncident(current) ?? current;
      // A grant accepted before suspension must remain stoppable even when
      // the old confirmation can no longer authorize its first publication.
      assertSendIntent();
      const alerted = await publish(grant, recipient, point);
      delivery[index] = {
        userId: recipient.userId,
        displayName: recipient.displayName,
        alerted: typeof alerted === "boolean" ? alerted : null,
      };
    } catch (error) {
      firstError ??= sendIntent.isCurrent() ? error : new Error(SOS_SEND_EXPIRED_MESSAGE);
      delivery[index] = {
        userId: recipient.userId,
        displayName: recipient.displayName,
        alerted: false,
        failed: true,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, recipients.length) }, async () => {
    while (nextRecipient < recipients.length && !params.isStale?.()) {
      const index = nextRecipient++;
      const recipient = recipients[index];
      if (recipient) await deliver(recipient, index);
    }
  }));
  // Completion of an already-dispatched publication can arrive after expiry.
  // Retain its known delivery result; expiry only refuses further mutations.
  if (firstError !== undefined || params.isStale?.()) {
    const partial = grantIds.length ? (savedIncident ?? incidentSoFar()) : null;
    throw new SosPanicError(
      firstError instanceof Error ? firstError.message : "Could not send SMS alert.",
      partial,
      delivery,
      [...grantIds],
    );
  }
  // Keep every created grant stoppable, including those whose publication
  // failed. Failure for one contact never prevents the remaining attempts.
  const incident = incidentSoFar();
  const saved = saveSosIncident(incident) ?? incident;
  return { ...saved, createdGrantIds: incident.grantIds, delivery };
}

/**
 * Fallback emergency SOS path when location access is blocked or unavailable.
 * Creates active SOS grants with `notifyWithoutLocation: true` so emergency
 * contacts still receive an immediate alert + message without waiting for GPS.
 */
export async function runSosPanicWithoutLocation(params: {
  vaultOwnerToken: string;
  ownerUserId?: string | null;
  recipients: SosShareReadyRecipient[];
  note?: string | null;
  isStale?: () => boolean;
  sendIntent?: SosSendIntent;
}): Promise<SosPanicResult> {
  const { vaultOwnerToken, recipients, note } = params;
  if (!recipients.length) {
    throw new Error("Add at least one emergency contact before sending an SOS alert.");
  }
  const sendIntent = params.sendIntent ?? createSosSendIntent();
  const isEffectCurrent = () => !params.isStale?.() && sendIntent.isCurrent();
  const normalizedNote = note?.trim() || null;
  if (
    normalizedNote &&
    normalizedNote.length > ONE_LOCATION_SHARE_NOTE_MAX_LENGTH
  ) {
    throw new SosPanicError("Message is too long", null);
  }
  const startedAt = new Date().toISOString();
  const owner = String(params.ownerUserId ?? "").trim();
  const grantIds: string[] = [];
  const delivery: SosDeliveryOutcome[] = new Array(recipients.length);
  let firstError: unknown;
  let savedIncident: SosIncident | null = null;
  const incidentSoFar = (): SosIncident => ({
    grantIds: [...grantIds],
    startedAt,
    ...(owner ? { ownerUserId: owner } : {}),
  });

  await Promise.all(
    recipients.map(async (recipient, index) => {
      try {
        if (!isEffectCurrent()) throw new Error(SOS_SEND_EXPIRED_MESSAGE);
        const grant = await OneLocationService.createGrant({
          vaultOwnerToken,
          recipientUserId: recipient.userId,
          recipientKeyId: recipient.keyId,
          durationHours: 8,
          reason: normalizedNote || "sos_panic",
          shareKind: "sos",
          notifyWithoutLocation: true,
          isEffectCurrent,
        });
        grantIds.push(grant.id);
        if (params.isStale?.()) throw new Error("The signed-in account changed.");
        const current = incidentSoFar();
        savedIncident = saveSosIncident(current) ?? current;
        delivery[index] = {
          userId: recipient.userId,
          displayName: recipient.displayName,
          alerted: true,
        };
      } catch (error) {
        firstError ??= sendIntent.isCurrent() ? error : new Error(SOS_SEND_EXPIRED_MESSAGE);
        delivery[index] = {
          userId: recipient.userId,
          displayName: recipient.displayName,
          alerted: false,
          failed: true,
        };
      }
    }),
  );

  if (!grantIds.length || params.isStale?.()) {
    throw new SosPanicError(
      firstError instanceof Error ? firstError.message : "Could not send SOS alert.",
      grantIds.length ? (savedIncident ?? incidentSoFar()) : null,
      delivery,
      [...grantIds],
    );
  }
  const incident = incidentSoFar();
  const saved = saveSosIncident(incident) ?? incident;
  return { ...saved, createdGrantIds: incident.grantIds, delivery };
}
