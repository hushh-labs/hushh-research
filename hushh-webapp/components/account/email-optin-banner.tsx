"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Mail, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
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
  const { user, userId, loading: authLoading, sessionVerificationRequired } = useAuth();

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  // Offered on the Dashboard only, centered cleanly at the top of the page above
  // the roster, so it stays visible without floating over the top bar or controls.
  const isOfferRoute = normalizedPath === ROUTES.ONE_HOME;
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

  return (
    <aside
      role="region"
      aria-label="Email reminders"
      data-testid="one-email-optin-banner"
      className="mx-auto mb-2.5 w-full max-w-xl rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3 py-1 text-[color:var(--app-primary-label)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] sm:px-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1 sm:flex-nowrap">
        <div className="flex min-w-[165px] flex-1 items-center gap-2.5 py-1">
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]"
          >
            <Mail className="size-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h2 className="text-xs font-semibold leading-4 text-[color:var(--app-primary-label)]">
              Get email reminders?
            </h2>
            <p className="text-xs leading-4 text-[color:var(--app-secondary-label)]">
              Optional backup emails for pending requests.
            </p>
          </div>
        </div>
        <div className="ms-auto flex shrink-0 flex-wrap items-center gap-1 sm:flex-nowrap">
          <Link
            href="/one/profile/account#email-updates"
            onClick={dismiss}
            className="inline-flex min-h-11 items-center px-1.5 text-xs font-medium text-[color:var(--app-secondary-label)] underline-offset-4 transition-colors hover:text-[color:var(--app-primary-label)] hover:underline"
          >
            More options
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-11 min-h-11 px-2.5 text-xs font-medium text-[color:var(--app-secondary-label)]"
            disabled={busy}
            onClick={dismiss}
          >
            Not now
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-11 min-h-11 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 text-xs font-semibold text-[color:var(--app-accent)] hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)] hover:text-[color:var(--app-accent)]"
            disabled={busy}
            onClick={() => void handleAllowEmails()}
          >
            {busy ? "Saving..." : "Allow emails"}
          </Button>
          <button
            type="button"
            onClick={dismiss}
            disabled={busy}
            aria-label="Dismiss email reminders prompt"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {submitError || lifecycle.error || marketing.error ? (
        <p role="alert" className="pb-1.5 pt-0.5 text-xs text-destructive">
          {submitError ?? lifecycle.error ?? marketing.error}
        </p>
      ) : null}
    </aside>
  );
}
