"use client";

import { Loader2, MapPinOff } from "@/components/icons";
import { useMemo } from "react";

import { Button } from "@/components/ui/button";
import { isNative, getPlatform } from "@/lib/capacitor/platform";
import { resolveLocationRecoveryGuide } from "@/lib/one-location/location-permission-recovery";
import { useLocationPermissionHealing } from "@/lib/one-location/use-location-permission-healing";

/**
 * The way out of a blocked location permission.
 *
 * It exists because the previous answer was a toast reading "Allow location
 * permission before sharing" beside an "Open Location Settings" button that
 * resolves `{ opened: false }` in every browser. The one instruction was the
 * one thing the person could not act on, the button did nothing, and the toast
 * was gone within seconds — leaving the Location screen with the word
 * "blocked" on it and no way forward. Someone who did not already know that
 * browsers keep a per-site location switch behind an icon in the address bar
 * had no path at all.
 *
 * Rendered in the neutral surface style rather than as an alert, deliberately:
 * the person has done nothing wrong and this is a state to work through, which
 * is the same reasoning the Nearby drawer's fallback follows.
 *
 * It never claims to be able to ask again, because it cannot. Once a browser
 * has recorded a block, no website may reopen that dialog — a security rule,
 * not a limitation of this app. So the card does the only two useful things
 * left: say precisely where the switch is, and notice the moment it moves.
 */
export function LocationPermissionRecoveryCard({
  blocked,
  busy = false,
  compact = false,
  hideRetryButton = false,
  retryOnGrant = true,
  onRetry,
  onOpenSettings,
  lastCheckedMessage,
}: {
  /** An observed refusal, not merely a permission API reporting "denied". */
  blocked: boolean;
  busy?: boolean;
  /** Tighter presentation for bounded onboarding/modal screens without filler copy. */
  compact?: boolean;
  /** Hide the inline "Check again" button when the parent already renders a primary retry CTA. */
  hideRetryButton?: boolean;
  /** Onboarding requires a fresh gesture even after a Settings change. */
  retryOnGrant?: boolean;
  /** Re-attempt a capture. */
  onRetry: () => void;
  /** Native only. Absent on web, where no settings pane can be opened. */
  onOpenSettings?: () => void;
  /** Inline feedback shown right after clicking "Check again" while still blocked. */
  lastCheckedMessage?: string | null;
}) {
  const guide = useMemo(
    () =>
      resolveLocationRecoveryGuide({
        userAgent:
          typeof navigator === "undefined" ? "" : navigator.userAgent,
        isNativeApp: isNative(),
        nativePlatform: getPlatform(),
      }),
    [],
  );

  useLocationPermissionHealing({ enabled: blocked && retryOnGrant, onGranted: onRetry });

  if (!blocked) return null;

  const canOpenSettings = guide.canOpenSettings && Boolean(onOpenSettings);
  const showActions = !hideRetryButton || canOpenSettings || Boolean(lastCheckedMessage);

  return (
    <div
      className={
        compact
          ? "rounded-2xl border border-border/60 bg-muted/50 p-3"
          : "rounded-2xl border border-border/60 bg-muted/50 p-4"
      }
      role="status"
      data-testid="location-permission-recovery"
    >
      <div className={compact ? "flex items-start gap-2.5" : "flex items-start gap-3"}>
        <span
          className={
            compact
              ? "mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full bg-background text-muted-foreground"
              : "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-background text-muted-foreground"
          }
          aria-hidden="true"
        >
          <MapPinOff className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p
            data-location-type-role="section-heading"
            className={compact ? "text-xs font-semibold leading-4" : "text-sm font-semibold"}
          >
            {guide.title}
          </p>
          {!compact ? (
            <p data-location-type-role="row-description" className="mt-0.5 text-sm leading-5 text-muted-foreground">
              We can&rsquo;t turn this on for you — only you can, and it takes a
              few seconds.
            </p>
          ) : null}
          <ol
            data-location-type-role="body"
            className={
              compact
                ? "mt-1.5 list-decimal space-y-0.5 pl-4 text-xs leading-4 text-muted-foreground"
                : "mt-2.5 list-decimal space-y-1 pl-4 text-sm leading-5 text-muted-foreground"
            }
            data-testid="location-permission-recovery-steps"
          >
            {guide.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
      </div>
      {showActions ? (
        <div className={compact ? "mt-2.5 flex flex-wrap items-center gap-2" : "mt-3 flex flex-wrap items-center gap-2"}>
          {!hideRetryButton ? (
            <Button data-location-type-role="compact-action" type="button" size="compact" disabled={busy} aria-busy={busy || undefined} onClick={onRetry}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Check again
            </Button>
          ) : null}
          {canOpenSettings ? (
            <Button
              type="button"
              size="compact"
              variant="secondary"
              data-location-type-role="compact-action"
              onClick={onOpenSettings}
            >
              Open Settings
            </Button>
          ) : null}
          {lastCheckedMessage ? (
            <span
              role="status"
              data-testid="location-permission-recovery-status"
              className="text-xs font-medium text-muted-foreground"
            >
              {lastCheckedMessage}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
