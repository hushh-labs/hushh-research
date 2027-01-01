"use client";

import { useId, useState, type ReactNode } from "react";
import { ArrowLeft, Loader2, MapPin, Pencil } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { SHELL_ICON_BUTTON_CLASSNAME } from "@/components/app-ui/shell-action-surface-base";
import { OnboardingOptionSheet } from "./onboarding-option-sheet";
import { LocationPermissionRecoveryCard } from "../location-permission-recovery-card";
import {
  COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
  COMPACT_ONBOARDING_INSETS_CLASSNAME,
} from "./save-location-sheet-layout";
import { cn } from "@/lib/utils";

export const ONBOARDING_PLACE_TITLE = "Save your first place";
export const ONBOARDING_PLACE_SUBTITLE =
  "Save places like home and work. Then you can share your location and check in with one tap.";

export function OnboardingPlaceScreen({
  map,
  routeId,
  nativeMapShowing = false,
  onEditingChange,
  address,
  loadingAddress,
  categoryPicker,
  details,
  hasPoint,
  canSave,
  busy,
  capturing,
  saved,
  error,
  saveFailed,
  locationAccessBlocked,
  locationBlocked,
  lastLocationCheckedMessage,
  saveBlockedReason,
  onOpenLocationSettings,
  onBack,
  onRequestLocation,
  onSave,
  onLater,
}: {
  map: ReactNode;
  routeId?: string;
  nativeMapShowing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  address: string;
  loadingAddress: boolean;
  categoryPicker: ReactNode;
  details: ReactNode;
  hasPoint: boolean;
  canSave: boolean;
  busy: boolean;
  capturing: boolean;
  saved: boolean;
  error: string | null;
  saveFailed: boolean;
  locationAccessBlocked: boolean;
  locationBlocked?: boolean;
  lastLocationCheckedMessage?: string | null;
  saveBlockedReason?: string | null;
  onOpenLocationSettings?: () => void;
  onBack: () => void;
  onRequestLocation?: () => void;
  onSave: () => void;
  onLater: () => void;
}) {
  const [editing, setEditingState] = useState(false);
  const setEditing = (next: boolean) => {
    setEditingState(next);
    onEditingChange?.(next);
  };
  const addressSummaryId = useId();
  const isLocationBlocked = Boolean(locationBlocked ?? locationAccessBlocked);
  return (
    <div
      data-testid="one-location-onboarding-place-screen"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto",
        COMPACT_ONBOARDING_INSETS_CLASSNAME,
        nativeMapShowing ? "bg-transparent" : "bg-[color:var(--app-grouped-background)]",
      )}
    >
      <header className="flex min-h-11 shrink-0 items-center justify-between gap-2 bg-[color:var(--app-grouped-background)] sm:gap-3">
        <button type="button" aria-label="Go back" onClick={onBack} disabled={busy} className={cn(SHELL_ICON_BUTTON_CLASSNAME, "!h-11 !w-11 shrink-0")}>
          <ArrowLeft className="h-5 w-5" aria-hidden />
        </button>
        <h1 data-location-type-role="overlay-title" className="min-w-0 flex-1 break-words text-center text-[color:var(--app-label)]">{ONBOARDING_PLACE_TITLE}</h1>
        <div aria-hidden="true" className="flex shrink-0 items-center justify-end gap-1.5 sm:w-11">
          <span className="h-1.5 w-5 rounded-full bg-[color:var(--app-accent)]" />
          <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--app-tertiary-label)]" />
        </div>
      </header>
      <div
        className={cn(
          "mt-2.5 flex min-h-0 flex-1 flex-col gap-3",
        )}
      >
        <div
          inert={busy && !capturing}
          className={cn(
            "relative min-h-[140px] flex-1 overflow-hidden border border-black/[0.06] dark:border-white/[0.08]",
            isLocationBlocked && !hasPoint && "min-h-[84px] flex-none",
            COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
          )}
          data-testid="onboarding-place-map"
        >
          {hasPoint ? (
            <>
              {map}
              {capturing ? (
                <div role="status" aria-live="polite" className={cn("absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[color:var(--app-secondary-surface)]/90 px-5 text-center text-muted-foreground backdrop-blur-[2px]", COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME)}>
                  <Loader2 className="h-7 w-7 animate-spin" aria-hidden />
                  <p data-location-type-role="row-description">Finding your location</p>
                </div>
              ) : null}
            </>
          ) : (
            <div
              role="status"
              aria-live="polite"
              data-testid="onboarding-place-prepermission-hero"
              className={cn(
                "relative flex h-full min-h-0 flex-col items-center justify-center overflow-hidden bg-[color:var(--app-secondary-surface)] px-5 text-center",
                COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
                isLocationBlocked ? "gap-1.5 py-3" : "gap-2.5 py-5 sm:px-6",
              )}
            >
              {/* Subtle stylized map-grid artwork so the pre-permission canvas feels purposeful instead of a blank frame */}
              <svg
                aria-hidden="true"
                viewBox="0 0 360 220"
                preserveAspectRatio="xMidYMid slice"
                className="pointer-events-none absolute inset-0 h-full w-full text-foreground/[0.045] dark:text-white/[0.055]"
              >
                <defs>
                  <radialGradient id="onboarding-map-glow" cx="50%" cy="46%" r="48%">
                    <stop offset="0%" stopColor="var(--app-accent, #007aff)" stopOpacity="0.16" />
                    <stop offset="100%" stopColor="var(--app-accent, #007aff)" stopOpacity="0" />
                  </radialGradient>
                </defs>
                <rect width="360" height="220" fill="url(#onboarding-map-glow)" />
                <g stroke="currentColor" strokeWidth="1.25" fill="none">
                  <path d="M0 44 H360 M0 112 H360 M0 174 H360" />
                  <path d="M62 0 V220 M156 0 V220 M258 0 V220 M318 0 V220" />
                  <path d="M0 156 L156 112 L360 72" strokeWidth="2.5" opacity="0.7" />
                  <path d="M98 0 L156 112 L214 220" strokeWidth="2" opacity="0.55" />
                </g>
              </svg>
              <div
                className={cn(
                  "relative z-10 flex shrink-0 items-center justify-center rounded-full bg-[color:var(--app-primary-surface)] text-[color:var(--app-accent)] shadow-sm ring-1 ring-inset ring-black/[0.06] dark:ring-white/[0.1]",
                  isLocationBlocked ? "h-9 w-9" : "h-14 w-14",
                )}
              >
                {capturing ? (
                  <Loader2 className={isLocationBlocked ? "h-4 w-4 animate-spin" : "h-6 w-6 animate-spin"} aria-hidden />
                ) : (
                  <MapPin className={isLocationBlocked ? "h-4 w-4" : "h-6 w-6"} aria-hidden />
                )}
              </div>
              <div className="relative z-10 flex max-w-[260px] flex-col items-center gap-1">
                {!capturing && !isLocationBlocked ? (
                  <p className="text-[16px] font-semibold leading-5 tracking-[-0.2px] text-[color:var(--app-label)]">
                    Ready to pin your place
                  </p>
                ) : null}
                <p
                  data-location-type-role="row-description"
                  className="text-[color:var(--app-secondary-label)]"
                >
                  {capturing ? "Finding your location" : "Allow location access to detect your address automatically."}
                </p>
              </div>
            </div>
          )}
        </div>
        <div
          className={cn(
            "shrink-0 flex flex-col gap-2.5 border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)]",
            "-mx-4 -mb-[max(env(safe-area-inset-bottom,0px),12px)] rounded-t-[26px] border-t px-4 pt-4 pb-[max(env(safe-area-inset-bottom,0px),12px)] shadow-[0_-4px_20px_rgba(15,23,42,0.05)] dark:shadow-none",
            "sm:mx-0 sm:mb-0 sm:rounded-[16px] sm:border sm:p-4 sm:shadow-[0_1px_3px_rgba(15,23,42,0.04)]",
          )}
          data-testid="onboarding-place-controls"
        >
          {hasPoint ? (
            <button
              type="button"
              aria-label="Edit address details"
              aria-describedby={addressSummaryId}
              disabled={busy || saved}
              onClick={() => setEditing(true)}
              className="flex min-h-11 w-full items-center gap-3 rounded-[14px] border border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)]/70 px-3.5 py-2.5 text-left transition-colors hover:bg-[color:var(--app-secondary-surface)] disabled:opacity-60"
            >
              <MapPin className="h-5 w-5 shrink-0 text-[color:var(--app-accent)]" aria-hidden />
              <span className="min-w-0 flex-1">
                <span data-location-type-role="row-description" className="block text-muted-foreground">Address</span>
                <span id={addressSummaryId} data-location-type-role="row-title" className="break-words leading-snug" title={address}>
                  {address || (loadingAddress ? "Finding this address" : "Add an address")}
                </span>
              </span>
              <Pencil className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ) : !error && !isLocationBlocked ? (
            <p data-location-type-role="row-description" className="text-center text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]">
              Used only to find and save this place in your vault.
            </p>
          ) : null}
          {!saved && hasPoint ? categoryPicker : null}
          {saved ? <p data-location-type-role="row-description" className="text-center text-muted-foreground">Place saved.</p> : null}
          {error ? <p role="status" data-location-type-role="status" className="text-left text-[color:var(--app-destructive)]">{error}</p> : null}
          {!error && !saved && hasPoint && !canSave && saveBlockedReason ? (
            <p role="status" data-location-type-role="helper" className="text-left text-one-caption text-muted-foreground">
              {saveBlockedReason}
            </p>
          ) : null}
          {isLocationBlocked ? (
            <LocationPermissionRecoveryCard
              blocked={isLocationBlocked}
              retryOnGrant={false}
              busy={capturing}
              compact
              hideRetryButton={!hasPoint && Boolean(onRequestLocation)}
              onRetry={() => onRequestLocation?.()}
              onOpenSettings={onOpenLocationSettings}
              lastCheckedMessage={lastLocationCheckedMessage}
            />
          ) : null}
          <footer className="flex shrink-0 flex-col gap-2 pt-0.5">
            <Button
              type="button"
              size="prominent"
              data-location-type-role="primary-action"
              onClick={!hasPoint ? onRequestLocation : onSave}
              disabled={busy || (!hasPoint && !onRequestLocation) || (hasPoint && !saved && !canSave)}
              aria-busy={busy || undefined}
              className="flex min-h-11 w-full rounded-full"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {capturing ? "Finding location" : busy ? "Saving" : saved ? "Continue" : !hasPoint ? (error ? "Retry location capture" : "Use my location") : saveFailed ? "Try saving again" : "Save & continue"}
            </Button>
            {!hasPoint && !saved ? (
              <Button
                type="button"
                variant="secondary"
                size="standard"
                disabled={busy}
                onClick={() => setEditing(true)}
                className="flex min-h-11 w-full rounded-full bg-[color:var(--app-secondary-surface)] text-[color:var(--app-label)] hover:bg-[color:var(--app-neutral-fill)]"
              >
                Enter address manually
              </Button>
            ) : null}
            <button type="button" onClick={onLater} disabled={busy} data-location-type-role="utility-action" className="mx-auto block min-h-11 px-5 text-[color:var(--app-secondary-label)] transition-colors hover:text-[color:var(--app-label)] disabled:opacity-50">Set up later</button>
          </footer>
        </div>
      </div>
      <OnboardingOptionSheet routeId={routeId} overPlace open={editing} onClose={() => setEditing(false)} title="Address details" busy={busy}>
        <div className="space-y-4">{details}</div>
        <footer className="mt-5 shrink-0 pt-1">
          <Button
            type="button"
            size="prominent"
            data-location-type-role="primary-action"
            className="flex min-h-11 w-full rounded-full"
            onClick={() => setEditing(false)}
          >
            Done
          </Button>
        </footer>
      </OnboardingOptionSheet>
    </div>
  );
}
