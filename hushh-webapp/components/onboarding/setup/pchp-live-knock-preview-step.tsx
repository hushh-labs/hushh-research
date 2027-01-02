"use client";

import { useState } from "react";

import { bed, food, shield, done, key, refuse } from "@/components/one-ui/account-setup/icons";
import { cx } from "@/components/one-ui/onboarding/cx";
import s from "@/components/one-ui/account-setup/account-setup.module.css";

type LiveKnockPreviewState = "pending" | "approved" | "revoked" | "declined";

const SAMPLE_REQUESTED_DETAILS = [
  "Room preference",
  "Dietary allergies",
] as const;

/**
 * Step 3 of hosting setup: a sample request the person can approve, stop or
 * decline, so they see how sharing works before they create a lock.
 */
export function PchpLiveKnockPreviewStep() {
  const [previewState, setPreviewState] =
    useState<LiveKnockPreviewState>("pending");

  return (
    <div className={cx(s.g, s.wide)} data-testid="pchp-live-knock-step">
      <section aria-label="Sample live request preview" className={s.rows}
        data-testid="pchp-live-knock-card" data-preview-state={previewState}>
        <div className={s.tall}>
          {shield}
          <span className={s.w}>
            <span className={s.up}>
              <span className={s.t}>Grand Hotel Check-in</span>
              <span className={cx(s.state, s.b)}>Example request</span>
            </span>
            <span className={s.b}>Verified · Access ends in 24 hours</span>
          </span>
        </div>
        <div className={s.pair}>
          {SAMPLE_REQUESTED_DETAILS.map((detail, index) => (
            <span className={s.half} key={detail}>{index ? food : bed}<span className={s.b}>{detail}</span></span>
          ))}
        </div>
      </section>
      {previewState === "pending" ? (
        <div className={s.answers}>
          <button type="button" data-testid="pchp-preview-decline" className={s.field}
            onClick={() => setPreviewState("declined")}>{refuse}<span className={s.t}>Decline</span></button>
          <button type="button" data-testid="pchp-preview-approve" className={s.field}
            onClick={() => setPreviewState("approved")}>{key}<span className={s.t}>Approve</span></button>
        </div>
      ) : previewState === "approved" ? (
        <button type="button" className={cx(s.field, s.on)} data-testid="pchp-preview-receipt"
          onClick={() => setPreviewState("revoked")}>
          {done}<span className={cx(s.b, s.w)}>The hotel can see both details.</span>
          <span className={s.plain}>Stop sharing</span>
        </button>
      ) : (
        <div className={s.field} data-testid={previewState === "revoked" ? "pchp-preview-revoked" : "pchp-preview-declined"}>
          <span className={cx(s.b, s.w)} role="status">{previewState === "revoked" ? "Sharing stopped right away." : "Declined. Nothing was shared."}</span>
          <button type="button" className={s.plain} data-testid="pchp-preview-reset"
            onClick={() => setPreviewState("pending")}>Start over</button>
        </div>
      )}
      <p className={cx(s.b, s.close)} aria-live="polite">This is an example. You can stop sharing anytime.</p>
    </div>
  );
}
