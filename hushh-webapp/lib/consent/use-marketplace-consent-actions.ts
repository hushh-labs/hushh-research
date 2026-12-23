"use client";

/**
 * Marketplace Consent Actions Hook
 * ================================
 *
 * The shared `/one/consent` Access Manager renders Information Marketplace access
 * requests via the backend `MarketplaceCenterContributor`. Those rows carry
 * `metadata.request_source === "marketplace_access_request"` (see
 * `marketplace-consent.ts`).
 *
 * The generic `useConsentActions` hook approves through the developer-consent
 * pipeline, which is the WRONG backend for a marketplace slice: delivery is
 * end-to-end encrypted and must go through the dedicated marketplace approve
 * endpoint plus an envelope publish (build the slice's safe-summary export ->
 * seal it to the buyer's recipient key -> post ciphertext only). This mirrors
 * `use-one-location-consent-actions.ts`, which does the same for One Location.
 *
 * Blind relay: only the safe-summary projection of the slice is ever built, and
 * it is encrypted on-device before it leaves the browser. The server stores and
 * relays ciphertext only.
 *
 * Every successful action dispatches `CONSENT_STATE_CHANGED_EVENT` so the
 * consent center and the marketplace page stay in sync.
 */

import { useCallback, useMemo, useRef, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { useVault } from "@/lib/vault/vault-context";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import {
  parseMarketplaceConsentEntry,
  type MarketplaceConsentEntryRef,
} from "@/lib/consent/marketplace-consent";
import { OneMarketplaceService } from "@/lib/one-marketplace/service";
import { AuthService } from "@/lib/services/auth-service";
import { ScopeCommerceService, commerceReadinessCopy } from "@/lib/services/scope-commerce-service";
import { prepareAndStagePaidScopeExport } from "@/lib/consent/scope-commerce-export";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { sealSliceForRequest } from "@/lib/one-marketplace/seal-delivery";
import {
  isStoppingGrant,
  type ConsentActionKind,
  type ConsentActionState,
} from "@/lib/consent/use-consent-actions";

/**
 * Minimal shape the hook needs from a `ConsentCenterEntry`. Structural so the
 * hook does not import the full consent-center service types.
 */
export interface MarketplaceConsentActionEntry {
  id: string;
  request_id?: string | null;
  scope?: string | null;
  scope_description?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface UseMarketplaceConsentActionsOptions {
  /** User ID from auth context. Required to build the slice export. */
  userId?: string | null;
  /** Called after a marketplace action completes successfully. */
  onActionComplete?: () => void;
}

function actionError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function useMarketplaceConsentActions(
  options: UseMarketplaceConsentActionsOptions = {},
) {
  const { vaultKey, getVaultOwnerToken } = useVault();
  const { userId, onActionComplete } = options;
  const [activeActions, setActiveActions] = useState<ConsentActionState[]>([]);
  const inflight = useRef<Map<string, Promise<void>>>(new Map());
  const approvalKeys = useRef(new Map<string, string>());

  const runWithLock = useCallback(
    (action: ConsentActionState, run: () => Promise<void>): Promise<void> => {
      const existing = inflight.current.get(action.key);
      if (existing) return existing;

      setActiveActions((current) =>
        current.some((item) => item.key === action.key)
          ? current
          : [...current, action],
      );

      const promise = (async () => {
        try {
          await run();
        } finally {
          inflight.current.delete(action.key);
          setActiveActions((current) =>
            current.filter((item) => item.key !== action.key),
          );
        }
      })();
      inflight.current.set(action.key, promise);
      return promise;
    },
    [],
  );

  const emitComplete = useCallback(
    (detail: { action: ConsentActionKind; requestId?: string; scope?: string }) => {
      onActionComplete?.();
      dispatchConsentStateChanged({
        action: detail.action,
        requestId: detail.requestId,
        scope: detail.scope,
        source: "marketplace_consent_actions",
      });
    },
    [onActionComplete],
  );

  const isRequestBusy = useCallback(
    (requestId?: string | null) => {
      const normalized = String(requestId || "").trim();
      if (!normalized) return false;
      return activeActions.some(
        (action) =>
          (action.kind === "approve" || action.kind === "deny") &&
          action.requestId === normalized,
      );
    },
    [activeActions],
  );

  const isScopeBusy = useCallback(
    (scope?: string | null, requestId?: string | null) =>
      activeActions.some((action) => isStoppingGrant(action, scope, requestId)),
    [activeActions],
  );

  const activeAction = useMemo(() => activeActions[0] ?? null, [activeActions]);

  const requireToken = useCallback((): string | null => {
    const token = getVaultOwnerToken();
    if (!token) {
      toast.error("Unlock your vault to manage this marketplace request.");
      return null;
    }
    return token;
  }, [getVaultOwnerToken]);

  /**
   * Approve a marketplace access request: fetch the buyer's recipient key, build
   * the slice's safe-summary export, seal it to the buyer on-device, and post the
   * ciphertext envelope with the approval. Only the seller (owner role) can do
   * this; the backend approve endpoint is owner-scoped.
   */
  const handleApprove = useCallback(
    (entry: MarketplaceConsentActionEntry, durationHours?: number): Promise<void> => {
      const ref: MarketplaceConsentEntryRef = parseMarketplaceConsentEntry(entry);
      const requestId = ref.requestId;
      if (!requestId) {
        toast.error("This marketplace request can no longer be opened here.");
        return Promise.resolve();
      }
      const actionKey = `approve:${requestId}`;
      return runWithLock(
        { key: actionKey, kind: "approve", requestId },
        async () => {
          if (!userId || !vaultKey) {
            toast.error("Unlock your vault to approve this request.");
            return;
          }
          const vaultOwnerToken = requireToken();
          if (!vaultOwnerToken) return;
          const epoch = snapshotVaultSessionEpoch();
          const requireCurrent = () => { if (!isVaultSessionEpochCurrent(epoch)) throw new Error("Your vault session changed. Review this request again."); };

          const promise = (async () => {
            if (ref.scopeHandle || entry.metadata?.commercial_required === true) {
              const firebaseToken = await AuthService.getIdToken();
              requireCurrent();
              if (!firebaseToken) throw new Error("Sign in again before reviewing this request.");
              const state = await ScopeCommerceService.scopeRequest(firebaseToken, requestId);
              requireCurrent();
              if (state.role !== "owner") throw new Error("Open this request in the information owner's account.");
              if (state.tariff && state.tariff.price_cents > 0) {
                const readiness = await ScopeCommerceService.readiness(firebaseToken);
                requireCurrent();
                if (!readiness.capabilities.approve_paid_request) throw new Error(commerceReadinessCopy(readiness));
                let key = approvalKeys.current.get(requestId);
                if (!key) { key = crypto.randomUUID(); approvalKeys.current.set(requestId, key); }
                const approval = await ScopeCommerceService.approveInactive(vaultOwnerToken, requestId, durationHours ? durationHours * 3600 : state.duration_seconds, key);
                requireCurrent();
                const latest = approval.status === "approved_funded"
                  ? await ScopeCommerceService.scopeRequest(firebaseToken, requestId)
                  : state;
                requireCurrent();
                const activePurchase = latest.purchase ?? state.purchase;
                if (activePurchase && (activePurchase.status === "reserved" || activePurchase.status === "preparing")) {
                  await prepareAndStagePaidScopeExport({
                    purchaseId: activePurchase.id,
                    userId,
                    vaultKey,
                    vaultOwnerToken,
                    machineScope: latest.machine_scope || state.machine_scope,
                    activateOnStage: true,
                  });
                  return "Shared. Access is active now.";
                }
                if (activePurchase && (activePurchase.status === "staged" || activePurchase.status === "active" || activePurchase.status === "armed")) {
                  return "Shared. Access is active now.";
                }
                return "Terms approved. Waiting for buyer payment before sharing.";
              }
              if (entry.metadata?.commercial_required === true) throw new Error("Refresh this paid request before continuing.");
            }
            requireCurrent();
            const envelope = await sealSliceForRequest({
              userId,
              vaultKey,
              vaultOwnerToken,
              requestId,
              domain: ref.domain,
              scopeHandle: ref.scopeHandle,
              sliceName: ref.sliceName,
            });
            requireCurrent();
            await OneMarketplaceService.approveRequest({
              vaultOwnerToken,
              requestId,
              envelope,
            });
            return "Approved and encrypted slice delivered.";
          })();

          toast.promise(promise, {
            id: actionKey,
            loading: "Approving and delivering slice...",
            success: (message) => `✅ ${message}`,
            error: (error) => `❌ ${actionError(error, "Could not approve request.")}`,
            duration: 3000,
          });

          try {
            await promise;
            emitComplete({ action: "approve", requestId });
          } catch (error) {
            console.error("[MarketplaceConsent] approve failed:", error);
            throw error;
          }
        },
      );
    },
    [emitComplete, requireToken, runWithLock, userId, vaultKey],
  );

  /** Deny a marketplace access request. */
  const handleDeny = useCallback(
    (entry: MarketplaceConsentActionEntry): Promise<void> => {
      const ref = parseMarketplaceConsentEntry(entry);
      const requestId = ref.requestId;
      if (!requestId) {
        toast.error("This marketplace request can no longer be opened here.");
        return Promise.resolve();
      }
      const actionKey = `deny:${requestId}`;
      return runWithLock(
        { key: actionKey, kind: "deny", requestId },
        async () => {
          const vaultOwnerToken = requireToken();
          if (!vaultOwnerToken) return;

          const promise = (async () => {
            await OneMarketplaceService.denyRequest({ vaultOwnerToken, requestId });
            return "Request denied.";
          })();

          toast.promise(promise, {
            id: actionKey,
            loading: "Denying marketplace request...",
            success: (message) => `❌ ${message}`,
            error: (error) => `❌ ${actionError(error, "Could not deny request.")}`,
            duration: 3000,
          });

          try {
            await promise;
            emitComplete({ action: "deny", requestId });
          } catch (error) {
            console.error("[MarketplaceConsent] deny failed:", error);
            throw error;
          }
        },
      );
    },
    [emitComplete, requireToken, runWithLock],
  );

  /**
   * Revoke a previously approved marketplace access request: withdraw the buyer's
   * access and delete any delivered ciphertext server-side. Owner-scoped (only the
   * seller who granted can revoke). Keyed by scope so the shared consent center's
   * scope-level revoke spinner (`isScopeBusy`) lights up correctly.
   */
  const handleRevoke = useCallback(
    (entry: MarketplaceConsentActionEntry, options?: { quiet?: boolean }): Promise<void> => {
      const ref = parseMarketplaceConsentEntry(entry);
      const requestId = ref.requestId;
      if (!requestId) {
        if (options?.quiet) return Promise.reject(new Error("This marketplace request can no longer be opened here."));
        toast.error("This marketplace request can no longer be opened here.");
        return Promise.resolve();
      }
      const scope = String(entry.scope || "").trim();
      const actionKey = `revoke:${requestId}`;
      return runWithLock(
        { key: actionKey, kind: "revoke", requestId, scope },
        async () => {
          const vaultOwnerToken = options?.quiet ? getVaultOwnerToken() : requireToken();
          if (!vaultOwnerToken) {
            if (options?.quiet) throw new Error("Unlock your vault to stop sharing.");
            return;
          }

          const promise = (async () => {
            await OneMarketplaceService.revokeRequest({ vaultOwnerToken, requestId });
            return "Access revoked.";
          })();

          if (!options?.quiet) toast.promise(promise, {
            id: actionKey,
            loading: "Revoking marketplace access...",
            success: (message) => `✅ ${message}`,
            error: (error) => `❌ ${actionError(error, "Could not revoke access.")}`,
            duration: 3000,
          });

          try {
            await promise;
            emitComplete({ action: "revoke", requestId, scope });
          } catch (error) {
            console.error("[MarketplaceConsent] revoke failed:", error);
            if (options?.quiet) throw new Error("Could not stop sharing. Try again.");
            throw error;
          }
        },
      );
    },
    [emitComplete, getVaultOwnerToken, requireToken, runWithLock],
  );

  return {
    handleApprove,
    handleDeny,
    handleRevoke,
    activeAction,
    activeActions,
    isRequestBusy,
    isScopeBusy,
  };
}
