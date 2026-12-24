"use client";

import { useId } from "react";

import { ArrowRight } from "@/components/icons";
import styles from "./kyc-intro-screen.module.css";

const KYC_INTRO_SESSION_PREFIX = "one_kyc_intro_seen_v1";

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
}: {
  onSkip: () => void;
  onContinue: () => void;
}) {
  const titleId = useId();

  return (
    <section
      aria-labelledby={titleId}
      data-testid="kyc-intro-screen"
      data-step="0"
      className={`${styles.intro} motion-step-enter`}
    >
      <div className={styles.topLine}>
        <strong className={styles.brandLabel}>KYC</strong>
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
          src="/one-kyc/kyc-intro-pocket.webp"
          alt=""
          aria-hidden="true"
          width={270}
          height={270}
          draggable={false}
          className={styles.artwork}
        />
      </div>

      <div className={styles.message}>
        <h2 id={titleId} className={styles.title}>
          You don’t have to stay online.
          <br />
          One submits and tracks your KYC.
        </h2>

        <div className={styles.steps} role="img" aria-label="Step 1 of 2">
          <i className={`${styles.stepDot} ${styles.stepDotActive}`} />
          <i className={styles.stepDot} />
        </div>

        <button
          type="button"
          className={styles.continueButton}
          onClick={onContinue}
          data-testid="kyc-intro-continue"
        >
          <span>Show me how</span>
          <ArrowRight className="size-[19px] shrink-0" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
