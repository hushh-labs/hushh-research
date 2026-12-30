"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { AlertCircle, ArrowUpRight, Clock, Hash, LockKeyhole } from "@/components/icons";
import { KycAgentIcon } from "@/components/icons/agents";
import { CameraIcon } from "@/components/icons/ui";
import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { InlineLoadingState } from "@/components/app-ui/inline-loading-state";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import { isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { Button as ActionButton } from "@/components/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";
import { ApiError } from "@/lib/services/api-client";
import {
  createIdentityVerificationSession,
  IDENTITY_VERIFICATION_RETURN_EVENT,
  openIdentityVerificationSession,
  resetIdentityVerification,
  type IdentityVerificationStatus,
} from "@/lib/services/identity-verification-service";
import styles from "./identity-verification-page.module.css";
import {
  KycIntroScreen,
  hasSeenKycIntro,
  markKycIntroSeen,
} from "./kyc-intro-screen";
import { KycWorkspaceView } from "./kyc-workspace-view";

const RETRY_MESSAGES: Record<string, string> = {
  document_expired: "Use a current, unexpired U.S. ID.",
  document_type_not_supported: "Use a U.S. driver’s license, state ID, or passport.",
  document_unverified_other: "Try again with clear photos of your ID.",
  selfie_face_mismatch: "Take a new selfie that clearly shows your face.",
  selfie_unverified_other: "Try taking your selfie again in good lighting.",
  id_number_mismatch: "Check that your Social Security number and personal details match.",
  id_number_insufficient_document_data: "Try a different eligible U.S. ID.",
  consent_declined: "Review Stripe’s consent screen if you’d like to continue.",
  country_not_supported: "Identity verification is currently available for U.S. IDs and Social Security numbers.",
};

const REQUIREMENTS = [
  { Icon: KycAgentIcon, label: "U.S. photo ID", detail: "Driver’s license, state ID, or passport" },
  { Icon: CameraIcon, label: "Selfie", detail: "Matches the photo on your ID" },
  { Icon: Hash, label: "Social Security number", detail: "For a U.S. identity check" },
];

const RETURN_SETTLEMENT_MS = 12_000;
const PROCESSING_WATCH_MS = 120_000;

function cleanText(value?: string | null): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

function resolveFailureGuidance(status: IdentityVerificationStatus | null) {
  const code = status?.errorCode ?? status?.failure_code ?? null;
  const legacyMessage = code && Object.hasOwn(RETRY_MESSAGES, code) ? RETRY_MESSAGES[code] : null;
  const userSummary = cleanText(status?.user_summary);
  const recoveryAction = cleanText(status?.recovery_action);
  const isFailure =
    status?.status === "canceled" || Boolean(status?.failure_code || status?.errorCode);
  const isBlocked = isFailure && status?.retryable === false;
  return {
    isFailure,
    isBlocked,
    userSummary,
    recoveryAction: recoveryAction ?? (userSummary ? legacyMessage : null),
    legacyMessage,
  };
}

export function IdentityVerificationPageClient() {
  const model = useIdentityVerificationStatus(true);
  const [ownerEpoch, setOwnerEpoch] = useState<{
    generation: number | null;
    resets: number;
  }>(() => ({ generation: model.owner?.generation ?? null, resets: 0 }));
  if (model.owner && ownerEpoch.generation !== model.owner.generation) {
    setOwnerEpoch({
      generation: model.owner.generation,
      resets: ownerEpoch.generation === null ? ownerEpoch.resets : ownerEpoch.resets + 1,
    });
  }
  const unavailable = !isOneCapabilityEnabled("identity-verification") || model.loadFailed;
  const dataState = unavailable ? "unavailable-valid" : !model.status ? "loading"
    : model.status.status === "not_started" ? "empty-valid" : "loaded";
  return (
    <AppPageShell
      as="main"
      width="agent"
      fitContent
      nativeTest={{
        routeId: ROUTES.ONE_IDENTITY_VERIFICATION,
        marker: "native-route-identity-verification",
        authState: model.loading ? "pending" : model.isAuthenticated ? "authenticated" : "anonymous",
        dataState,
      }}
    >
      <AppPageContentRegion>
        <VerificationPanel key={ownerEpoch.resets} model={model} />
      </AppPageContentRegion>
    </AppPageShell>
  );
}

function VerificationPanel({
  model: { owner, getIdToken, status, loadFailed, refresh },
}: {
  model: ReturnType<typeof useIdentityVerificationStatus>;
}) {
  const [opening, setOpening] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [returnedAt, setReturnedAt] = useState(() =>
    typeof window !== "undefined" && window.location.search === "?stripe_return=1" ? Date.now() : 0,
  );
  const [dismissedOwnerId, setDismissedOwnerId] = useState<string | null>(null);
  const introDismissed = Boolean(
    owner?.userId &&
      (dismissedOwnerId === owner.userId || hasSeenKycIntro(owner.userId)),
  );
  const attempt = useRef<AbortController | null>(null);
  const pending = status?.status === "processing";
  const awaitingReturn = returnedAt > 0 && status?.status === "requires_input";

  useEffect(() => () => attempt.current?.abort(), []);

  useEffect(() => {
    function refreshOnReturn() {
      attempt.current?.abort();
      attempt.current = null;
      setOpening(false);
      setReturnedAt(Date.now());
      void refresh();
    }
    function refreshOnHistoryRestore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      attempt.current?.abort();
      attempt.current = null;
      setOpening(false);
      void refresh();
    }
    window.addEventListener(IDENTITY_VERIFICATION_RETURN_EVENT, refreshOnReturn);
    window.addEventListener("pageshow", refreshOnHistoryRestore);
    return () => {
      window.removeEventListener(IDENTITY_VERIFICATION_RETURN_EVENT, refreshOnReturn);
      window.removeEventListener("pageshow", refreshOnHistoryRestore);
    };
  }, [refresh]);

  useEffect(() => {
    if (!owner || (!pending && !awaitingReturn)) return;
    // Stripe may still be processing after the redirect.
    const deadline = awaitingReturn ? returnedAt + RETURN_SETTLEMENT_MS : Date.now() + PROCESSING_WATCH_MS;
    const expiry = awaitingReturn
      ? window.setTimeout(() => setReturnedAt(0), Math.max(0, deadline - Date.now()))
      : undefined;
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) window.clearInterval(timer);
      else if (!document.hidden) void refresh();
    }, awaitingReturn ? 2_000 : 5_000);
    return () => {
      if (expiry !== undefined) window.clearTimeout(expiry);
      window.clearInterval(timer);
    };
  }, [awaitingReturn, owner, pending, refresh, returnedAt]);

  async function checkStatus() {
    setError(null);
    setChecking(true);
    const result = await refresh();
    if (!result) setError("We couldn’t check your verification status. Try again in a moment.");
    setChecking(false);
  }

  async function continueToStripe() {
    if (!owner || attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    const isCurrent = () => !controller.signal.aborted && isValidatedAuthSessionOwnerCurrent(owner);
    setError(null);
    setOpening(true);
    function finish() {
      if (!isCurrent()) return;
      attempt.current = null;
      setOpening(false);
    }
    try {
      const url = await createIdentityVerificationSession(owner, getIdToken, controller.signal);
      await openIdentityVerificationSession(url, isCurrent, controller.signal, () => {
        finish();
        void refresh();
      });
    } catch (failure) {
      if (!isCurrent()) return;
      const latest = failure instanceof ApiError && failure.status === 409 ? await refresh() : null;
      if (!isCurrent()) return;
      if (latest?.status !== "processing" && latest?.status !== "verified") {
        setError("We couldn’t open Stripe. Try again in a moment.");
      }
      finish();
    }
  }

  const enabled = isOneCapabilityEnabled("identity-verification");
  const verified = status?.status === "verified";
  const loading = enabled && !status && !loadFailed;
  const failure = resolveFailureGuidance(status);
  const showIntro =
    enabled &&
    status?.status === "not_started" &&
    !returnedAt &&
    !introDismissed;
  const showBlocked =
    enabled && status && !verified && !pending && !awaitingReturn && failure.isBlocked;
  const showChecklist =
    enabled && status && !verified && !pending && !awaitingReturn && !failure.isBlocked;
  // The server offers this only on shared UAT, for retesting the Stripe flow.
  const canReset = enabled && Boolean(owner) && status?.resetAvailable === true &&
    (verified || status?.status === "requires_input");
  const resetControl = canReset && owner
    ? <UatResetControl owner={owner} getIdToken={getIdToken} />
    : null;

  function dismissIntro() {
    markKycIntroSeen(owner?.userId);
    setDismissedOwnerId(owner?.userId ?? "__dismissed__");
  }

  if (loading) {
    return (
      <section
        className={styles.result}
        aria-busy="true"
        data-testid="kyc-loading-state"
      >
        <InlineLoadingState label="Checking verification status" />
      </section>
    );
  }

  if (showIntro) {
    return <KycIntroScreen onSkip={dismissIntro} onContinue={dismissIntro} />;
  }

  if (enabled && verified) {
    return (
      <>
        <KycWorkspaceView verifiedAt={status?.verifiedAt} />
        {resetControl}
      </>
    );
  }

  if (showBlocked) {
    const blockedSummary =
      failure.userSummary ?? "We couldn’t complete this identity check.";
    const blockedAction =
      failure.recoveryAction ??
      failure.legacyMessage ??
      "Check your status again or contact support before trying again.";

    return (
      <section className={styles.result} aria-labelledby="identity-verification-title">
        <VerificationHeading
          icon={<AlertCircle aria-hidden />}
          tone="blocked"
          title="Verification paused"
          description={blockedSummary}
        />
        <div
          className={styles.recoveryCallout}
          data-tone="blocked"
          data-testid="kyc-recovery-guidance"
        >
          <p className={styles.recoveryLabel}>Next step</p>
          <p className={styles.recoveryText}>{blockedAction}</p>
        </div>
        {error ? <p role="alert" className={styles.error}>{error}</p> : null}
        <div className={styles.actions}>
          <LeaveVerification primary>Back to One</LeaveVerification>
          <ActionButton
            type="button"
            variant="secondary"
            size="action"
            className="w-full"
            disabled={checking}
            onClick={checkStatus}
            data-voice-control-id="identity_verification_check_status"
          >
            {checking ? <span role="status">Checking</span> : "Check status"}
          </ActionButton>
        </div>
        {resetControl}
      </section>
    );
  }

  if (showChecklist) {
    const retry = failure.isFailure;
    const resume = !retry && status?.status === "requires_input";
    let title = "Verify your identity";
    let description = "Add a verified check to your One profile.";
    let action = "Continue to Stripe";
    let recoveryNote: string | null = null;

    if (retry) {
      title = "Try verification again";
      description =
        failure.userSummary ??
        failure.legacyMessage ??
        "Open Stripe to try your identity check again.";
      recoveryNote =
        failure.recoveryAction && failure.recoveryAction !== description
          ? failure.recoveryAction
          : null;
      action = "Try again on Stripe";
    } else if (resume) {
      title = "Finish your verification";
      description = "Pick up where you left off on Stripe.";
      action = "Resume on Stripe";
    }

    return (
      <section className={styles.layout} aria-labelledby="identity-verification-title">
        <VerificationHeading
          icon={retry ? <AlertCircle aria-hidden /> : <KycAgentIcon color="currentColor" aria-hidden />}
          tone={retry ? "caution" : "accent"}
          title={title}
          description={description}
        />
        <SurfaceCard className={styles.checklist} aria-busy={loading || undefined}>
          {recoveryNote ? (
            <div
              className={styles.recoveryInline}
              data-tone="caution"
              data-testid="kyc-recovery-guidance"
            >
              <p className={styles.recoveryLabel}>How to continue</p>
              <p className={styles.recoveryText}>{recoveryNote}</p>
            </div>
          ) : null}
          <h2 className="type-headline text-foreground">What you’ll need</h2>
          <ul className={styles.requirements}>
            {REQUIREMENTS.map(({ Icon, label, detail }) => (
              <li key={label}>
                <span className={styles.rowIcon}><Icon className="size-5" aria-hidden /></span>
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{label}</p>
                  <p className={styles.detail}>{detail}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className={styles.privacy}>
            <LockKeyhole className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>Stripe handles your details. One shows your verification status.</span>
          </p>
          {error ? <p role="alert" className={styles.error}>{error}</p> : null}
          <div className={styles.actions}>
            <ActionButton
              type="button"
              size="flow"
              className="w-full"
              onClick={continueToStripe}
              disabled={loading || opening || !owner}
              data-voice-control-id="identity_verification_continue"
            >
              {loading || opening ? <span role="status">{loading ? "Checking status" : "Opening Stripe"}</span> : action}
              {!loading && !opening ? <ArrowUpRight className="size-4 shrink-0" aria-hidden /> : null}
            </ActionButton>
            <LeaveVerification>Skip for now</LeaveVerification>
          </div>
          {resetControl}
        </SurfaceCard>
      </section>
    );
  }

  let title = "Verification unavailable";
  let description = enabled ? "Check again to see your current verification status." : "Try again later.";
  let tone: "accent" | "caution" | "success" = "caution";
  let icon = <AlertCircle aria-hidden />;
  if (pending || awaitingReturn) {
    title = "Checking your identity";
    description = pending
      ? "Stripe is reviewing your information. You can leave and check back later."
      : "We’re waiting for the latest status from Stripe.";
    tone = "accent";
    icon = <Clock aria-hidden />;
  }
  const canCheck = enabled && (pending || (!status && loadFailed));

  return (
    <section className={styles.result} aria-labelledby="identity-verification-title">
      <VerificationHeading icon={icon} tone={tone} title={title} description={description} />
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
      <div className={styles.actions}>
        {canCheck ? (
          <ActionButton
            type="button"
            size="flow"
            className="w-full"
            disabled={checking}
            onClick={checkStatus}
            data-voice-control-id="identity_verification_check_status"
          >
            {checking ? <span role="status">Checking</span> : "Check status"}
          </ActionButton>
        ) : null}
        <LeaveVerification primary={verified && enabled}>
          {enabled && !status ? "Skip for now" : "Back to One"}
        </LeaveVerification>
      </div>
    </section>
  );
}

function UatResetControl({
  owner, getIdToken,
}: {
  owner: NonNullable<ReturnType<typeof useIdentityVerificationStatus>["owner"]>;
  getIdToken: () => Promise<string>;
}) {
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reset() {
    if (resetting) return;
    const confirmed = window.confirm(
      "Reset your KYC verification? Stripe deletes the ID and selfie from this check, and you can verify again.",
    );
    if (!confirmed) return;
    setError(null);
    setResetting(true);
    try {
      await resetIdentityVerification(owner, getIdToken);
    } catch (failure) {
      if (!isValidatedAuthSessionOwnerCurrent(owner)) return;
      setError(failure instanceof ApiError && failure.status === 409
        ? "Stripe is still reviewing this check. Reset it once the review finishes."
        : "We couldn’t reset verification. Try again in a moment.");
    }
    setResetting(false);
  }

  return (
    <div className={styles.testReset} data-testid="kyc-uat-reset">
      <p className={styles.testResetLabel}>UAT testing</p>
      <ActionButton
        type="button"
        variant="secondary"
        size="action"
        className="w-full"
        disabled={resetting}
        onClick={reset}
      >
        {resetting ? <span role="status">Resetting</span> : "Reset verification"}
      </ActionButton>
      {error ? <p role="alert" className={styles.error}>{error}</p> : null}
    </div>
  );
}

function VerificationHeading({
  icon, title, description, tone,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  tone: "accent" | "caution" | "blocked" | "success";
}) {
  return (
    <header className={styles.heading} aria-live="polite">
      <span className={styles.heroIcon} data-tone={tone}>{icon}</span>
      <h1 id="identity-verification-title" className="ui-text-page-title text-balance text-foreground">{title}</h1>
      <p className={styles.description}>{description}</p>
    </header>
  );
}

function LeaveVerification({ children, primary = false }: { children: ReactNode; primary?: boolean }) {
  return (
    <ActionButton
      asChild
      variant={primary ? "default" : "secondary"}
      size={primary ? "flow" : "action"}
      className="w-full"
    >
      <Link href={ROUTES.ONE_HOME} data-voice-control-id="identity_verification_leave">
        {children}
      </Link>
    </ActionButton>
  );
}
