"use client";

import { useEffect, useState } from "react";
import {
  delegationEnabled,
  isActiveLease,
  type ActiveLease,
} from "@/lib/vault-delegation/contracts";
import {
  Control, DelegationCard, RevokeAllConfirmation, scopeKey, useDecision, type Decision,
} from "./shared";
import { VaultDelegationActiveCard } from "./vault-delegation-active-card";

type Props = {
  /** Identity from the unlocked owner session, independent of the rows. */
  ownerId: string;
  leases: readonly ActiveLease[];
  onRevoke: (leaseId: string) => Decision;
  onRevokeAll: (ownerId: string) => Decision;
};

export function ActiveDelegationsPanel({ ownerId, leases, onRevoke, onRevokeAll }: Props) {
  if (!ownerId) return null;
  const enabled = delegationEnabled();
  const verified = enabled && verifiedFor(ownerId, leases);
  // A list that cannot be trusted is never shown, but the owner can still stop everything.
  // Switched off with nothing to stop, there is nothing to say.
  if (!enabled && Array.isArray(leases) && leases.length === 0) return null;

  return (
    <OwnerPanel
      key={ownerId}
      ownerId={ownerId}
      leases={verified ? leases : null}
      onRevoke={onRevoke}
      onRevokeAll={onRevokeAll}
    />
  );
}

/** One foreign, ambiguous or malformed row makes the whole list untrustworthy. */
function verifiedFor(ownerId: string, leases: readonly ActiveLease[]) {
  return Array.isArray(leases)
    && leases.every((lease) => isActiveLease(lease) && lease.ownerId === ownerId)
    && new Set(leases.map((lease) => lease.leaseId)).size === leases.length
    && new Set(leases.map((lease) => lease.requestId)).size === leases.length;
}

type OwnerPanelProps = Omit<Props, "leases"> & { leases: readonly ActiveLease[] | null };

function OwnerPanel({ ownerId, leases, onRevoke, onRevokeAll }: OwnerPanelProps) {
  const { done, pending, submit, feedback, reset } = useDecision();
  // Reordering or a ticking countdown does not change the approvals under review.
  const scope = leases ? JSON.stringify(leases.map((lease) =>
    JSON.stringify([scopeKey(lease), lease.leaseId, lease.expiresAt]),
  ).sort()) : "unverified";
  const [review, setReview] = useState<string | null>(null);
  const confirming = review === scope && !done && !pending;
  // A refreshed list needs fresh consent. Keep the owner-wide lock until the
  // in-flight submission settles, even if refresh arrives before its response.
  useEffect(() => {
    if (review !== null && review !== scope && !pending) {
      setReview(null);
      reset();
    }
  }, [review, scope, pending, reset]);

  return (
    <DelegationCard kind="owner-panel" title="Active Vault access">
      {!leases && <p>Access details are unavailable. You can still revoke all access.</p>}
      {leases?.length === 0 ? (
        <p>No one has active access.</p>
      ) : confirming ? (
        <RevokeAllConfirmation
          pending={false}
          onCancel={() => setReview(null)}
          onConfirm={() => {
            void submit(() => onRevokeAll(ownerId), "Emergency revocation submitted.");
          }}
        />
      ) : !pending && (!done || !leases) && (
        // An unreadable list cannot show that new access appeared, so the stop stays available.
        <Control label="Revoke all access" tone="danger" onClick={() => { reset(); setReview(scope); }} />
      )}
      {feedback}
      {leases?.map((lease) => (
        <VaultDelegationActiveCard
          key={lease.leaseId}
          lease={lease}
          onRevoke={onRevoke}
          blocked={pending || done || confirming}
        />
      ))}
    </DelegationCard>
  );
}
