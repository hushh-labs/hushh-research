"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { AlertCircle, ArrowUpRight, Clock, Hash, LockKeyhole } from "@/components/icons";
import { KycAgentIcon } from "@/components/icons/agents";
import { CameraIcon } from "@/components/icons/ui";
import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { IdentityVerifiedBadge } from "@/components/profile/identity-verified-badge";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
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
import {
  IDENTITY_VERIFICATION_LOADING,
  IDENTITY_VERIFICATION_UNAVAILABLE,
  VERIFIED_IDENTITY_COPY,
  identityVerificationDisplay,
  identityVerificationFailure,
} from "@/lib/profile/identity-verification-display";
import { apiErrorCode } from "@/lib/services/api-client";
import {
  createIdentityVerificationSession,
  IDENTITY_VERIFICATION_RETURN_EVENT,
  openIdentityVerificationSession,
  readCachedIdentityVerificationStatus,
} from "@/lib/services/identity-verification-service";
import styles from "./identity-verification-page.module.css";

const REQUIREMENTS = [
  { Icon: KycAgentIcon, label: "U.S. photo ID", detail: "A driver’s license, state ID, or passport confirms who you are." },
  { Icon: CameraIcon, label: "Selfie", detail: "Matches your face to the photo on your ID." },
  { Icon: Hash, label: "Social Security number", detail: "Checks your number against your identity details." },
];

const RETURN_SETTLEMENT_MS = 12_000;
const PROCESSING_WATCH_MS = 120_000;

export function IdentityVerificationPageClient() {
  const model = useIdentityVerificationStatus(true);
  const unavailable = !isOneCapabilityEnabled("identity-verification") || model.loadFailed ||
    identityVerificationDisplay(model.status).unavailable;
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
        <VerificationPanel key={`live-${model.owner?.generation ?? "pending"}`} model={model} />
        {canSimulateIdentityVerification(model.owner) ? (
          <SandboxVerification key={`demo-${model.owner.generation}`} owner={model.owner} />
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
  const demo = useSandboxIdentityVerification(owner);
  const result = demo?.result ?? "not_started";
  const [step, setStep] = useState(0);
  const sample = SAMPLE_STEPS[step - 1];
  const setResult = (next: Parameters<typeof setSandboxIdentityVerification>[1]) =>
    setSandboxIdentityVerification(owner, next);
  const endDemo = useCallback(() => {
    if (step === 0 && !demo) return false;
    setStep(0);
    setSandboxIdentityVerification(owner, null);
    return true;
  }, [demo, owner, step]);
  useBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION, step > 0 && result !== "verified" ? 1 : 0, endDemo);
  const demoCode = demo?.failedAttempts === 2 ? "selfie_face_mismatch" : "document_expired";
  const display = identityVerificationDisplay({
    status: result === "unavailable" ? "not_started" : result,
    errorCode: result === "unavailable" ? "endpoint_unavailable" : result === "requires_input" ? demoCode : null,
    verifiedAt: demo?.verifiedAt ?? null,
  });

  return (
    <SurfaceCard className={`${styles.checklist} mb-8`}>
      <h2 className="type-headline text-foreground">Test KYC</h2>
      <p className={styles.detail}>Use sample details. Test results last for this tab.</p>
      <div aria-live="polite" className="mt-3">
        <p>{display.unavailable ? "Unavailable" : display.label} · Test only</p>
        {result === "verified" ? (
          <p className={styles.badgeLine}>
            <IdentityVerifiedBadge simulated /> Test identity verified{display.date ? ` · ${display.date}` : ""}
          </p>
        ) : null}
        {result === "requires_input" ? <FailureGuidance code={demoCode} repeated={demo?.failedAttempts === 2} /> : null}
        {result === "processing" ? (
          <p>Checking your sample U.S. photo ID, selfie, and Social Security number…</p>
        ) : null}
        {result === "canceled" ? <p>The test was canceled.</p> : null}
        {result === "unavailable" ? <p>{IDENTITY_VERIFICATION_UNAVAILABLE} Your saved progress is safe.</p> : null}
        {sample && result === "not_started" ? <p><strong>{sample.title}</strong> · {sample.description}</p> : null}
      </div>
      <div className={styles.actions}>
        {((step === 0 && result === "not_started") || result === "requires_input" || result === "canceled") ? (
          <Button type="button" variant="blue" effect="fill" onClick={() => {
            setResult("not_started");
            setStep(1);
          }}>{result === "not_started" ? "Start test" : "Retry test"}</Button>
        ) : null}
        {sample && result === "not_started" ? (
          <Button type="button" variant="blue" effect="fill" onClick={() => {
            if (step === SAMPLE_STEPS.length) setResult("processing");
            setStep(step + 1);
          }}>{sample.action}</Button>
        ) : null}
        {result === "processing" ? (
          <>
            <Button type="button" variant="blue" effect="fill" onClick={() => setResult("verified")}>
              Simulate approval
            </Button>
            <Button type="button" variant="none" effect="fade" onClick={() => setResult("requires_input")}>
              Simulate retry
            </Button>
            <Button type="button" variant="none" effect="fade" onClick={() => setResult("canceled")}>
              Simulate cancellation
            </Button>
          </>
        ) : null}
        {result === "not_started" && step === 0 ? (
          <Button type="button" variant="none" effect="fade" onClick={() => setResult("unavailable")}>
            Simulate unavailable
          </Button>
        ) : null}
        {result === "unavailable" ? (
          <Button type="button" variant="blue" effect="fill" onClick={() => { endDemo(); }}>
            Check test status
          </Button>
        ) : null}
        {result === "verified" ? <LeaveVerification>Back to One</LeaveVerification> : null}
        {demo || step > 0 ? (
          <Button type="button" variant="none" effect="fade" onClick={() => { endDemo(); }}>
            Reset test
          </Button>
        ) : null}
        {result !== "verified" && (step > 0 || demo) ? (
          <Button asChild variant="none" effect="fade">
            <Link href={ROUTES.ONE_HOME} onClick={() => setResult(null)}>Skip test</Link>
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
  const awaitingReturn = returnedAt > 0 && !!status && !status.errorCode &&
    (status.status === "requires_input" || status.status === "not_started");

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
    if (!result) setError("We couldn’t check your verification status.");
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
      const latest = apiErrorCode(failure) === "identity_already_submitted" ? await refresh() : null;
      if (!isCurrent()) return;
      const cached = readCachedIdentityVerificationStatus(owner);
      if (!identityVerificationDisplay(cached).unavailable &&
          latest?.status !== "processing" && latest?.status !== "verified") {
        setError("We couldn’t open Stripe. Check your connection before continuing.");
      }
      finish();
    }
  }

  const enabled = isOneCapabilityEnabled("identity-verification");
  const display = identityVerificationDisplay(status);
  const unavailable = !enabled || display.unavailable || loadFailed;
  const inProgress = pending || awaitingReturn;
  const showStart = !unavailable && !!status && !display.verified && !inProgress;
  const canCheck = enabled && !!owner && (unavailable || inProgress);

  if (!status && !unavailable) {
    return <HushhLoader label={IDENTITY_VERIFICATION_LOADING} />;
  }

  const title = unavailable ? "Unavailable" : inProgress ? "In progress" : display.label;
  const description = unavailable
    ? `${IDENTITY_VERIFICATION_UNAVAILABLE} Your saved progress is safe.`
    : display.verified ? VERIFIED_IDENTITY_COPY
    : pending ? "Stripe is checking your U.S. photo ID, selfie, and Social Security number."
    : awaitingReturn ? "Waiting for Stripe’s update on your U.S. photo ID, selfie, and Social Security number."
    : display.retry ? status?.status === "canceled" ? "Your verification was canceled." : null
    : status?.status === "not_started" ? "Identity verification confirms that you are who you say you are."
    : display.nextStep;
  const tone = unavailable || display.retry ? "caution" : display.verified ? "success" : "accent";
  const icon = tone === "caution" ? <AlertCircle aria-hidden /> : display.verified
    ? <IdentityVerifiedBadge className={styles.verifiedBadge} />
    : inProgress ? <Clock aria-hidden /> : <KycAgentIcon color="currentColor" aria-hidden />;
  const reviewFailure = showStart && display.retry;
  const alternateHelp = reviewFailure && status.repeatedFailures === true;

  return (
    <section className={showStart ? styles.layout : styles.result} aria-labelledby="identity-verification-title">
      <VerificationHeading icon={icon} tone={tone} title={title} description={description}>
        {!unavailable && display.date ? <p className={styles.detail}>{display.date}</p> : null}
        {unavailable && display.label === "Could not verify" ? <p className={styles.detail}>{display.label}</p> : null}
      </VerificationHeading>
      {showStart ? (
        <SurfaceCard className={styles.checklist}>
          {reviewFailure ? (
            <FailureGuidance code={status.errorCode} repeated={alternateHelp} />
          ) : (
            <>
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
              {status.status === "not_started" ? <p className={styles.duration}>Takes about 2 minutes</p> : null}
              <p className={styles.privacy}>
                <LockKeyhole className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>Stripe handles your details. One shows your verification status.</span>
              </p>
            </>
          )}
          {error ? <p role="alert" className={styles.error}>{error}</p> : null}
          <div className={styles.actions}>
            <Button
              type="button"
              variant="blue"
              effect="fill"
              size="prominent"
              fullWidth
              onClick={continueToStripe}
              disabled={opening || !owner}
              data-voice-control-id="identity_verification_continue"
            >
              {opening ? "Opening Stripe…" : reviewFailure ? "Retry"
                : status.status === "requires_input" ? "Resume on Stripe" : "Start verification"}
              {!opening ? <ArrowUpRight className="size-4 shrink-0" aria-hidden /> : null}
            </Button>
            {alternateHelp ? <ChatHelp /> : null}
            <LeaveVerification>Skip for now</LeaveVerification>
          </div>
        </SurfaceCard>
      ) : null}
      {!showStart && error ? <p role="alert" className={styles.error}>{error}</p> : null}
      {!showStart ? (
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
          {unavailable ? <ChatHelp /> : null}
          {!showStart ? <LeaveVerification primary={!unavailable && display.verified}>Back to One</LeaveVerification> : null}
        </div>
      ) : null}
    </section>
  );
}

function FailureGuidance({ code, repeated }: { code: string | null; repeated: boolean }) {
  const guidance = identityVerificationFailure(code);
  return (
    <div>
      {guidance.check ? <h2 className="type-headline text-foreground">{guidance.check} check failed</h2> : null}
      <p className={styles.detail}>{guidance.fix}</p>
      {repeated ? (
        <p className={styles.alternate}>
          Try a different U.S. driver’s license, state ID, or U.S. passport. You can also get help in chat.
        </p>
      ) : null}
    </div>
  );
}

function ChatHelp() {
  return (
    <Button asChild variant="none" effect="fade" size="prominent" fullWidth>
      <Link href={ROUTES.HOME} data-voice-control-id="identity_verification_chat_help">Get help in chat</Link>
    </Button>
  );
}

function VerificationHeading({
  icon, title, description, tone, children,
}: {
  icon: ReactNode;
  title: string;
  description: string | null;
  children?: ReactNode;
  tone: "accent" | "caution" | "success";
}) {
  return (
    <header className={styles.heading} aria-live="polite">
      <span className={styles.heroIcon} data-tone={tone}>{icon}</span>
      <h1 id="identity-verification-title" className="type-display text-balance text-foreground">{title}</h1>
      {description ? <p className={styles.description}>{description}</p> : null}
      {children}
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
