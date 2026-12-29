"use client";

import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import {
  TOP_CHROME_FALLBACK_TOP_CLASS,
  useTopChromeClearancePx,
} from "@/components/app-ui/use-top-chrome-clearance";
import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { IosPwaPushInstallSheet } from "@/components/feed/ios-pwa-push-install-sheet";
import { Bell, BellOff, Loader2, X } from "@/components/icons";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { SettingsRow } from "@/components/profile/settings-ui";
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
import { normalizeBreadcrumbPathname } from "@/lib/navigation/back-navigation-graph";
import { resolveTopShellBreadcrumb } from "@/lib/navigation/top-shell-breadcrumbs";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type BrowserPermission = NotificationPermission | "unsupported";
export type FeedPushPromptContext = "app" | "settings" | "chat" | "location";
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

function bannerDismissKey(userId: string | null | undefined, _reason?: FeedPushPromptReason): string {
  // Stable per-user dismissal key so shifting permission states ("default" -> "denied")
  // never resurrects a banner the user explicitly dismissed (Report 3 Fix 7 / F10 / I1).
  return `${BANNER_DISMISS_PREFIX}${userId?.trim() || "signed-in"}`;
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
      (context === "chat" &&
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

export function FeedPushPrompt({
  context = "settings",
  dismissible = false,
}: {
  context?: FeedPushPromptContext;
  dismissible?: boolean;
} = {}) {
  const { userId, isAuthenticated, loading, sessionVerificationRequired } = useAuth();
  if (!dismissible) return <StandardPushPrompt context={context} />;
  if (!userId || !isAuthenticated || loading || sessionVerificationRequired) return null;
  return <DismissiblePushPrompt key={userId} userId={userId} context={context} />;
}

function StandardPushPrompt({ context }: { context: FeedPushPromptContext }) {
  const model = useFeedPushPrompt(context);
  return <FeedPushPromptView model={model} />;
}

function DismissiblePushPrompt({ context, userId }: { context: FeedPushPromptContext; userId: string }) {
  // The Circle pane owns vault admission. Its inline prompt can also run
  // outside VaultProvider, so use the unlock generation to retire exits.
  const generation = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultUnlockGeneration, () => 0);
  const model = useFeedPushPrompt(context);
  const dismissKey = bannerDismissKey(userId, model?.reasonKey ?? "default");
  const dismissed = useSyncExternalStore(
    subscribeBannerDismissal,
    () => isBannerDismissed(dismissKey),
    () => false,
  );
  const presence = useExitPresence(model && !dismissed ? true : null, {
    scope: model ? `${context}:${generation}` : null,
    preset: "fade",
  });
  if (presence.target === null) return null;
  return (
    <FeedPushPromptView
      model={model}
      presence={presence}
      onDismiss={() => dismissBanner(dismissKey)}
    />
  );
}

export function FeedPushPromptView({
  model,
  variant = "inline",
  presence,
  onDismiss,
  voiceControlId,
  className,
}: {
  model: ReturnType<typeof useFeedPushPrompt>;
  variant?: "inline" | "banner";
  presence?: Pick<ReturnType<typeof useExitPresence>, "rootRef" | "closing">;
  onDismiss?: () => void;
  voiceControlId?: string;
  className?: string;
}) {
  if (!model) return null;
  const {
    permission,
    quietNative,
    enable,
    isRetryingPushRegistration,
    isRequestingPermission,
    context,
    message,
    actionLabel,
  } = model;
  const canAct =
    permission === "default" ||
    permission === "granted" ||
    (permission === "denied" && Capacitor.isNativePlatform());
  const muted = permission === "denied" || quietNative;
  const Icon = muted ? BellOff : Bell;
  const resolvedVoiceControlId =
    voiceControlId ?? (context === "location" ? "one-location-notification-recovery" : undefined);

  const isBusy = isRetryingPushRegistration || isRequestingPermission;

  if (context === "settings" && variant === "inline" && !onDismiss) {
    return (
      <SettingsRow
        icon={muted ? PROFILE_ICONS.bellOff : PROFILE_ICONS.bell}
        iconTone="capability"
        title="Device alerts"
        description={
          <>
            <span>Messages, shares, and requests</span>
            {" · "}
            <span role="status" data-profile-role="description">
              {isBusy ? "Reconnecting notifications…" : message}
            </span>
          </>
        }
        trailing={
          canAct ? (
            <span className="inline-flex min-h-9 items-center">
              <Button
                data-profile-role="action"
                type="button"
                data-voice-control-id={resolvedVoiceControlId}
                variant="none"
                effect="fade"
                size="sm"
                className="h-11 min-h-11 min-w-[64px] shrink-0 justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 py-0 text-[12px] font-medium leading-[16px] text-[color:var(--app-accent)] transition-[background-color,opacity] duration-150 hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)] disabled:opacity-60"
                disabled={isBusy}
                onClick={() => void enable()}
              >
                {isBusy ? "Retrying…" : actionLabel}
              </Button>
            </span>
          ) : undefined
        }
        className={className}
        testId="feed-push-prompt"
      />
    );
  }

  const isMultiLineDenied = permission === "denied" && !Capacitor.isNativePlatform();
  const isFloatingBanner = variant === "banner";

  return (
    <div
      ref={presence?.rootRef}
      inert={presence?.closing}
      aria-hidden={presence?.closing || undefined}
      role="status"
      data-testid="feed-push-prompt"
      data-notification-prompt-variant={variant}
      data-notification-prompt-busy={isBusy ? "true" : undefined}
      className={cn(
        "relative flex items-center gap-2",
        presence?.closing && "pointer-events-none",
        isFloatingBanner
          ? cn(
              "max-w-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] shadow-[0_10px_28px_-10px_rgba(15,23,42,0.18),0_2px_6px_-1px_rgba(15,23,42,0.06)] backdrop-blur-xl [-webkit-backdrop-filter:blur(18px)_saturate(160%)] dark:shadow-[0_14px_34px_-10px_rgba(0,0,0,0.72),0_2px_8px_rgba(0,0,0,0.45)]",
              isMultiLineDenied
                ? "w-full max-w-md flex-wrap rounded-2xl px-3.5 py-2 sm:flex-nowrap"
                : "h-[42px] w-fit flex-nowrap rounded-full pl-2 pr-1.5",
            )
          : "mb-2.5 w-full flex-wrap rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3 py-1 shadow-[0_1px_2px_rgba(0,0,0,0.03)] sm:flex-nowrap sm:gap-x-3 sm:px-3.5",
        className,
      )}
    >
      <div
        className={cn(
          "flex min-w-0 gap-2",
          isFloatingBanner && !isMultiLineDenied ? "items-center" : "min-w-[165px] flex-1",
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
            className={cn(
              "text-[12px] font-medium leading-[16px] text-[color:var(--app-primary-label)]",
              isFloatingBanner && !isMultiLineDenied && "truncate whitespace-nowrap",
            )}
          >
            {isBusy ? "Reconnecting notifications…" : message}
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
      {canAct || onDismiss ? (
        <div className={cn("flex shrink-0 items-center", isFloatingBanner ? "gap-0.5" : "ms-auto gap-1.5")}>
          {isFloatingBanner && !isMultiLineDenied && canAct ? (
            <span
              aria-hidden="true"
              className="mx-0.5 h-3.5 w-px shrink-0 bg-[color:var(--app-glass-border)]"
            />
          ) : null}
          {canAct ? (
            <Button
              data-profile-role="action"
              type="button"
              data-voice-control-id={resolvedVoiceControlId}
              variant="none"
              effect="fade"
              size="sm"
              className={cn(
                "h-11 min-h-11 shrink-0 justify-center rounded-full disabled:opacity-60",
                isFloatingBanner
                  ? "group -my-1 bg-transparent px-0 py-0 hover:bg-transparent"
                  : "min-w-[64px] bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3.5 py-0 text-[12px] font-semibold leading-[16px] text-[color:var(--app-accent)] transition-[background-color,opacity] duration-150 hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)]",
              )}
              disabled={isBusy}
              onClick={() => void enable()}
            >
              {isFloatingBanner ? (
                <span className="inline-flex h-7 items-center justify-center whitespace-nowrap rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3 text-[12px] font-semibold leading-none text-[color:var(--app-accent)] transition-colors group-hover:bg-[color:color-mix(in_srgb,var(--app-accent)_20%,transparent)]">
                  {isBusy ? "Retrying…" : actionLabel}
                </span>
              ) : isBusy ? (
                "Retrying…"
              ) : (
                actionLabel
              )}
            </Button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              aria-label="Dismiss notification prompt"
              onClick={onDismiss}
              className={cn(
                "inline-flex size-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isFloatingBanner
                  ? "group -my-1 -mr-1.5 bg-transparent hover:text-[color:var(--app-primary-label)]"
                  : "hover:bg-muted/70 hover:text-[color:var(--app-primary-label)]",
              )}
            >
              {isFloatingBanner ? (
                <span className="inline-flex size-7 items-center justify-center rounded-full transition-colors group-hover:bg-muted/70">
                  <X aria-hidden="true" className="size-3.5" />
                </span>
              ) : (
                <X aria-hidden="true" className="size-4" />
              )}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Routes where the global top notification banner is intentionally suppressed. */
export function isOneNotificationBannerSuppressedRoute(
  pathname: string | null | undefined,
): boolean {
  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  return (
    normalizedPath === ROUTES.HOME ||
    normalizedPath === ROUTES.AGENT ||
    normalizedPath.startsWith(`${ROUTES.AGENT}/`) ||
    normalizedPath === ROUTES.ONE_HOME ||
    normalizedPath === ROUTES.CONSENTS ||
    normalizedPath.startsWith(`${ROUTES.CONSENTS}/`) ||
    normalizedPath === "/one/consents" ||
    normalizedPath.startsWith("/one/consents/") ||
    normalizedPath === ROUTES.LEGACY_CONSENTS ||
    normalizedPath.startsWith(`${ROUTES.LEGACY_CONSENTS}/`) ||
    normalizedPath === ROUTES.ONE_LOCATION ||
    normalizedPath.startsWith(`${ROUTES.ONE_LOCATION}/`) ||
    normalizedPath === ROUTES.CONNECT ||
    normalizedPath.startsWith(`${ROUTES.CONNECT}/`) ||
    normalizedPath === "/connect" ||
    normalizedPath.startsWith("/connect/") ||
    normalizedPath === "/people" ||
    normalizedPath.startsWith("/people/")
  );
}

const AGENT_COLUMN_BANNER_CLASSNAME = "max-w-[var(--app-shell-agent)]";
const READING_COLUMN_BANNER_CLASSNAME = "max-w-[var(--app-shell-reading)]";

/**
 * The recovery strip sits in the same column as the page under it. Pages in the
 * shared agent column (Location, Mail, Calendar, Finance, Wallet, Files) get
 * that column, so the strip shares its edges with the tab strip and the cards.
 * Every other page keeps the narrower reading column.
 */
function notificationBannerMeasureClassName(pathname: string | null | undefined): string {
  const path = normalizeBreadcrumbPathname(normalizeStaticExportPathname(pathname ?? ""));
  const width = resolveTopShellBreadcrumb(path, null, { setupDismissed: true })?.width;
  return width === "agent" ? AGENT_COLUMN_BANNER_CLASSNAME : READING_COLUMN_BANNER_CLASSNAME;
}

/**
 * Global One-wide notification permission flow:
 * - Presents a one-time Apple-style generic permission dialog ("Allow notifications?")
 *   when OS permission is confirmed undecided, triggering the native OS prompt on tap.
 * - Falls back to a compact, single-line recovery strip on eligible signed-in surfaces.
 */
export function OneAppNotificationBanner({
  enabled = true,
  dialogEnabled = false,
  pathname,
  maxWidthClassName,
  className,
}: {
  enabled?: boolean;
  dialogEnabled?: boolean;
  pathname?: string | null;
  maxWidthClassName?: string;
  className?: string;
}) {
  const { userId, isAuthenticated, loading, sessionVerificationRequired } = useAuth();
  const bannerAllowed = enabled && !isOneNotificationBannerSuppressedRoute(pathname);
  if (!bannerAllowed && !dialogEnabled) return null;
  if (!userId || !isAuthenticated || loading || sessionVerificationRequired) return null;
  return (
    <OneAppNotificationBannerContent
      key={userId}
      userId={userId}
      bannerAllowed={bannerAllowed}
      dialogEnabled={dialogEnabled}
      pathname={pathname}
      maxWidthClassName={maxWidthClassName ?? notificationBannerMeasureClassName(pathname)}
      className={className}
    />
  );
}

function OneAppNotificationBannerContent({
  userId,
  bannerAllowed,
  dialogEnabled,
  pathname,
  maxWidthClassName,
  className,
}: {
  userId: string;
  bannerAllowed: boolean;
  dialogEnabled: boolean;
  pathname?: string | null;
  maxWidthClassName: string;
  className?: string;
}) {
  const { isVaultUnlocked } = useVault();
  const model = useFeedPushPrompt("app");

  const dismissKey = bannerDismissKey(userId, model?.reasonKey ?? "default");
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

  const isNativeTestHarness =
    typeof window !== "undefined" && window.__HUSHH_NATIVE_TEST__?.enabled === true;

  const shouldOfferPermissionDialog =
    isVaultUnlocked &&
    dialogEnabled &&
    !isNativeTestHarness &&
    !hasSeenPrompt &&
    Boolean(model?.permissionUndecidedConfirmed) &&
    !model?.isRetryingPushRegistration &&
    !model?.isRequestingPermission;

  const [dialogOpen, setDialogOpen] = useState(false);

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  const isCanonicalHomeChat = normalizedPath === ROUTES.HOME;

  useEffect(() => {
    if (!shouldOfferPermissionDialog) {
      setDialogOpen(false);
      return;
    }
    const openWhenSafe = () => {
      if (isCanonicalHomeChat && isUserActivelyTyping()) {
        return false;
      }
      setDialogOpen(true);
      return true;
    };

    const delayMs = PERMISSION_DIALOG_SETTLE_MS;
    let retryTimer: number | null = null;
    const timer = window.setTimeout(() => {
      if (!openWhenSafe()) {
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
  }, [shouldOfferPermissionDialog, isCanonicalHomeChat]);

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

  // Keep the banner mounted in place during retries so tapping Retry updates
  // inline instead of unmounting and bouncing the entire page layout up/down.
  const eligible = isVaultUnlocked && model && bannerAllowed &&
    !dialogOpen && !shouldOfferPermissionDialog;
  const { target, closing, rootRef } = useExitPresence(eligible && !dismissed ? true : null, {
    scope: eligible ? normalizedPath : null,
    preset: "fade",
  });

  const topClearancePx = useTopChromeClearancePx(target !== null, {
    refreshKey: normalizedPath,
  });

  if (!isVaultUnlocked) {
    return null;
  }
  if (!model) {
    return bannerAllowed ? (
      <div
        className={cn(
          "one-app-notification-banner mx-auto w-full px-[var(--page-inline-gutter-standard)] pt-1 pb-0.5",
          maxWidthClassName,
          className,
        )}
      >
        <IosPwaPushInstallSheet userId={userId} />
      </div>
    ) : null;
  }

  return (
    <>
      {dialogOpen ? (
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
      ) : null}
      {target !== null && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={rootRef}
              inert={closing}
              aria-hidden={closing || undefined}
              data-testid="one-app-notification-banner"
              style={topClearancePx !== null ? { top: `${topClearancePx}px` } : undefined}
              className={cn(
                "one-app-notification-banner pointer-events-none fixed inset-x-0 z-[60] mx-auto flex w-full justify-center px-[var(--page-inline-gutter-standard)]",
                TOP_CHROME_FALLBACK_TOP_CLASS,
                maxWidthClassName,
                className,
              )}
            >
              <FeedPushPromptView
                model={model}
                variant="banner"
                voiceControlId={isLocationRoute ? "one-location-notification-recovery" : undefined}
                onDismiss={() => dismissBanner(dismissKey)}
                className={closing ? "pointer-events-none" : "pointer-events-auto"}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
