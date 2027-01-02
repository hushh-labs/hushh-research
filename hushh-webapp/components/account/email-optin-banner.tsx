"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useRetainedTabActive } from "@/components/app-ui/retained-tab-activity-context";
import { Key } from "@/components/one-ui/account-setup/Key";
import { Switch } from "@/components/one-ui/account-setup/Switch";
import { bell, bulb, cross, mail, news, onward } from "@/components/one-ui/account-setup/icons";
import s from "@/components/one-ui/account-setup/account-setup.module.css";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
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

/** Offer optional email preferences once per eligible owner. */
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

  const [choices, setChoices] = useState({ reminders: false, tips: false, updates: false });
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const dismissRequestedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Keep queryOwnerId active while a background push-only PATCH finishes;
  // visitDismissed closes the dialog immediately without aborting the save.
  const queryOwnerId = isDismissed ? null : activeOwnerId;
  const marketing = useMarketingPreference(queryOwnerId, "account");
  const lifecycle = useLifecycleEmailPreference(queryOwnerId);

  // Fail closed: only offer once both preference reads succeed AND the owner
  // has never made an explicit choice yet (strictly OFF by default).
  const eligible =
    !isDismissed &&
    !visitDismissed &&
    Boolean(queryOwnerId) &&
    !marketing.loading &&
    !lifecycle.loading &&
    Boolean(marketing.value) &&
    Boolean(lifecycle.value) &&
    !lifecycle.value?.deliveryBlocked;
  // The two existing services acknowledge changes separately. Keep the sheet
  // available during a save and let the owner retry only the outstanding part.
  const untouched =
    marketing.value?.revision === 0 &&
    lifecycle.value?.revision === 0 &&
    !marketing.value.enabled &&
    !lifecycle.value.enabled;
  const retrying = dialogOpen && (saving || Boolean(submitError)) && !lifecycle.value?.deliveryBlocked;
  const shouldOffer = (eligible && untouched) || retrying;
  const needsRefresh = !marketing.value || !lifecycle.value;

  useEffect(() => {
    if (!shouldOffer) {
      if (dialogOpen) setDialogOpen(false);
      return;
    }
    if (dialogOpen) return;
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
  }, [shouldOffer, activeOwnerId, dialogOpen]);

  const busy = saving || marketing.busy || lifecycle.busy;

  const handlePushOnly = () => {
    if (busy || dismissRequestedRef.current || !untouched) return;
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

  const close = () => {
    if (busy || dismissRequestedRef.current) return;
    setVisitDismissed(true);
    setDialogOpen(false);
  };

  useBackLayer(normalizedPath, dialogOpen ? 100 : 0, () => {
    if (!dialogOpen) return false;
    if (busy) return true;
    close();
    return true;
  });

  if (!shouldOffer || !dialogOpen) return null;

  const selected = choices.reminders || choices.tips || choices.updates;
  const save = async () => {
    if (busy || (!selected && untouched) || dismissRequestedRef.current) return;
    const owner = snapshotValidatedAuthSessionOwner();
    if (!owner || owner.userId !== activeOwnerId || !isValidatedAuthSessionOwnerCurrent(owner)) return;
    dismissRequestedRef.current = true;
    setSaving(true);
    setSubmitError(null);
    try {
      // A failed marketing write can invalidate its revision. Read that
      // preference back before asking the owner to confirm another write.
      if (needsRefresh) {
        if (!marketing.value) await marketing.refresh();
        if (!lifecycle.value && isValidatedAuthSessionOwnerCurrent(owner)) await lifecycle.refresh();
        if (mountedRef.current && isValidatedAuthSessionOwnerCurrent(owner)) {
          setSubmitError("Review your choices, then save again.");
        }
        return;
      }
      const needsReminders = choices.reminders !== lifecycle.value?.actionRemindersEnabled ||
        choices.tips !== lifecycle.value?.nudgesAndGuidesEnabled;
      if (needsReminders) {
        const saved = await lifecycle.save({
          actionRemindersEnabled: choices.reminders,
          nudgesAndGuidesEnabled: choices.tips,
          quietHoursEnabled: lifecycle.value?.quietHoursEnabled ?? false,
          timeZone: lifecycle.value?.timeZone ?? null,
        }, { silent: true });
        if (!mountedRef.current || !isValidatedAuthSessionOwnerCurrent(owner)) return;
        if (!saved) {
          setSubmitError("Could not save email reminders and tips. Try again.");
          return;
        }
      }
      if (choices.updates !== marketing.value?.enabled) {
        const saved = await marketing.save(choices.updates, marketing.frequencyToSave);
        if (!mountedRef.current || !isValidatedAuthSessionOwnerCurrent(owner)) return;
        if (!saved) {
          setSubmitError("Could not save product updates. Check your choices and retry.");
          return;
        }
      }
      writeDismissed(activeOwnerId);
      setDismissed(true);
      setDialogOpen(false);
    } catch {
      if (mountedRef.current) setSubmitError("Could not save all email choices. Try again.");
    } finally {
      dismissRequestedRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <AlertDialog open={dialogOpen} onOpenChange={open => { if (!open) close(); }}>
      <AlertDialogContent data-testid="one-email-optin-banner" className={s.offer}
        overlayClassName={s.veil} onEscapeKeyDown={event => { event.preventDefault(); close(); }}>
        <div className={`${s.screen} ${s.over}`}>
          <div className={s.stage}>
            <div className={s.sheet}>
              <button className={`${s.tool} ${s.close}`} type="button" disabled={busy} aria-label="Close" onClick={close}>{cross}</button>
              <div className={s.what}>
                <AlertDialogTitle>Optional email backup</AlertDialogTitle>
                <AlertDialogDescription className={s.s}>Choose which alerts you also want by email. Unsubscribe anytime.</AlertDialogDescription>
              </div>
              <div className={s.rows}>
                <Switch icon={bell} name="Action and request reminders" disabled={busy} on={choices.reminders}
                  onTurn={reminders => setChoices({ ...choices, reminders })} />
                <Switch icon={bulb} name="Tips and follow-ups" disabled={busy} on={choices.tips}
                  onTurn={tips => setChoices({ ...choices, tips })} />
                <Switch icon={news} name="Product updates and digests" disabled={busy} on={choices.updates}
                  onTurn={updates => setChoices({ ...choices, updates })} />
                <a href={`${ROUTES.PROFILE_ACCOUNT}#email-updates`} aria-disabled={busy} onClick={event => busy ? event.preventDefault() : close()}>{mail}<span className={`${s.t} ${s.w}`}>Email settings</span>{onward}</a>
              </div>
              {(submitError || lifecycle.error || marketing.error) &&
                <p role="alert">{submitError ?? lifecycle.error ?? marketing.error}</p>}
              <div className={s.keys}>
                <Key tone="gold" bare disabled={busy || !untouched} onClick={handlePushOnly}>Keep push only</Key>
                <Key tone={selected || !untouched ? "black" : "pale"} disabled={busy || (!selected && untouched)} bare rises
                  onClick={() => void save()}>{busy ? "Saving" : needsRefresh ? "Refresh choices" : "Save choices"}</Key>
              </div>
            </div>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
