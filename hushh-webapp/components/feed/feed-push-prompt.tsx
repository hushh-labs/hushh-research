"use client";

import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { IosPwaPushInstallSheet } from "@/components/feed/ios-pwa-push-install-sheet";
import { Bell, BellOff, Loader2, X } from "@/components/icons";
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
import { Button } from "@hushh/morphy/ui/button";
import { useExitPresence } from "@hushh/morphy/ui/hooks/use-exit-presence";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import {
  resetOnePermissionPromptGate,
  tryClaimOnePermissionPrompt,
} from "@/lib/notifications/one-permission-prompt-gate";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type BrowserPermission = NotificationPermission | "unsupported";
export type FeedPushPromptContext = "app" | "settings" | "feed";
export type FeedPushPromptReason = "alarm" | "quiet" | "denied" | "reconnect" | "default";

const BANNER_DISMISS_PREFIX = "hushh:one-notification-banner-dismissed:v1:";
const PERMISSION_DIALOG_SEEN_PREFIX = "hushh:one-notification-permission-prompted:v1:";
const PERMISSION_DIALOG_SETTLE_MS = 350;
export const ONE_FIRST_REPLY_COMPLETED_EVENT = "hushh:one_first_reply_completed";

function isUserActivelyTyping(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  const tag = active.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || active.isContentEditable === true;
}

const UNSUPPORTED_DELIVERY_DETAILS = new Set([
  "native_test_notifications_skipped",
  "notification_unsupported",
  "service_worker_unsupported",
]);

const NATIVE_UNDECIDED_DETAILS = new Set([
  "native_permission_prompt",
  "native_permission_prompt-with-rationale",
]);

const dismissedKeys = new Set<string>();
const dismissalListeners = new Set<() => void>();

const promptedDialogKeys = new Set<string>();
const promptDialogListeners = new Set<() => void>();

function notifyDismissalListeners() {
  for (const listener of dismissalListeners) listener();
}

function subscribeBannerDismissal(listener: () => void) {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

function bannerDismissKey(userId: string): string {
  // Retain prior per-owner dismissals across permission changes and upgrades.
  return `${BANNER_DISMISS_PREFIX}${userId.trim()}`;
}

function isBannerDismissed(key: string): boolean {
  if (dismissedKeys.has(key)) return true;
  if (typeof window === "undefined") return false;
  try {
    return (
      window.localStorage.getItem(key) === "1" ||
      window.sessionStorage.getItem(key) === "1"
    );
  } catch {
    return false;
  }
}

function dismissBanner(key: string): void {
  dismissedKeys.add(key);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, "1");
    } catch {
      // Fall back to sessionStorage / in-memory dismissal when localStorage is unavailable.
    }
    try {
      window.sessionStorage.setItem(key, "1");
    } catch {
      // Ignore storage errors.
    }
  }
  notifyDismissalListeners();
}

function notifyPromptDialogListeners() {
  for (const listener of promptDialogListeners) listener();
}

function subscribePermissionDialogSeen(listener: () => void) {
  promptDialogListeners.add(listener);
  return () => {
    promptDialogListeners.delete(listener);
  };
}

function permissionDialogSeenKey(userId: string | null | undefined): string {
  return `${PERMISSION_DIALOG_SEEN_PREFIX}${userId?.trim() || "signed-in"}`;
}

function hasSeenPermissionDialog(key: string): boolean {
  if (promptedDialogKeys.has(key)) return true;
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function markPermissionDialogSeen(key: string): void {
  promptedDialogKeys.add(key);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, "1");
    } catch {
      // Fall back to in-memory state when storage is unavailable.
    }
  }
  notifyPromptDialogListeners();
}

/** Clears persisted notification permission dialog state for isolated tests. */
export function resetOneAppNotificationPermissionPrompt(): void {
  promptedDialogKeys.clear();
  resetOnePermissionPromptGate();
  if (typeof window !== "undefined") {
    try {
      for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
        const key = window.localStorage.key(i);
        if (key?.startsWith(PERMISSION_DIALOG_SEEN_PREFIX)) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  }
  notifyPromptDialogListeners();
}

/** Clears in-session banner dismissal and permission dialog state for isolated tests. */
export function resetOneAppNotificationBannerDismissal(): void {
  dismissedKeys.clear();
  if (typeof window !== "undefined") {
    for (const storage of [window.localStorage, window.sessionStorage]) {
      try {
        for (let i = storage.length - 1; i >= 0; i -= 1) {
          const key = storage.key(i);
          if (key?.startsWith(BANNER_DISMISS_PREFIX)) {
            storage.removeItem(key);
          }
        }
      } catch {
        // Ignore storage access errors in restricted environments.
      }
    }
  }
  notifyDismissalListeners();
  resetOneAppNotificationPermissionPrompt();
}

function browserPermission(): BrowserPermission {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  return Notification.permission;
}

/** Explicit permission action for browser and native notification registration across One. */
export function useFeedPushPrompt(context: FeedPushPromptContext = "app") {
  const { deliveryMode, deliveryDetail, retryPushRegistration, isRetryingPushRegistration } =
    useConsentNotificationState();
  const [permission, setPermission] = useState<BrowserPermission>(() => {
    if (Capacitor.isNativePlatform()) {
      return deliveryMode === "push_blocked" ? "denied" : "default";
    }
    return browserPermission();
  });
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [isRequestingPermission, setIsRequestingPermission] = useState(false);
  const alarmPermissionNeeded =
    Capacitor.isNativePlatform() && deliveryDetail === "native_emergency_alarm_not_authorized";
  const quietNative =
    Capacitor.isNativePlatform() &&
    (["native_alerts_disabled", "native_sound_disabled", "native_emergency_sound_disabled"].includes(
      deliveryDetail ?? "",
    ) ||
      (context === "feed" &&
        ["native_chat_alerts_disabled", "native_chat_sound_disabled"].includes(deliveryDetail ?? "")));

  useEffect(() => {
    setPermissionError(null);
    if (Capacitor.isNativePlatform()) {
      setPermission(deliveryMode === "push_blocked" || quietNative ? "denied" : "default");
      return undefined;
    }
    setPermission(browserPermission());
    return undefined;
  }, [deliveryMode, quietNative, alarmPermissionNeeded]);

  if (deliveryDetail && UNSUPPORTED_DELIVERY_DETAILS.has(deliveryDetail)) {
    return null;
  }
  if (deliveryMode === "push_active" && !quietNative && !alarmPermissionNeeded) {
    return null;
  }
  if (permission === "unsupported") return null;

  const enable = async () => {
    if (isRetryingPushRegistration || isRequestingPermission) return;
    setPermissionError(null);
    setIsRequestingPermission(true);
    try {
      if (Capacitor.isNativePlatform()) {
        if (alarmPermissionNeeded && permission !== "denied") {
          const { HushhNotifications } = await import("@/lib/capacitor");
          const result = await HushhNotifications.requestEmergencySmsAlarmPermission();
          setPermission(result.authorized ? "granted" : "denied");
          retryPushRegistration();
          return;
        }
        if (permission === "denied" || quietNative) {
          const { NotificationSettingsService } = await import("@/lib/services/notification-settings-service");
          const result = await NotificationSettingsService.open();
          if (!result?.opened) setPermissionError("Couldn’t open notification settings. Try again.");
          return;
        }
        retryPushRegistration();
        return;
      }
      if (permission === "granted") {
        retryPushRegistration();
        return;
      }
      let result: BrowserPermission;
      try {
        result = await Notification.requestPermission();
      } catch {
        result = browserPermission();
      }
      setPermission(result);
      if (result === "granted") retryPushRegistration();
    } catch {
      setPermissionError(alarmPermissionNeeded && permission !== "denied"
        ? "Couldn’t request alarm permission. Try again."
        : "Couldn’t open notification settings. Try again.");
    } finally {
      setIsRequestingPermission(false);
    }
  };

  const reasonKey: FeedPushPromptReason = alarmPermissionNeeded
    ? "alarm"
    : quietNative
      ? "quiet"
      : permission === "denied"
        ? "denied"
        : permission === "granted"
          ? "reconnect"
          : "default";

  const title = alarmPermissionNeeded
    ? "Allow urgent alarms"
    : quietNative
      ? "Notifications are muted"
      : permission === "denied"
        ? "Notifications are off"
        : permission === "granted"
          ? "Reconnect notifications"
          : "Allow notifications";

  const message = alarmPermissionNeeded
    ? "Allow urgent alarms for critical alerts."
    : quietNative
      ? "Device alerts or sounds are off."
      : permission === "denied"
        ? Capacitor.isNativePlatform()
          ? "Notifications are off in device settings."
          : "Notifications are blocked for One in browser settings."
        : permission === "granted"
          ? "Notifications need to reconnect."
          : "Notifications are off.";

  const actionLabel =
    permission === "denied" || quietNative
      ? "Open settings"
      : alarmPermissionNeeded
        ? "Allow alarms"
        : permission === "granted"
          ? "Retry"
          : "Turn on";

  const permissionUndecidedConfirmed =
    reasonKey === "default" &&
    deliveryMode === "inbox_only" &&
    (Capacitor.isNativePlatform()
      ? NATIVE_UNDECIDED_DETAILS.has(deliveryDetail ?? "")
      : deliveryDetail === "permission_default");

  return {
    permission,
    quietNative,
    alarmPermissionNeeded,
    enable,
    isRetryingPushRegistration,
    isRequestingPermission,
    permissionUndecidedConfirmed,
    context,
    title,
    message: permissionError ?? message,
    actionLabel,
    reasonKey,
  };
}

function usePromptVisibility(userId: string, model: ReturnType<typeof useFeedPushPrompt>) {
  const dismissKey = bannerDismissKey(userId);
  const dismissed = useSyncExternalStore(
    subscribeBannerDismissal,
    () => isBannerDismissed(dismissKey),
    () => false,
  );
  const promptKey = permissionDialogSeenKey(userId);
  const hasSeenPrompt = useSyncExternalStore(
    subscribePermissionDialogSeen,
    () => hasSeenPermissionDialog(promptKey),
    () => true,
  );
  const shouldOfferPermissionDialog =
    !dismissed &&
    !hasSeenPrompt &&
    !(typeof window !== "undefined" && window.__HUSHH_NATIVE_TEST__?.enabled) &&
    Boolean(model?.permissionUndecidedConfirmed) &&
    !model?.isRetryingPushRegistration &&
    !model?.isRequestingPermission;
  return { dismissKey, dismissed, promptKey, shouldOfferPermissionDialog };
}

export function FeedPushPrompt() {
  const { userId, isAuthenticated, loading, sessionVerificationRequired } = useAuth();
  const { isVaultUnlocked } = useVault();
  if (!userId || !isAuthenticated || loading || sessionVerificationRequired || !isVaultUnlocked) return null;
  return <FeedNotificationCard key={userId} userId={userId} />;
}

function FeedNotificationCard({ userId }: { userId: string }) {
  const generation = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const model = useFeedPushPrompt("feed");
  const { dismissKey, dismissed, shouldOfferPermissionDialog } = usePromptVisibility(userId, model);
  const { target, rootRef, closing } = useExitPresence(model && !dismissed && !shouldOfferPermissionDialog ? true : null, {
    scope: model ? generation : null,
    preset: "fade",
  });
  if (!model) return dismissed ? null : <IosPwaPushInstallSheet userId={userId} />;
  if (target === null) return null;
  const onDismiss = () => dismissBanner(dismissKey);
  const {
    permission,
    quietNative,
    enable,
    isRetryingPushRegistration,
    isRequestingPermission,
    message,
    actionLabel,
  } = model;
  const canAct =
    permission === "default" ||
    permission === "granted" ||
    (permission === "denied" && Capacitor.isNativePlatform());
  const muted = permission === "denied" || quietNative;
  const Icon = muted ? BellOff : Bell;
  const isBusy = isRetryingPushRegistration || isRequestingPermission;

  const isMultiLineDenied = permission === "denied" && !Capacitor.isNativePlatform();

  return (
    <div
      ref={rootRef}
      inert={closing}
      aria-hidden={closing || undefined}
      data-testid="feed-push-prompt"
      data-notification-prompt-variant="inline"
      data-notification-prompt-busy={isBusy ? "true" : undefined}
      className={cn(
        "relative flex items-center gap-2",
        closing && "pointer-events-none",
        "mb-2.5 w-full flex-wrap rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3 py-1 shadow-[0_1px_2px_rgba(0,0,0,0.03)] sm:flex-nowrap sm:gap-x-3 sm:px-3.5",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 gap-2",
          "min-w-[165px] flex-1",
          isMultiLineDenied ? "items-start" : "items-center",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-full",
            isMultiLineDenied && "mt-0.5",
            muted
              ? "bg-muted text-[color:var(--app-secondary-label)]"
              : "bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]",
          )}
        >
          {isBusy ? (
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
          ) : (
            <Icon className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p
            data-profile-role="description"
            role={isBusy ? "status" : undefined}
            className="text-[12px] font-medium leading-[16px] text-[color:var(--app-primary-label)]"
          >
            {isBusy ? "Reconnecting notifications" : message}
          </p>
          {isMultiLineDenied ? (
            <ol
              data-testid="notification-permission-recovery-steps"
              className="mt-1.5 list-decimal space-y-0.5 pl-4 text-[12px] leading-[17px] text-[color:var(--app-secondary-label)]"
            >
              <li>Click the icon just left of the web address, at the top of this window.</li>
              <li>Turn Notifications on.</li>
              <li>Come back here or reload this page.</li>
            </ol>
          ) : null}
        </div>
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        {canAct ? (
          <Button
            data-profile-role="action"
            type="button"
            variant="none"
            effect="fade"
            size="sm"
            className="h-11 min-h-11 min-w-[64px] shrink-0 justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 py-0 text-[12px] font-semibold leading-[16px] text-[color:var(--app-accent)] hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)] disabled:opacity-60"
            disabled={isBusy}
            onClick={() => void enable()}
          >
            {isBusy ? <span role="status">Retrying</span> : actionLabel}
          </Button>
        ) : null}
        <button
          type="button"
          aria-label="Dismiss notification prompt"
          onClick={onDismiss}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
    </div>
  );
}

/** Initial permission request only. Recovery belongs to Feed's Notifications tab. */
export function OneNotificationPermissionDialog({
  enabled = true,
  pathname,
}: {
  enabled?: boolean;
  pathname: string;
}) {
  const { userId, isAuthenticated, loading, sessionVerificationRequired } = useAuth();
  const { isVaultUnlocked } = useVault();
  if (!enabled || !userId || !isAuthenticated || loading || sessionVerificationRequired || !isVaultUnlocked) return null;
  return <PermissionDialogContent key={userId} userId={userId} pathname={pathname} />;
}

function PermissionDialogContent({ userId, pathname }: { userId: string; pathname: string }) {
  const model = useFeedPushPrompt("app");
  const { promptKey, shouldOfferPermissionDialog } = usePromptVisibility(userId, model);
  const [dialogOpen, setDialogOpen] = useState(false);

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  const isCanonicalHomeChat = normalizedPath === ROUTES.HOME;

  useEffect(() => {
    if (!shouldOfferPermissionDialog) {
      setDialogOpen(false);
      return;
    }
    const openWhenSafe = (): "opened" | "defer" | "blocked" => {
      if (isCanonicalHomeChat && isUserActivelyTyping()) {
        return "defer";
      }
      const claim = tryClaimOnePermissionPrompt("push", userId, {
        ownTestId: "one-notification-permission-dialog",
      });
      if (claim === "blocked_by_prompt") {
        return "blocked";
      }
      if (claim === "blocked_by_dialog") {
        return "defer";
      }
      setDialogOpen(true);
      return "opened";
    };

    const delayMs = PERMISSION_DIALOG_SETTLE_MS;
    let retryTimer: number | null = null;
    const timer = window.setTimeout(() => {
      if (openWhenSafe() === "defer") {
        retryTimer = window.setTimeout(() => {
          openWhenSafe();
        }, 5_000);
      }
    }, delayMs);

    const onFirstReply = () => {
      if (isCanonicalHomeChat) {
        openWhenSafe();
      }
    };
    window.addEventListener(ONE_FIRST_REPLY_COMPLETED_EVENT, onFirstReply);
    return () => {
      window.clearTimeout(timer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      window.removeEventListener(ONE_FIRST_REPLY_COMPLETED_EVENT, onFirstReply);
    };
  }, [shouldOfferPermissionDialog, isCanonicalHomeChat, userId]);

  const isLocationRoute =
    normalizedPath === ROUTES.ONE_LOCATION ||
    normalizedPath.startsWith(`${ROUTES.ONE_LOCATION}/`);

  const handleDismissDialog = useCallback(() => {
    markPermissionDialogSeen(promptKey);
    setDialogOpen(false);
  }, [promptKey]);

  const handleAllowFromDialog = useCallback(() => {
    markPermissionDialogSeen(promptKey);
    setDialogOpen(false);
    if (model) {
      void model.enable();
    }
  }, [model, promptKey]);

  useBackLayer(normalizedPath, dialogOpen ? 100 : 0, () => {
    if (!dialogOpen) return false;
    handleDismissDialog();
    return true;
  });

  if (!model || !dialogOpen || !shouldOfferPermissionDialog) return null;
  return (
    <AlertDialog
      open={dialogOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleDismissDialog();
      }}
    >
      <AlertDialogContent
        size="sm"
        data-testid="one-notification-permission-dialog"
        className="w-[calc(100%-2rem)] max-w-[320px] gap-6 rounded-[24px] px-6 pt-7 pb-6 sm:max-w-[320px]"
      >
        <AlertDialogHeader className="gap-2 text-center sm:place-items-center sm:text-center">
          <div
            aria-hidden="true"
            className="mx-auto mb-2 flex size-11 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]"
          >
            <Bell className="size-5" />
          </div>
          <AlertDialogTitle className="text-center tracking-[-0.5px] text-[color:var(--app-primary-label)]">
            Allow notifications?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-center text-[14px] leading-[1.35] text-[color:var(--app-secondary-label)]">
            You can change this anytime in Settings.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="grid grid-cols-2 gap-3 sm:grid sm:grid-cols-2">
          <AlertDialogCancel
            variant="secondary"
            size="action"
            className="mt-0 w-full text-[14px] font-semibold"
            onClick={handleDismissDialog}
          >
            Not now
          </AlertDialogCancel>
          <AlertDialogAction
            variant="default"
            size="action"
            data-voice-control-id={
              isLocationRoute ? "one-location-notification-recovery" : undefined
            }
            className="w-full text-[14px] font-semibold"
            disabled={model.isRetryingPushRegistration || model.isRequestingPermission}
            onClick={(event) => {
              event.preventDefault();
              handleAllowFromDialog();
            }}
          >
            Allow
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
