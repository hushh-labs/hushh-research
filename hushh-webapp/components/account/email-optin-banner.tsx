"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { tryClaimOnePermissionPrompt } from "@/lib/notifications/one-permission-prompt-gate";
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
    // Server revision persistence still prevents re-prompting across sessions/devices.
  }
}

/**
 * One-time Apple/Muse-style centered email alert permission dialog matching
 * One's `Allow notifications?` modal (`OneNotificationPermissionDialog`).
 *
 * Keeps the Dashboard 100% clean (zero persistent top/bottom banner or header
 * clutter), shares the single-prompt-per-visit gate with `OneNotificationPermissionDialog`
 * so prompts never stack, and persists both `Allow` and `Not now` on the server
 * so the dialog never returns after sign-out or on another device.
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

  // A new owner must never inherit the previous submission, error, or dialog state.
  return activeOwnerId ? (
    <EmailOffer key={activeOwnerId} activeOwnerId={activeOwnerId} normalizedPath={normalizedPath} />
  ) : null;
}

function EmailOffer({
  activeOwnerId,
  normalizedPath,
}: {
  activeOwnerId: string;
  normalizedPath: string;
}) {
  const [isDismissed, setDismissed] = useState(() => readDismissed(activeOwnerId));
  const [visitDismissed, setVisitDismissed] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<"allow" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const dismissRequestedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep queryOwnerId active while a background Not now PATCH finishes;
  // visitDismissed closes the dialog immediately without aborting the save.
  const queryOwnerId = isDismissed ? null : activeOwnerId;
  const marketing = useMarketingPreference(queryOwnerId, "account");
  const lifecycle = useLifecycleEmailPreference(queryOwnerId);

  // Fail closed: only offer once both preference reads succeed AND the owner
  // has never made an explicit choice yet (strictly OFF by default).
  const shouldOffer =
    !isDismissed &&
    !visitDismissed &&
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
    const attemptOpen = () => {
      const result = tryClaimOnePermissionPrompt("email", activeOwnerId, {
        ownTestId: "one-email-optin-banner",
      });
      if (result === "claimed") {
        setDialogOpen(true);
      } else {
        setDialogOpen(false);
      }
      return result;
    };

    const initial = attemptOpen();
    if (initial !== "blocked_by_dialog") {
      return;
    }
    const interval = window.setInterval(() => {
      if (attemptOpen() !== "blocked_by_dialog") {
        window.clearInterval(interval);
      }
    }, COMPETING_DIALOG_POLL_MS);
    return () => {
      window.clearInterval(interval);
    };
  }, [shouldOffer, activeOwnerId]);

  const busy = submittingAction !== null || marketing.busy || lifecycle.busy;

  const handleNotNow = () => {
    if (busy || dismissRequestedRef.current) return;
    dismissRequestedRef.current = true;
    setSubmitError(null);
    // Close immediately so a slow or offline network never holds the modal open,
    // then persist the explicit opt-out (revision 0 -> 1, all tiers false) in the background.
    setVisitDismissed(true);
    setDialogOpen(false);
    const ownerSnapshot = snapshotValidatedAuthSessionOwner();
    void lifecycle
      .save(
        {
          actionRemindersEnabled: false,
          nudgesAndGuidesEnabled: false,
          quietHoursEnabled: false,
          timeZone: null,
        },
        { silent: true, keepAliveAfterUnmount: true },
      )
      .then((saved) => {
        if (
          saved &&
          ownerSnapshot &&
          ownerSnapshot.userId === activeOwnerId &&
          isValidatedAuthSessionOwnerCurrent(ownerSnapshot)
        ) {
          writeDismissed(activeOwnerId);
          if (mountedRef.current) {
            setDismissed(true);
          }
        }
      })
      .catch(() => {
        // Already closed for this visit; server persistence retries cleanly on a future visit if needed.
      });
  };

  useBackLayer(normalizedPath, dialogOpen ? 100 : 0, () => {
    if (!dialogOpen || busy) return false;
    handleNotNow();
    return true;
  });

  if (!shouldOffer || !dialogOpen) {
    return null;
  }

  const handleAllowEmails = async () => {
    if (busy) return;
    setSubmittingAction("allow");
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
      writeDismissed(activeOwnerId);
      setDismissed(true);
      setDialogOpen(false);
    } catch (error) {
      setSubmitError(
        error instanceof Error && error.message
          ? error.message
          : "Could not save your email choice. Try again or update it in Account settings.",
      );
    } finally {
      setSubmittingAction(null);
    }
  };

  return (
    <AlertDialog
      open={dialogOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          handleNotNow();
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
            Get alerted for urgent requests and expiring shares. You can change this anytime in
            Settings.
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
            onClick={(event) => {
              event.preventDefault();
              handleNotNow();
            }}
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
            {submittingAction === "allow" ? "Saving…" : "Allow"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
