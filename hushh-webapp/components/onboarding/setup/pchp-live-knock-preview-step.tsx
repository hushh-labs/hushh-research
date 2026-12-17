"use client";

import { useState } from "react";

import {
  CheckCircle,
  Fingerprint,
  Lock,
  ShieldCheck,
} from "@/components/icons";
import { Icon } from "@/lib/morphy-ux/ui";

type LiveKnockPreviewState = "pending" | "approved" | "revoked" | "declined";

const SAMPLE_REQUESTED_DETAILS = [
  "Room preference",
  "Dietary allergies",
] as const;

/**
 * Step 3 of the pre-chat onboarding funnel: shows why a personal Vault key
 * exists alongside Google/Apple sign-in via an interactive 0ms PCHP Live Knock
 * preview card (`R_outer = 20px`, `inset = 16px`, inner surfaces `rounded-[12px]`).
 */
export function PchpLiveKnockPreviewStep() {
  const [previewState, setPreviewState] =
    useState<LiveKnockPreviewState>("pending");

  return (
    <div className="space-y-4" data-testid="pchp-live-knock-step">
      <section
        aria-label="Sample live request preview"
        data-testid="pchp-live-knock-card"
        data-preview-state={previewState}
        className="space-y-4 rounded-[20px] border border-[var(--app-border)] bg-[var(--app-card-surface-default)] p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[color:var(--app-accent-tint)] px-2.5 py-0.5 text-[11px] font-semibold text-[color:var(--app-accent-deep)]">
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full bg-[color:var(--app-accent)]"
            />
            Sample live request · PCHP
          </span>
        </div>

        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-black/[0.08] bg-black/[0.025] dark:border-white/[0.10] dark:bg-white/[0.04]"
          >
            <Icon
              icon={ShieldCheck}
              size={20}
              className="text-[color:var(--app-accent)]"
            />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-foreground">
              Grand Hotel Check-in
            </p>
            <p className="text-xs text-[var(--app-text-secondary)]">
              Verified agent · Expires in 24h
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {SAMPLE_REQUESTED_DETAILS.map((detail) => (
            <span
              key={detail}
              className="inline-flex items-center rounded-[10px] border border-black/[0.08] bg-black/[0.025] px-2.5 py-1 text-xs font-medium text-foreground dark:border-white/[0.10] dark:bg-white/[0.04]"
            >
              {detail}
            </span>
          ))}
        </div>

        {previewState === "pending" ? (
          <div className="grid grid-cols-2 gap-2.5 pt-0.5">
            <button
              type="button"
              data-testid="pchp-preview-decline"
              onClick={() => setPreviewState("declined")}
              className="inline-flex h-11 items-center justify-center rounded-[12px] border border-black/[0.10] bg-black/[0.03] px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-black/[0.06] active:opacity-80 dark:border-white/[0.12] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
            >
              Decline
            </button>
            <button
              type="button"
              data-testid="pchp-preview-approve"
              onClick={() => setPreviewState("approved")}
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-[12px] bg-[var(--app-accent)] px-3.5 text-sm font-semibold text-[var(--app-accent-fg)] transition-colors hover:bg-[var(--app-accent-hover)] active:opacity-85"
            >
              <Icon icon={Fingerprint} size={17} aria-hidden="true" />
              <span>Approve sample</span>
            </button>
          </div>
        ) : previewState === "approved" ? (
          <button
            type="button"
            data-testid="pchp-preview-receipt"
            onClick={() => setPreviewState("revoked")}
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-[12px] border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-2.5 text-left text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 active:opacity-85 dark:text-emerald-300"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <Icon
                icon={CheckCircle}
                size={16}
                className="shrink-0"
                aria-hidden="true"
              />
              <span className="truncate">
                Approved with your key · Signed receipt #01 · Tap to revoke
              </span>
            </span>
            <span className="shrink-0 underline underline-offset-2">
              Revoke
            </span>
          </button>
        ) : previewState === "revoked" ? (
          <div
            data-testid="pchp-preview-revoked"
            className="flex min-h-11 items-center justify-between gap-3 rounded-[12px] border border-black/[0.08] bg-black/[0.025] px-3.5 py-2 text-xs dark:border-white/[0.10] dark:bg-white/[0.04]"
          >
            <span className="font-medium text-foreground">
              Access removed immediately
            </span>
            <button
              type="button"
              data-testid="pchp-preview-reset"
              onClick={() => setPreviewState("pending")}
              className="inline-flex min-h-9 shrink-0 items-center text-xs font-semibold text-[color:var(--app-accent)] underline-offset-2 hover:underline"
            >
              Reset preview
            </button>
          </div>
        ) : (
          <div
            data-testid="pchp-preview-declined"
            className="flex min-h-11 items-center justify-between gap-3 rounded-[12px] border border-black/[0.08] bg-black/[0.025] px-3.5 py-2 text-xs dark:border-white/[0.10] dark:bg-white/[0.04]"
          >
            <span className="font-medium text-foreground">
              Declined · Nothing shared, zero trace
            </span>
            <button
              type="button"
              data-testid="pchp-preview-reset"
              onClick={() => setPreviewState("pending")}
              className="inline-flex min-h-9 shrink-0 items-center text-xs font-semibold text-[color:var(--app-accent)] underline-offset-2 hover:underline"
            >
              Reset preview
            </button>
          </div>
        )}
      </section>

      <div className="space-y-2.5 rounded-[16px] border border-black/[0.06] bg-black/[0.015] px-4 py-3.5 dark:border-white/[0.08] dark:bg-white/[0.025]">
        <div className="flex items-start gap-2.5">
          <Icon
            icon={Lock}
            size={16}
            className="mt-0.5 shrink-0 text-[color:var(--app-accent)]"
            aria-hidden="true"
          />
          <p className="text-xs leading-relaxed text-[var(--app-text-secondary)]">
            <strong className="font-semibold text-foreground">
              Only you hold the key:
            </strong>{" "}
            Encrypts your personal records and memory end-to-end.
          </p>
        </div>
        <div className="flex items-start gap-2.5">
          <Icon
            icon={Fingerprint}
            size={16}
            className="mt-0.5 shrink-0 text-[color:var(--app-accent)]"
            aria-hidden="true"
          />
          <p className="text-xs leading-relaxed text-[var(--app-text-secondary)]">
            <strong className="font-semibold text-foreground">
              The world subscribes to you:
            </strong>{" "}
            People and AI agents knock for one purpose at a time, with an instant
            revocable receipt.
          </p>
        </div>
      </div>
    </div>
  );
}
