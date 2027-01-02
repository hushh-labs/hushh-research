import { tick } from "@/components/one-ui/account-setup/icons";
import { Screen as SetupScreen } from "@/components/one-ui/account-setup/Screen";
import { Key as SetupKey } from "@/components/one-ui/account-setup/Key";
import s from "@/components/one-ui/account-setup/account-setup.module.css";
import { useState, type ComponentProps, type CSSProperties } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { Button as UiButton } from "@/components/ui/button";
import { ChevronRightIcon } from "@/components/icons";
import { repeatsPhoneConflictTitle } from "@/lib/auth/phone-conflict-copy";
import { kaiAppCardTitleClassName } from "@/components/finance/shared/finance-typography";
import type { LinkedDeletionPreparation } from "@/lib/services/phone-recovery-service";
import { cn } from "@/lib/utils";

import { Screen } from "../one-ui/onboarding/Screen";
import { ActionRow } from "../one-ui/onboarding/ActionRow";
import { Key } from "../one-ui/onboarding/Key";
import { Toast } from "../one-ui/onboarding/Toast";
import { bin, devices, info, recover } from "../one-ui/onboarding/icons";
import onboarding from "../one-ui/onboarding/onboarding.module.css";

type Props = {
  onboarding?: boolean;
  conflict: "choices" | "review" | "delete";
  busy: boolean;
  submissionBlocked: boolean;
  transferEligible: boolean;
  /** The server refused moving any number here; a transfer control could never succeed. */
  transferUnavailable: boolean;
  transferPending: boolean;
  operationError: string | null;
  className?: string;
  style?: CSSProperties;
  reviewTransfer: () => void;
  handleTransfer: () => Promise<unknown>;
  recoverPrevious: (deleting: boolean | "revoke") => Promise<void>;
  deletePrevious: () => Promise<void>;
  deletionReview: LinkedDeletionPreparation | null;
  deletionNeedsFreshProof: boolean;
  deletionUnconfirmed: boolean;
  confirmDeletion: (testCode?: string) => Promise<void>;
  restartVerification: () => void;
  returnToPhoneNumber: () => boolean;
  startFreshSms: () => Promise<unknown>;
};

/** Explicit recovery choices; only fresh provider proof can enable transfer or deletion. */
export function PhoneConflictRecovery(props: Props) {
  const { busy, submissionBlocked, transferEligible, transferUnavailable, transferPending, conflict } = props;
  if (conflict === "delete") return <LinkedDeletionReview {...props} />;
  const error = props.operationError && !repeatsPhoneConflictTitle(props.operationError) ? props.operationError : null;
  if (props.onboarding && conflict === "choices") return <OnboardingChoices {...props} error={error} />;
  return <div data-phone-conflict className={cn("space-y-4", props.className)} style={props.style}>
    <h2 data-phone-conflict-title className={kaiAppCardTitleClassName}>{conflict === "choices" ? "Number already linked" : "Use this number on this account?"}</h2>
    {conflict === "choices" ? <>
      {transferUnavailable ? null : <p className="text-sm text-muted-foreground">{transferEligible ? "Moving it keeps both accounts." : "To move it here, verify with a real SMS code."}</p>}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {transferUnavailable ? null : <Button type="button" className="w-full" disabled={busy || submissionBlocked || !transferEligible} data-voice-control-id="phone-flow-transfer-review" onClick={props.reviewTransfer}>Use this number on this account</Button>}
      {!transferEligible && !transferUnavailable ? <Button type="button" variant="none" className="w-full" disabled={busy || submissionBlocked} data-voice-control-id="phone-flow-fresh-sms" onClick={() => void props.startFreshSms()}>Send a real SMS code</Button> : null}
      <div className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[var(--app-radius-lg)] border border-[color:var(--app-separator)]">
        <ChoiceRow disabled={busy} data-voice-control-id="phone-flow-recover" onClick={() => void props.recoverPrevious(false)}>Recover my previous account</ChoiceRow>
        <ChoiceRow disabled={busy} data-voice-control-id="phone-flow-revoke-previous" onClick={() => void props.recoverPrevious("revoke")}>Review previous device access</ChoiceRow>
        <ChoiceRow destructive disabled={busy} data-voice-control-id="phone-flow-delete-previous" onClick={() => void props.deletePrevious()}>Delete my previous account</ChoiceRow>
      </div>
      <div className="text-center">
        <UiButton type="button" variant="link" size="action" disabled={busy} data-voice-control-id="phone-flow-change-number" onClick={props.returnToPhoneNumber}>Use a different number</UiButton>
      </div>
    </> : <>
      <p className="text-sm text-muted-foreground">Moving the phone link keeps both accounts, files and vaults. Previous phone access is removed.</p>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <Button type="button" className="w-full" disabled={busy || submissionBlocked} data-voice-control-id="phone-flow-transfer-confirm" onClick={() => void props.handleTransfer()}>{busy ? "Checking transfer" : transferPending ? "Check transfer progress" : "Confirm phone transfer"}</Button>
      <Button type="button" variant="none" disabled={busy || transferPending} data-voice-control-id="phone-flow-transfer-cancel" onClick={props.returnToPhoneNumber}>Cancel</Button>
    </>}
  </div>;
}

function ChoiceRow({ destructive, className, children, ...props }: ComponentProps<typeof UiButton> & { destructive?: boolean }) {
  return <UiButton type="button" variant="plain" size="action" {...props}
    className={cn("h-12 w-full justify-between rounded-none", destructive && "text-destructive", className)}>
    <span className="min-w-0 break-words">{children}</span>
    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
  </UiButton>;
}

/** One permanent decision: the number's proof plus an explicit acknowledgement. */
function LinkedDeletionReview(props: Props) {
  const [code, setCode] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const review = props.deletionReview;
  const needsCode = review?.transport === "configured_test";
  const ready = Boolean(review) && acknowledged && (!needsCode || /^\d{6}$/.test(code)) && !props.busy && !props.submissionBlocked;
  const refresh = props.deletionNeedsFreshProof;
  return (
    <SetupScreen first="Delete previous" word="account"
      titleLabel={`Delete the account linked to ${review?.phone_hint ?? "this number"}?`}
      sub={<>The account linked to <b>{review?.phone_hint ?? "this number"}</b> and its vault will be <b className={s.gone}>deleted forever.</b></>}
      action={refresh ? (
        <SetupKey tone="black" disabled={props.busy} data-voice-control-id="phone-flow-delete-verify-again"
          onClick={props.restartVerification}>Verify this number again</SetupKey>
      ) : (
        <SetupKey tone={ready ? "rust" : "pale"} bare rises disabled={!ready}
          data-voice-control-id="phone-flow-delete-confirm"
          onClick={() => void props.confirmDeletion(needsCode ? code : undefined)}>
          {props.busy ? "Deleting" : props.deletionUnconfirmed ? "Check again" : "Delete and continue"}
        </SetupKey>
      )}>
      {props.operationError && <p role="alert">{props.operationError}</p>}
      {!refresh && <>
        {needsCode && <label className={s.g}>
          <span className={s.above}><span className={s.t}>Verification code</span><span className={s.b}>6 digits</span></span>
          <span className={s.digits}>
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6}
              aria-label="Verification code" value={code} disabled={props.busy}
              onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} />
            {Array.from({ length: 6 }, (_, index) => (
              <span key={index} aria-hidden="true" className={cn(s.field, code.length === index && s.on)}>
                {code[index]}
              </span>
            ))}
          </span>
        </label>}
        <button type="button" role="checkbox" aria-checked={acknowledged}
          className={cn(s.check, acknowledged && s.on)} disabled={props.busy}
          onClick={() => setAcknowledged(value => !value)}>
          <i>{tick(2.8)}</i>
          <span className={s.t}>I understand this can’t be undone.</span>
        </button>
      </>}
      <div className={s.low}>
        <SetupKey tone="gold" bare disabled={props.busy} data-voice-control-id="phone-flow-delete-cancel"
          onClick={props.returnToPhoneNumber}>Cancel</SetupKey>
      </div>
    </SetupScreen>
  );
}


function OnboardingChoices(props: Props & { error: string | null }) {
  const [showNotice, setShowNotice] = useState(true);
  const { busy, submissionBlocked, transferEligible, transferUnavailable, error } = props;
  const blocked = busy || submissionBlocked;
  const needsSms = !transferEligible && !transferUnavailable;
  return (
    <Screen first="Number already" word="connected" titleLabel="Number already linked" blue full told={showNotice}
      toast={showNotice && <Toast icon={info} now text="This number is verified for another account."
        onClose={() => setShowNotice(false)} />}
      sub={<>
        {!transferUnavailable && <>{transferEligible ? "Moving it keeps both accounts." : "To move it here, verify with a real SMS code."}<br /></>}
        <button type="button" className={onboarding.plain} disabled={blocked}
          data-voice-control-id="phone-flow-change-number" onClick={props.returnToPhoneNumber}>Use a different number</button>
      </>}
      action={transferUnavailable ? null : (
        <Key tone={transferEligible ? "black" : "pale"} disabled={blocked || !transferEligible}
          data-voice-control-id="phone-flow-transfer-review" onClick={props.reviewTransfer}>
          Use this number on this account
        </Key>
      )}
    >
      <div data-phone-conflict className={onboarding.rows}>
        <ActionRow icon={recover} disabled={busy} data-voice-control-id="phone-flow-recover"
          onClick={() => void props.recoverPrevious(false)}>Recover my previous account</ActionRow>
        <ActionRow icon={devices} disabled={busy} data-voice-control-id="phone-flow-revoke-previous"
          onClick={() => void props.recoverPrevious("revoke")}>Review previous device access</ActionRow>
        <ActionRow icon={bin} disabled={busy} destructive data-voice-control-id="phone-flow-delete-previous"
          onClick={() => void props.deletePrevious()}>Delete my previous account</ActionRow>
      </div>
      {error && <p role="alert" className={onboarding.alert}>{error}</p>}
      {needsSms && <div className={onboarding.low}>
        <Key tone="gold" bare disabled={blocked} data-voice-control-id="phone-flow-fresh-sms"
          onClick={() => void props.startFreshSms()}>Send a real SMS code</Key>
      </div>}
    </Screen>
  );
}
