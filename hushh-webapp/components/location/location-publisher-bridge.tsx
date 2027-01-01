"use client";

/**
 * App-level Location publisher for the voice-first area.
 *
 * Mounted by AgentOwnerGate, so publishing survives
 * navigation. It owns three things:
 *
 *  1. The continuous watch -> coarsen -> encrypt -> storeEnvelope loop.
 *     Ordinary grants require effective sharing. Active Save My Soul grants
 *     use the owner's separate emergency consent and still require device
 *     Location access and unpaused updates.
 *  2. The `publish_location_envelopes` / `register_recipient_key` /
 *     `report_os_permission` client steps the relay asks the device to run.
 *  3. The `request_os_permission` directive, which is REFUSED unless the
 *     server-side setup progress shows consent was accepted first.
 *
 * No UI. Success is reported to the relay only from what actually happened
 * (a stored envelope, a registered key, the OS's own answer).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Capacitor } from "@capacitor/core";

import {
  flushLocationStops, hasQueuedLocationStop, locationStopQueueRevision, subscribeLocationStopQueue,
} from "@/lib/location/pending-stops";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { useAuth } from "@/hooks/use-auth";
import {
  LocationAccountSettingsResource,
  useLocationAccountSettings,
  type LocationOsPermissionReported,
} from "@/lib/location/account-settings";
import {
  coarsenPoint,
  resolvePublishPrecision,
  type LocationPublishPrecision,
} from "@/lib/location/coarsen";
import {
  createGeofenceMonitor,
  type GeofenceMonitorController,
} from "@/lib/location/geofence-monitor";
import {
  indexRecipientsByUserId,
  publishPointToGrants,
  type PublishFailure,
} from "@/lib/location/publisher";
import {
  getSetupProgress,
  LocationSetupProgressResource,
} from "@/lib/location/setup-progress";
import {
  activeOwnerGrants,
  useLocationSharingState,
  useOneLocationStateSnapshot,
} from "@/lib/location/sharing-state";
import { shouldSkipReviewerBackgroundWritesForAutomation } from "@/lib/testing/native-test";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { buildBackgroundShareSession } from "@/lib/one-location/background-share";
import { syncBackgroundShare } from "@/lib/one-location/background-share-runtime";
import { encryptLocationForRecipient } from "@/lib/one-location/encryption";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import {
  LocationBus,
  type LocationPermission,
} from "@/lib/one-location/location-bus";
import { resolveLocationRecoveryGuide } from "@/lib/one-location/location-permission-recovery";
import { isLocationPermissionDeniedError } from "@/lib/one-location/location-readiness";
import { haversineMeters } from "@/lib/one-location/marker-interpolation";
import { isFixedLocationGrant, isSmsTriggeredGrant } from "@/lib/one-location/notifications";
import { selectAutoApprovableRequests } from "@/lib/one-location/auto-approve-requests";
import { subscribeToOneLocationStateChanges } from "@/lib/one-location/one-location-state-events";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { LIVE_LOCATION_UPDATE_INTERVAL_MS, liveHeartbeatPoint } from "@/lib/one-location/live-heartbeat";
import { ROUTES } from "@/lib/navigation/routes";
import { apiErrorCode } from "@/lib/services/api-client";
import {
  clearSosIncident,
  extractStoppedSosGrantIds,
  loadSosIncident,
  removeSosIncidentGrants,
  replaceSosIncident,
  saveSosIncident,
} from "@/lib/one-location/sos-incident";
import type {
  OneLocationGrant,
  OneLocationState,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import {
  SOS_GRANTS_CREATED,
  SOS_REPORT_STATUSES,
  type ToolResultPublic,
} from "@/lib/one-voice/protocol";
import {
  useVoiceSessionStore,
  useVoiceToolEffects,
} from "@/lib/one-voice/session-store";
import type { ClientStepView } from "@/lib/one-voice/session-types";
import { getApiBaseUrl } from "@/lib/services/api-service";
import { useVault } from "@/lib/vault/vault-context";

/** Same movement gate the hub used: no re-publish for GPS jitter. */
export const LIVE_LOCATION_MIN_MOVE_METERS = 25;
export const LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS = 8_000;
/** A held fix this old is still an honest answer for `point_policy: held_ok`. */
const HELD_OK_MAX_AGE_MS = 55_000;

/** Window event other owners dispatch after a tool result asks for a refresh. */
export const ONE_VOICE_REFRESH_EVENT = "one-voice:refresh";

const PUBLISH_STEP = "publish_location_envelopes";
const REGISTER_KEY_STEP = "register_recipient_key";
const REPORT_OS_PERMISSION_STEP = "report_os_permission";
const REQUEST_OS_PERMISSION_DIRECTIVE = "request_os_permission";

const CONSENT_REQUIRED_MESSAGE =
  "Accept the Location consent before the device permission prompt.";

/** Server codes that mean a grant we hold is no longer publishable. */
const GRANT_GONE_REASONS = new Set<string>([
  "LOCATION_GRANT_EXPIRED",
  "LOCATION_GRANT_NOT_ACTIVE",
  "LOCATION_GRANT_NOT_FOUND",
]);

/**
 * A captured fix is only worth encrypting when it is a real coordinate. A NaN,
 * an Infinity or a value off the globe (a plugin returning zeros cast wrong, a
 * mocked provider) must never be sealed into an envelope a contact would open
 * in an emergency; it is reported as no fix instead.
 */
export function hasValidCoordinates(
  point: Pick<PlainLocationPoint, "latitude" | "longitude">,
): boolean {
  const { latitude, longitude } = point;
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .map((item) => String(item ?? "").trim())
        .filter((item) => item.length > 0)
    : [];
}

type PublishStepPayload = {
  grant_ids: string[];
  purpose: string | null;
  precision_override: LocationPublishPrecision | null;
  sos: boolean;
  point_policy: string | null;
  grants: Array<{ grant_id: string; user_id: string; key_id: string }>;
};

function readPublishPayload(
  payload: Record<string, unknown>,
): PublishStepPayload {
  const grantIds = Array.isArray(payload.grant_ids)
    ? payload.grant_ids
        .map((value) => String(value ?? "").trim())
        .filter(Boolean)
    : [];
  const override = payload.precision_override;
  const grants = Array.isArray(payload.grants)
    ? payload.grants
        .map((row) => {
          if (!row || typeof row !== "object") return null;
          const record = row as Record<string, unknown>;
          const grantId = String(record.grant_id ?? "").trim();
          const userId = String(record.user_id ?? "").trim();
          const keyId = String(record.key_id ?? "").trim();
          return grantId && userId && keyId
            ? { grant_id: grantId, user_id: userId, key_id: keyId }
            : null;
        })
        .filter(
          (row): row is { grant_id: string; user_id: string; key_id: string } =>
            row !== null,
        )
    : [];
  return {
    grant_ids: grantIds,
    purpose: typeof payload.purpose === "string" ? payload.purpose : null,
    precision_override:
      override === "precise" || override === "approximate" ? override : null,
    sos: payload.sos === true || payload.purpose === "sos",
    point_policy:
      typeof payload.point_policy === "string" ? payload.point_policy : null,
    grants,
  };
}

/** Map the plugin's answer onto the server's reported-permission vocabulary. */
export function toReportedOsPermission(
  permission: LocationPermission | null | undefined,
): LocationOsPermissionReported {
  switch (permission) {
    case "granted":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "prompt":
      return "prompt";
    default:
      return "unknown";
  }
}

function distanceMeters(
  from: PlainLocationPoint,
  to: PlainLocationPoint,
): number {
  return haversineMeters(
    { lat: from.latitude, lng: from.longitude },
    { lat: to.latitude, lng: to.longitude },
  );
}

function failuresPayload(
  failures: PublishFailure[],
): Array<Record<string, unknown>> {
  return failures.map((failure) => ({
    grant_id: failure.grantId,
    code: failure.code,
    reason: failure.reason ?? null,
  }));
}

function grantsKey(grants: readonly OneLocationGrant[]): string {
  return grants
    .map((grant) => `${grant.id}:${grant.recipientKeyId}`)
    .sort()
    .join(",");
}

export function LocationPublisherBridge({ pathname }: { pathname?: string | null } = {}) {
  const { userId } = useAuth();
  const { vaultOwnerToken, vaultKey } = useVault();
  const uid = userId ?? null;
  const sharing = useLocationSharingState();
  const settings = useLocationAccountSettings();
  const state = useOneLocationStateSnapshot();

  const tokenRef = useRef(vaultOwnerToken);
  tokenRef.current = vaultOwnerToken;
  const vaultKeyRef = useRef(vaultKey);
  vaultKeyRef.current = vaultKey;
  const uidRef = useRef(uid);
  uidRef.current = uid;
  const sharingRef = useRef(sharing);
  sharingRef.current = sharing;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const stateRef = useRef(state);
  stateRef.current = state;

  useSyncExternalStore(subscribeLocationStopQueue, locationStopQueueRevision, () => 0);
  const [scheduleTick, setScheduleTick] = useState(0);
  const [armedGeofenceCount, setArmedGeofenceCount] = useState(0);
  const nowMs = Date.now();
  const serverTimedPaused = Boolean(
    settings.settings?.paused_until &&
      Date.parse(settings.settings.paused_until) > nowMs,
  );
  const ownerGrants = activeOwnerGrants(state);
  const nextScheduledStartMs = ownerGrants.reduce<number | null>((earliest, grant) => {
    if (!grant.startsAt) return earliest;
    const ms = Date.parse(grant.startsAt);
    if (!Number.isFinite(ms) || ms <= nowMs) return earliest;
    return earliest === null ? ms : Math.min(earliest, ms);
  }, null);
  useEffect(() => {
    if (nextScheduledStartMs === null) return;
    const remainingMs = nextScheduledStartMs - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      setScheduleTick((n) => n + 1);
      return;
    }
    const delayMs = Math.min(remainingMs + 500, 24 * 60 * 60 * 1000);
    const timer = window.setTimeout(() => {
      setScheduleTick((n) => n + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [nextScheduledStartMs, scheduleTick]);
  const grants = ownerGrants.filter((grant) => {
    if (grant.startsAt) {
      const startsMs = Date.parse(grant.startsAt);
      if (Number.isFinite(startsMs) && startsMs > nowMs) return false;
    }
    return (
      !isFixedLocationGrant(grant) &&
      !hasQueuedLocationStop(uid, grant.id) &&
      (isSmsTriggeredGrant(grant)
        ? sharing.os === "granted" && !sharing.paused
        : sharing.effective === "sharing" && !serverTimedPaused)
    );
  });
  const syncedOsPermissionRef = useRef<string | null>(null);
  const serverConsentAcceptedAt = settings.settings?.sharing_consent_accepted_at;
  const serverOsPermission = settings.settings?.os_permission_reported;
  // Keep server-side `os_permission_reported` synchronized with observed device
  // permission so Chat diagnostics (`get_location_setup_status`) accurately know
  // when device Location is already turned on instead of reporting "unknown".
  useEffect(() => {
    if (
      !uid ||
      !vaultOwnerToken ||
      !serverConsentAcceptedAt ||
      !serverOsPermission ||
      shouldSkipReviewerBackgroundWritesForAutomation()
    ) {
      return;
    }
    const reported =
      sharing.os === "granted" || sharing.os === "denied" ? sharing.os : null;
    if (!reported) return;
    if (serverOsPermission === reported) return;
    const key = `${uid}:${reported}`;
    if (syncedOsPermissionRef.current === key) return;
    syncedOsPermissionRef.current = key;
    let active = true;
    void settingsRef.current
      .update({ osPermissionReported: reported })
      .then((updated) => {
        if (active && updated?.settings) {
          LocationAccountSettingsResource.write(uid, updated.settings);
        }
      })
      .catch(() => {
        if (syncedOsPermissionRef.current === key) {
          syncedOsPermissionRef.current = null;
        }
      });
    return () => {
      active = false;
    };
  }, [
    uid,
    vaultOwnerToken,
    sharing.os,
    serverConsentAcceptedAt,
    serverOsPermission,
  ]);
  // Auto-refresh settings when a server-side timed pause expires (US-030).
  useEffect(() => {
    const pausedUntil = settings.settings?.paused_until;
    if (!uid || !vaultOwnerToken || !pausedUntil) return;
    const remainingMs = Date.parse(pausedUntil) - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;
    const delayMs = Math.min(remainingMs + 500, 24 * 60 * 60 * 1000);
    const timer = window.setTimeout(() => {
      void LocationAccountSettingsResource.load(uid, vaultOwnerToken, {
        force: true,
      }).catch(() => undefined);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [uid, vaultOwnerToken, settings.settings?.paused_until]);
  useEffect(() => {
    if (!uid || !vaultOwnerToken) return;
    const retry = () => {
      void flushLocationStops(uid, vaultOwnerToken).then((changed) => {
        if (changed) CacheSyncService.onOneLocationStateMutated(uid, ["workspace"]);
      }).catch(() => undefined);
    };
    retry();
    window.addEventListener("online", retry);
    const interval = window.setInterval(retry, 5_000);
    return () => { window.clearInterval(interval); window.removeEventListener("online", retry); };
  }, [uid, vaultOwnerToken]);
  const recipientsByUserId = useMemo(
    () => indexRecipientsByUserId(state?.recipients),
    [state],
  );
  const grantsSignature = grantsKey(grants);
  const grantsRef = useRef(grants);
  grantsRef.current = grants;
  const recipientsRef = useRef(recipientsByUserId);
  recipientsRef.current = recipientsByUserId;

  const publishing = Boolean(uid && vaultOwnerToken && grants.length);
  const appSharing = sharing.appSharing;
  const precision = sharing.precision;

  // Refs the watch loop reads without re-subscribing.
  const watchIdRef = useRef<string | null>(null);
  const geofenceMonitorRef = useRef<GeofenceMonitorController | null>(null);
  const lastPublishedRef = useRef<PlainLocationPoint | null>(null);
  const lastPublishedAtRef = useRef(0);
  const inFlightRef = useRef(false);
  const handledStepsRef = useRef(new Set<string>());
  const handledDirectivesRef = useRef(new Set<string>());

  const invalidateState = useCallback(() => {
    const owner = uidRef.current;
    if (!owner) return;
    OneLocationStateResource.invalidate(owner);
  }, []);

  const approval = state?.autoApprovePreference;
  useEffect(() => {
    if (pathname !== ROUTES.HOME || !uid || !vaultOwnerToken || !vaultKey ||
      !approval?.enabled || !approval.ruleVersion || sharing.effective !== "sharing") return;
    const ruleVersion = approval.ruleVersion;
    let closed = false;
    let running = false;
    const available = () => !closed && document.visibilityState === "visible" &&
      uidRef.current === uid && tokenRef.current === vaultOwnerToken && Boolean(vaultKeyRef.current) &&
      sharingRef.current.effective === "sharing";
    const processRequests = async () => {
      if (running || !available()) return;
      if (approval.expiresAt != null && !(Date.parse(approval.expiresAt) > Date.now())) return;
      running = true;
      try {
        // A server-approved ask may already have left the inbox. Refresh the
        // publisher's grant list even when there are no pending requests.
        const current = await OneLocationStateResource.load(uid, () =>
          OneLocationService.getState(vaultOwnerToken),
        );
        const rule = current.autoApprovePreference;
        if (!available()) return;
        if (!rule?.enabled || rule.ruleVersion !== ruleVersion) {
          invalidateState();
          return;
        }
        const pending = selectAutoApprovableRequests({
          pendingRequests: current.requests.filter((request) => request.ownerUserId === uid),
          enabled: rule.enabled, enabledAt: rule.enabledAt, expiresAt: rule.expiresAt,
          scope: rule.scope, paused: sharingRef.current.paused, alreadyAttemptedIds: new Set(),
        });
        for (const request of pending) {
          if (!available()) break;
          if (!request.requestRevision || (rule.expiresAt != null && !(Date.parse(rule.expiresAt) > Date.now()))) continue;
          try {
            await OneLocationService.approveRequest({
              vaultOwnerToken, requestId: request.id, expectedRequestRevision: request.requestRevision,
              approvalMode: "automatic", autoApproveRuleVersion: ruleVersion,
            });
            // Reload the canonical grants and recipient keys for the encrypted publisher.
            if (available()) invalidateState();
          } catch {
            // The locked rule can exclude a requester. Continue with independent requests.
          }
        }
      } catch {
        // A foreground wake or the next refresh retries temporary network errors.
      } finally {
        running = false;
      }
    };
    void processRequests();
    const unsubscribe = subscribeToOneLocationStateChanges((event) => {
      if (event.userId === uid && event.domains.includes("workspace")) void processRequests();
    });
    document.addEventListener("visibilitychange", processRequests);
    window.addEventListener("online", processRequests);
    const interval = window.setInterval(processRequests, 30_000);
    return () => {
      closed = true;
      unsubscribe();
      document.removeEventListener("visibilitychange", processRequests);
      window.removeEventListener("online", processRequests);
      window.clearInterval(interval);
    };
  }, [approval?.enabled, approval?.expiresAt, approval?.ruleVersion, invalidateState, pathname, sharing.effective, uid, vaultKey, vaultOwnerToken]);

  // Resilient geofence monitor for armed arrival rules (US-027, US-034).
  useEffect(() => {
    if (!uid || !vaultOwnerToken) {
      geofenceMonitorRef.current?.dispose();
      geofenceMonitorRef.current = null;
      setArmedGeofenceCount(0);
      return;
    }
    const monitor = createGeofenceMonitor({
      userId: uid,
      getVaultOwnerToken: () => tokenRef.current,
      getVaultKey: () => vaultKeyRef.current,
      getDefaultPrecision: () => sharingRef.current.precision,
      onArmedCountChange: setArmedGeofenceCount,
    });
    geofenceMonitorRef.current = monitor;
    void monitor.refreshRules().catch(() => undefined);
    return () => {
      monitor.dispose();
      if (geofenceMonitorRef.current === monitor) {
        geofenceMonitorRef.current = null;
      }
    };
  }, [uid, vaultOwnerToken]);

  // Keep a lightweight foreground watch while armed geofence rules exist without
  // an active outgoing share (when `publishing` is true, the main watch loop
  // already feeds every fix into `geofenceMonitorRef.current.evaluatePoint`).
  const geofenceStandaloneWatch = Boolean(
    uid &&
      vaultOwnerToken &&
      armedGeofenceCount > 0 &&
      !publishing &&
      sharing.os !== "denied",
  );
  useEffect(() => {
    if (!geofenceStandaloneWatch) return;
    let cancelled = false;
    let watchId: string | null = null;
    void (async () => {
      try {
        const started = await OneLocationService.watchCurrentPosition(
          (point) => {
            if (cancelled) return;
            if (
              typeof document !== "undefined" &&
              document.visibilityState === "hidden"
            ) {
              return;
            }
            void geofenceMonitorRef.current
              ?.evaluatePoint(point)
              .catch(() => undefined);
          },
          (error) => {
            console.warn(
              "[LocationPublisherBridge] Geofence watch error:",
              error.message,
            );
          },
        );
        if (cancelled) {
          void OneLocationService.clearLocationWatch(started).catch(
            () => undefined,
          );
          return;
        }
        watchId = started;
      } catch (error) {
        console.warn(
          "[LocationPublisherBridge] Could not start geofence watch:",
          error,
        );
      }
    })();
    return () => {
      cancelled = true;
      if (watchId) {
        void OneLocationService.clearLocationWatch(watchId).catch(
          () => undefined,
        );
      }
    };
  }, [geofenceStandaloneWatch]);

  // The Location workspace maintains its own public link while it is open.
  // In Chat an active link needs updates even when there are no private grants.
  const publicLink = pathname === ROUTES.HOME && sharing.effective === "sharing" && !serverTimedPaused
    ? state?.publicInvites?.find((invite) => invite.ownerUserId === uid && invite.status === "active" &&
      invite.expiresAt && Date.parse(invite.expiresAt) > Date.now()) : undefined;
  const publicId = publicLink?.id;
  const publicEnd = publicLink?.expiresAt;
  const publicLinkRef = useRef(publicLink);
  publicLinkRef.current = publicLink;
  useEffect(() => {
    if (!uid || !vaultOwnerToken || !publicId || !publicEnd) return;
    const ownerToken = vaultOwnerToken;
    const inviteId = publicId;
    const expiresAt = Date.parse(publicEnd);
    let closed = false;
    let pending = false;
    const isTimedPaused = () => {
      const until = settingsRef.current.settings?.paused_until;
      return Boolean(until && Date.parse(until) > Date.now());
    };
    const current = () => !closed && uidRef.current === uid && tokenRef.current === ownerToken &&
      !isTimedPaused() &&
      publicLinkRef.current?.id === inviteId && publicLinkRef.current.expiresAt === publicEnd &&
      document.visibilityState === "visible" && expiresAt > Date.now();
    async function publishPublicPosition() {
      if (pending || !current()) return;
      pending = true;
      try {
        const point = await liveHeartbeatPoint();
        if (!point || !current()) return;
        const allowsPrecise = () => sharingRef.current.precision === "precise" && sharingRef.current.osPrecise !== false;
        const precise = allowsPrecise() && (point.accuracyM ?? 0) < 1000;
        await OneLocationService.refreshPublicInviteLocation({
          vaultOwnerToken: ownerToken, inviteId,
          locationSnapshot: coarsenPoint(point, precise ? "precise" : "approximate"),
          isEffectCurrent: () => current() && (!precise || allowsPrecise()),
        });
      } catch (error) {
        const code = apiErrorCode(error);
        if (current() && code === "LOCATION_PUBLIC_INVITE_NOT_ACTIVE") {
          closed = true;
          invalidateState();
        } else if (code === "LOCATION_UPDATES_PAUSED" && uidRef.current && tokenRef.current) {
          void LocationAccountSettingsResource.load(uidRef.current, tokenRef.current, {
            force: true,
          }).catch(() => undefined);
        }
      } finally {
        pending = false;
      }
    }
    void publishPublicPosition();
    const interval = window.setInterval(publishPublicPosition, LIVE_LOCATION_UPDATE_INTERVAL_MS);
    return () => { closed = true; window.clearInterval(interval); };
  }, [invalidateState, publicEnd, publicId, uid, vaultOwnerToken]);

  // ---------------------------------------------------------------------
  // 1. Continuous publish loop
  // ---------------------------------------------------------------------
  useEffect(() => {
    if (!publishing) return;
    let cancelled = false;
    lastPublishedRef.current = null;
    lastPublishedAtRef.current = 0;

    const publishMovement = async (point: PlainLocationPoint) => {
      if (cancelled) return;
      void geofenceMonitorRef.current?.evaluatePoint(point).catch(() => undefined);
      const token = tokenRef.current;
      const owner = uidRef.current;
      if (!token || !owner || !grantsRef.current.length) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      )
        return;
      if (inFlightRef.current) return;

      const now = Date.now();
      const previous = lastPublishedRef.current;
      const moved = previous
        ? distanceMeters(previous, point)
        : Number.POSITIVE_INFINITY;
      const since = now - lastPublishedAtRef.current;
      if (
        previous &&
        (moved < LIVE_LOCATION_MIN_MOVE_METERS ||
          since < LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS)
      ) {
        return;
      }

      inFlightRef.current = true;
      try {
        const active = grantsRef.current;
        const results = await Promise.all([false, true].map((sos) => {
          const eligible = active.filter((grant) => isSmsTriggeredGrant(grant) === sos);
          if (!eligible.length) return null;
          return publishPointToGrants({
            point,
            grants: eligible,
            recipientsByUserId: recipientsRef.current,
            precision: sharingRef.current.precision,
            sos,
            vaultOwnerToken: token,
            encrypt: encryptLocationForRecipient,
            store: (params) => {
              const canPublish = () => !cancelled && uidRef.current === owner &&
                !hasQueuedLocationStop(owner, params.grantId) &&
                grantsRef.current.some((grant) => grant.id === params.grantId);
              return canPublish()
                ? OneLocationService.storeEnvelope({ ...params, isEffectCurrent: canPublish })
                : Promise.reject(new Error("This share has stopped on this device."));
            },
          });
        }));
        if (cancelled) return;
        if (results.some((result) => result?.published.length)) {
          lastPublishedRef.current = point;
          lastPublishedAtRef.current = Date.now();
        }
        const failures = results.flatMap((result) => result?.failures ?? []);
        const refused = failures.some(
          (failure) => failure.code === "permission_denied",
        );
        const grantGone = failures.some((failure) =>
          GRANT_GONE_REASONS.has(String(failure.reason ?? "")),
        );
        if (refused || grantGone) {
          // The server refused (sharing off) or a grant expired or was
          // revoked underneath us. Re-read rather than keep re-publishing
          // against a state we no longer hold.
          invalidateState();
        }
        if (refused) {
          const owner = uidRef.current;
          if (owner && tokenRef.current) {
            void LocationAccountSettingsResource.load(owner, tokenRef.current, {
              force: true,
            }).catch(() => undefined);
          }
        }
      } catch (error) {
        console.warn("[LocationPublisherBridge] Live publish skipped:", error);
      } finally {
        inFlightRef.current = false;
      }
    };

    void (async () => {
      try {
        const watchId = await OneLocationService.watchCurrentPosition(
          (point) => void publishMovement(point),
          (error) => {
            console.warn(
              "[LocationPublisherBridge] Live watch error:",
              error.message,
            );
          },
        );
        if (cancelled) {
          void OneLocationService.clearLocationWatch(watchId).catch(
            () => undefined,
          );
          return;
        }
        watchIdRef.current = watchId;
      } catch (error) {
        console.warn(
          "[LocationPublisherBridge] Could not start live watch:",
          error,
        );
      }
    })();

    return () => {
      cancelled = true;
      const watchId = watchIdRef.current;
      watchIdRef.current = null;
      if (watchId) {
        void OneLocationService.clearLocationWatch(watchId).catch(
          () => undefined,
        );
      }
    };
    // `grantsSignature` and `precision` restart the loop when the set of
    // recipients or the coarsening changes; the refs carry the live values.
  }, [publishing, grantsSignature, precision, invalidateState]);

  // ---------------------------------------------------------------------
  // 1b. App sharing off => stop native background publishing at once
  // ---------------------------------------------------------------------
  const wasAppSharingRef = useRef(appSharing);
  useEffect(() => {
    const was = wasAppSharingRef.current;
    wasAppSharingRef.current = appSharing;
    if (was && !appSharing && !publishing) {
      // The watch effect above has already been torn down by `publishing`
      // flipping; native needs an explicit stop.
      void OneLocationService.stopBackgroundShare().catch(() => undefined);
    }
  }, [appSharing, publishing]);

  // ---------------------------------------------------------------------
  // 1c. Native background share follows the current grants & vault lock
  // ---------------------------------------------------------------------
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const token = tokenRef.current;
    if (!token) {
      // Vault locked or session cleared: tear down native GPS & HTTP publishing
      // immediately instead of leaving stale credentials running in the OS.
      void OneLocationService.stopBackgroundShare().catch(() => undefined);
      return;
    }
    const session = buildBackgroundShareSession({
      activeGrants: grantsRef.current,
      recipients: Array.from(recipientsRef.current.values()),
      vaultOwnerToken: token,
      backendBaseUrl: getApiBaseUrl(),
      minMoveMeters: LIVE_LOCATION_MIN_MOVE_METERS,
      minIntervalMs: LIVE_LOCATION_MIN_PUBLISH_INTERVAL_MS,
      precision,
      publicationContext: "foreground_map_visible",
    });
    void syncBackgroundShare({ enabled: publishing, session }).catch(
      () => undefined,
    );
  }, [publishing, grantsSignature, precision, vaultOwnerToken, pathname]);

  useEffect(
    () => () => {
      void OneLocationService.stopBackgroundShare().catch(() => undefined);
    },
    [],
  );

  // ---------------------------------------------------------------------
  // 2. `one-voice:refresh` => the state resource is stale
  // ---------------------------------------------------------------------
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onRefresh = () => {
      invalidateState();
      const owner = uidRef.current;
      const token = tokenRef.current;
      if (owner && token) {
        void LocationAccountSettingsResource.load(owner, token, {
          force: true,
        }).catch(() => undefined);
      }
    };
    window.addEventListener(ONE_VOICE_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(ONE_VOICE_REFRESH_EVENT, onRefresh);
  }, [invalidateState]);

  // ---------------------------------------------------------------------
  // 3. Tool results and resolved confirmations
  // ---------------------------------------------------------------------
  const applyPostureResult = useCallback(
    (tool: string | null, result: ToolResultPublic | null) => {
      const owner = uidRef.current;
      if (!owner || !result) return;
      const status = String(result.status ?? "");
      const sharingState = result.sharing_state;

      if (
        tool === "turn_sharing_off" ||
        (status === "off" && sharingState === "off")
      ) {
        if (status === "off") {
          // Server-confirmed. The settings resource flips `appSharing` and the
          // watch loop above tears down; grants were revoked server-side.
          LocationAccountSettingsResource.merge(owner, {
            sharing_state: "off",
            sharing_enabled: false,
          });
          void OneLocationService.stopBackgroundShare().catch(() => undefined);
          CacheSyncService.onOneLocationStateMutated(owner, ["workspace"], {
            notificationType: "location_share_revoked",
          });
        }
        return;
      }
      if (
        tool === "turn_sharing_on" ||
        (status === "on" && sharingState === "on")
      ) {
        if (status === "on") {
          LocationAccountSettingsResource.merge(owner, {
            sharing_state: "on",
            sharing_enabled: true,
          });
        }
        return;
      }
      if (tool === "set_precision") {
        if (status === "precise" || status === "approximate") {
          LocationAccountSettingsResource.merge(owner, { precision: status });
        }
        return;
      }
      if (tool === "advance_location_setup" && status === "advanced") {
        // `complete` turns sharing on server-side; re-read rather than guess.
        const token = tokenRef.current;
        if (token) {
          void LocationAccountSettingsResource.load(owner, token, {
            force: true,
          }).catch(() => undefined);
        }
        return;
      }
      const refresh = Array.isArray(result.ui_refresh)
        ? result.ui_refresh.map(String)
        : [];
      if (
        refresh.includes("location_state") ||
        refresh.includes("location_map")
      ) {
        CacheSyncService.onOneLocationStateMutated(owner, ["workspace"]);
      }
      if (refresh.includes("location_settings")) {
        const token = tokenRef.current;
        if (token) {
          void LocationAccountSettingsResource.load(owner, token, {
            force: true,
          }).catch(() => undefined);
        }
      }
      if (refresh.includes("location_setup")) {
        LocationSetupProgressResource.invalidate(owner);
      }
    },
    [],
  );

  // ---------------------------------------------------------------------
  // 3b. Save My Soul from voice, on any route
  // ---------------------------------------------------------------------
  /**
   * The device record of a voice-armed alert. `sos_grants_created` means the
   * shares exist (and nothing more): the grant ids are persisted, owner-scoped,
   * so the Location screen's banner and "I'm safe" find them after a reload
   * even though the card was confirmed on Home. The relay mirrors the arming
   * as both `pending_action.resolved` and `tool.result`; the second frame is
   * the same alert and keeps the first record's `startedAt`. A stop clears the
   * record, or narrows it to the shares the server could not confirm ended.
   * Never a coordinate, a note or a contact identity: ids and a timestamp.
   */
  const reflectSosResult = useCallback(
    (result: ToolResultPublic | null) => {
      const owner = uidRef.current;
      if (!owner || !result) return;
      const status = String(result.status ?? "");
      if (status === SOS_GRANTS_CREATED) {
        const armed = Array.isArray(result.armed)
          ? result.armed
              .map((row) =>
                row && typeof row === "object"
                  ? String((row as { grant_id?: unknown }).grant_id ?? "").trim()
                  : "",
              )
              .filter(Boolean)
          : [];
        const grantIds = stringList(result.grant_ids);
        const ids = grantIds.length ? grantIds : armed;
        if (!ids.length) return;
        saveSosIncident({
          grantIds: ids,
          startedAt: new Date().toISOString(),
          ownerUserId: owner,
        });
        CacheSyncService.onOneLocationStateMutated(owner, ["workspace"], {
          notificationType: "location_share_created",
        });
        return;
      }
      if (SOS_REPORT_STATUSES.has(status)) {
        CacheSyncService.onOneLocationStateMutated(owner, ["workspace"]);
        return;
      }
      if (status === "sos_stopped" || status === "sos_partially_stopped") {
        const stoppedIds = extractStoppedSosGrantIds(result);
        if (stoppedIds.length) {
          removeSosIncidentGrants(owner, stoppedIds);
          for (const id of stoppedIds) {
            OneLocationStateResource.mergeOwnerGrant(owner, { id, status: "revoked" });
          }
        } else if (status === "sos_stopped") {
          clearSosIncident();
          const cached = OneLocationStateResource.readPresentation(owner);
          for (const grant of cached?.ownerGrants ?? []) {
            if (grant.status === "active" && isSmsTriggeredGrant(grant)) {
              OneLocationStateResource.mergeOwnerGrant(owner, { id: grant.id, status: "revoked" });
            }
          }
        } else {
          const unresolved = stringList(result.unresolved_grant_ids);
          const existing = loadSosIncident(owner);
          if (existing) {
            if (unresolved.length)
              replaceSosIncident({ ...existing, grantIds: unresolved });
            else clearSosIncident();
          }
        }
        CacheSyncService.onOneLocationStateMutated(owner, ["workspace"], {
          notificationType: "location_share_revoked",
        });
      }
    },
    [],
  );

  // ---------------------------------------------------------------------
  // 4. Client steps
  // ---------------------------------------------------------------------
  const loadFreshState = useCallback(
    async (owner: string, token: string): Promise<OneLocationState | null> => {
      OneLocationStateResource.invalidate(owner);
      try {
        return await OneLocationStateResource.load(owner, () =>
          OneLocationService.getState(token),
        );
      } catch {
        return stateRef.current;
      }
    },
    [],
  );

  const runPublishStep = useCallback(
    async (
      step: ClientStepView,
      report: (
        status: "ok" | "failed",
        payload?: Record<string, unknown>,
      ) => void,
    ) => {
      const owner = uidRef.current;
      const token = tokenRef.current;
      const payload = readPublishPayload(step.payload);
      if (!owner || !token) {
        report("failed", {
          code: "vault_locked",
          grant_ids: payload.grant_ids,
        });
        return;
      }
      if (payload.grant_ids.length === 0) {
        report("failed", { code: "no_grants", grant_ids: [] });
        return;
      }

      // Precision: SOS is always precise; otherwise the server's override or
      // the stored preference. Never a value this device merely assumes.
      let preference = settingsRef.current.settings?.precision ?? null;
      if (!preference) {
        try {
          preference = (
            await LocationAccountSettingsResource.load(owner, token)
          ).precision;
        } catch {
          preference = null;
        }
      }
      const precisionForStep = resolvePublishPrecision({
        preference,
        override: payload.precision_override,
        sos: payload.sos,
        purpose: payload.purpose,
      });

      // A fresh fix unless the tool said a held one is acceptable.
      let point: PlainLocationPoint;
      try {
        const held = payload.point_policy === "held_ok";
        point = await OneLocationService.captureCurrentPosition({
          maxAgeMs: held ? HELD_OK_MAX_AGE_MS : 0,
          ...(payload.sos ? { fastNetworkFallback: true } : {}),
        });
      } catch (error) {
        const denied = isLocationPermissionDeniedError(error);
        report("failed", {
          code: denied ? "permission_denied" : "no_fix",
          grant_ids: payload.grant_ids,
          precision: precisionForStep,
          failures: payload.grant_ids.map((grantId) => ({
            grant_id: grantId,
            code: denied ? "permission_denied" : "store_failed",
            reason: denied ? "os_denied" : "no_fix",
          })),
        });
        return;
      }

      if (!hasValidCoordinates(point)) {
        report("failed", {
          code: "no_fix",
          grant_ids: payload.grant_ids,
          precision: precisionForStep,
          failures: payload.grant_ids.map((grantId) => ({
            grant_id: grantId,
            code: "store_failed",
            reason: "invalid_coordinates",
          })),
        });
        return;
      }

      // Grants were just created by the tool: the held snapshot is stale.
      const freshState = await loadFreshState(owner, token);
      const byId = new Map(
        (freshState?.ownerGrants ?? []).map((grant) => [grant.id, grant]),
      );
      const grantsForStep: OneLocationGrant[] = [];
      for (const grantId of payload.grant_ids) {
        const known = byId.get(grantId);
        if (known) {
          grantsForStep.push(known);
          continue;
        }
        // The SOS step names each armed grant with its recipient and key so
        // a state read that lags the write can still publish.
        const armed = payload.grants.find((row) => row.grant_id === grantId);
        if (armed) {
          grantsForStep.push({
            id: armed.grant_id,
            ownerUserId: owner,
            recipientUserId: armed.user_id,
            recipientKeyId: armed.key_id,
            status: "active",
            consentScope: "location.live",
            capabilityScopes: [],
            durationHours: null,
            shareKind: payload.sos ? "sos" : payload.purpose,
          });
        }
      }
      const recipients = indexRecipientsByUserId(
        freshState?.recipients ?? stateRef.current?.recipients,
      );
      const missing = payload.grant_ids.filter(
        (grantId) => !grantsForStep.some((grant) => grant.id === grantId),
      );

      const result = await publishPointToGrants({
        point,
        grants: grantsForStep,
        recipientsByUserId: recipients,
        precision: precisionForStep,
        vaultOwnerToken: token,
        sos: payload.sos,
        encrypt: encryptLocationForRecipient,
        store: (params) => OneLocationService.storeEnvelope(params),
      });
      const failures = [
        ...failuresPayload(result.failures),
        ...missing.map((grantId) => ({
          grant_id: grantId,
          code: "store_failed",
          reason: "grant_not_found",
        })),
      ];
      const published = result.published.map((row) => row.grantId);
      const response = {
        published,
        failures,
        precision: result.precision,
        captured_at: result.capturedAt,
        grant_ids: payload.grant_ids,
      };
      if (published.length > 0) {
        lastPublishedRef.current = point;
        lastPublishedAtRef.current = Date.now();
        invalidateState();
        report("ok", response);
      } else {
        report("failed", response);
      }
    },
    [invalidateState, loadFreshState],
  );

  const runRegisterKeyStep = useCallback(
    async (
      report: (
        status: "ok" | "failed",
        payload?: Record<string, unknown>,
      ) => void,
    ) => {
      const owner = uidRef.current;
      const token = tokenRef.current;
      if (!owner || !token) {
        report("failed", { code: "vault_locked" });
        return;
      }
      try {
        const recipient = await bootstrapCurrentUserLocationRecipientKey({
          userId: owner,
          vaultOwnerToken: token,
          vaultKey: vaultKeyRef.current,
        });
        invalidateState();
        report("ok", { key_id: recipient.keyId ?? null });
      } catch (error) {
        report("failed", {
          code: "register_failed",
          reason: error instanceof Error ? error.message : null,
        });
      }
    },
    [invalidateState],
  );

  const runReportOsPermissionStep = useCallback(
    async (
      report: (
        status: "ok" | "failed",
        payload?: Record<string, unknown>,
      ) => void,
    ) => {
      // A read, never a prompt: the directive path owns the prompt.
      const permission = await LocationBus.syncPermission();
      report("ok", { os_permission_state: toReportedOsPermission(permission) });
    },
    [],
  );

  // ---------------------------------------------------------------------
  // 5. `request_os_permission` directive
  // ---------------------------------------------------------------------
  const runRequestOsPermission = useCallback(
    async (settle: (status: "opened" | "failed" | "ignored") => void) => {
      const owner = uidRef.current;
      const token = tokenRef.current;
      const store = useVoiceSessionStore.getState();
      if (!owner || !token) {
        store.dispatch({
          type: "local_error",
          error: {
            code: "vault_locked",
            message: "Unlock your vault to continue Location setup.",
            recoverable: true,
          },
        });
        settle("failed");
        return;
      }

      // Consent first, always. The server's row is the only proof that counts.
      let consentAccepted = false;
      try {
        const progress = await getSetupProgress(token);
        LocationSetupProgressResource.write(owner, progress);
        consentAccepted = Boolean(progress.consent_accepted_at);
      } catch {
        consentAccepted = false;
      }
      if (!consentAccepted) {
        store.dispatch({
          type: "local_error",
          error: {
            code: "consent_required",
            message: CONSENT_REQUIRED_MESSAGE,
            recoverable: true,
          },
        });
        settle("failed");
        return;
      }

      let permission: LocationPermission | null = null;
      try {
        const answer = await OneLocationService.requestLocationPermission();
        permission = answer.state;
      } catch (error) {
        permission = isLocationPermissionDeniedError(error) ? "denied" : null;
      }
      const reported = toReportedOsPermission(permission);
      try {
        const update = await settingsRef.current.update({
          osPermissionReported: reported,
        });
        LocationAccountSettingsResource.write(owner, update.settings);
      } catch {
        // The prompt still happened; the setup flow re-reads on its own.
      }
      LocationBus.invalidate();
      settle("opened");

      if (permission === "denied" || permission === "restricted") {
        const guide = resolveLocationRecoveryGuide({
          userAgent:
            typeof navigator !== "undefined" ? navigator.userAgent : null,
          isNativeApp: Capacitor.isNativePlatform(),
          nativePlatform: Capacitor.getPlatform(),
        });
        morphyToast.warning(guide.title, {
          description: guide.steps.join(" "),
          duration: 8000,
        });
        if (guide.canOpenSettings) {
          void OneLocationService.openAppSettings().catch(() => undefined);
        }
      }
    },
    [],
  );

  useVoiceToolEffects({
    onToolResult: (tool, result) => {
      applyPostureResult(tool, result);
      reflectSosResult(result);
    },
    onPendingResolved: (pendingActionId, status, result) => {
      if (status !== "executed") return;
      const pending = useVoiceSessionStore.getState().state.pendingAction;
      const tool =
        pending && pending.pending_action_id === pendingActionId
          ? pending.tool
          : null;
      applyPostureResult(tool, result);
      reflectSosResult(result);
    },
    onDirective: (directiveId, kind, _payload, settle) => {
      if (kind !== REQUEST_OS_PERMISSION_DIRECTIVE) return;
      if (handledDirectivesRef.current.has(directiveId)) return;
      handledDirectivesRef.current.add(directiveId);
      void runRequestOsPermission(settle);
    },
    onClientStep: (step, report) => {
      // Each step is reported exactly once; the provider that handed us
      // `report` owns the store transition that clears it.
      if (handledStepsRef.current.has(step.stepId)) return;
      let reported = false;
      const once = (
        status: "ok" | "failed",
        payload?: Record<string, unknown>,
      ) => {
        if (reported) return;
        reported = true;
        report(status, payload);
      };
      if (step.kind === PUBLISH_STEP) {
        handledStepsRef.current.add(step.stepId);
        void runPublishStep(step, once);
        return;
      }
      if (step.kind === REGISTER_KEY_STEP) {
        handledStepsRef.current.add(step.stepId);
        void runRegisterKeyStep(once);
        return;
      }
      if (step.kind === REPORT_OS_PERMISSION_STEP) {
        handledStepsRef.current.add(step.stepId);
        void runReportOsPermissionStep(once);
      }
    },
  });

  return null;
}
