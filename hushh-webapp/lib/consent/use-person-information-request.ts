"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { REQUEST_DURATION_OPTIONS } from "@/lib/agent/action-directive-summary";
import { PersonProfileService, InformationRequestAlreadyPendingError, type InformationRequestBundle } from "@/lib/services/person-profile-service";
import { OneKycClientZkService } from "@/lib/services/one-kyc-client-zk-service";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";

export type PersonInformationDraft = {
  scopeRefs: string[];
  purpose: string;
  durationHours: number;
  priceBinding?: string;
};

/** One explicit-confirmation submission path for Profile and inline Chat.
 * Keys and credentials stay in this mount's memory. Retries of an unchanged
 * draft reconcile a lost acknowledgement instead of creating another request.
 */
export function usePersonInformationRequest(personRef: string, { preventPendingDuplicate = false, mirrorToPeople = false }: { preventPendingDuplicate?: boolean; mirrorToPeople?: boolean } = {}) {
  const { user, userId } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  const duplicate = useRef<string | null>(null);
  const available = Boolean(user && personRef && isVaultUnlocked && vaultKey && vaultOwnerToken);

  useEffect(() => {
    generation.current += 1;
    abortRef.current?.abort();
    inFlight.current = false;
    retry.current = null;
    duplicate.current = null;
    setPending(false);
    setError(null);
    return () => {
      generation.current += 1;
      abortRef.current?.abort();
    };
  }, [personRef, userId, vaultKey, isVaultUnlocked, preventPendingDuplicate]);

  function fingerprintOf(draft: PersonInformationDraft): string {
    return JSON.stringify([
      userId,
      personRef,
      [...new Set(draft.scopeRefs)].sort(),
      draft.purpose.trim(),
      draft.durationHours,
    ]);
  }

  function isAlreadyRequested(draft: PersonInformationDraft): boolean {
    return preventPendingDuplicate && duplicate.current === fingerprintOf(draft);
  }

  const resetDuplicate = useCallback((): void => {
    if (duplicate.current) {
      duplicate.current = null;
      setError(null);
    }
  }, []);

  async function submitWithReceipt(draft: PersonInformationDraft): Promise<{
    bundle: InformationRequestBundle;
    idempotencyKey: string;
  } | null> {
    if (inFlight.current) return null;
    if (!user || !userId || !vaultKey || !vaultOwnerToken || !isVaultUnlocked || !personRef) {
      setError("Unlock your vault before requesting information.");
      return null;
    }
    const purpose = draft.purpose.trim();
    const scopeRefs = [...new Set(draft.scopeRefs)].sort();
    if (!scopeRefs.length || scopeRefs.length > 50 || purpose.length < 8 || purpose.length > 500
      || !REQUEST_DURATION_OPTIONS.some(option => option.hours === draft.durationHours)) {
      setError("Choose up to 50 fields, explain why you need them, and select an access duration.");
      return null;
    }
    const run = generation.current;
    const fingerprint = fingerprintOf(draft);
    if (retry.current?.fingerprint !== fingerprint) retry.current = { fingerprint, key: crypto.randomUUID() };
    const idempotencyKey = retry.current.key;
    inFlight.current = true;
    setPending(true);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 45_000);
    const stale = () => run !== generation.current || controller.signal.aborted;
    try {
      const created = await new Promise<InformationRequestBundle>((resolve, reject) => {
        const aborted = () => reject(new Error("Request preparation timed out."));
        controller.signal.addEventListener("abort", aborted, { once: true });
        void (async () => {
          try {
            const connector = await OneKycClientZkService.ensureConnector({ userId, vaultKey, vaultOwnerToken });
            if (stale()) return;
            const created = await PersonProfileService.createInformationRequest({
              personRef, scopeRefs, purpose, durationSeconds: draft.durationHours * 3600,
              connectorKeyId: connector.connector_key_id, idempotencyKey, vaultOwnerToken,
              priceBinding: draft.priceBinding,
              ...(mirrorToPeople ? { mirrorToPeople: true } : {}),
              ...(preventPendingDuplicate ? { preventPendingDuplicate: true } : {}),
              signal: controller.signal,
            });
            // The request mutation is authoritative even if this component
            // becomes stale before its acknowledgement is painted. Invalidate
            // the owner-scoped consent projections from the mutation boundary
            // so Chat, Profile, and Consent Center cannot reuse old state.
            CacheSyncService.onConsentMutated(userId);
            dispatchConsentStateChanged({
              action: "request",
              bundleId: created.bundleId,
              personRef,
            });
            resolve(created);
          } catch (reason) { reject(reason); }
          finally { controller.signal.removeEventListener("abort", aborted); }
        })();
      });
      if (stale()) return null;
      retry.current = null;
      duplicate.current = null;
      return { bundle: created, idempotencyKey };
    } catch (reason) {
      if (run === generation.current) {
        if (preventPendingDuplicate && reason instanceof InformationRequestAlreadyPendingError) {
          // Refusal did not accept or reserve this operation. Do not bind its
          // retry key to an unrelated request that may later be cancelled.
          retry.current = null;
          duplicate.current = fingerprint;
          setError(reason.message);
        } else
          setError(
            controller.signal.aborted
              ? "We could not confirm the request yet. Retry to check the same request."
              : reason instanceof Error &&
                  /^(The price changed\.|Add coins before)/.test(reason.message)
                ? reason.message
                : "The request could not be confirmed. Your choices are kept; please try again.",
          );
      }
      return null;
    } finally {
      window.clearTimeout(timeout);
      if (run === generation.current) { inFlight.current = false; setPending(false); }
    }
  }

  async function submitWithResult(draft: PersonInformationDraft): Promise<InformationRequestBundle | null> {
    return (await submitWithReceipt(draft))?.bundle ?? null;
  }

  async function submit(draft: PersonInformationDraft): Promise<boolean> {
    return (await submitWithResult(draft)) !== null;
  }

  return { available, pending, error, submit, submitWithResult, submitWithReceipt, isAlreadyRequested, resetDuplicate };
}
