"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRetainedTabActive } from "@/components/app-ui/retained-tab-activity-context";
import { Mail, X } from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { loadLiveShareEntries } from "@/lib/one-location/live-share-session";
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

  const [dismissedOwner, setDismissedOwner] = useState<{
    ownerId: string | null;
    dismissed: boolean;
  }>(() => ({ ownerId: activeOwnerId, dismissed: readDismissed(activeOwnerId) }));

  useEffect(() => {
    setDismissedOwner({ ownerId: activeOwnerId, dismissed: readDismissed(activeOwnerId) });
  }, [activeOwnerId]);

  const isDismissed =
    !activeOwnerId ||
    dismissedOwner.ownerId !== activeOwnerId ||
    dismissedOwner.dismissed;

  const queryOwnerId = isDismissed ? null : activeOwnerId;
  const marketing = useMarketingPreference(queryOwnerId, "account");
  const lifecycle = useLifecycleEmailPreference(queryOwnerId);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const dismiss = useCallback(() => {
    writeDismissed(activeOwnerId);
    setDismissedOwner({ ownerId: activeOwnerId, dismissed: true });
  }, [activeOwnerId]);

  // Fail closed: only render once both preference reads succeed AND the owner
  // has never made an explicit choice yet (strictly OFF by default).
  if (
    isDismissed ||
    !queryOwnerId ||
    marketing.loading ||
    lifecycle.loading ||
    !marketing.value ||
    !lifecycle.value ||
    marketing.value.revision > 0 ||
    lifecycle.value.revision > 0 ||
    marketing.value.enabled ||
    lifecycle.value.enabled ||
    lifecycle.value.deliveryBlocked
  ) {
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
      data-testid="one-email-optin-overlay"
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--top-inset,0px)+var(--top-systembar-row-gap,4px)+var(--top-bar-h,56px)+4px)] z-[60] flex justify-center px-3 lg:top-[calc(var(--top-inset,0px)+var(--top-systembar-row-gap,4px)+7px)]"
    >
      <aside
        role="region"
        aria-label="Email alerts"
        data-testid="one-email-optin-banner"
        className="pointer-events-auto flex max-w-full flex-col items-center animate-in fade-in slide-in-from-top-2 duration-200 motion-reduce:animate-none"
      >
        <div className="flex h-[42px] max-w-full items-center gap-2 rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] pl-2 pr-1.5 text-[color:var(--app-primary-label)] shadow-[0_10px_28px_-10px_rgba(15,23,42,0.18),0_2px_6px_-1px_rgba(15,23,42,0.06)] backdrop-blur-xl [-webkit-backdrop-filter:blur(18px)_saturate(160%)] dark:shadow-[0_14px_34px_-10px_rgba(0,0,0,0.72),0_2px_8px_rgba(0,0,0,0.45)]">
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]"
          >
            <Mail className="size-3.5" aria-hidden="true" />
          </span>
          {/* Use <p> instead of <h2> so @layer base h2 title2 locks in globals.css never blow up font size. */}
          <p className="truncate whitespace-nowrap text-[13px] font-medium leading-[18px] tracking-[-0.01em] text-[color:var(--app-primary-label)]">
            <span className="hidden sm:inline">
              Get email alerts for requests, invites &amp; shares
            </span>
            <span className="sm:hidden">Get email alerts for requests</span>
          </p>
          <span
            aria-hidden="true"
            className="mx-0.5 h-3.5 w-px shrink-0 bg-[color:var(--app-glass-border)]"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAllowEmails()}
            aria-label="Turn on email alerts"
            className="relative inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3 text-[12px] font-semibold leading-none text-[color:var(--app-accent)] transition-colors before:absolute before:-inset-x-1 before:-inset-y-2 hover:bg-[color:color-mix(in_srgb,var(--app-accent)_20%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
          >
            {busy ? "Saving…" : "Turn on"}
          </button>
          <Link
            href="/one/profile/account#email-updates"
            onClick={dismiss}
            className="relative hidden h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2 text-[12px] font-medium text-[color:var(--app-secondary-label)] transition-colors before:absolute before:inset-x-0 before:-inset-y-2 hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
          >
            Options
          </Link>
          <button
            type="button"
            onClick={dismiss}
            disabled={busy}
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
