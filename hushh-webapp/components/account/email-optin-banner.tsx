"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRetainedTabActive } from "@/components/app-ui/retained-tab-activity-context";
import { Mail } from "@/components/icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAuth } from "@/hooks/use-auth";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { loadLiveShareEntries } from "@/lib/one-location/live-share-session";
import { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";
import { useMarketingPreference } from "./use-marketing-preference";

const DISMISS_STORAGE_PREFIX = "one.email_optin_banner.dismissed.v1:";
const COMPETING_DIALOG_POLL_MS = 500;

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

function hasCompetingDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  const openDialogs = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
  );
  for (const dialog of openDialogs) {
    if (dialog.getAttribute("data-testid") !== "one-email-optin-banner") {
      return true;
    }
  }
  return false;
}

/**
 * One-time Apple/Muse-style centered email alert permission dialog matching
 * One's `Allow notifications?` modal (`OneAppNotificationBanner`).
 *
 * Keeps the Dashboard 100% clean (zero persistent top/bottom banner or header
 * clutter), defers politely if another modal (such as vault unlock or push
 * permission) is open, and never re-opens after either choice.
 */
export function EmailOptInBanner() {
  const pathname = usePathname();
  const tabActive = useRetainedTabActive();
  const { user, userId, loading: authLoading, sessionVerificationRequired } = useAuth();

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  const isOfferRoute = tabActive && normalizedPath === ROUTES.ONE_HOME;
  const isNativeTestHarness =
    typeof window !== "undefined" && window.__HUSHH_NATIVE_TEST__?.enabled === true;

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
    !isNativeTestHarness &&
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

  // Fail closed: only offer once both preference reads succeed AND the owner
  // has never made an explicit choice yet (strictly OFF by default).
  const shouldOffer =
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

  const [dialogOpen, setDialogOpen] = useState(false);

  useEffect(() => {
    if (!shouldOffer) {
      setDialogOpen(false);
      return;
    }
    if (!hasCompetingDialogOpen()) {
      setDialogOpen(true);
      return;
    }
    setDialogOpen(false);
    const interval = window.setInterval(() => {
      if (!hasCompetingDialogOpen()) {
        window.clearInterval(interval);
        setDialogOpen(true);
      }
    }, COMPETING_DIALOG_POLL_MS);
    return () => {
      window.clearInterval(interval);
    };
  }, [shouldOffer]);

  const busy = submitting || marketing.busy || lifecycle.busy;

  useBackLayer(normalizedPath, dialogOpen ? 100 : 0, () => {
    if (!dialogOpen || busy) return false;
    dismiss();
    return true;
  });

  if (!shouldOffer || !dialogOpen) {
    return null;
  }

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
    <AlertDialog
      open={dialogOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          dismiss();
        }
      }}
    >
      <AlertDialogContent
        size="sm"
        data-testid="one-email-optin-banner"
        className="w-[calc(100%-2rem)] max-w-[320px] gap-6 rounded-[24px] px-6 pt-7 pb-6 sm:max-w-[320px]"
      >
        <AlertDialogHeader className="gap-2 text-center sm:place-items-center sm:text-center">
          <div
            aria-hidden="true"
            className="mx-auto mb-2 flex size-11 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]"
          >
            <Mail className="size-5" aria-hidden="true" />
          </div>
          <AlertDialogTitle className="text-center tracking-[-0.5px] text-[color:var(--app-primary-label)]">
            Allow email alerts?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-center text-[14px] leading-[1.35] text-[color:var(--app-secondary-label)]">
            Get instant alerts for urgent requests, invites, and expiring shares. You can change
            this anytime in{" "}
            <Link
              href="/one/profile/account#email-updates"
              onClick={dismiss}
              className="font-medium text-[color:var(--app-primary-label)] underline underline-offset-2 transition-colors hover:text-[color:var(--app-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Account settings
            </Link>
            .
          </AlertDialogDescription>
        </AlertDialogHeader>

        {submitError || lifecycle.error || marketing.error ? (
          <p
            role="alert"
            className="-mt-2 text-center text-[12px] font-medium text-destructive"
          >
            {submitError ?? lifecycle.error ?? marketing.error}
          </p>
        ) : null}

        <AlertDialogFooter className="grid grid-cols-2 gap-3 sm:grid sm:grid-cols-2">
          <AlertDialogCancel
            variant="secondary"
            size="action"
            disabled={busy}
            className="mt-0 w-full text-[14px] font-semibold"
            onClick={dismiss}
          >
            Not now
          </AlertDialogCancel>
          <AlertDialogAction
            variant="default"
            size="action"
            disabled={busy}
            aria-label="Allow email alerts"
            className="w-full text-[14px] font-semibold"
            onClick={(event) => {
              event.preventDefault();
              void handleAllowEmails();
            }}
          >
            {busy ? "Saving…" : "Allow"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
