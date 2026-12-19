"use client";

import { useEffect } from "react";

import { GoogleCloudLogo } from "@/components/brand/google-cloud-logo";
import { MicrosoftAzureLogo } from "@/components/brand/microsoft-azure-logo";
import type { HostingChoiceOption } from "@/components/connections/hosting-choice-cards";
import { PodCloudBadge } from "@/components/connections/hussh-pods-cloud-card";
import { hostedPodProvider } from "@/lib/one/owner-cloud";
import {
  AZURE_OWN_CLOUD_NOTE,
  FIRST_RUN_HOSTED_NOTE,
  FIRST_RUN_HOSTED_TITLE,
  OWN_CLOUD_TRUST_NOTE,
  PRIVATE_SANDBOX_TRUST_NOTE,
} from "@/lib/one/private-sandbox-copy";
import {
  DedicatedHostingRowIcon,
  OwnCloudRowIcon,
  PauseRowIcon,
} from "@/components/icons";
import { ROUTES } from "@/lib/navigation/routes";
import {
  attachBlockedCopy,
  type ConsentPendingEntry,
  type DirectIngressBlocker,
} from "@/lib/one/hosting-placement";

/**
 * The cloud step's placement states between "chose a tier" and "talking to the
 * agent directly". Each card says where things stand and offers the one next move.
 */

const CARD = "space-y-2 rounded-2xl border border-[var(--app-border)] p-4";
const BODY = "text-sm text-[var(--app-text-secondary)]";
const ACTION = "min-h-11 self-start text-sm underline underline-offset-4 disabled:opacity-60";

/** How often a connecting agent is re-checked while this screen is open. */
export const CONNECTING_POLL_MS = 5_000;

function isSandboxChoiceEnabled(): boolean {
  const explicit = String(process.env.NEXT_PUBLIC_POOLED_SANDBOX_SWITCH_ENABLED ?? "")
    .trim()
    .toLowerCase();
  return explicit !== "0" && explicit !== "false";
}

/** Private Pod tier cards: Hussh Private Sandbox and Bring Your Own Cloud. */
export function hostingOptionsFor({
  azureSelectable,
  hostedUnderMaintenance,
  ownCloudAvailable,
  ownCloudComingSoon = false,
  pooledSandboxAvailable = isSandboxChoiceEnabled(),
  firstRun = false,
}: {
  azureSelectable: boolean;
  hostedUnderMaintenance: boolean;
  ownCloudAvailable: boolean;
  /** This build has not opened Bring your own cloud yet; the card stays, disabled. */
  ownCloudComingSoon?: boolean;
  pooledSandboxAvailable?: boolean;
  /** First-run setup names the Hussh-run home in plain words, not tier names. */
  firstRun?: boolean;
}): HostingChoiceOption[] {
  const ownSelectable = ownCloudAvailable && !ownCloudComingSoon;
  const ownOption: HostingChoiceOption = {
    value: "own",
    icon: OwnCloudRowIcon,
    title: "Bring your own cloud",
    description: azureSelectable
      ? `Runs in your own Google Cloud or Microsoft Azure account, which you pay for. ${OWN_CLOUD_TRUST_NOTE} ${AZURE_OWN_CLOUD_NOTE}`
      : `Runs in your own Google Cloud account, which you pay for. ${OWN_CLOUD_TRUST_NOTE}`,
    supporting: ownCloudComingSoon ? "Coming soon" : !ownCloudAvailable ? "Cloud setup is unavailable in this environment." : (
      <>
        <GoogleCloudLogo decorative className="h-4" />
        {azureSelectable ? <MicrosoftAzureLogo decorative className="h-4 w-4" /> : null}
      </>
    ),
    supportingDecorative: ownSelectable,
    unavailable: !ownSelectable,
    testId: "cloud-tier-own",
  };

  if (pooledSandboxAvailable) {
    return [
      {
        value: "hosted",
        icon: DedicatedHostingRowIcon,
        title: firstRun ? FIRST_RUN_HOSTED_TITLE : "Hussh Private Sandbox",
        description: firstRun ? FIRST_RUN_HOSTED_NOTE : PRIVATE_SANDBOX_TRUST_NOTE,
        supporting: <GoogleCloudLogo decorative className="h-4 w-auto" />,
        supportingDecorative: true,
        unavailable: false,
        testId: "cloud-tier-hosted",
      },
      ownOption,
    ];
  }

  return [
    ownOption,
    {
      value: "hosted",
      icon: DedicatedHostingRowIcon,
      title: "Hussh Pods",
      description: "A dedicated agent we run for you.",
      supporting: hostedUnderMaintenance ? (
        <>
          <PauseRowIcon size={14} color="currentColor" aria-hidden="true" />
          Paused for maintenance
        </>
      ) : (
        <GoogleCloudLogo decorative className="h-4 w-auto" />
      ),
      supportingDecorative: !hostedUnderMaintenance,
      unavailable: hostedUnderMaintenance,
      testId: "cloud-tier-hosted",
    },
  ];
}

/** A begun own-cloud setup whose sign-in has not come back yet. */
export function ConsentPendingCard({
  entry,
  busy,
  onContinue,
  onChooseSandbox,
}: {
  entry: ConsentPendingEntry;
  busy: boolean;
  onContinue: (() => void) | null;
  onChooseSandbox?: (() => void) | null;
}) {
  const cloud = entry.provider === "azure" ? "Microsoft" : "Google";
  const showSandboxFallback = isSandboxChoiceEnabled() && Boolean(onChooseSandbox);
  return (
    <div className={CARD} data-testid="hosting-consent-pending" aria-live="polite">
      <p className="text-sm font-semibold">Finish signing in to set up your cloud</p>
      <p className={BODY}>
        Your setup starts once {cloud} sends you back here.
      </p>
      <div className="flex flex-wrap gap-x-5">
        {onContinue ? (
          <button type="button" className={ACTION} disabled={busy} onClick={onContinue}
            data-testid="hosting-consent-continue">
            Sign in again
          </button>
        ) : null}
        {showSandboxFallback && onChooseSandbox ? (
          <button type="button" className={ACTION} disabled={busy} onClick={onChooseSandbox}
            data-testid="hosting-consent-choose-sandbox">
            Use Hussh Private Sandbox instead
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** An own-cloud agent on its way to answering this app directly. Re-checks on its own. */
export function ConnectingToAgentCard({ onRefresh }: { onRefresh: () => void }) {
  useEffect(() => {
    const timer = setInterval(onRefresh, CONNECTING_POLL_MS);
    return () => clearInterval(timer);
  }, [onRefresh]);
  return (
    <div className={CARD} data-testid="hosting-connecting" aria-live="polite">
      <p className="text-sm font-semibold">Connecting to your agent</p>
      <p className={BODY}>
        Your agent is starting in your own cloud. This updates by itself once your agent
        answers this app directly.
      </p>
    </div>
  );
}

/** The automatic attach after a recorded setup stopped; the reason, typed by the hub. */
export function AttachBlockedCard({ code, onRetry }: { code: string; onRetry: (() => void) | null }) {
  const copy = attachBlockedCopy(code);
  if (!copy) return null;
  return (
    <div className={CARD} role="status" data-testid="hosting-attach-blocked" data-code={code}>
      <p className="text-sm font-semibold">Your cloud is connected</p>
      <p className={BODY}>{copy.message}</p>
      {copy.needsPhone ? (
        <a className={ACTION} href={ROUTES.PHONE_MANDATE} data-testid="hosting-attach-verify-phone">
          Verify your phone number
        </a>
      ) : onRetry ? (
        <button type="button" className={ACTION} onClick={onRetry}
          data-testid="hosting-attach-retry">
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** Direct access refused by the owner's organization policy (typed by the hub). */
export function DirectIngressBlockedCard({
  blocker,
  onRetry,
}: {
  blocker: DirectIngressBlocker;
  onRetry: (() => void) | null;
}) {
  return (
    <div className={CARD} role="alert" data-testid="hosting-direct-blocked" data-code={blocker.code}>
      <p className="text-sm font-semibold">Your organization&rsquo;s policy blocks direct access</p>
      <p className={BODY}>
        {blocker.message ??
          "Your agent is running in your cloud, and a policy there does not allow this app to reach it directly. Ask your cloud administrator to allow public access for your agent, then try again."}
      </p>
      <p className={BODY}>Hussh does not work around the policy.</p>
      {blocker.retryable && onRetry ? (
        <button type="button" className={ACTION} onClick={onRetry} data-testid="hosting-direct-retry">
          Retry
        </button>
      ) : null}
    </div>
  );
}

/** Hussh Pods is paused: nothing changes until released. */
export function HusshPodsPausedCard({
  deploymentTarget,
}: {
  deploymentTarget?: string | null;
} = {}) {
  const provider = hostedPodProvider(deploymentTarget);
  return (
    <div className={CARD} data-testid="hussh-pods-paused">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">Hussh Pods is paused</p>
        {provider ? <PodCloudBadge provider={provider} testId="hussh-pods-paused-cloud" /> : null}
      </div>
      <p className={BODY}>
        Your Hussh agent and its information stay where they are. Moving it to your own cloud needs the Hussh team to release your current place first. Once they do, this screen shows the choice.
      </p>
    </div>
  );
}

/** The revisit state for an agent whose home is the person's Azure subscription. */
export function azureConnected(location: string | null | undefined) {
  return {
    projectId: "Microsoft Azure",
    rationale: location
      ? `Agent One runs in ${location}, in your own Azure subscription.`
      : "Agent One runs in your own Azure subscription.",
  };
}
