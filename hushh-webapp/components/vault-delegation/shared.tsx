"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { CheckCircle } from "@/components/icons";
import type { DelegationRequest } from "@/lib/vault-delegation/contracts";
import styles from "./vault-delegation.module.css";

export function DelegationCard({ kind, title, children }: {
  kind: "request" | "active" | "history" | "owner-panel";
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      data-testid={`vault-delegation-${kind}`}
      data-private="true"
      data-sentry-block=""
      data-clarity-mask="true"
      className={`${styles.card} text-one-body`}
    >
      <h2 className="text-one-heading font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Scope({ request }: { request: DelegationRequest }) {
  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2 text-one-label">
        <CheckCircle aria-hidden="true" className="size-4" />
        <bdi className="font-semibold">{request.verifiedHandle}</bdi>
        <span className="text-one-caption">Verified · {request.requesterId.slice(-8)}</span>
      </p>
      <strong><bdi>{request.credentialName}</bdi></strong>
      <p>
        {request.purpose === "sign_in" ? "Sign in at" : "Fill a form at"}{" "}
        <bdi dir="ltr">{request.origin}</bdi>
      </p>
      <p className="text-one-caption">
        {request.maxUses === 1 ? "One use only" : `Up to ${request.maxUses} uses`}
      </p>
    </>
  );
}

export function Control({ label, onClick, disabled, pressed, tone }: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  tone?: "primary" | "danger";
}) {
  return (
    <Button
      type="button"
      variant="plain"
      className={styles.control}
      data-tone={tone}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="whitespace-normal">{label}</span>
    </Button>
  );
}

export function RevokeAllConfirmation({ pending, onCancel, onConfirm }: {
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <>
      <p role="alert">
        Revoke all access? This ends access for everyone immediately, including
        anyone who has not used their approval yet. No previous approval will
        work again. Each person will need your approval for a new request.
      </p>
      <div className={styles.controls}>
        <Control label="Cancel" disabled={pending} onClick={onCancel} />
        <Control label="Confirm revoke all" disabled={pending} tone="danger" onClick={onConfirm} />
      </div>
    </>
  );
}

// Bind the local decision to the exact scope being reviewed, never to mutable use counts.
export function scopeKey(request: DelegationRequest) {
  return JSON.stringify([
    request.ownerId, request.requestId, request.connectionId, request.requesterId,
    request.verifiedHandle, request.credentialId, request.credentialName,
    request.purpose, request.origin, request.maxUses,
  ]);
}

export type Decision = void | Promise<void>;

export function useDecision() {
  const [state, setState] = useState<"ready" | "pending" | "error" | "done">("ready");
  const [outcome, setOutcome] = useState("");
  const locked = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function submit(action: () => Decision, success: string) {
    if (locked.current || !mounted.current) return;
    locked.current = true;
    setState("pending");
    try {
      await action();
      if (!mounted.current) return;
      setOutcome(success);
      setState("done");
    } catch {
      if (!mounted.current) return;
      locked.current = false;
      setState("error");
    }
  }

  const reset = useCallback(() => {
    if (state === "pending") return;
    locked.current = false;
    setState("ready");
    setOutcome("");
  }, [state]);

  return {
    reset,
    submit,
    done: state === "done",
    pending: state === "pending",
    feedback: state === "error" ? (
      <p role="alert">Could not confirm this action. Check history before trying again.</p>
    ) : state !== "ready" ? (
      <p role="status">{state === "pending" ? "Working…" : outcome}</p>
    ) : null,
  };
}
