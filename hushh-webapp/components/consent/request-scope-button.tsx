"use client";

/**
 * "Request scope" — ask a connected person's private agent a question.
 *
 * Reuses the profile request dialog primitives: recipient, one question,
 * Cancel and Send request. Any period the person asks about stays in the
 * question. Scope resolution remains server-side, and the owner approves
 * the exact question, scopes and price before any money moves.
 *
 * No connector setup and no trusted-circle membership: an active connection is
 * the whole gate, matching the existing request lanes.
 */

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { useEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import Link from "next/link";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";

import { AuthService } from "@/lib/services/auth-service";
import {
  ANSWER_REQUEST_HELPER,
  AnswerRequestService,
  type AnswerFormatPreference,
  validAnswerRequest,
} from "@/lib/services/answer-request-service";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { Button } from "@/lib/morphy-ux/button";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { IllustratedRequestContent, IllustratedRequestForm, IllustratedRequestBody, IllustratedRequestActions } from "@/components/app-ui/illustrated-request-dialog";
import { BodyText, HelperText } from "@/components/app-ui/typography";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogTrigger,
} from "@/components/ui/dialog";

export interface RequestScopeButtonProps {
  personRef: string;
  personName: string;
  /** Optional profile action presentation; default callers keep the plain label. */
  renderTrigger?: (label: string) => ReactNode;
  className?: string;
  canRequest?: boolean;
  showTrigger?: boolean;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}

export function RequestScopeButton({
  personRef,
  personName,
  className,
  canRequest = true,
  showTrigger = canRequest,
  returnFocusRef,
  renderTrigger,
}: RequestScopeButtonProps) {
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultOwnerToken } = useVault();
  const [open, setOpen] = useState(false);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const [formatPref, setFormatPref] = useState<AnswerFormatPreference>("either");
  const [offerUsd, setOfferUsd] = useState("");
  const [remindMonthly, setRemindMonthly] = useState(false);
  const [paymentsEnabled, setPaymentsEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef<symbol | null>(null);
  const mounted = useRef(true);
  const view = useRef({ userId, personRef, open });
  view.current = { userId, personRef, open };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    inFlight.current = null;
    setBusy(false);
    setQuestion("");
    setOptionsExpanded(false);
    setFormatPref("either");
    setOfferUsd("");
    setRemindMonthly(false);
    setCreated(null);
    setError(null);
    setUncertain(false);
    setUnlockOpen(false);
    attempt.current = null;
  }, [userId, personRef]);
  const eligibility = useRef(canRequest);
  eligibility.current = canRequest;
  const attempt = useRef<{ question: string; id: string } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [takingLonger, setTakingLonger] = useState(false);
  useEffect(() => {
    setTakingLonger(false);
    if (!busy) return;
    const timer = window.setTimeout(() => setTakingLonger(true), 5000);
    return () => window.clearTimeout(timer);
  }, [busy]);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  // Every active connection can open this, exactly like Request files. A
  // deployment that has not switched request intake on says so inside the
  // dialog; a disabled trigger left the person clicking a dead control with
  // no reason and no next step. The real guard is server-side: the create
  // endpoint still 503s when intake is off.
  //
  // Only the `requests` gate is consulted. Payments are a separate gate and
  // are not reached from this form: the owner has to approve scopes and set
  // a price first, so a paused payment lane must not hide the question box.
  //
  // Four states, because "we have not asked yet", "intake is switched off"
  // and "we could not ask" need different words. Collapsing the last two
  // told people a feature was disabled when they were signed out or offline,
  // and offered them no retry.
  const [gate, setGate] = useState<
    | { kind: "checking" }
    | { kind: "ready" }
    | { kind: "disabled" }
    | { kind: "blocked"; message: string }
  >({ kind: "checking" });
  const [recheck, setRecheck] = useState(0);

  useEffect(() => {
    setGate({ kind: "checking" });
    let cancelled = false;
    void (async () => {
      try {
        const token = await AuthService.getIdToken();
        if (!token) throw new Error("Sign in to send this request.");
        const gates = await AnswerRequestService.gates(token);
        if (!cancelled) {
          setPaymentsEnabled(gates.payments === true);
          setGate(gates.requests ? { kind: "ready" } : { kind: "disabled" });
        }
      } catch (cause) {
        if (cancelled) return;
        // Still not sendable, but retryable and for a different reason.
        setGate({
          kind: "blocked",
          message:
            cause instanceof Error
              ? cause.message
              : "Could not check whether this can be sent.",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [personRef, userId, recheck]);

  const valid = validAnswerRequest({ question });

  const reset = () => {
    setQuestion("");
    setOptionsExpanded(false);
    setFormatPref("either");
    setOfferUsd("");
    setRemindMonthly(false);
    setError(null);
    setUncertain(false);
  };

  const close = () => {
    if (busy) return;
    setOpen(false);
    setCreated(null);
    reset();
  };

  const submit = async () => {
    if (!canRequest || gate.kind !== "ready" || !valid || busy || inFlight.current) return;
    if (!user || !userId) { setError("Sign in to send this request."); return; }
    if (!isVaultUnlocked || !vaultOwnerToken) { setUnlockOpen(true); return; }
    const operation = Symbol();
    inFlight.current = operation;
    const session = getAuthSessionGeneration();
    const epoch = snapshotVaultSessionEpoch();
    const owner = userId;
    const current = () => mounted.current && inFlight.current === operation &&
      view.current.open && view.current.userId === owner &&
      view.current.personRef === personRef && session === getAuthSessionGeneration() &&
      isVaultSessionEpochCurrent(epoch);
    const admitted = () => current() && eligibility.current;
    setBusy(true);
    setError(null);
    try {
      await bootstrapCurrentUserMarketplaceRecipientKey({ userId: owner, vaultOwnerToken, isCurrent: admitted });
      if (!admitted()) return;
      const token = await AuthService.getIdToken();
      if (!token) throw new Error("Sign in to send this request.");
      if (!admitted()) return;
      const cleanQuestion = question.trim();
      if (attempt.current?.question !== cleanQuestion) attempt.current = { question: cleanQuestion, id: crypto.randomUUID() };
      const parsedOffer = offerUsd.trim() ? Math.round(Number(offerUsd)) : 0;
      const offeredAmountCents =
        paymentsEnabled && Number.isFinite(parsedOffer) && parsedOffer > 0
          ? Math.min(500, parsedOffer) * 100
          : 0;
      const hasOpenEndedOptions =
        optionsExpanded && (formatPref !== "either" || offeredAmountCents > 0 || remindMonthly);
      const { requestId } = await AnswerRequestService.create(
        token,
        personRef,
        hasOpenEndedOptions
          ? {
              question,
              engagementMode: "owner_deferred",
              formatPreference: formatPref,
              ...(offeredAmountCents > 0 ? { offeredAmountCents } : {}),
              ...(remindMonthly ? { remindMonthly: true } : {}),
            }
          : { question },
        { clientRequestId: attempt.current.id, isEffectCurrent: admitted },
      );
      // A current server acknowledgement survives a connection refresh. It
      // authorizes no new mutation; dispatch and retries still use admitted.
      if (!current()) return;
      if (userId) CacheSyncService.onConsentMutated(userId);
      setCreated(requestId);
      attempt.current = null;
      reset();
    } catch (cause) {
      if (!current()) return;
      setUncertain(Boolean(attempt.current));
      setError(
        cause instanceof Error
          ? cause.message
          : "This request could not be sent.",
      );
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null;
        if (mounted.current) setBusy(false);
      }
    }
  };

  return (
    <><Dialog
      modal
      open={open && !unlockOpen}
      onOpenChange={(value) => {
        if (value) setOpen(true);
        else if (!unlockOpen) close();
      }}
    >
      {showTrigger ? <DialogTrigger asChild>
        <Button data-consent-role="compact-action"
          size="standard"
          variant="none"
          className={className}
          data-voice-control-id="person-profile-request-scope"
        >
          {renderTrigger?.("Request scope") ?? "Request scope"}
        </Button>
      </DialogTrigger> : null}
      <IllustratedRequestContent
        intent="question"
        className="consent-presentation-surface"
        title={created ? "Question sent" : "Ask a question"}
        description={`To ${personName}`}
        success={Boolean(created)}
        data-request-scope-dialog
        showCloseButton={!busy}
        srDescription={`Ask ${personName} a question.`}
        onCloseAutoFocus={(event) => {
          if (!canRequest && returnFocusRef?.current) {
            event.preventDefault();
            returnFocusRef.current.focus();
          }
        }}
      >
        {created ? (
          <IllustratedRequestBody>
            <BodyText role="status">
              Request sent. {personName} reviews the question and the exact
              information it would use, then sets a price.
            </BodyText>
            <Button data-consent-role="primary-action" asChild size="prominent">
              <Link
                href={buildConsentCenterHref("pending", {
                  requestId: `answer_request:${created}`,
                  requestView: "sent",
                })}
              >
                View request
              </Link>
            </Button>
            <Button data-consent-quiet-action="true" data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              disabled={!canRequest}
              onClick={() => {
                setCreated(null);
                reset();
              }}
            >
              Ask another question
            </Button>
          </IllustratedRequestBody>
        ) : gate.kind === "checking" ? (
          <IllustratedRequestBody><BodyText role="status">Checking whether this can be sent…</BodyText></IllustratedRequestBody>
        ) : gate.kind === "disabled" ? (
          // A reason and a next step, not a dead control. Deliberately does
          // not name an env flag: the person reading it cannot set one. No
          // retry, because retrying cannot change a deployment setting.
          <IllustratedRequestBody>
            <BodyText role="status">
              Requests are not switched on here yet, so this question cannot
              be sent. Nothing has been sent to {personName}.
            </BodyText>
            <Button data-consent-quiet-action="true" data-consent-role="compact-action" type="button" size="standard" variant="none" onClick={close}>
              Close
            </Button>
          </IllustratedRequestBody>
        ) : gate.kind === "blocked" ? (
          // Signed out or unreachable: a different cause from a disabled
          // lane, so it gets its own words and a retry that can succeed.
          <IllustratedRequestBody>
            <BodyText role="status">
              {gate.message} Nothing has been sent to {personName}.
            </BodyText>
            <Button data-consent-quiet-action="true" data-consent-role="primary-action"
              type="button"
              size="prominent"
              onClick={() => setRecheck((value) => value + 1)}
            >
              Try again
            </Button>
            <Button data-consent-quiet-action="true" data-consent-role="compact-action" type="button" size="standard" variant="none" onClick={close}>
              Close
            </Button>
          </IllustratedRequestBody>
        ) : (
          <IllustratedRequestForm
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <IllustratedRequestBody>
            <div className="space-y-[var(--app-form-field-gap)]">
              <Label data-consent-role="form-label" htmlFor="answer-request-question">Your question</Label>
              <Textarea data-consent-input="true"
                id="answer-request-question"
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                maxLength={2000}
                required
                disabled={busy}
                placeholder="What is the best way to contact you?"
              />
            </div>
            <HelperText as="p">{ANSWER_REQUEST_HELPER}</HelperText>
            <div className="space-y-2">
              <Button
                data-consent-role="compact-action"
                data-consent-quiet-action="true"
                type="button"
                size="standard"
                variant="none"
                disabled={busy}
                aria-expanded={optionsExpanded}
                onClick={() => setOptionsExpanded((v) => !v)}
              >
                {optionsExpanded ? "Hide options" : "More options"}
              </Button>
              {optionsExpanded ? (
                <div className="space-y-2.5 rounded-xl border border-border/70 bg-muted/20 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">Reply format</span>
                    <div className="flex items-center gap-1">
                      {(
                        [
                          { id: "either", label: "Either" },
                          { id: "structured", label: "Text" },
                          { id: "pdf", label: "PDF" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          onClick={() => setFormatPref(opt.id)}
                          className={`rounded-md border px-2 py-1 text-xs ${
                            formatPref === opt.id
                              ? "border-foreground bg-foreground text-background"
                              : "border-border bg-background text-foreground"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {paymentsEnabled ? (
                    <label className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        Optional offer (whole USD, up to 500)
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={500}
                        step={1}
                        disabled={busy}
                        value={offerUsd}
                        onChange={(event) => setOfferUsd(event.target.value)}
                        placeholder="0"
                        className="h-8 w-24 rounded-md border border-border bg-background px-2 text-xs tabular-nums"
                      />
                    </label>
                  ) : null}
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-foreground">Request monthly updates</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={remindMonthly}
                      disabled={busy}
                      onClick={() => setRemindMonthly((v) => !v)}
                      className={`rounded-full border px-2.5 py-0.5 text-xs ${
                        remindMonthly
                          ? "border-foreground bg-foreground text-background"
                          : "border-border bg-background text-muted-foreground"
                      }`}
                    >
                      {remindMonthly ? "On" : "Off"}
                    </button>
                  </label>
                  <HelperText as="p">
                    Zero-wake delivery: {personName}&apos;s agent stays asleep until they tap Check with One.
                  </HelperText>
                </div>
              ) : null}
            </div>
            {error ? (
              <HelperText as="p" role="alert">
                {error}
              </HelperText>
            ) : null}
            {uncertain && attempt.current ? <Button data-consent-role="compact-action" asChild size="standard" variant="none">
              <Link href={buildConsentCenterHref("pending", { requestId: `answer_request:${attempt.current.id}`, requestView: "sent" })}>Check request status</Link>
            </Button> : null}
            </IllustratedRequestBody>
            <IllustratedRequestActions>
            <FlowActionGroup
              primary={
                <Button data-consent-role="primary-action"
                  type="submit"
                  size="prominent"
                  disabled={!canRequest || !valid || busy}
                >
                  {busy ? takingLonger ? "Still sending—please wait…" : "Sending…" : isVaultUnlocked ? "Send request" : "Unlock to send"}
                </Button>
              }
              secondary={
                <Button data-consent-quiet-action="true" data-consent-role="compact-action"
                  type="button"
                  size="standard"
                  variant="none"
                  disabled={busy}
                  onClick={close}
                >
                  Cancel
                </Button>
              }
            />
            </IllustratedRequestActions>
          </IllustratedRequestForm>
        )}
      </IllustratedRequestContent>
    </Dialog>
    {user ? <VaultUnlockDialog user={user} open={unlockOpen} onOpenChange={setUnlockOpen}
      onSuccess={() => setUnlockOpen(false)} title="Unlock to receive securely"
      description="Unlock your vault, then send your question. Your draft is kept."
      presentationClassName="consent-presentation-surface" /> : null}</>
  );
}
