"use client";

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration, snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { CardRequestStateError, WalletCardAccessService } from "@/lib/services/wallet-card-access-service";
import { walletOperationId } from "@/lib/wallet/wallet-operation-id";
import { IllustratedRequestContent, IllustratedRequestBody, IllustratedRequestActions } from "@/components/app-ui/illustrated-request-dialog";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@hushh/morphy/ui/button";
import presentationStyles from "@/components/wallet/wallet-connect-presentation.module.css";

/** Wallet owns request authority and atomically publishes the live thread card. */
export function DirectMessageCardRequestDialog({ open, onOpenChange, peerPersonRef, peerDisplayName, onRequested }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  peerPersonRef: string;
  peerDisplayName: string;
  onRequested: () => void;
}) {
  const { user, userId } = useAuth();
  const { vaultOwnerToken, vaultKey, isVaultUnlocked } = useVault();
  const current = useRef({ user, userId, vaultOwnerToken, vaultKey, isVaultUnlocked, peerPersonRef, open });
  current.current = { user, userId, vaultOwnerToken, vaultKey, isVaultUnlocked, peerPersonRef, open };
  const lifetime = useRef(0);
  const attempt = useRef(walletOperationId());
  const inFlight = useRef<symbol | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadyPending, setAlreadyPending] = useState(false);

  useEffect(() => {
    const retire = () => {
      lifetime.current += 1;
      inFlight.current = null;
      setBusy(false);
      setError(null);
      setAlreadyPending(false);
    };
    retire();
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    document.addEventListener("visibilitychange", retire);
    return () => {
      lifetime.current += 1;
      inFlight.current = null;
      stopAuth();
      stopVault();
      document.removeEventListener("visibilitychange", retire);
    };
  }, [user, userId, vaultOwnerToken, vaultKey, isVaultUnlocked, peerPersonRef, open]);

  const unlocked = Boolean(user && userId && vaultKey && vaultOwnerToken && isVaultUnlocked);
  const send = async () => {
    if (!open || !unlocked || busy || alreadyPending || inFlight.current || !user || !userId || !vaultKey || !vaultOwnerToken) return;
    const principal = snapshotValidatedAuthSessionOwner();
    if (!principal || principal.userId !== userId || !isValidatedAuthSessionOwnerCurrent(principal)) return;
    const owner = current.current;
    const revision = lifetime.current;
    const generation = getAuthSessionGeneration();
    const epoch = snapshotVaultSessionEpoch();
    const operation = Symbol();
    inFlight.current = operation;
    const isCurrent = () => lifetime.current === revision && inFlight.current === operation &&
      document.visibilityState !== "hidden" && current.current.open &&
      current.current.userId === owner.userId && current.current.user === owner.user &&
      current.current.peerPersonRef === owner.peerPersonRef && current.current.vaultKey === owner.vaultKey &&
      current.current.vaultOwnerToken === owner.vaultOwnerToken && current.current.isVaultUnlocked &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      getAuthSessionGeneration() === generation && isVaultSessionEpochCurrent(epoch);
    setBusy(true);
    setError(null);
    try {
      const context = { userId, vaultKey, vaultOwnerToken, getIdToken: () => user.getIdToken(), isCurrent };
      const key = await bootstrapCurrentUserLocationRecipientKey({ ...context, strictRecovery: true });
      if (!isCurrent()) return;
      if (key.userId !== userId || !key.publicKeyJwk) throw new Error("Recipient key unavailable.");
      // An unchanged retry reuses the request key. The service creates the
      // request and [wallet-request:id] message in one database transaction.
      await WalletCardAccessService.createRequest(context, peerPersonRef, attempt.current);
      if (!isCurrent()) return;
      onRequested();
      onOpenChange(false);
    } catch (failure) {
      if (!isCurrent()) return;
      const pending = failure instanceof CardRequestStateError && failure.code === "WALLET_CARD_REQUEST_PENDING";
      setAlreadyPending(pending);
      setError(pending ? "A card request is already waiting for this person." : "Could not confirm your request. Retry to check the same request.");
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null;
        setBusy(false);
      }
    }
  };

  return <Dialog modal open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
    <IllustratedRequestContent intent="card" className={presentationStyles.walletDialog} title="Request a card"
      description={`Ask ${peerDisplayName} to choose a card to share with you.`}
      showCloseButton={!busy}
      onOpenAutoFocus={event => {
        event.preventDefault();
        cancelButtonRef.current?.focus({ preventScroll: true });
      }}
      onInteractOutside={event => { if (busy) event.preventDefault(); }}
      onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}>
      <IllustratedRequestBody>
        <p className="text-xs text-muted-foreground">
          They choose which Wallet card and access duration to share, or can decline anytime.
        </p>
        {!unlocked ? <p role="status" className="text-sm text-muted-foreground">Unlock your vault to request a card.</p> : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </IllustratedRequestBody>
      <IllustratedRequestActions>
        <FlowActionGroup secondary={<Button ref={cancelButtonRef} type="button" variant="none" effect="fade" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>}
          primary={<Button type="button" variant="blue-gradient" effect="fill" disabled={!unlocked || busy || alreadyPending} onClick={() => void send()}>{busy ? <span role="status">Sending</span> : "Send request"}</Button>} />
      </IllustratedRequestActions>
    </IllustratedRequestContent>
  </Dialog>;
}
