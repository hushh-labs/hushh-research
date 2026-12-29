"use client";

import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useExitPresence } from "@hushh/morphy/ui/hooks/use-exit-presence";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { usePathname } from "next/navigation";
import { useRetainedTabActive } from "@/components/app-ui/retained-tab-activity-context";
import {
  TOP_CHROME_FALLBACK_TOP_CLASS,
  useTopChromeClearancePx,
} from "@/components/app-ui/use-top-chrome-clearance";
import { Mail, X } from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { loadLiveShareEntries } from "@/lib/one-location/live-share-session";
import { cn } from "@/lib/utils";
import { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";
import { useMarketingPreference } from "./use-marketing-preference";

const DISMISS_STORAGE_PREFIX = "one.email_optin_banner.dismissed.v1:";

function readDismissed(ownerId: string | null): boolean {
  if (!ownerId || typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(`${DISMISS_STORAGE_PREFIX}${ownerId}`) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(ownerId: string | null): void {
  if (!ownerId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${DISMISS_STORAGE_PREFIX}${ownerId}`, "1");
  } catch {
    // Mounted state dismissal still applies if storage is unavailable.
  }
}

export function EmailOptInBanner() {
  const pathname = usePathname();
  const tabActive = useRetainedTabActive();
  const { user, userId, loading: authLoading, sessionVerificationRequired } = useAuth();

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  // Offered on the Dashboard only as a true top-center floating overlay outside
  // the Dashboard page flow (portaled to document.body so it never shifts cards
  // or gets trapped by retained-tab `contain: layout`).
  const isOfferRoute = tabActive && normalizedPath === ROUTES.ONE_HOME;
  // Checked again on each navigation, so the offer returns once sharing ends.
  const isSharingLocation = useMemo(
    () => Boolean(normalizedPath && userId && loadLiveShareEntries(userId).length),
    [normalizedPath, userId],
  );

  const activeOwnerId =
    !authLoading &&
    user &&
    userId &&
    !sessionVerificationRequired &&
    isOfferRoute &&
    !isSharingLocation
      ? userId
      : null;

  // A new owner must never inherit the previous submission, error or exit.
  return activeOwnerId ? (
    <EmailOffer key={activeOwnerId} activeOwnerId={activeOwnerId} normalizedPath={normalizedPath} />
  ) : null;
}

function EmailOffer({ activeOwnerId, normalizedPath }: { activeOwnerId: string; normalizedPath: string }) {
  const [isDismissed, setDismissed] = useState(() => readDismissed(activeOwnerId));
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const queryOwnerId = isDismissed ? null : activeOwnerId;
  const marketing = useMarketingPreference(queryOwnerId, "account");
  const lifecycle = useLifecycleEmailPreference(queryOwnerId);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const dismiss = useCallback(() => {
    writeDismissed(activeOwnerId);
    setDismissed(true);
  }, [activeOwnerId]);

  // Fail closed: only render once both preference reads succeed AND the owner
  // has never made an explicit choice yet (strictly OFF by default).
  const shouldRender =
    !isDismissed &&
    Boolean(queryOwnerId) &&
    !marketing.loading &&
    !lifecycle.loading &&
    Boolean(marketing.value) &&
    Boolean(lifecycle.value) &&
    (marketing.value?.revision ?? 1) === 0 &&
    (lifecycle.value?.revision ?? 1) === 0 &&
    !marketing.value?.enabled &&
    !lifecycle.value?.enabled &&
    !lifecycle.value?.deliveryBlocked;

  // Only our own dismissal may retain the offer. A failed read or a choice
  // published by another settings surface invalidates it immediately.
  const { target, closing, rootRef } = useExitPresence(shouldRender ? true : null, {
    scope: shouldRender || isDismissed ? epoch : null,
    preset: "fade",
  });
  const topClearancePx = useTopChromeClearancePx(target !== null, {
    refreshKey: normalizedPath,
  });

  if (target === null) {
    return null;
  }

  const busy = submitting || marketing.busy || lifecycle.busy;

  const handleAllowEmails = async () => {
    if (busy) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const saved = await lifecycle.save({
        actionRemindersEnabled: true,
        nudgesAndGuidesEnabled: false,
        quietHoursEnabled: false,
        timeZone: null,
      });
      if (!saved) {
        setSubmitError(
          "Could not save your email choice. Try again or review it in Account settings.",
        );
        return;
      }
      dismiss();
    } catch (error) {
      setSubmitError(
        error instanceof Error && error.message
          ? error.message
          : "Could not save your email choice. Try again or update it in Account settings.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={rootRef}
      inert={closing}
      aria-hidden={closing || undefined}
      data-testid="one-email-optin-overlay"
      style={topClearancePx !== null ? { top: `${topClearancePx}px` } : undefined}
      className={cn(
        "pointer-events-none fixed inset-x-0 z-[60] flex justify-center px-3",
        TOP_CHROME_FALLBACK_TOP_CLASS,
      )}
    >
      <aside
        role="region"
        aria-label="Email alerts"
        data-testid="one-email-optin-banner"
        className={cn(
          "flex w-full max-w-[720px] flex-col items-center",
          closing ? "pointer-events-none" : "pointer-events-auto",
        )}
      >
        <div className="flex w-full items-start gap-2.5 rounded-2xl border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] px-3 py-2 text-[color:var(--app-primary-label)] shadow-[0_12px_32px_-12px_rgba(15,23,42,0.18),0_2px_8px_-1px_rgba(15,23,42,0.06)] backdrop-blur-xl [-webkit-backdrop-filter:blur(18px)_saturate(160%)] dark:shadow-[0_14px_34px_-10px_rgba(0,0,0,0.72),0_2px_8px_rgba(0,0,0,0.45)] sm:items-center sm:gap-3 sm:px-3.5">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)] sm:mt-0"
          >
            <Mail className="size-4" aria-hidden="true" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
            {/* Use <p> instead of <h2> so @layer base h2 title2 locks in globals.css never blow up font size. */}
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-semibold leading-[18px] tracking-[-0.01em] text-[color:var(--app-primary-label)] sm:truncate sm:whitespace-nowrap">
                Never miss urgent requests or expiring shares
              </p>
              <p className="mt-0.5 text-[12px] leading-[16px] text-[color:var(--app-secondary-label)] sm:truncate sm:whitespace-nowrap">
                <span className="hidden sm:inline">
                  Get instant email alerts for pending requests &amp; invites — turn off anytime.
                </span>
                <span className="sm:hidden">
                  Email alerts for requests &amp; invites — turn off anytime.
                </span>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className="mr-0.5 hidden h-5 w-px shrink-0 bg-[color:var(--app-glass-border)] sm:inline-block"
              />
              <button
                type="button"
                disabled={busy || closing}
                onClick={() => void handleAllowEmails()}
                aria-label="Turn on email alerts"
                className="relative inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-[12px] font-semibold leading-none text-[color:var(--app-accent)] transition-colors before:absolute before:-inset-x-1 before:-inset-y-1.5 hover:bg-[color:color-mix(in_srgb,var(--app-accent)_20%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
              >
                {busy ? "Saving…" : "Turn on"}
              </button>
              <Link
                href="/one/profile/account#email-updates"
                onClick={closing ? undefined : dismiss}
                className="relative inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium text-[color:var(--app-secondary-label)] transition-colors before:absolute before:inset-x-0 before:-inset-y-1.5 hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Options
              </Link>
            </div>
          </div>
          <button
            type="button"
            onClick={closing ? undefined : dismiss}
            disabled={busy || closing}
            aria-label="Dismiss email alerts prompt"
            className="relative inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors before:absolute before:-inset-2 hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>

        {submitError || lifecycle.error || marketing.error ? (
          <p
            role="alert"
            className="mt-1.5 max-w-xs rounded-full border border-destructive/25 bg-[color:var(--app-glass-surface)] px-3 py-1 text-center text-[12px] font-medium text-destructive shadow-sm backdrop-blur-md"
          >
            {submitError ?? lifecycle.error ?? marketing.error}
          </p>
        ) : null}
      </aside>
    </div>,
    document.body,
  );
}
