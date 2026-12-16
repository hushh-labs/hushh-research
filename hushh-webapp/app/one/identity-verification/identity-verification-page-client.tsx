"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { AlertCircle, ArrowUpRight, Clock, Hash, LockKeyhole, ShieldCheck } from "@/components/icons";
import { KycAgentIcon } from "@/components/icons/agents";
import { CameraIcon } from "@/components/icons/ui";
import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { SurfaceCard } from "@/components/app-ui/surfaces";
import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import {
  canSimulateIdentityVerification,
  setSandboxIdentityVerification,
  useSandboxIdentityVerification,
} from "@/hooks/use-sandbox-identity-verification";
import { isValidatedAuthSessionOwnerCurrent, type AuthSessionOwnerSnapshot } from "@/lib/auth/session-owner";
import { Button } from "@/lib/morphy-ux/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";
import { ApiError } from "@/lib/services/api-client";
import {
  createIdentityVerificationSession,
  IDENTITY_VERIFICATION_RETURN_EVENT,
  openIdentityVerificationSession,
} from "@/lib/services/identity-verification-service";
import styles from "./identity-verification-page.module.css";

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

export function IdentityVerificationPageClient() {
  const model = useIdentityVerificationStatus(true);
  const unavailable = !isOneCapabilityEnabled("identity-verification") || model.loadFailed;
  const dataState = unavailable ? "unavailable-valid" : !model.status ? "loading"
    : model.status.status === "not_started" ? "empty-valid" : "loaded";
  return (
    <AppPageShell
      as="main"
      width="reading"
      fitContent
      nativeTest={{
        routeId: ROUTES.ONE_IDENTITY_VERIFICATION,
        marker: "native-route-identity-verification",
        authState: model.loading ? "pending" : model.isAuthenticated ? "authenticated" : "anonymous",
        dataState,
      }}
    >
      <AppPageContentRegion>
        <VerificationPanel key={model.owner?.generation ?? "pending"} model={model} />
        {canSimulateIdentityVerification(model.owner) ? (
          <SandboxVerification key={model.owner.generation} owner={model.owner} />
        ) : null}
      </AppPageContentRegion>
    </AppPageShell>
  );
}

const SAMPLE_STEPS = [
  { title: "Government ID", description: "Use a sample U.S. driver’s license.", action: "Use sample ID" },
  { title: "Selfie", description: "Use a simulated selfie match.", action: "Use sample selfie" },
  { title: "Social Security number", description: "Use a fictional SSN fixture.", action: "Submit sample details" },
];

function SandboxVerification({ owner }: { owner: AuthSessionOwnerSnapshot }) {
  const result = useSandboxIdentityVerification(owner);
  const [step, setStep] = useState(0);
  const sample = SAMPLE_STEPS[step - 1];
  const endDemo = useCallback(() => {
    if (step === 0 && !result) return false;
    setStep(0);
    setSandboxIdentityVerification(owner, null);
    return true;
  }, [owner, result, step]);
  useBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION, step > 0 && result !== "verified" ? 1 : 0, endDemo);

  return (
    <SurfaceCard className={`${styles.checklist} mb-8`}>
      <h2 className="type-headline text-foreground">Test KYC</h2>
      <p className={styles.detail}>Use sample details to simulate approval or retry. Your demo badge lasts for this tab.</p>
      <div aria-live="polite" className="mt-3">
        {result === "verified" ? <p>Test identity verified. Open your profile to see the test check.</p> : null}
        {result === "requires_input" ? <p>Test verification needs a retry.</p> : null}
        {result === "processing" ? <p>Checking your sample details…</p> : null}
        {sample && !result ? <p><strong>{sample.title}</strong> · {sample.description}</p> : null}
      </div>
      <div className={styles.actions}>
        {(step === 0 && !result) || result === "requires_input" ? (
          <Button type="button" variant="blue" effect="fill" onClick={() => {
            setSandboxIdentityVerification(owner, null);
            setStep(1);
          }}>{result === "requires_input" ? "Retry test" : "Start test"}</Button>
        ) : null}
        {sample && !result ? (
          <Button type="button" variant="blue" effect="fill" onClick={() => {
            if (step === SAMPLE_STEPS.length) setSandboxIdentityVerification(owner, "processing");
            setStep(step + 1);
          }}>{sample.action}</Button>
        ) : null}
        {result === "processing" ? (
          <>
            <Button type="button" variant="blue" effect="fill" onClick={() => setSandboxIdentityVerification(owner, "verified")}>
              Simulate approval
            </Button>
            <Button type="button" variant="none" effect="fade" onClick={() => setSandboxIdentityVerification(owner, "requires_input")}>
              Simulate retry
            </Button>
          </>
        ) : null}
        {result === "verified" ? <LeaveVerification>Back to One</LeaveVerification> : null}
        {result === "verified" ? (
          <Button type="button" variant="none" effect="fade" onClick={() => { endDemo(); }}>
            Reset test
          </Button>
        ) : step > 0 || result ? (
          <Button asChild variant="none" effect="fade">
            <Link href={ROUTES.ONE_HOME} onClick={() => setSandboxIdentityVerification(owner, null)}>
              Skip test
            </Link>
          </Button>
        ) : null}
      </div>
    </SurfaceCard>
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
    // The redirect can arrive before the first Stripe webhook updates status.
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
  const showChecklist = enabled && status && !verified && !pending && !awaitingReturn;

  if (showChecklist || loading) {
    const retry = status?.status === "canceled" || Boolean(status?.errorCode);
    const resume = !retry && status?.status === "requires_input";
    let title = "Verify your identity";
    let description = "Add a verified check to your One profile.";
    let action = "Continue to Stripe";

    if (retry) {
      title = "Try verification again";
      const retryMessage = status?.errorCode && Object.hasOwn(RETRY_MESSAGES, status.errorCode)
        ? RETRY_MESSAGES[status.errorCode]
        : undefined;
      description = retryMessage ?? "Open Stripe to try your identity check again.";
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
            <Button
              type="button"
              variant="blue"
              effect="fill"
              size="prominent"
              fullWidth
              onClick={continueToStripe}
              disabled={loading || opening || !owner}
              data-voice-control-id="identity_verification_continue"
            >
              {loading ? "Checking status…" : opening ? "Opening Stripe…" : action}
              {!loading && !opening ? <ArrowUpRight className="size-4 shrink-0" aria-hidden /> : null}
            </Button>
            <LeaveVerification>Skip for now</LeaveVerification>
          </div>
        </SurfaceCard>
      </section>
    );
  }

  let title = "Verification unavailable";
  let description = enabled ? "Check again to see your current verification status." : "Try again later.";
  let tone: "accent" | "caution" | "success" = "caution";
  let icon = <AlertCircle aria-hidden />;
  if (verified) {
    title = "Identity verified";
    description = "Your profile now shows a verified check.";
    tone = "success";
    icon = <ShieldCheck aria-hidden />;
  } else if (pending || awaitingReturn) {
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
          <Button
            type="button"
            variant="blue"
            effect="fill"
            size="prominent"
            fullWidth
            disabled={checking}
            onClick={checkStatus}
            data-voice-control-id="identity_verification_check_status"
          >
            {checking ? "Checking…" : "Check status"}
          </Button>
        ) : null}
        <LeaveVerification primary={verified && enabled}>
          {enabled && !status ? "Skip for now" : "Back to One"}
        </LeaveVerification>
      </div>
    </section>
  );
}

function VerificationHeading({
  icon, title, description, tone,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  tone: "accent" | "caution" | "success";
}) {
  return (
    <header className={styles.heading} aria-live="polite">
      <span className={styles.heroIcon} data-tone={tone}>{icon}</span>
      <h1 id="identity-verification-title" className="type-display text-balance text-foreground">{title}</h1>
      <p className={styles.description}>{description}</p>
    </header>
  );
}

function LeaveVerification({ children, primary = false }: { children: ReactNode; primary?: boolean }) {
  return (
    <Button
      asChild
      variant={primary ? "blue" : "none"}
      effect={primary ? "fill" : "fade"}
      size="prominent"
      fullWidth
      className={primary ? undefined : "text-muted-foreground"}
    >
      <Link href={ROUTES.ONE_HOME} data-voice-control-id="identity_verification_leave">
        {children}
      </Link>
    </Button>
  );
}
