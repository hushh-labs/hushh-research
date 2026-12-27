"use client";

import { useEffect, useState } from "react";
import {
  delegationEnabled,
  isActiveLease,
  type ActiveLease,
} from "@/lib/vault-delegation/contracts";
import { Control, DelegationCard, RevokeAllConfirmation, Scope, scopeKey, useDecision, type Decision } from "./shared";
import styles from "./vault-delegation.module.css";

type Props = {
  lease: ActiveLease;
  onRevoke: (leaseId: string) => Decision;
} & (
  | { onRevokeAll: (ownerId: string) => Decision; blocked?: never }
  | { onRevokeAll?: never; blocked: boolean }
);

export function VaultDelegationActiveCard(props: Props) {
  if (!delegationEnabled() || !isActiveLease(props.lease)) return null;
  const lease = Object.freeze({ ...props.lease });
  return (
    <Lease
      key={`${scopeKey(lease)}:${lease.leaseId}:${lease.expiresAt}`}
      lease={lease}
      onRevoke={props.onRevoke}
      {...(props.onRevokeAll ? { onRevokeAll: props.onRevokeAll } : { blocked: props.blocked })}
    />
  );
}

function countdown(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function Lease({ lease, onRevoke, onRevokeAll, blocked }: Props) {
  const [confirm, setConfirm] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(null);
  const { done, pending, submit, feedback } = useDecision();
  const { expiresAt, usedCount, maxUses } = lease;
  const spent = usedCount >= maxUses;

  useEffect(() => {
    if (done || spent) return;
    let timer: number;
    function tick() {
      const now = Date.now();
      const left = Math.max(0, expiresAt - Math.floor(now / 1000));
      setRemaining(left);
      if (left) timer = window.setTimeout(tick, 1000 - (now % 1000));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [done, spent, expiresAt]);

  function revoke(all: boolean) {
    if (blocked || spent || (all && !confirm)) return;
    if (Date.now() >= expiresAt * 1000) {
      setRemaining(0);
      return;
    }
    if (all) {
      if (!onRevokeAll) return;
      void submit(() => onRevokeAll(lease.ownerId), "Emergency revocation submitted.");
    } else {
      void submit(() => onRevoke(lease.leaseId), "Revocation submitted.");
    }
  }

  const content = (
    <>
      <div className={styles.panel} data-delegation-panel="">
        <Scope request={lease} />
        {lease.usedCount > 0 && (
          <p className="text-one-caption">Uses remaining: {maxUses - usedCount}</p>
        )}
      </div>
      {!done && (spent || remaining === 0 ? (
        <p role="status">{spent ? "Use limit reached." : "Access expired."}</p>
      ) : remaining !== null && (
        <>
          <p className="flex flex-wrap items-center justify-between gap-2">
            Time remaining
            <span role="timer" className="text-one-heading font-semibold">
              {countdown(remaining)}
            </span>
          </p>
          {confirm ? (
            <RevokeAllConfirmation
              pending={pending}
              onCancel={() => setConfirm(false)}
              onConfirm={() => revoke(true)}
            />
          ) : (
            <div className={styles.controls}>
              <Control label="Revoke" disabled={pending || blocked} onClick={() => revoke(false)} />
              {onRevokeAll && (
                <Control label="Emergency Revoke All" disabled={pending} tone="danger" onClick={() => setConfirm(true)} />
              )}
            </div>
          )}
        </>
      ))}
      {feedback}
    </>
  );
  return onRevokeAll ? (
    <DelegationCard kind="active" title="Vault access">{content}</DelegationCard>
  ) : (
    <article className={styles.lease} data-testid="vault-delegation-active" aria-label={lease.verifiedHandle}>
      {content}
    </article>
  );
}
