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
    ? "Allow urgent alarms to hear critical One alerts on your Lock Screen until you dismiss them."
    : quietNative
      ? "Device alerts or sounds are off. Enable them in notification settings to hear One alerts."
      : permission === "denied"
        ? Capacitor.isNativePlatform()
          ? "Allow notifications in device settings to get alerts, messages, and updates across One."
          : "Notifications are blocked for One in this browser. Allow them in site settings to get alerts."
        : permission === "granted"
          ? "Reconnect notifications to receive alerts, messages, and updates from One."
          : "Get alerts for messages, requests, and updates across One, even when the app is closed.";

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
  const { permission, quietNative, enable, isRetryingPushRegistration, context, title, message, actionLabel } = model;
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
        "relative flex w-full flex-col gap-2.5 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-3 shadow-[0_1px_3px_rgba(0,0,0,0.04)] sm:flex-row sm:items-center sm:justify-between sm:gap-3.5",
        variant === "inline" && "mb-3",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          aria-hidden="true"
          className={cn(
            "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full",
            muted
              ? "bg-muted text-[color:var(--app-secondary-label)]"
              : "bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]",
          )}
        >
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13.5px] font-semibold leading-[18px] tracking-[-0.01em] text-[color:var(--app-primary-label)]">
            {title}
          </p>
          <p
            data-profile-role="description"
            className="mt-0.5 text-[12.5px] leading-[17px] text-[color:var(--app-secondary-label)]"
          >
            {message}
          </p>
        </div>
        {onDismiss ? (
          <button
            type="button"
            aria-label="Dismiss notification prompt"
            onClick={onDismiss}
            className="-me-2 -mt-2 inline-flex size-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        ) : null}
      </div>
      {canAct || onDismiss ? (
        <div className="flex shrink-0 items-center gap-1.5 sm:ms-1">
          {canAct ? (
            <Button
              data-profile-role="action"
              type="button"
              data-voice-control-id={resolvedVoiceControlId}
              variant="none"
              effect="fade"
              size="compact"
              className="min-h-11 w-full shrink-0 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-4 text-[13px] font-semibold text-[color:var(--app-accent)] hover:bg-[color:color-mix(in_srgb,var(--app-accent)_18%,transparent)] sm:w-auto"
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
              className="hidden size-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] transition-colors hover:bg-muted/70 hover:text-[color:var(--app-primary-label)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Global One-wide notification banner mounted across signed-in app surfaces. */
export function OneAppNotificationBanner({
  enabled = true,
  pathname,
  maxWidthClassName = "max-w-[54rem]",
  className,
}: {
  enabled?: boolean;
  pathname?: string | null;
  maxWidthClassName?: string;
  className?: string;
}) {
  if (!enabled) return null;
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
        "mx-auto w-full px-[var(--page-inline-gutter-standard)] pt-2 pb-1",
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
