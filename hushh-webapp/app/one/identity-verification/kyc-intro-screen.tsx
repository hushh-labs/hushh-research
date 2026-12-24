"use client";

import { useId, useState } from "react";

import { ArrowRight } from "@/components/icons";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import styles from "./kyc-intro-screen.module.css";

const KYC_INTRO_SESSION_PREFIX = "one_kyc_intro_seen_v1";

type IntroStep = 0 | 1;

interface IntroStepContent {
  artSrc: string;
  lineOne: string;
  lineTwo: string;
  ctaLabel: string;
  stepLabel: string;
}

const INTRO_STEPS: readonly [IntroStepContent, IntroStepContent] = [
  {
    artSrc: "/one-kyc/kyc-intro-pocket.webp",
    lineOne: "Stripe verifies your identity.",
    lineTwo: "One shows your status.",
    ctaLabel: "Show me how",
    stepLabel: "Step 1 of 2",
  },
  {
    artSrc: "/one-kyc/kyc-intro-document-review.webp",
    lineOne: "Review what you’ll need,",
    lineTwo: "then finish verification on Stripe.",
    ctaLabel: "See what you’ll need",
    stepLabel: "Step 2 of 2",
  },
];

export function kycIntroSessionKey(ownerUserId?: string | null): string {
  return ownerUserId
    ? `${KYC_INTRO_SESSION_PREFIX}:${ownerUserId}`
    : `${KYC_INTRO_SESSION_PREFIX}:anon`;
}

export function hasSeenKycIntro(ownerUserId?: string | null): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(kycIntroSessionKey(ownerUserId)) === "1";
  } catch {
    return false;
  }
}

export function markKycIntroSeen(ownerUserId?: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(kycIntroSessionKey(ownerUserId), "1");
  } catch {
    // Do not block entry if sessionStorage is unavailable.
  }
}

export function KycIntroScreen({
  onSkip,
  onContinue,
  initialStep = 0,
}: {
  onSkip: () => void;
  onContinue: () => void;
  initialStep?: IntroStep;
}) {
  const titleId = useId();
  const [step, setStep] = useState<IntroStep>(initialStep);
  const activeStep = INTRO_STEPS[step];

  useBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION, step === 1 ? 1 : 0, () => {
    setStep(0);
    return true;
  });

  function handlePrimary() {
    if (step === 0) {
      setStep(1);
      return;
    }
    onContinue();
  }

  return (
    <section
      aria-labelledby={titleId}
      data-testid="kyc-intro-screen"
      data-step={step}
      className={`${styles.intro} motion-step-enter`}
    >
      <div className={styles.topLine}>
        {step === 0 ? (
          <strong className={styles.brandLabel}>KYC</strong>
        ) : (
          <button
            type="button"
            aria-label="Previous screen"
            className={styles.backButton}
            onClick={() => setStep(0)}
            data-testid="kyc-intro-back"
          >
            Back
          </button>
        )}
        <button
          type="button"
          className={styles.skipButton}
          onClick={onSkip}
          data-testid="kyc-intro-skip"
        >
          Skip
        </button>
      </div>

      <div className={styles.artStage}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={activeStep.artSrc}
          src={activeStep.artSrc}
          alt=""
          aria-hidden="true"
          width={270}
          height={270}
          draggable={false}
          className={styles.artwork}
        />
      </div>

      <div className={styles.message}>
        <h2 id={titleId} tabIndex={-1} className={styles.title}>
          {activeStep.lineOne}
          <br />
          {activeStep.lineTwo}
        </h2>

        <div className={styles.steps} role="img" aria-label={activeStep.stepLabel}>
          <i className={`${styles.stepDot} ${step === 0 ? styles.stepDotActive : ""}`} />
          <i className={`${styles.stepDot} ${step === 1 ? styles.stepDotActive : ""}`} />
        </div>

        <button
          type="button"
          className={styles.continueButton}
          onClick={handlePrimary}
          data-testid="kyc-intro-continue"
        >
          <span>{activeStep.ctaLabel}</span>
          <ArrowRight className="size-[19px] shrink-0" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
