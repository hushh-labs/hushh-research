"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Mail, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { loadLiveShareEntries } from "@/lib/one-location/live-share-session";
import { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";
import { useMarketingPreference } from "./use-marketing-preference";
import {
  ACTION_REMINDERS_TITLE,
  NUDGES_AND_GUIDES_TITLE,
} from "./lifecycle-email-preference-panel";
import { PRODUCT_UPDATES_TITLE } from "./marketing-preference-panel";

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
  // Account settings already holds these choices. Location screens carry live
  // sharing controls this banner must never cover.
  const isQuietRoute = [ROUTES.PROFILE_ACCOUNT, ROUTES.ONE_LOCATION].some(
    (route) => normalizedPath === route || normalizedPath.startsWith(`${route}/`),
  );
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
    !isQuietRoute &&
    !isSharingLocation
      ? userId
      : null;

  const [dismissedOwner, setDismissedOwner] = useState<{ ownerId: string | null; dismissed: boolean }>(
    () => ({ ownerId: activeOwnerId, dismissed: readDismissed(activeOwnerId) }),
  );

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

  const [actionSelected, setActionSelected] = useState(false);
  const [nudgesSelected, setNudgesSelected] = useState(false);
  const [productSelected, setProductSelected] = useState(false);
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

  const anySelected = actionSelected || nudgesSelected || productSelected;
  const busy = submitting || marketing.busy || lifecycle.busy;

  const handleSaveSelected = async () => {
    if (!anySelected || busy) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      let allSaved = true;
      if (actionSelected || nudgesSelected) {
        const savedLifecycle = await lifecycle.save({
          actionRemindersEnabled: actionSelected,
          nudgesAndGuidesEnabled: nudgesSelected,
          quietHoursEnabled: false,
          timeZone: null,
        });
        if (!savedLifecycle) allSaved = false;
      }
      if (productSelected) {
        const savedMarketing = await marketing.save(true, "weekly");
        if (!savedMarketing) allSaved = false;
      }
      if (!allSaved) {
        setSubmitError(
          "Could not confirm all email choices. Try again or review them in Email settings.",
        );
        return;
      }
      dismiss();
    } catch (error) {
      setSubmitError(
        error instanceof Error && error.message
          ? error.message
          : "Could not save your email choices. You can try again or update them in Email settings.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <aside
      role="region"
      aria-label="Optional email preferences"
      data-testid="one-email-optin-banner"
      className="fixed inset-x-3 bottom-[calc(var(--app-bottom-shell-height,7.25rem)+0.75rem)] z-[calc(var(--z-chrome)+2)] mx-auto max-w-md rounded-[18px] border border-[color:var(--app-separator)] bg-popover/96 p-4 text-popover-foreground shadow-lg backdrop-blur-md md:inset-x-auto md:bottom-[calc(var(--app-bottom-shell-height,7.25rem)+0.75rem)] md:right-6 md:mx-0 md:w-[392px]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Mail className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Optional email backup
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Push notifications handle alerts by default. Turn on any email updates you want below.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={dismiss}
          disabled={busy}
          aria-label="Dismiss email preferences banner"
          className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-3 space-y-2.5 border-t border-[color:var(--app-separator)] pt-3">
        <label className="flex cursor-pointer items-center justify-between gap-3 text-xs font-medium text-foreground">
          <span>{ACTION_REMINDERS_TITLE}</span>
          <Switch
            size="ios"
            aria-label={ACTION_REMINDERS_TITLE}
            checked={actionSelected}
            onCheckedChange={(checked) => {
              setActionSelected(checked);
              setSubmitError(null);
            }}
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 text-xs font-medium text-foreground">
          <span>{NUDGES_AND_GUIDES_TITLE}</span>
          <Switch
            size="ios"
            aria-label={NUDGES_AND_GUIDES_TITLE}
            checked={nudgesSelected}
            onCheckedChange={(checked) => {
              setNudgesSelected(checked);
              setSubmitError(null);
            }}
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3 text-xs font-medium text-foreground">
          <span>{PRODUCT_UPDATES_TITLE}</span>
          <Switch
            size="ios"
            aria-label={PRODUCT_UPDATES_TITLE}
            checked={productSelected}
            onCheckedChange={(checked) => {
              setProductSelected(checked);
              setSubmitError(null);
            }}
          />
        </label>
      </div>

      {submitError || lifecycle.error || marketing.error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {submitError ?? lifecycle.error ?? marketing.error}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <Link
          href="/one/profile/account#email-updates"
          onClick={dismiss}
          className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Email settings
        </Link>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={dismiss}
          >
            Keep push only
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!anySelected || busy}
            onClick={() => void handleSaveSelected()}
          >
            {busy ? "Saving..." : "Save choices"}
          </Button>
        </div>
      </div>
    </aside>
  );
}
