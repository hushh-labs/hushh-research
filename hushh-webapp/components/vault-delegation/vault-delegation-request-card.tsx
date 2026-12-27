"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  DEFAULT_MINUTES,
  MAX_MINUTES,
  delegationEnabled,
  isDelegationRequest,
  isDurationMinutes,
  type DelegationRequest,
} from "@/lib/vault-delegation/contracts";
import { Control, DelegationCard, Scope, scopeKey, useDecision, type Decision } from "./shared";
import styles from "./vault-delegation.module.css";

type Props = {
  request: DelegationRequest;
  onApprove: (request: DelegationRequest, minutes: number) => Decision;
  onDecline: (request: DelegationRequest) => Decision;
};

export function VaultDelegationRequestCard(props: Props) {
  if (!delegationEnabled() || !isDelegationRequest(props.request)) return null;
  // Snapshot the validated fields so a later in-place mutation cannot change the decision.
  const request = Object.freeze({ ...props.request });
  return (
    <Review
      key={scopeKey(request)}
      request={request}
      onApprove={props.onApprove}
      onDecline={props.onDecline}
    />
  );
}

const durations = [
  [DEFAULT_MINUTES, "15 min"],
  [60, "1 hour"],
  ["custom", "Custom"],
] as const;

function Review({ request, onApprove, onDecline }: Props) {
  const [choice, setChoice] = useState<number | "custom">(DEFAULT_MINUTES);
  const [custom, setCustom] = useState("");
  const { done, pending, submit, feedback } = useDecision();
  const minutes = choice !== "custom" ? choice : /^\d+$/.test(custom) ? Number(custom) : null;
  const valid = isDurationMinutes(minutes);

  return (
    <DelegationCard kind="request" title="Vault access request">
      <div className={styles.panel} data-delegation-panel="">
        <Scope request={request} />
      </div>
      {!done && (
        <>
          <fieldset className="min-w-0">
            <legend className="mb-2 font-medium">Access duration</legend>
            <div className={styles.controls}>
              {durations.map(([value, label]) => (
                <Control
                  key={value}
                  label={label}
                  pressed={choice === value}
                  disabled={pending}
                  onClick={() => setChoice(value)}
                />
              ))}
            </div>
          </fieldset>
          {choice === "custom" && (
            <label className="grid gap-1">
              Minutes (1 to {MAX_MINUTES})
              <Input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                className="min-h-11 rounded-[var(--delegation-inner)]"
                disabled={pending}
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
                aria-invalid={custom !== "" && !valid}
              />
            </label>
          )}
          <div className={styles.controls}>
            <Control
              label="Decline"
              disabled={pending}
              onClick={() => void submit(() => onDecline(request), "Decline submitted.")}
            />
            <Control
              label="Approve"
              tone="primary"
              disabled={pending || !valid}
              onClick={() => {
                if (valid) void submit(() => onApprove(request, minutes), "Approval submitted.");
              }}
            />
          </div>
        </>
      )}
      {feedback}
    </DelegationCard>
  );
}
