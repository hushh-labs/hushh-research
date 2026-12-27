"use client";

/**
 * Consent Actions Hook - Centralized Approve/Deny/Revoke Logic
 * =============================================================
 *
 * Provides a unified interface for consent actions that:
 * - Coordinates with seenRequestIds state to prevent toast re-showing
 * - Uses toast.promise for loading → success/error transitions
 * - Triggers data refresh after action completion
 */

import { useCallback, useMemo, useRef, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { useVault } from "@/lib/vault/vault-context";
import { ApiService } from "@/lib/services/api-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import {
  buildConsentActiveAccessHref,
  buildDecisionViewToastOptions,
  formatPendingConsentsAllowFeedback,
} from "@/lib/consent/consent-decision-contract";
import {
  buildConsentExportForScope,
  ConsentExportNoDataError,
} from "@/lib/consent/export-builder";
import {
  ensureFreshPlaidProjectionForScope,
  PlaidExportRefreshError,
} from "@/lib/consent/financial-plaid-export-refresh";
import { ROUTES } from "@/lib/navigation/routes";
import { OwnerFacingConsentError, ownerFacingConsentError } from "@/lib/consent/consent-owner-copy";
import { AuthService } from "@/lib/services/auth-service";
import {
  ConsentCenterService,
  type ConsentCenterEntry,
} from "@/lib/services/consent-center-service";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { approvePaidOwnerTerms, isPkmScope, usePaidApprovalState } from "@/lib/consent/paid-owner-approval";
import type { NegativeNetAcknowledgement } from "@/lib/services/scope-commerce-service";
import { settleWithConcurrency } from "@/lib/consent/bounded-concurrency";

// ============================================================================
// Types
// ============================================================================

export interface PendingConsent {
  id: string;
  developer: string;
  developerImageUrl?: string;
  developerWebsiteUrl?: string;
  scope: string;
  scopeDescription?: string;
  requestedAt: number;
  approvalTimeoutAt?: number;
  expiryHours?: number;
  durationHours?: number;
  bundleId?: string;
  requestUrl?: string;
  reason?: string;
  isScopeUpgrade?: boolean;
  existingGrantedScopes?: string[];
  additionalAccessSummary?: string;
  metadata?: Record<string, unknown> | null;
  notificationOpenedAt?: number;
  notificationAcknowledged?: boolean;
}

type RequestStatus = "pending" | "handling" | "handled";

/** At most this many item decisions of one grouped request run at once. */
export const BUNDLE_DECISION_CONCURRENCY = 3;

export interface BundleDecisionOptions {
  modelProcessingAllowed?: boolean;
  negativeNetAcknowledgements?: Record<string, NegativeNetAcknowledgement>;
  bundleId?: string;
  bundleLabel?: string;
  /** The caller owns reporting; failures reject with an owner sentence. */
  quiet?: boolean;
  /** Replaces the generic success toast, e.g. "Kushal can now see ...". */
  successMessage?: string;
}

/** One progress state for a whole grouped decision. */
export interface BundleDecisionProgress {
  key: string;
  /** "decide" allows part of a request and declines the rest. */
  kind: "approve" | "deny" | "decide";
  done: number;
  total: number;
}
export type ConsentActionKind = "approve" | "deny" | "revoke";

export interface ConsentActionState {
  key: string;
  kind: ConsentActionKind;
  requestId?: string;
  scope?: string;
}

/**
 * Whether `action` is stopping this grant. Two people can hold the same scope,
 * so the scope alone decides only when either side has no request id.
 */
export function isStoppingGrant(
  action: ConsentActionState,
  scope?: string | null,
  requestId?: string | null,
): boolean {
  const wantedScope = String(scope || "").trim();
  if (action.kind !== "revoke" || !wantedScope) return false;
  if (action.scope !== wantedScope) return false;
  const wantedId = String(requestId || "").trim();
  return !wantedId || !action.requestId || action.requestId === wantedId;
}

export interface ConsentMutationDetail {
  action: ConsentActionKind;
  requestId?: string;
  scope?: string;
  source: "consent_actions";
  /** Paid approval remains inactive until reservation and staged preparation. */
  accessPending?: boolean;
}

interface UseConsentActionsOptions {
  /** User ID from auth context (replaces sessionStorage lookup) */
  userId?: string | null;
  /** Called after approve/deny/revoke completes successfully */
  onActionComplete?: (detail: ConsentMutationDetail) => void;
}

// ============================================================================
// Helpers: Scope detection and vault data endpoint
// ============================================================================

function getScopeDataEndpoint(scope: string): string | null {
  const scopeMap: Record<string, string> = {
    // Dynamic attr.* scopes (canonical)
    "attr.financial.*": "/api/vault/finance",
  };
  return scopeMap[scope] || null;
}

/** The message field of one error envelope, or null when there is none. */
function envelopeMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error === "string") {
      return parsed.error;
    }
    if (typeof parsed?.detail === "string") {
      return parsed.detail;
    }
    if (typeof parsed?.detail?.message === "string") {
      return parsed.detail.message;
    }
  } catch {
    // Not JSON: the caller keeps the raw body.
  }
  return null;
}

/**
 * Lift the message out of an error body so a JSON envelope never becomes the
 * thrown text.
 *
 * The Next.js routes wrap the backend body verbatim (`{ error: responseText }`)
 * and the backend raises `HTTPException(detail=...)`, so the message often
 * sits two envelopes deep: `{"error":"{\"detail\":\"...\"}"}`. Peel until a
 * plain string remains. What comes out is the backend's or the route's own
 * sentence, kept on the thrown error for the console and for callers; it is
 * never what the owner reads (see `ownerFacingConsentError`).
 */
function extractConsentActionError(errorText: string, fallback: string): string {
  let message = errorText;
  // Two envelopes is the real shape today; the bound only stops a pathological
  // body from looping.
  for (let depth = 0; depth < 3; depth += 1) {
    const inner = envelopeMessage(message);
    if (inner === null) break;
    message = inner;
  }
  return message || fallback;
}

/**
 * The error a quiet caller receives.
 *
 * A quiet caller owns the reporting and may put the message in front of the
 * owner (the chat transcript does), so the thrown message is the same
 * owner-facing sentence a toast would have shown: a sentence this hook wrote
 * verbatim, anything else the action's fallback. The peeled backend or route
 * sentence rides along as `cause` for the console and for callers that log
 * it; it is never the message.
 */
function quietConsentError(error: unknown, fallback: string): Error {
  return new OwnerFacingConsentError(ownerFacingConsentError(error, fallback), { cause: error });
}

/** Opens the access just allowed, where the owner can review or stop it. */
function viewAccessToast(requestId: string) {
  return buildDecisionViewToastOptions(buildConsentActiveAccessHref(requestId));
}

const APPROVE_FAILED = "Could not allow this. Nothing was shared.";
const APPROVE_UNCONFIRMED =
  "We could not confirm whether this was shared. Check Active before you try again.";
const APPROVED = "Allowed. They can open it now.";
const DENY_FAILED = "Could not decline this. Try again.";
const DENIED = "Declined. Nothing was shared.";
const DENY_ENDED = "This request has ended and is not sharing anything.";
const DENY_ALREADY_SHARED = "This was already allowed. Open Active to stop sharing.";
const REVOKE_FAILED = "Could not stop sharing. Try again.";
const REVOKE_ALREADY_ENDED = "This access had already ended. Nothing more to stop.";
const REVOKE_STILL_ON = "Sharing is still on. Try again.";
const REVOKE_UNCONFIRMED =
  "We could not confirm whether sharing stopped. Check Active, then try again.";

/** The lifecycle's stable error code, peeled from the route's envelopes. */
function envelopeCode(body: string): string | null {
  let current: unknown = body;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== "string") break;
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
    const record = current as { error?: unknown; detail?: unknown; code?: unknown } | null;
    const detail = record?.detail as { code?: unknown } | undefined;
    if (detail && typeof detail === "object" && typeof detail.code === "string") return detail.code;
    if (typeof record?.code === "string") return record.code;
    current = record?.error ?? record?.detail;
  }
  return null;
}

/**
 * The live grants for this scope (and person, when known), read from the
 * server without any cache. `null` when the read itself failed.
 */
async function readLiveGrants(
  userId: string,
  scope: string,
  counterpartId?: string | null,
): Promise<ConsentCenterEntry[] | null> {
  try {
    const idToken = await AuthService.getIdToken();
    if (!idToken) return null;
    const page = await ConsentCenterService.listEntries({
      idToken,
      userId,
      surface: "active",
      limit: 100,
      force: true,
    });
    if (page.has_more) return null;
    const holders = page.items.filter((entry) => entry.scope === scope);
    if (!counterpartId) return holders;
    const theirs = holders.filter((entry) => entry.counterpart_id === counterpartId);
    // Someone still holds this access but not under the id we were given. That
    // is not proof this person's access ended, so it stays unconfirmed.
    return theirs.length === 0 && holders.length > 0 ? null : theirs;
  } catch {
    return null;
  }
}

/**
 * Where one request stands on the server right now, read without any cache: shared, still
 * waiting, or neither. `null` when that cannot be told.
 */
async function readRequestState(
  userId: string,
  requestId: string,
): Promise<"shared" | "waiting" | "ended" | null> {
  try {
    const idToken = await AuthService.getIdToken();
    if (!idToken) return null;
    const read = (surface: "active" | "pending") =>
      ConsentCenterService.listEntries({ idToken, userId, surface, limit: 100, force: true });
    const [active, pending] = await Promise.all([read("active"), read("pending")]);
    // One row can stand for a whole request, whose items may have ended differently.
    const statusIn = (entry: ConsentCenterEntry) =>
      entry.bundle_items?.find((item) => item.request_id === requestId)?.status ??
      (entry.request_id === requestId || entry.chain_request_ids?.includes(requestId)
        ? entry.status
        : null);
    const isLive = (entry: ConsentCenterEntry) =>
      ["active", "approved", "granted"].includes(statusIn(entry) ?? "");
    if (active.items.some(isLive)) return "shared";
    if (active.has_more) return null;
    const status = pending.items.map(statusIn).find((value) => value !== null);
    if (status === undefined) return pending.has_more ? null : "ended";
    // A group still waiting on one item keeps the items that were already decided.
    if (["denied", "cancelled", "revoked", "expired"].includes(status)) return "ended";
    return ["pending", "request_pending", "sent", "preparing"].includes(status) ? "waiting" : null;
  } catch {
    return null;
  }
}

/**
 * The answer never arrived, so the server may or may not have done it. Our own web routes
 * answer 500 when they lose the server, so a 5xx is never proof that nothing happened.
 */
function isLostAnswer(response: Response | null): boolean {
  return response === null || response.status === 408 || response.status >= 500;
}

/** The server's answer, or `null` when the connection was lost before one arrived. */
async function answerOf(request: Promise<Response>): Promise<Response | null> {
  try {
    return await request;
  } catch (error) {
    console.warn("[Consent] No answer", { errorClass: error instanceof Error ? error.name : "UnknownError" });
    return null;
  }
}

/**
 * Why a stop failed, in words the owner can act on. A missing or expired
 * unlock is the common cause; anything else keeps the generic sentence.
 */
export function revokeFailureSentence(status: number, code?: string | null): string | null {
  if (status === 409 && code === "CONSENT_GRANT_AMBIGUOUS") {
    return "More than one person has this access, so nothing was stopped. Open the person in Consent and stop it there.";
  }
  if (status === 401) {
    return "Your unlock expired, so sharing did not stop. Unlock your vault, then try again.";
  }
  if (status === 429) {
    return "Too many changes at once, so sharing did not stop. Wait a moment, then try again.";
  }
  return null;
}
const NOTHING_TO_SHARE = "There is nothing to share for this yet. Nothing was shared.";

// ============================================================================
// Hook
// ============================================================================

export function useConsentActions(options: UseConsentActionsOptions = {}) {
  const { vaultKey, getVaultOwnerToken } = useVault();
  const { userId, onActionComplete } = options;
  const [activeActions, setActiveActions] = useState<ConsentActionState[]>([]);
  const [bundleProgress, setBundleProgress] =
    useState<BundleDecisionProgress | null>(null);
  const inflightActionPromises = useRef<Map<string, Promise<void>>>(new Map());

  // Track request status: ID -> "pending" | "handling" | "handled"
  // Using ref to persist across renders without causing re-renders
  const requestStatusMap = useRef<Map<string, RequestStatus>>(new Map());
  const { paidApprovals, paidApprovalKeys, paidPendingPayment } = usePaidApprovalState();

  const runWithActionLock = useCallback(
    (action: ConsentActionState, run: () => Promise<void>): Promise<void> => {
      const existing = inflightActionPromises.current.get(action.key);
      if (existing) return existing;

      setActiveActions((current) =>
        current.some((item) => item.key === action.key)
          ? current
          : [...current, action]
      );

      const promise = (async () => {
        try {
          await run();
        } finally {
          inflightActionPromises.current.delete(action.key);
          setActiveActions((current) =>
            current.filter((item) => item.key !== action.key)
          );
        }
      })();
      inflightActionPromises.current.set(action.key, promise);
      return promise;
    },
    []
  );

  const emitSuccessfulMutation = useCallback(
    (detail: Omit<ConsentMutationDetail, "source">) => {
      if (!userId) return;
      const eventDetail: ConsentMutationDetail = {
        ...detail,
        source: "consent_actions",
      };
      CacheSyncService.onConsentMutated(userId);
      onActionComplete?.(eventDetail);
      dispatchConsentStateChanged({ ...eventDetail });
    },
    [onActionComplete, userId]
  );

  const isRequestBusy = useCallback(
    (requestId?: string | null) => {
      const normalized = String(requestId || "").trim();
      if (!normalized) return false;
      return activeActions.some(
        (action) =>
          (action.kind === "approve" || action.kind === "deny") &&
          action.requestId === normalized
      );
    },
    [activeActions]
  );

  const isScopeBusy = useCallback(
    (scope?: string | null, requestId?: string | null) =>
      activeActions.some((action) => isStoppingGrant(action, scope, requestId)),
    [activeActions]
  );

  const activeAction = useMemo(() => activeActions[0] ?? null, [activeActions]);

  /**
   * Get current status of a request
   */
  const getRequestStatus = useCallback(
    (requestId: string): RequestStatus | undefined => {
      return requestStatusMap.current.get(requestId);
    },
    []
  );

  /**
   * Mark a request as being handled (blocks toast re-showing)
   */
  const markAsHandling = useCallback((requestId: string) => {
    requestStatusMap.current.set(requestId, "handling");
  }, []);

  /**
   * Mark a request as fully handled (can be cleaned up)
   */
  const markAsHandled = useCallback((requestId: string) => {
    requestStatusMap.current.set(requestId, "handled");
  }, []);

  /**
   * Mark a request as pending (shown but not actioned)
   */
  const markAsPending = useCallback((requestId: string) => {
    requestStatusMap.current.set(requestId, "pending");
  }, []);

  /**
   * Remove tracking for a request
   */
  const clearRequest = useCallback((requestId: string) => {
    requestStatusMap.current.delete(requestId);
  }, []);

  /**
   * Check if we should show a toast for this request
   */
  const shouldShowToast = useCallback((requestId: string): boolean => {
    const status = requestStatusMap.current.get(requestId);
    // Show only if not tracked yet
    return !status;
  }, []);

  /**
   * Check if we should dismiss a toast for this request
   * (Only dismiss if still "pending", not if "handling" or "handled")
   */
  const shouldDismissToast = useCallback((requestId: string): boolean => {
    const status = requestStatusMap.current.get(requestId);
    return status === "pending";
  }, []);

  /**
   * Approve a consent request with zero-knowledge export
   */
  const handleApprove = useCallback(
    (
      consent: PendingConsent,
      options?: {
        quiet?: boolean;
        modelProcessingAllowed?: boolean;
        negativeNetAcknowledgement?: NegativeNetAcknowledgement;
        /** Replaces the generic success toast, e.g. "Kushal can now see ...". */
        successMessage?: string;
      },
    ): Promise<void> => {
      const actionKey = `approve:${consent.id}`;
      return runWithActionLock(
        { key: actionKey, kind: "approve", requestId: consent.id },
        async () => {
      const toastId = consent.id;

      // Mark as handling immediately to block re-showing
      markAsHandling(consent.id);

      if (!userId || !vaultKey) {
        toast.error("Vault not unlocked. Unlock your vault to approve this request.", {
          id: toastId,
          
          duration: 6000,
          action: {
            label: "Unlock",
            onClick: () => {
              requestInternalAppNavigation({ href: ROUTES.KAI_HOME, scroll: false });
            },
          },
        });
        // Reset to pending if not unlocked
        markAsPending(consent.id);
        return;
      }

      const promise = (async () => {
        const vaultOwnerToken = getVaultOwnerToken();
        if (!vaultOwnerToken) {
          throw new OwnerFacingConsentError("Unlock your vault first.");
        }

        const paidMessage = await approvePaidOwnerTerms(
          consent,
          vaultOwnerToken,
          { paidApprovals, paidApprovalKeys, paidPendingPayment },
          message => new OwnerFacingConsentError(message),
          options?.modelProcessingAllowed === true,
          { userId, vaultKey, negativeNetAcknowledgement: options?.negativeNetAcknowledgement },
        );
        if (paidMessage) return paidMessage;

        let scopeData: Record<string, unknown> = {};
        let sourceContentRevision: number | undefined;
        let sourceManifestRevision: number | undefined;

        // PKM scopes: build export from encrypted PKM storage (BYOK)
        if (isPkmScope(consent.scope)) {
          try {
            await ensureFreshPlaidProjectionForScope({
              userId,
              scope: consent.scope,
              vaultKey,
              vaultOwnerToken,
            });
            const builtExport = await buildConsentExportForScope({
              userId,
              scope: consent.scope,
              vaultKey,
              vaultOwnerToken,
            });
            scopeData = builtExport.payload;
            sourceContentRevision = builtExport.sourceContentRevision;
            sourceManifestRevision = builtExport.sourceManifestRevision;
          } catch (err) {
            if (err instanceof PlaidExportRefreshError) {
              throw new OwnerFacingConsentError(err.message);
            }
            if (err instanceof SyntaxError) {
              console.error("[Consent] Failed to parse PKM blob after decrypt");
              throw new OwnerFacingConsentError(
                "Could not prepare this. Unlock your vault and try again."
              );
            }
            if (err instanceof ConsentExportNoDataError) {
              // The builder's sentences name what it could not build, in
              // developer words; the owner only needs to know nothing left.
              console.warn("[Consent] Export unavailable", err.diagnostics || { stage: "eligible_scope" });
              throw new OwnerFacingConsentError(NOTHING_TO_SHARE);
            }
            console.error("[Consent] PKM export build failed", { errorClass: err instanceof Error ? err.name : "UnknownError" });
            throw new OwnerFacingConsentError(
              "Could not load your saved details. Try again."
            );
          }
        }

        // Legacy vault/finance endpoint mapping
        const scopeDataEndpoint = getScopeDataEndpoint(consent.scope);
        if (scopeDataEndpoint && Object.keys(scopeData).length === 0) {
          // Identify which API method to call based on scope
          let dataResponse: Response | null = null;

          console.log("[NativeDebug] Fetching scope data for:", consent.scope);

          try {
            // Scope mapping to ApiService methods (food/professional removed; use PKM)
            if (consent.scope.includes("finance")) {
              // Legacy finance endpoint if needed
              console.warn("Finance scope: legacy endpoint not yet populated");
            }
          } catch (e: unknown) {
            console.error("[NativeDebug] ApiService.getData error:", e);
            // Proceed without data if fetch fails, but log it.
            // Are we throwing here? No, caught.
          }

          const response = dataResponse as Response | null;
          if (response?.ok) {
            console.log("[NativeDebug] Scope data fetched successfully");
            const data = await response.json();

            // Decrypt the data with vault key
            const { decryptData } = await import("@/lib/vault/encrypt");
            const decryptedFields: Record<string, unknown> = {};

            // Handle object format
            const preferences = data.preferences || data.data || {};

            if (
              preferences &&
              typeof preferences === "object" &&
              !Array.isArray(preferences)
            ) {
              for (const [fieldName, encryptedField] of Object.entries(
                preferences
              )) {
                try {
                  const field = encryptedField as {
                    ciphertext: string;
                    iv: string;
                    tag: string;
                    algorithm?: string;
                    encoding?: string;
                  };
                  const decrypted = await decryptData(
                    {
                      ciphertext: field.ciphertext,
                      iv: field.iv,
                      tag: field.tag,
                      encoding: (field.encoding || "base64") as "base64",
                      algorithm: (field.algorithm ||
                        "aes-256-gcm") as "aes-256-gcm",
                    },
                    vaultKey
                  );
                  decryptedFields[fieldName] = JSON.parse(decrypted);
                } catch (err) {
                  console.warn(`Failed to decrypt field: ${fieldName}`, err);
                }
              }
            } else if (Array.isArray(preferences)) {
              // Array format (legacy)
              for (const field of preferences) {
                try {
                  const decrypted = await decryptData(
                    {
                      ciphertext: field.ciphertext,
                      iv: field.iv,
                      tag: field.tag,
                      encoding: "base64",
                      algorithm: "aes-256-gcm",
                    },
                    vaultKey
                  );
                  decryptedFields[field.field_name] = JSON.parse(decrypted);
                } catch {
                  console.warn(`Failed to decrypt field: ${field.field_name}`);
                }
              }
            }

            scopeData = decryptedFields;
          } else {
            // On native, specific endpoints might not exist yet for all scopes.
            // We gracefully handle failure, but for 'Food' and 'Professional' it should work.
            console.warn(
              "[NativeDebug] Failed to fetch scope data or scope not supported:",
              consent.scope
            );
          }
        }

        if (Object.keys(scopeData).length === 0 && !isPkmScope(consent.scope) && !getScopeDataEndpoint(consent.scope)) {
          console.info("[Consent] Unknown scope, approving with empty export:", consent.scope);
        }

        console.log("[NativeDebug] Generating export key...");
        // Generate export key and encrypt
        const { generateExportKey, encryptForExport, wrapExportKeyForConnector } = await import(
          "@/lib/vault/export-encrypt"
        );
        const {
          buildConsentExportAadV2,
          buildConsentExportEnvelopeSubmissionV2,
          canonicalConsentExportAad,
          canonicalConsentExportJson,
        } = await import("@/lib/consent/export-envelope-v2");
        const consentMetadata =
          consent.metadata && typeof consent.metadata === "object"
            ? (consent.metadata as Record<string, unknown>)
            : {};
        const connectorPublicKey =
          typeof consentMetadata.connector_public_key === "string"
            ? consentMetadata.connector_public_key
            : "";
        const connectorKeyId =
          typeof consentMetadata.connector_key_id === "string"
            ? consentMetadata.connector_key_id
            : undefined;
        const requesterActorType =
          typeof consentMetadata.requester_actor_type === "string"
            ? consentMetadata.requester_actor_type
            : "";
        const requestSource =
          typeof consentMetadata.request_source === "string"
            ? consentMetadata.request_source
            : "";
        const isDeveloperRequest =
          Boolean(connectorPublicKey) ||
          requesterActorType === "developer" ||
          requestSource === "developer_api_v1";
        if (isDeveloperRequest && !connectorPublicKey) {
          throw new OwnerFacingConsentError(
            "This app needs to send the request again before you can allow it."
          );
        }
        const exportKey = await generateExportKey();
        const requestedDurationHours =
          consent.durationHours ||
          (typeof consentMetadata.expiry_hours === "number"
            ? consentMetadata.expiry_hours
            : Number(consentMetadata.expiry_hours || 24));
        const exportAad = isDeveloperRequest
          ? await buildConsentExportAadV2({
              appId: String(consentMetadata.developer_app_id || ""),
              grantId: consent.id,
              machineScope: consent.scope,
              scopeHandle: String(consentMetadata.scope_handle || ""),
              connectorPublicKey,
              expiresAtMs: Date.now() + requestedDurationHours * 60 * 60 * 1000,
            })
          : null;
        const encrypted = await encryptForExport(
          JSON.stringify(scopeData),
          exportKey,
          exportAad ? { additionalData: canonicalConsentExportAad(exportAad) } : undefined
        );
        const exportEnvelope = exportAad
          ? await buildConsentExportEnvelopeSubmissionV2({
              aad: exportAad,
              ciphertextBase64: encrypted.ciphertext,
            })
          : undefined;
        const wrappedKeyBundle = connectorPublicKey
          ? await wrapExportKeyForConnector({
              exportKeyHex: exportKey,
              connectorPublicKey,
              connectorKeyId,
              additionalData: exportEnvelope
                ? canonicalConsentExportJson(exportEnvelope)
                : undefined,
            })
          : null;

        console.log("[NativeDebug] Submitting approval to backend...");
        // Send to server
        const response = await answerOf(ApiService.approvePendingConsent({
          userId,
          requestId: consent.id,
          vaultOwnerToken,
          encryptedData: encrypted.ciphertext,
          encryptedIv: encrypted.iv,
          encryptedTag: encrypted.tag,
          wrappedExportKey: wrappedKeyBundle?.wrappedExportKey,
          wrappedKeyIv: wrappedKeyBundle?.wrappedKeyIv,
          wrappedKeyTag: wrappedKeyBundle?.wrappedKeyTag,
          senderPublicKey: wrappedKeyBundle?.senderPublicKey,
          wrappingAlg: wrappedKeyBundle?.wrappingAlg,
          connectorKeyId: wrappedKeyBundle?.connectorKeyId,
          sourceContentRevision,
          sourceManifestRevision,
          durationHours: consent.durationHours,
          modelProcessingAllowed: options?.modelProcessingAllowed === true,
          exportEnvelope,
        }));
        const allowed = options?.successMessage || APPROVED;
        if (response?.ok) return allowed;

        // "Nothing was shared" is a promise, so ask the server before making it. A second try
        // is also refused when the first one went through.
        const state = await readRequestState(userId, consent.id);
        if (state === "shared") return allowed;
        // After a lost answer even "still waiting" proves nothing: the server may be mid-way.
        const refused =
          response !== null && !isLostAnswer(response) &&
          (state !== null || ![404, 409, 410].includes(response.status));
        if (!refused) {
          throw new OwnerFacingConsentError(APPROVE_UNCONFIRMED);
        }
        throw new Error(extractConsentActionError(await response.text(), APPROVE_FAILED));
      })();

      if (!options?.quiet) {
        toast.promise(promise, {
          id: toastId,
          loading: "Allowing...",
          success: (data) => ({
            message: data,
            ...(paidPendingPayment.current.has(consent.id)
              ? {}
              : viewAccessToast(consent.id)),
          }),
          error: (err) => ownerFacingConsentError(err, APPROVE_FAILED),
          duration: 3000,
        });
      }

      try {
        await promise;
        markAsHandled(consent.id);
        emitSuccessfulMutation({
          action: "approve",
          requestId: consent.id,
          ...(paidPendingPayment.current.has(consent.id) ? { accessPending: true } : {}),
        });
      } catch (err) {
        console.error("Error approving consent", { errorClass: err instanceof Error ? err.name : "UnknownError" });
        markAsPending(consent.id);
        if (options?.quiet) {
          throw quietConsentError(err, APPROVE_FAILED);
        }
      }
        }
      );
    },
    [
      emitSuccessfulMutation,
      getVaultOwnerToken, paidApprovalKeys, paidApprovals, paidPendingPayment,
      markAsHandled,
      markAsHandling,
      markAsPending,
      runWithActionLock,
      userId,
      vaultKey,
    ]
  );

  /**
   * Deny a consent request
   */
  const handleDeny = useCallback(
    (requestId: string, options?: { quiet?: boolean }): Promise<void> => {
      const actionKey = `deny:${requestId}`;
      return runWithActionLock(
        { key: actionKey, kind: "deny", requestId },
        async () => {
      const toastId = requestId;

      if (!userId) return;

      // Mark as handling immediately
      markAsHandling(requestId);

      const promise = (async () => {
        const vaultOwnerToken = getVaultOwnerToken();
        if (!vaultOwnerToken) {
          throw new OwnerFacingConsentError("Unlock your vault first.");
        }

        const response = await answerOf(ApiService.denyPendingConsent({
          userId,
          requestId,
          vaultOwnerToken,
        }));
        if (response?.ok) return DENIED;

        const state = await readRequestState(userId, requestId);
        if (state === "ended") return DENY_ENDED;
        if (state === "shared") throw new OwnerFacingConsentError(DENY_ALREADY_SHARED);
        throw new Error(extractConsentActionError((await response?.text()) ?? "", DENY_FAILED));
      })();

      if (!options?.quiet) {
        toast.promise(promise, {
          id: toastId,
          loading: "Declining...",
          success: (data) => data,
          error: (err) => ownerFacingConsentError(err, DENY_FAILED),
          duration: 3000,
        });
      }

      try {
        await promise;
        markAsHandled(requestId);
        emitSuccessfulMutation({ action: "deny", requestId });
      } catch (err) {
        console.error("Error denying consent:", err);
        markAsPending(requestId);
        if (options?.quiet) {
          throw quietConsentError(err, DENY_FAILED);
        }
      }
        }
      );
    },
    [
      emitSuccessfulMutation,
      getVaultOwnerToken,
      markAsHandled,
      markAsHandling,
      markAsPending,
      runWithActionLock,
      userId,
    ]
  );

  /**
   * Decide every item of one grouped request.
   *
   * Each item is still its own server call, because each is its own decision
   * (there is no bulk decision endpoint). They used to run strictly one after
   * another; now at most BUNDLE_DECISION_CONCURRENCY run at once and the
   * caller sees one progress state for the whole request. Every item settles,
   * so a partial failure says how many went through instead of stopping at
   * the first failure and leaving the rest undecided without a word.
   */
  const settleBundle = useCallback(
    async (
      kind: BundleDecisionProgress["kind"],
      requestIds: string[],
      runOne: (index: number) => Promise<void>,
      options: BundleDecisionOptions,
    ): Promise<void> => {
      const total = requestIds.length;
      const progressKey =
        options.bundleId || `bundle-${requestIds[0] || kind}`;
      const failed = kind === "deny" ? DENY_FAILED : APPROVE_FAILED;
      const verb = kind === "approve" ? "Allowing" : kind === "deny" ? "Declining" : "Saving";
      const report = (done: number) => {
        setBundleProgress({ key: progressKey, kind, done, total });
        if (!options.quiet && total > 1) {
          toast.loading(`${verb} ${Math.min(done + 1, total)} of ${total}...`, {
            id: progressKey,
          });
        }
      };
      report(0);
      if (!options.quiet && total <= 1) {
        toast.loading(`${verb}...`, { id: progressKey });
      }
      try {
        const indexes = requestIds.map((_, index) => index);
        const results = await settleWithConcurrency(
          indexes,
          BUNDLE_DECISION_CONCURRENCY,
          runOne,
          (done) => report(done),
        );
        const failures = results.filter((result) => !result.ok);
        if (failures.length === 0) {
          if (!options.quiet) {
            const awaitingBuyerPayment = requestIds.some((id) =>
              paidPendingPayment.current.has(id),
            );
            const activatedPaidShare =
              !awaitingBuyerPayment &&
              requestIds.some((id) => paidApprovals.current.has(id));
            toast.success(
              (awaitingBuyerPayment
                ? "Approved. Waiting for payment before sharing."
                : activatedPaidShare
                  ? "Shared. Access is active now."
                  : options.successMessage) ||
                (kind === "approve"
                  ? "Allowed. They can open it now."
                  : kind === "deny"
                    ? "Declined. Nothing was shared."
                    : "Shared what you chose. The rest was declined."),
              {
                id: progressKey,
                duration: 3000,
                // The allowed items come first, so this names a live access.
                ...(kind !== "deny" && !awaitingBuyerPayment
                  ? viewAccessToast(requestIds[0]!)
                  : {}),
              },
            );
          }
          return;
        }
        // One item nobody can vouch for outweighs the rest: "try again" or "nothing was
        // shared" would be a guess about it.
        const errors = failures.map((failure) => (failure.ok ? null : failure.error));
        const unconfirmed = errors.find(
          (error) => error instanceof Error && error.message === APPROVE_UNCONFIRMED,
        );
        const firstError = unconfirmed ?? errors[0];
        const succeeded = total - failures.length;
        const message =
          unconfirmed !== undefined
            ? APPROVE_UNCONFIRMED
            : succeeded > 0
            ? kind === "approve"
              ? `${requestIds.some((id) => paidPendingPayment.current.has(id)) ? "Approved" : "Shared"} ${succeeded} of ${total}. Try the rest again.`
              : kind === "deny"
                ? `Declined ${succeeded} of ${total}. Try the rest again.`
                : `Saved ${succeeded} of ${total} choices. Try the rest again.`
            : ownerFacingConsentError(firstError, failed);
        if (!options.quiet) {
          toast.error(message, { id: progressKey, duration: 5000 });
        }
        throw new OwnerFacingConsentError(message, { cause: firstError });
      } finally {
        setBundleProgress((current) =>
          current?.key === progressKey ? null : current,
        );
      }
    },
    [paidApprovals, paidPendingPayment]
  );

  const handleApproveBundle = useCallback(
    async (
      consents: PendingConsent[],
      options: BundleDecisionOptions = {}
    ): Promise<void> => {
      if (!userId || consents.length === 0) return;
      if (!vaultKey) {
        // handleApprove answers a locked vault with a toast and no error,
        // which a grouped caller would read as success. Refuse up front;
        // callers prompt the unlock before they get here.
        throw new Error("Unlock your vault first.");
      }
      const resolvedOptions: BundleDecisionOptions = options.successMessage
        ? options
        : {
            ...options,
            successMessage: formatPendingConsentsAllowFeedback(consents),
          };
      await settleBundle(
        "approve",
        consents.map((consent) => consent.id),
        (index) =>
          handleApprove(consents[index]!, {
            quiet: true,
            modelProcessingAllowed: resolvedOptions.modelProcessingAllowed,
            negativeNetAcknowledgement: resolvedOptions.negativeNetAcknowledgements?.[consents[index]!.id],
          }),
        resolvedOptions
      );
    },
    [handleApprove, settleBundle, userId, vaultKey]
  );

  const handleDenyBundle = useCallback(
    async (
      requestIds: string[],
      options: BundleDecisionOptions = {}
    ): Promise<void> => {
      if (!userId || requestIds.length === 0) return;
      await settleBundle(
        "deny",
        requestIds,
        (index) => handleDeny(requestIds[index]!, { quiet: true }),
        options
      );
    },
    [handleDeny, settleBundle, userId]
  );

  /**
   * Allow part of one grouped request and decline the rest (acceptance R5).
   *
   * The owner chose which items to share; each chosen item goes through the
   * same per-item approve call as a whole-request Allow, each other item
   * through the per-item deny call, all under one bounded settle and one
   * progress state. The requester's card then reads "partly shared" from the
   * items' own statuses. With nothing held back it is a plain Allow, and with
   * nothing chosen a plain decline.
   */
  const handleDecideBundle = useCallback(
    async (
      allow: PendingConsent[],
      denyRequestIds: string[],
      options: BundleDecisionOptions = {}
    ): Promise<void> => {
      if (!userId) return;
      if (!denyRequestIds.length) return handleApproveBundle(allow, options);
      if (!allow.length) return handleDenyBundle(denyRequestIds, options);
      if (!vaultKey) {
        // Same refusal as a whole Allow: nothing is decided until it can all be.
        throw new Error("Unlock your vault first.");
      }
      await settleBundle(
        "decide",
        [...allow.map((consent) => consent.id), ...denyRequestIds],
        (index) =>
          index < allow.length
            ? handleApprove(allow[index]!, {
                quiet: true,
                modelProcessingAllowed: options.modelProcessingAllowed,
                negativeNetAcknowledgement: options.negativeNetAcknowledgements?.[allow[index]!.id],
              })
            : handleDeny(denyRequestIds[index - allow.length]!, { quiet: true }),
        options
      );
    },
    [handleApprove, handleApproveBundle, handleDeny, handleDenyBundle, settleBundle, userId, vaultKey]
  );

  /**
   * Revoke an active consent
   * For VAULT_OWNER scope, this will also lock the vault
   */
  const handleRevoke = useCallback(
    (
      scope: string,
      requestId?: string | null,
      options?: {
        quiet?: boolean;
        /** Whose access this is; lets a stale request id be re-targeted safely. */
        counterpartId?: string | null;
      },
    ): Promise<void> => {
      const normalizedScope = scope.trim();
      const normalizedRequestId = String(requestId || "").trim() || undefined;
      // Two people can hold the same scope; the lock is per grant, not per scope.
      const actionKey = `revoke:${normalizedScope}:${normalizedRequestId ?? ""}`;
      return runWithActionLock(
        {
          key: actionKey,
          kind: "revoke",
          scope: normalizedScope,
          requestId: normalizedRequestId,
        },
        async () => {
      if (!userId) return;

      const sendRevoke = (targetRequestId: string | undefined) =>
        ApiService.revokeConsent({
          userId,
          scope: normalizedScope,
          requestId: targetRequestId,
          // Revoke is consent-gated; always include the VAULT_OWNER token explicitly.
          // (On native builds, relying on sessionStorage can be flaky across webview lifecycles.)
          token: getVaultOwnerToken() || "",
        });
      const failure = async (response: Response): Promise<never> => {
        const errorText = await response.text();
        const detail = new Error(extractConsentActionError(errorText, REVOKE_FAILED));
        const sentence = revokeFailureSentence(response.status, envelopeCode(errorText));
        if (sentence) throw new OwnerFacingConsentError(sentence, { cause: detail });
        throw detail;
      };

      const promise = (async (): Promise<{ lockVault?: boolean; alreadyEnded?: boolean }> => {
        const response = await answerOf(sendRevoke(normalizedRequestId));
        if (response?.ok) return response.json();
        if (response === null || isLostAnswer(response)) {
          // It may have stopped anyway. Locking the vault needs the server's own word, though.
          const now = normalizedScope === "vault.owner" || normalizedScope === "VAULT_OWNER"
            ? null
            : await readLiveGrants(userId, normalizedScope, options?.counterpartId);
          if (now?.length === 0) return { lockVault: false };
          if (
            normalizedRequestId &&
            now?.some((entry) =>
              entry.request_id === normalizedRequestId ||
              entry.chain_request_ids?.includes(normalizedRequestId))
          ) {
            throw new OwnerFacingConsentError(REVOKE_STILL_ON);
          }
          // A plain 500 keeps "could not stop": wrong at worst on the side of trying again.
          if (response?.status === 500) return failure(response);
          throw new OwnerFacingConsentError(REVOKE_UNCONFIRMED);
        }
        const errorText = await response.clone().text().catch(() => "");
        // Only the lifecycle's own "no live grant matched" may lead to "already
        // ended", and only after the server confirms nothing live remains. A
        // bare 404 (missing route or proxy) is an ordinary failure.
        if (response.status !== 404 || envelopeCode(errorText) !== "CONSENT_GRANT_NOT_FOUND") {
          return failure(response);
        }
        const live = await readLiveGrants(userId, normalizedScope, options?.counterpartId);
        if (live === null) {
          throw new OwnerFacingConsentError(REVOKE_UNCONFIRMED);
        }
        if (live.length === 0) return { lockVault: false, alreadyEnded: true };
        const renewed = live.length === 1 ? String(live[0]?.request_id || "").trim() : "";
        // A renewed grant for the same person keeps the scope with a new
        // request id. Stop that exact grant once, and only when the person is
        // known; otherwise say plainly that sharing is still on.
        if (options?.counterpartId && renewed && renewed !== normalizedRequestId) {
          const retry = await answerOf(sendRevoke(renewed));
          if (retry?.ok) return retry.json();
          if (retry === null || isLostAnswer(retry)) {
            throw new OwnerFacingConsentError(REVOKE_UNCONFIRMED);
          }
          return failure(retry);
        }
        throw new OwnerFacingConsentError(REVOKE_STILL_ON);
      })();

      if (!options?.quiet) {
        toast.promise(promise, {
          id: actionKey,
          loading: "Stopping...",
          success: (result: { alreadyEnded?: boolean } | undefined) =>
            result?.alreadyEnded ? REVOKE_ALREADY_ENDED : "Sharing stopped.",
          error: (err) => ownerFacingConsentError(err, REVOKE_FAILED),
          duration: 3000,
        });
      }

      try {
        const result = await promise;
        
        // If VAULT_OWNER was revoked, lock the vault
        if (result.lockVault) {
          // Dispatch event so VaultContext can react. Scope it to the account
          // that started this revoke: a response that resolves after the
          // signed-in account changed must not lock the replacement session.
          window.dispatchEvent(new CustomEvent("vault-lock-requested", {
            detail: { reason: "VAULT_OWNER token revoked", userId }
          }));
          
          toast.info("Vault locked", {
            
            duration: 5000,
          });
        }
        
        emitSuccessfulMutation({
          action: "revoke",
          scope: normalizedScope,
          requestId: normalizedRequestId,
        });
      } catch (err) {
        console.error("Error revoking consent:", err);
        // Quiet callers own the reporting, so they have to be told. Without
        // this the promise resolves identically whether the grant was revoked
        // or the request 500'd, and a caller that speaks the outcome -- the
        // agent handler does -- would tell someone their access was taken
        // back when it was not. handleDeny already rethrows under `quiet`
        // for the same reason.
        if (options?.quiet) {
          throw quietConsentError(err, REVOKE_FAILED);
        }
      }
        }
      );
    },
    [emitSuccessfulMutation, getVaultOwnerToken, runWithActionLock, userId]
  );

  return {
    // Actions
    handleApprove,
    handleApproveBundle,
    handleDecideBundle,
    handleDeny,
    handleDenyBundle,
    handleRevoke,
    activeAction,
    activeActions,
    bundleProgress,
    isRequestBusy,
    isScopeBusy,

    // Status management
    getRequestStatus,
    markAsPending,
    markAsHandling,
    markAsHandled,
    clearRequest,
    shouldShowToast,
    shouldDismissToast,
  };
}
