"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { VaultContext } from "@/lib/vault/vault-context";
import { Button } from "@/lib/morphy-ux/button";
import { OneLocationService } from "@/lib/one-location/service";
import { approveShorterDurationOptions, resolveRequestApprovalDuration } from "@/lib/one-location/approve-duration-options";
import { RequestCard } from "@/components/one-location/redesign/cards";
import { useDirectMessageSharedLedger } from "./direct-message-shared-ledger-context";

/** A live owner-scoped pointer. The thread provider owns all Location reads. */
export function DirectMessageLocationRequestCard({ requestId, senderIsViewer }: {
  requestId: string; senderIsViewer: boolean;
}) {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const ledger = useDirectMessageSharedLedger();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unlocked = Boolean(vault?.isVaultUnlocked && vault?.vaultOwnerToken);
  const scope = useRef({ userId, unlocked, token: vault?.vaultOwnerToken });
  scope.current = { userId, unlocked, token: vault?.vaultOwnerToken };
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setBusy(false); setError(null); }, [userId, unlocked, vault?.vaultOwnerToken]);
  const ensureLoaded = ledger?.location.ensureLoaded;
  useEffect(() => {
    if (unlocked) void ensureLoaded?.();
  }, [ensureLoaded, unlocked]);
  const request = unlocked ? ledger?.location.state?.requests.find(item =>
    item.id === requestId && (senderIsViewer ? item.requesterUserId : item.ownerUserId) === userId,
  ) : undefined;
  const pending = request?.status === "pending" &&
    (!request.expiresAt || Date.parse(request.expiresAt) > Date.now());
  const duration = request ? resolveRequestApprovalDuration(request, 1) : null;
  const durationLabel = duration?.mode === "until_stopped" ? "until stopped" : `${duration?.hours ?? 1} hr`;

  const decide = async (action: "approve" | "deny" | "withdraw", shorterHours?: number) => {
    if (!request || !pending || !duration || !vault?.vaultOwnerToken || !ledger || busy) return false;
    const submittedOwner = userId;
    const submittedToken = vault.vaultOwnerToken;
    const vaultEpoch = snapshotVaultSessionEpoch();
    const authGeneration = getAuthSessionGeneration();
    const isCurrent = () => mounted.current && scope.current.unlocked &&
      scope.current.userId === submittedOwner && scope.current.token === submittedToken &&
      isVaultSessionEpochCurrent(vaultEpoch) && getAuthSessionGeneration() === authGeneration;
    setBusy(true); setError(null);
    try {
      const authority = { vaultOwnerToken: vault.vaultOwnerToken, requestId };
      if (action === "approve") {
        const result = await OneLocationService.approveRequest({
          ...authority, approvalMode: "manual", durationHours: shorterHours ?? duration.hours,
          durationMode: shorterHours ? "timed" : duration.mode,
          expectedRequestRevision: request.requestRevision ?? undefined,
        });
        if (!isCurrent()) return false;
        ledger.location.applyOwnerGrant(result.grant);
      } else if (action === "deny") {
        await OneLocationService.denyRequest(authority);
      } else {
        await OneLocationService.withdrawRequest(authority);
      }
      if (!isCurrent()) return false;
      await ledger.location.refresh();
      return isCurrent();
    } catch {
      if (isCurrent()) setError("Could not confirm this change. Check the current request and try again.");
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  return <div className="min-w-[220px] max-w-[360px] space-y-2" data-testid={`dm-location-request-card-${requestId}`}>
    {!unlocked ? <p>Unlock your vault to review this location request.</p> :
      !ledger?.location.loaded ? <p role="status">Checking location request…</p> :
      pending && request && !senderIsViewer ? <RequestCard
        key={`${request.id}:${request.requestRevision ?? 0}`}
        name={request.requesterDisplayName || "Your connection"}
        userId={request.requesterUserId} photoUrl={request.requesterPhotoUrl}
        promptLine={duration?.mode === "until_stopped" ? "Location requested until stopped" : `Location requested for ${durationLabel}${request.isExtension ? " more" : ""}`}
        approveLabel={duration?.mode === "until_stopped" ? "Allow until stopped" : `Allow ${durationLabel}${request.isExtension ? " more" : ""}`}
        isExtension={request.isExtension}
        shorterApprovals={approveShorterDurationOptions(request)}
        onApprove={() => decide("approve")} onApproveShorter={hours => decide("approve", hours)}
        onDecline={() => decide("deny")}
      /> : <div className="rounded-xl border border-border bg-card p-3 text-sm text-foreground">
        <p>Location request: {pending ? "Waiting for a reply" : request?.status || "No longer available"}</p>
        {pending && senderIsViewer ? <Button data-voice-control-id="messages-withdraw-location-request" disabled={busy} variant="none" onClick={() => void decide("withdraw")}>Withdraw request</Button> : null}
      </div>}
    {error || ledger?.location.error ? <p role="alert" className="text-sm text-destructive">{error || ledger?.location.error}</p> : null}
  </div>;
}
