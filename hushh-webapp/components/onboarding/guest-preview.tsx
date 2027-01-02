"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import Link from "next/link";

import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { Button } from "@hushh/morphy/ui/button";
import { ROUTES } from "@/lib/navigation/routes";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { AgentOneOnboardingFlow, storyHash, storyStep } from "./agent-one-intro";
import { IntroV2Carousel } from "./IntroV2Carousel";
import { OneWelcomeStory } from "./OneWelcomeStory";
import introStyles from "./IntroV2Carousel.module.css";
import welcomeStyles from "./IntroStep.module.css";

export type GuestPreviewInvitation = {
  kind: "circle" | "connection";
  name?: string;
  ownerName?: string;
  loading?: boolean;
  error?: string | null;
  /** Definitively invalid/expired; a slow preview is not admission. */
  unavailable?: boolean;
  onRetry?: () => void;
};

/** The welcome illustration respects reduced motion and tab visibility. */
function usePreviewMotionPreference() {
  const [reducedMotion, setReducedMotion] = useState(false);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setReducedMotion(preference.matches);
    const syncVisibility = () => setVisible(!document.hidden);
    syncMotion();
    syncVisibility();
    preference.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      preference.removeEventListener("change", syncMotion);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);
  return { reducedMotion, visible };
}

/** Presentation only. No account, membership, connector or sharing writes. */
export function GuestPreview({
  onStart,
  loginHref,
  invitation,
  referral,
  publicLinks = false,
  locationTypography = false,
  onReadyChange,
}: {
  onStart: () => void;
  loginHref?: string | undefined;
  invitation?: GuestPreviewInvitation;
  referral?: { path: string; invited: boolean; busy: boolean };
  publicLinks?: boolean;
  /** Location's invitation host opts into its presentation scale only. */
  locationTypography?: boolean;
  onReadyChange?: (ready: boolean) => void;
}) {
  // Step zero is the public welcome screen. Steps one to four are the carousel.
  const [step, setStep] = useState(0);
  const [hasWelcomeEntry, setHasWelcomeEntry] = useState(false);
  // Browser Back retraces visited stories. The painted Back key always goes
  // to the previous number. Keep the trail inside the existing welcome slot.
  const visited = useRef<number[]>([]);
  const priorStory = useCallback(() => visited.current.at(-1) ?? step - 1, [step]);
  const useAgentOneIntro = Boolean(publicLinks && !referral && !invitation);
  const headingRef = useRef<HTMLDivElement>(null);
  const previousStepRef = useRef(step);
  const { reducedMotion, visible } = usePreviewMotionPreference();
  const motionEnabled = !reducedMotion && visible;

  // Public stories use the existing fragments. Invites and referrals own their own preview.
  useLayoutEffect(() => {
    if (!useAgentOneIntro) return;
    const readStory = () => {
      // WebKit reveals welcome before the app handles Back. Restore the
      // carousel slot with the preceding story until the first one is reached.
      if (hasWelcomeEntry && step > 1 && !window.location.hash) {
        const parent = priorStory();
        visited.current = visited.current.slice(0, -1);
        window.history.pushState({ oneIntroFromWelcome: true, oneIntroTrail: visited.current }, "", storyHash(parent));
        setStep(parent);
        return;
      }
      const trail = window.history.state?.oneIntroFromWelcome && window.history.state.oneIntroTrail;
      visited.current = Array.isArray(trail) ? trail.filter((n) => Number.isInteger(n) && n > 0 && n <= 4) : [];
      setStep(storyStep(window.location.hash));
      setHasWelcomeEntry(window.history.state?.oneIntroFromWelcome === true);
    };
    readStory();
    window.addEventListener("hashchange", readStory);
    return () => window.removeEventListener("hashchange", readStory);
  }, [useAgentOneIntro, hasWelcomeEntry, step, priorStory]);

  useEffect(() => {
    onReadyChange?.(step === 4);
  }, [step, onReadyChange]);

  useEffect(() => {
    if (previousStepRef.current === step) return;
    previousStepRef.current = step;
    if (useAgentOneIntro) return; // The carousel keeps key focus and announces the new heading.
    const heading = step === 0
      ? headingRef.current
      : document.querySelector<HTMLElement>('[data-intro-v2-active-heading="true"]');
    const scrollRoot =
      heading?.closest('[data-app-scroll-root="true"]') ??
      document.scrollingElement;
    if (scrollRoot) scrollRoot.scrollTop = 0;
    heading?.focus({ preventScroll: true });
  }, [step, useAgentOneIntro]);

  function moveTo(next: number) {
    if (next < 0 || next > 4 || next === step) return;
    if (useAgentOneIntro) {
      const href = window.location.pathname + window.location.search + storyHash(next);
      // Keep a single browser entry above welcome. The Back layer edits it
      // in place unless the browser already revealed the entry underneath.
      if (!Capacitor.isNativePlatform() && step === 0) {
        visited.current = [];
        window.history.pushState({ oneIntroFromWelcome: true }, "", href);
        setHasWelcomeEntry(true);
      } else if (!hasWelcomeEntry || window.location.hash) {
        // Retracing a story removes the loop instead of replaying it on Back.
        const state = window.history.state;
        if (hasWelcomeEntry) {
          const index = visited.current.indexOf(next);
          visited.current = index < 0 ? [...visited.current, step] : visited.current.slice(0, index);
          window.history.replaceState({ ...state, oneIntroTrail: visited.current }, "", href);
        } else {
          window.history.replaceState(state, "", href);
        }
      }
    }
    setStep(next);
  }

  // The browser can return directly to welcome from the first story.
  const browserOwnsBack = useAgentOneIntro && hasWelcomeEntry && step === 1;
  useBackLayer(referral?.path ?? ROUTES.HOME, invitation || browserOwnsBack ? 0 : step, () => {
    if (step < 1) return false;
    moveTo(useAgentOneIntro && hasWelcomeEntry ? priorStory() : step - 1);
    return true;
  });

  const invitationContent = invitation ? (
    <>
      <strong data-location-type-role="section-heading" role="heading" aria-level={2}>
        {invitation.name ||
          (invitation.kind === "circle" ? "Your Circle invitation" : "Connect on One")}
      </strong>
      <span data-location-type-role="status" role="status">
        {invitation.loading
          ? "Checking your invitation"
          : invitation.error
            ? invitation.error
            : invitation.ownerName
              ? "Invited by " + invitation.ownerName
              : "Sign in to continue with this invitation."}
      </span>
      {invitation.error && invitation.onRetry && (
        <button data-location-type-role="primary-action"
          type="button"
          className={introStyles["invite-retry"]}
          onClick={invitation.onRetry}
        >
          Try again
        </button>
      )}
    </>
  ) : undefined;

  const finalActionLabel = invitation?.kind === "circle"
    ? "Join this Circle"
    : invitation
      ? "Accept invitation"
      : "Get started";

  return (
    <FullscreenFlowShell
      width="expanded"
      className={useAgentOneIntro || step === 0 ? welcomeStyles.shell : introStyles["intro-shell"]}
      style={{ maxWidth: "none" }}
      data-testid="guest-preview"
      data-location-type-scale={locationTypography ? "connect" : undefined}
      data-location-type-context={locationTypography ? "flow" : undefined}
      data-preview-step={step + 1}
      data-has-invitation={Boolean(invitation)}
      data-referral={referral ? "" : undefined}
      data-agent-one-intro-shell={useAgentOneIntro ? "true" : undefined}
    >
      {useAgentOneIntro ? (
        <AgentOneOnboardingFlow
          step={step}
          motionEnabled={!reducedMotion}
          motionPaused={!visible}
          onStep={moveTo}
          loginHref={loginHref}
          onFinish={onStart}
        />
      ) : step === 0 ? (
        <div className={welcomeStyles.stage}>
          <OneWelcomeStory
            headingRef={headingRef}
            motionEnabled={motionEnabled}
            heading={referral
              ? referral.invited ? "You’re invited to hussh One" : "Welcome to hussh One"
              : undefined}
          >
            {referral && (
              <p className={welcomeStyles.referralCopy}>
                One is your private personal agent. Catch up on mail, find time to meet
                and keep important details in your own vault. You decide what One can access.
              </p>
            )}
            <footer className={welcomeStyles.footer}>
              <Button
                type="button"
                variant="blue"
                effect="fill"
                size="prominent"
                className={welcomeStyles.welcomeCta}
                disabled={referral?.busy}
                onClick={() => moveTo(1)}
              >
                <span data-location-type-role="primary-action" className={welcomeStyles.ctaLabel}>
                  {referral ? "Get started" : "Create your One"}
                </span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <path d="M4 12h15M13 5l7 7-7 7" />
                </svg>
              </Button>
              {referral && (
                <Button
                  type="button"
                  variant="plain" className={welcomeStyles.signIn}
                  size="prominent"
                  onClick={onStart}
                  disabled={referral.busy}
                >
                  {referral.busy ? "Opening One" : "Sign in"}
                </Button>
              )}
              {publicLinks && (
                <nav className={welcomeStyles.links} aria-label="Explore One">
                  <Link href={ROUTES.RESEARCH} className={welcomeStyles.link}>Research</Link>
                  <Link href={ROUTES.BLOG} className={welcomeStyles.link}>Blog</Link>
                  <Link href={ROUTES.DEVELOPERS} className={welcomeStyles.link}>Developers</Link>
                </nav>
              )}
            </footer>
          </OneWelcomeStory>
        </div>
      ) : (
        <IntroV2Carousel
          step={step}
          onStepChange={moveTo}
          onStart={onStart}
          finalActionLabel={referral?.busy ? "Opening One" : finalActionLabel}
          finalActionDisabled={Boolean(invitation?.unavailable || referral?.busy)}
          invitationContent={invitationContent}
        />
      )}
    </FullscreenFlowShell>
  );
}
