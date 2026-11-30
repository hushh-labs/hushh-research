"use client";

import { Capacitor } from "@capacitor/core";
import { useEffect, useState, useSyncExternalStore } from "react";

import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { Bell, BellOff, X } from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/lib/morphy-ux/button";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";

type BrowserPermission = NotificationPermission | "unsupported";
export type FeedPushPromptContext = "app" | "settings" | "chat" | "location";
export type FeedPushPromptReason = "alarm" | "quiet" | "denied" | "reconnect" | "default";

const BANNER_DISMISS_PREFIX = "hushh:one-notification-banner-dismissed:v1:";
const dismissedKeys = new Set<string>();
const dismissalListeners = new Set<() => void>();

function notifyDismissalListeners() {
  for (const listener of dismissalListeners) listener();
}

function subscribeBannerDismissal(listener: () => void) {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

function bannerDismissKey(userId: string | null | undefined, reason: FeedPushPromptReason): string {
  return `${BANNER_DISMISS_PREFIX}${userId?.trim() || "signed-in"}:${reason}`;
}

function isBannerDismissed(key: string): boolean {
  if (dismissedKeys.has(key)) return true;
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function dismissBanner(key: string): void {
  dismissedKeys.add(key);
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(key, "1");
    } catch {
      // Fall back to in-memory session dismissal when storage is unavailable.
    }
  }
  notifyDismissalListeners();
}

/** Clears in-session banner dismissal state for isolated tests. */
export function resetOneAppNotificationBannerDismissal(): void {
  dismissedKeys.clear();
  if (typeof window !== "undefined") {
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = window.sessionStorage.key(i);
        if (key?.startsWith(BANNER_DISMISS_PREFIX)) {
          window.sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  }
  notifyDismissalListeners();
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
  const [permission, setPermission] = useState<BrowserPermission>("unsupported");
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
    if (Capacitor.isNativePlatform()) {
      setPermission(deliveryMode === "push_blocked" || quietNative ? "denied" : "default");
    } else {
      setPermission(browserPermission());
    }
  }, [deliveryMode, quietNative]);

  if (deliveryMode === "push_active" && !quietNative && !alarmPermissionNeeded) {
    return null;
  }
  if (permission === "unsupported") return null;

  const enable = async () => {
    if (Capacitor.isNativePlatform()) {
      if (alarmPermissionNeeded && permission !== "denied") {
        const { HushhNotifications } = await import("@/lib/capacitor");
        const result = await HushhNotifications.requestEmergencySmsAlarmPermission();
        setPermission(result.authorized ? "granted" : "denied");
        retryPushRegistration();
        return;
      }
      if (permission === "denied") {
        const { NotificationSettingsService } = await import("@/lib/services/notification-settings-service");
        await NotificationSettingsService.open();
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
      ? "Notification alerts are muted"
      : permission === "denied"
        ? "Notifications are off"
        : permission === "granted"
          ? "Reconnect notifications"
          : "Turn on One notifications";

  const message = alarmPermissionNeeded
    ? "Allow urgent alarms to hear critical One alerts on your Lock Screen."
    : quietNative
      ? "Device alerts or sounds are off. Turn them on in notification settings."
      : permission === "denied"
        ? Capacitor.isNativePlatform()
          ? "Notifications are off. Allow them in device settings for One alerts."
          : "Notifications are blocked for One. Allow them in browser site settings."
        : permission === "granted"
          ? "Reconnect One notifications for alerts, messages, and updates."
          : "Turn on One notifications for messages, requests, and updates.";

  const actionLabel =
    permission === "denied"
      ? "Open settings"
      : alarmPermissionNeeded
        ? "Allow alarms"
        : permission === "granted"
          ? "Retry"
          : "Turn on";

  return {
    permission,
    quietNative,
    alarmPermissionNeeded,
    enable,
    isRetryingPushRegistration,
    context,
    title,
    message,
    actionLabel,
    reasonKey,
  };
}

export function FeedPushPrompt({ context = "settings" }: { context?: FeedPushPromptContext } = {}) {
  return <FeedPushPromptView model={useFeedPushPrompt(context)} />;
}

export function FeedPushPromptView({
  model,
  variant = "inline",
  onDismiss,
  voiceControlId,
  className,
}: {
  model: ReturnType<typeof useFeedPushPrompt>;
  variant?: "inline" | "banner";
  onDismiss?: () => void;
  voiceControlId?: string;
  className?: string;
}) {
  if (!model) return null;
  const { permission, quietNative, enable, isRetryingPushRegistration, context, message, actionLabel } = model;
  const canAct =
    permission === "default" ||
    permission === "granted" ||
    (permission === "denied" && Capacitor.isNativePlatform());
  const muted = permission === "denied" || quietNative;
  const Icon = muted ? BellOff : Bell;
  const resolvedVoiceControlId =
    voiceControlId ?? (context === "location" ? "one-location-notification-recovery" : undefined);

  return (
    <div
      role="status"
      data-testid="feed-push-prompt"
      data-notification-prompt-variant={variant}
      className={cn(
        "relative flex w-full flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-2.5 py-1.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] sm:flex-nowrap sm:gap-x-2.5 sm:px-3",
        variant === "inline" && "mb-2.5",
        className,
      )}
    >
      <div className="flex min-w-[165px] flex-1 items-center gap-2">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-full",
            muted
              ? "bg-muted text-[color:var(--app-secondary-label)]"
              : "bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]",
          )}
        >
          <Icon className="size-3.5" />
        </span>
        <p
          data-profile-role="description"
          className="min-w-0 flex-1 text-[12px] leading-[16px] text-[color:var(--app-primary-label)] sm:text-[12.5px] sm:leading-[17px]"
        >
          {message}
        </p>
      </div>
      {canAct || onDismiss ? (
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {canAct ? (
            <Button
              data-profile-role="action"
              type="button"
              data-voice-control-id={resolvedVoiceControlId}
              variant="none"
              effect="fade"
              size="sm"
              className="h-7 min-h-7 shrink-0 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-2.5 py-0 text-[12px] font-medium leading-[16px] text-[color:var(--app-accent)] hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)]"
              disabled={isRetryingPushRegistration}
              onClick={() => void enable()}
            >
              {actionLabel}
            </Button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              aria-label="Dismiss notification prompt"
              onClick={onDismiss}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X aria-hidden="true" className="size-3.5" />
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
    normalizedPath === ROUTES.CONNECT ||
    normalizedPath.startsWith(`${ROUTES.CONNECT}/`) ||
    normalizedPath === "/connect" ||
    normalizedPath.startsWith("/connect/")
  );
}

/** Global One-wide notification banner mounted across signed-in app surfaces. */
export function OneAppNotificationBanner({
  enabled = true,
  pathname,
  maxWidthClassName = "max-w-[720px]",
  className,
}: {
  enabled?: boolean;
  pathname?: string | null;
  maxWidthClassName?: string;
  className?: string;
}) {
  if (!enabled || isOneNotificationBannerSuppressedRoute(pathname)) return null;
  return (
    <OneAppNotificationBannerContent
      pathname={pathname}
      maxWidthClassName={maxWidthClassName}
      className={className}
    />
  );
}

function OneAppNotificationBannerContent({
  pathname,
  maxWidthClassName,
  className,
}: {
  pathname?: string | null;
  maxWidthClassName: string;
  className?: string;
}) {
  const { isAuthenticated, loading: authLoading, sessionVerificationRequired, userId } = useAuth();
  const { isVaultUnlocked } = useVault();
  const model = useFeedPushPrompt("app");
  const key = bannerDismissKey(userId, model?.reasonKey ?? "default");
  const dismissed = useSyncExternalStore(
    subscribeBannerDismissal,
    () => isBannerDismissed(key),
    () => false,
  );

  if (
    !isAuthenticated ||
    authLoading ||
    sessionVerificationRequired ||
    !isVaultUnlocked ||
    !model ||
    dismissed
  ) {
    return null;
  }

  const normalizedPath = normalizeStaticExportPathname(pathname ?? "");
  const isLocationRoute =
    normalizedPath === ROUTES.ONE_LOCATION ||
    normalizedPath.startsWith(`${ROUTES.ONE_LOCATION}/`);

  return (
    <div
      data-testid="one-app-notification-banner"
      className={cn(
        "mx-auto w-full px-[var(--page-inline-gutter-standard)] pt-1 pb-0.5",
        maxWidthClassName,
        className,
      )}
    >
      <FeedPushPromptView
        model={model}
        variant="banner"
        voiceControlId={isLocationRoute ? "one-location-notification-recovery" : undefined}
        onDismiss={() => dismissBanner(key)}
      />
    </div>
  );
}
